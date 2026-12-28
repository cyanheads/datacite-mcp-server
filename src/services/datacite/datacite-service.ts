/**
 * @fileoverview DataCite REST client: `/dois` search and lookups, `/events`,
 * `/repositories`, and content negotiation at `/dois/{mime}/{doi}`, all through
 * one paced, cached, retried HTTP boundary on `api.datacite.org`. Record and
 * graph calls request structured affiliations and publishers. Search uses
 * creator names and requests dates in its sparse fieldset.
 * @module services/datacite/datacite-service
 */

import type { Context } from '@cyanheads/mcp-ts-core';
import { config } from '@cyanheads/mcp-ts-core/config';
import {
  internalError,
  JsonRpcErrorCode,
  McpError,
  serviceUnavailable,
  timeout,
  validationError,
} from '@cyanheads/mcp-ts-core/errors';
import { BoundedCache, createPacer, type Pacer } from '@cyanheads/mcp-ts-core/utils';
import { getServerConfig } from '@/config/server-config.js';
import {
  initRegistrationAgencyService,
  shutdownRegistrationAgencyService,
} from '@/services/doi-ra/doi-ra-service.js';
import {
  CALL_DEADLINE_MS,
  type CooldownPolicy,
  createResponseCache,
  isUnanswered,
  type ResponseCache,
  UpstreamClient,
  type UpstreamRequest,
  upstreamErrorBody,
  userAgent,
} from '@/services/http/upstream-client.js';
import { SORT_ORDERS } from '@/services/reference/vocabularies.js';
import { initRorService, shutdownRorService } from '@/services/ror/ror-service.js';
import { mapOverTime, type OverTime, recordDoi } from './mappers.js';
import { anyPhrase, doiQuery } from './query-builder.js';
import type {
  RawClientResource,
  RawDoiDocument,
  RawDoiList,
  RawDoiResource,
  RawEventList,
  RawRepositoryList,
  SearchInclude,
} from './types.js';

const BASE_URL = 'https://api.datacite.org';
const MINUTE = 60_000;
const COOLDOWN: CooldownPolicy = { baseMs: 30_000, maxMs: 300_000 };

/** `fields[dois]` for a search row. */
const SEARCH_FIELDS =
  'doi,titles,creators,publicationYear,types,publisher,version,rightsList,descriptions,url,citationCount,viewCount,downloadCount,versionCount,created,client';
/** `fields[dois]` for a relation-graph node. */
export const NODE_FIELDS =
  'doi,titles,types,publicationYear,version,citationCount,versionCount,client';
/** Node fields plus the record's own relation assertions. */
export const NODE_WITH_RELATIONS_FIELDS = `${NODE_FIELDS},relatedIdentifiers,relatedItems`;
/** Node fields plus both assertion lists a reverse match is verified against. */
export const REVERSE_FIELDS = NODE_WITH_RELATIONS_FIELDS;
/** Node fields plus the root's own assertions and DataCite counts. */
export const ROOT_FIELDS = `${NODE_WITH_RELATIONS_FIELDS},referenceCount,versionOfCount,partCount,partOfCount`;

/**
 * DOIs per `ids=` request. The upstream's time for one grows with the size of the
 * records it builds, whatever `fields[dois]` leaves out: 10 cold GBIF downloads
 * answered in 3.5 s, while three of four concurrent batches of 25 larger ones got no
 * answer inside the 20 s attempt timeout. At 10, a batch of large records stays well
 * inside one attempt, and one that fails leaves 10 nodes unhydrated rather than 25.
 */
const HYDRATE_BATCH = 10;

/**
 * `ids=` requests one hydration keeps in flight. Concurrent batches of large records
 * answered no faster than one, and the ones abandoned kept the upstream busy for the
 * next call; two still halves the time for small records.
 */
const HYDRATE_CONCURRENCY = 2;

/**
 * The largest negotiated document or work record the response cache keeps, in
 * retained bytes, so a document read one slice at a time is rendered upstream
 * once per cache lifetime, and a record whose lists are paged is fetched once.
 * The largest real export measured, a GBIF download's DataCite JSON, holds
 * 7,843,552 bytes (all ASCII, one byte per unit); that download's own record,
 * with 57,375 related identifiers, holds about 5.9 MB. This is a fifth of the
 * cache's budget.
 */
const LARGE_RESPONSE_CACHE_BYTES = 10_000_000;

/** What {@link DataCiteService.hydrate} returned. */
export interface Hydration {
  /** Records keyed by lowercase DOI; a DOI DataCite does not hold has none. */
  records: Map<string, RawDoiResource>;
  /** DOIs whose request did not answer before the deadline; always empty without one. */
  unanswered: Set<string>;
}

/** Filters `/dois` takes as named parameters. */
export interface WorkSearchFilters {
  affiliationCountry?: string;
  certificates?: string[];
  clientIds?: string[];
  fundedBy?: string;
  includeFunderChildOrganizations?: boolean;
  licenses?: string[];
  minCitations?: number;
  resourceTypeIds?: string[];
}

/** A typed `/dois` search. Only these fields ever become query parameters. */
export interface WorkSearchRequest {
  /** Whether the caller wrote query syntax; decides what a parse error means. */
  callerQuery: boolean;
  facets: boolean;
  filters: WorkSearchFilters;
  include?: readonly SearchInclude[];
  page: { cursor: string } | { number: number };
  query: string;
  size: number;
  /** Upstream sort value, always sent — a cursor walk runs in `created` order whatever it says. */
  sort: string;
  /** Adds each row's `geoLocations` to `fields[dois]`, for the `bbox` in-box test. */
  withGeoLocations?: boolean;
}

/** A typed `/repositories` request. */
export interface RepositorySearchRequest {
  callerQuery: boolean;
  certificates?: string[];
  clientType?: string;
  ids?: string[];
  page: number;
  providerId?: string;
  query?: string;
  repositoryTypes?: string[];
  size: number;
  software?: string;
}

/** A typed `/events` request. */
export interface EventRequest {
  doi?: string;
  page?: number;
  relationTypeIds: string[];
  subjId?: string;
}

/**
 * Content-negotiation outcome: a body, or the status the path answered. DataCite
 * answers a format it cannot render for a record with 204, a 200 with an empty
 * body, or 400, and an unknown DOI with 404.
 */
export interface NegotiationResult {
  body: string;
  downloadUrl: string;
  status: 200 | 204 | 400 | 404;
}

/** Construction options for {@link DataCiteService}. Every network boundary is injectable. */
export interface DataCiteServiceOptions {
  /** Requests per 5-minute window for the default pacer. Default 800 with a contact email, 400 without. */
  budget?: number;
  /** Response cache, shared with the registration-agency service in production. */
  cache?: ResponseCache;
  contactEmail?: string;
  fetch: typeof globalThis.fetch;
  /** Normalized over-time cache (15 min), separate from the raw HTTP response cache. */
  overTimeCache?: BoundedCache<OverTime>;
  pacer?: Pacer;
  /** Style-verdict cache (24 h), separate from the response cache. */
  styleVerdicts?: BoundedCache<StyleVerdict>;
  /** Server version for the User-Agent. Default: the framework-resolved package version. */
  version?: string;
}

/** What the style check concluded about one CSL style id. */
export type StyleVerdict = 'supported' | 'unsupported' | 'apa_variant_unconfirmed';

/** Outcome of a best-effort `/dois/{doi}` over-time lookup. */
export type OverTimeResult =
  { ok: true; overTime: OverTime } | { ok: false; reason: 'saturated' | 'unavailable' };

const STYLE_VERDICT_TTL_MS = 24 * 60 * 60_000;
const OVER_TIME_TTL_MS = 15 * MINUTE;
const OVER_TIME_MAX_BYTES = 2 * 1024 * 1024;
const OVER_TIME_MAX_ENTRIES = 500;
const OVER_TIME_TIMEOUT_MS = 15_000;
const OVER_TIME_MAX_CONCURRENT = 2;

/** Creates the 24-hour CSL style-verdict cache. */
export function createStyleVerdictCache(options?: {
  now?: () => number;
}): BoundedCache<StyleVerdict> {
  return new BoundedCache<StyleVerdict>({
    name: 'datacite-style-verdicts',
    maxBytes: 256 * 1024,
    maxEntries: 500,
    ttlMs: STYLE_VERDICT_TTL_MS,
    ...(options?.now && { now: options.now }),
  });
}

/** Creates the 15-minute normalized over-time cache (`OverTime`, never raw `/dois/{doi}` bodies). */
export function createOverTimeCache(options?: {
  maxBytes?: number;
  maxEntries?: number;
  now?: () => number;
}): BoundedCache<OverTime> {
  return new BoundedCache<OverTime>({
    name: 'datacite-over-time',
    maxBytes: options?.maxBytes ?? OVER_TIME_MAX_BYTES,
    maxEntries: options?.maxEntries ?? OVER_TIME_MAX_ENTRIES,
    sizeOf: (value) => JSON.stringify(value).length * 2,
    ttlMs: OVER_TIME_TTL_MS,
    ...(options?.now && { now: options.now }),
  });
}

function buildUrl(path: string, params: Array<[string, string | number | undefined]>): string {
  const search = new URLSearchParams();
  for (const [key, value] of params) {
    if (value !== undefined && value !== '') search.append(key, String(value));
  }
  const query = search.toString();
  return `${BASE_URL}${path}${query ? `?${query}` : ''}`;
}

const joined = (values?: readonly string[]): string | undefined =>
  values?.length ? values.join(',') : undefined;

/**
 * The longest request URL DataCite serves, measured on `/dois` and `/repositories`:
 * an 8,201-byte URL was answered, and one of 8,202 bytes refused with HTTP 414.
 * Every URL {@link buildUrl} composes is percent-encoded ASCII, so its length is
 * its byte count.
 */
export const MAX_URL_CHARS = 8201;

/**
 * The cursor token {@link worksSearchFits} leaves room for. DataCite builds it
 * from a walk position and a DOI; the tokens seen run under 100 characters.
 */
const CURSOR_TOKEN_ALLOWANCE = 512;

/** The longest upstream sort value. */
const LONGEST_SORT = Object.values(SORT_ORDERS).reduce((longest, sort) =>
  sort.length > longest.length ? sort : longest,
);

/** The `/dois` URL of one search page. */
function worksSearchUrl(request: Omit<WorkSearchRequest, 'callerQuery'>, legacy = false): string {
  const { filters } = request;
  return buildUrl('/dois', [
    ['query', request.query],
    ['resource-type-id', joined(filters.resourceTypeIds)],
    ['client-id', joined(filters.clientIds)],
    ['certificate', joined(filters.certificates)],
    ['affiliation-country', filters.affiliationCountry],
    ['funded-by', filters.fundedBy],
    [
      'include-funder-child-organizations',
      filters.includeFunderChildOrganizations ? 'true' : undefined,
    ],
    ['license', joined(filters.licenses)],
    ['has-citations', filters.minCitations],
    ['sort', request.sort],
    ['page[size]', request.size],
    'cursor' in request.page
      ? ['page[cursor]', request.page.cursor]
      : ['page[number]', request.page.number],
    ['disable-facets', request.facets ? 'false' : undefined],
    [
      'fields[dois]',
      `${SEARCH_FIELDS}${legacy ? '' : ',dates'}${request.withGeoLocations ? ',geoLocations' : ''}${request.include?.includes('fundingReferences') ? ',fundingReferences' : ''}`,
    ],
    ['include', 'client'],
    ['affiliation', legacy || request.include?.includes('creatorIdentifiers') ? 'true' : undefined],
    ['publisher', 'true'],
  ]);
}

/**
 * Whether every page of a `/dois` search for `query` and `filters` fits
 * {@link MAX_URL_CHARS}: the URL is measured at the longest sort, a four-digit
 * page size (DataCite serves at most 1,000 rows), facets on, and a cursor token of
 * {@link CURSOR_TOKEN_ALLOWANCE} characters, with `geoLocations` in `fields[dois]`
 * when `withGeoLocations` says the request carries it. Requested attribution
 * also counts toward the URL. Legacy sizing reconstructs the
 * fieldset and affiliation flag that previous releases used for place selection.
 */
export const worksSearchFits = (
  query: string,
  filters: WorkSearchFilters,
  withGeoLocations = false,
  legacy = false,
  include?: readonly SearchInclude[],
): boolean =>
  worksSearchUrl(
    {
      query,
      filters,
      sort: LONGEST_SORT,
      size: 1000,
      facets: true,
      page: { cursor: 'x'.repeat(CURSOR_TOKEN_ALLOWANCE) },
      withGeoLocations,
      ...(include && { include }),
    },
    legacy,
  ).length <= MAX_URL_CHARS;

/** A `/dois` page of the records matching a composed query, newest first. */
const queryUrl = (query: string, fields: string, size: number): string =>
  buildUrl('/dois', [
    ['query', query],
    ['sort', '-created'],
    ['page[size]', size],
    ['fields[dois]', fields],
    ['affiliation', 'true'],
    ['publisher', 'true'],
  ]);

/** The byte length of the URL {@link DataCiteService.queryRecords} sends for these arguments. */
export const queryUrlLength = (query: string, fields: string, size: number): number =>
  queryUrl(query, fields, size).length;

/** The byte length of the `/dois` URL {@link DataCiteService.searchWorks} sends for `request`. */
export const worksSearchUrlLength = (request: Omit<WorkSearchRequest, 'callerQuery'>): number =>
  worksSearchUrl(request).length;

/** The `/repositories` URL of one search or id-lookup page. */
function repositoriesSearchUrl(request: Omit<RepositorySearchRequest, 'callerQuery'>): string {
  return buildUrl('/repositories', [
    ['ids', joined(request.ids)],
    ['query', request.query],
    ['repository-type', joined(request.repositoryTypes)],
    ['certificate', joined(request.certificates)],
    ['software', request.software],
    ['client-type', request.clientType],
    ['provider-id', request.providerId],
    ['page[size]', request.size],
    ['page[number]', request.page],
    ['include', 'provider'],
  ]);
}

/** The byte length of the URL {@link DataCiteService.searchRepositories} sends for `request`. */
export const repositoriesSearchUrlLength = (
  request: Omit<RepositorySearchRequest, 'callerQuery'>,
): number => repositoriesSearchUrl(request).length;

/** One input's share of a request URL: the bytes the URL would lose without it. */
export interface UrlShare {
  bytes: number;
  input: string;
}

/** A `request_too_long` failure: its message, and the measures a caller can branch on. */
export interface RequestTooLong {
  data: { inputs: UrlShare[]; maxUrlBytes: number; urlBytes: number };
  message: string;
}

const grouped = (value: number): string => value.toLocaleString('en-US');

/** "an" before a numeral read aloud from a vowel (eight…, eleven, eighteen, and their thousands), else "a". */
const article = (numeral: string): string => (/^(?:8|1[18](?:,|$))/.test(numeral) ? 'an' : 'a');

/** What precedes the inputs' shares: a search's inputs can be shortened; a trace's DOI cannot. */
const SHARES_LEAD = { search: 'Shorten', trace: 'It carries' } as const;

/**
 * The failure for a `subject` call whose request URL of `urlBytes` passes
 * {@link MAX_URL_CHARS}: its length against the limit, then the inputs by their
 * shares, largest first (equal shares keep the order given).
 */
export function requestTooLong(
  subject: keyof typeof SHARES_LEAD,
  urlBytes: number,
  shares: readonly UrlShare[],
): RequestTooLong {
  const inputs = shares.toSorted((a, b) => b.bytes - a.bytes);
  const size = grouped(urlBytes);
  const named = inputs.map((share) => `\`${share.input}\` (${grouped(share.bytes)} bytes)`);
  return {
    message: `This ${subject} would send DataCite ${article(size)} ${size}-byte request URL; DataCite refuses URLs over ${grouped(MAX_URL_CHARS)} bytes. ${inputs.some(({ input }) => input === 'include_facets' || input === 'include') ? 'Shorten or drop' : SHARES_LEAD[subject]} ${named.join(', ')}.`,
    data: { urlBytes, maxUrlBytes: MAX_URL_CHARS, inputs },
  };
}

/**
 * Whether an upstream 400 rejects the query string itself: a `parse_exception`,
 * a `token_mgr_error` lexical error (an unterminated quote or regex), a
 * `failed to parse` value, or a `too_complex_to_determinize_exception` (a
 * wildcard term the upstream refuses to compile). Reads the body the HTTP
 * boundary kept server-side.
 */
function isQueryParseError(error: unknown): error is McpError {
  if (!(error instanceof McpError) || error.data?.status !== 400) return false;
  const body = upstreamErrorBody(error) ?? '';
  return (
    body.includes('parse_exception') ||
    body.includes('token_mgr_error') ||
    body.includes('failed to parse') ||
    body.includes('too_complex_to_determinize_exception')
  );
}

/** Whether a classified `invalid_query` came from syntax/lexical parsing rather than wildcard complexity. */
function isRetriableParseError(error: unknown): boolean {
  if (
    !(error instanceof McpError) ||
    error.code !== JsonRpcErrorCode.ValidationError ||
    error.data?.reason !== 'invalid_query'
  ) {
    return false;
  }
  const body = upstreamErrorBody(error.cause) ?? '';
  return !body.includes('too_complex_to_determinize_exception');
}

/** Whether `value` is a non-null, non-array object. */
const isObject = (value: unknown): value is object =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/** Whether an upstream error is an HTTP 5xx, classified `ServiceUnavailable`. */
function isUpstream5xx(error: unknown): error is McpError {
  return (
    error instanceof McpError &&
    error.code === JsonRpcErrorCode.ServiceUnavailable &&
    Number(error.data?.status) >= 500
  );
}

/** DataCite REST client. */
export class DataCiteService {
  readonly overTimeCache: BoundedCache<OverTime>;
  readonly styleVerdicts: BoundedCache<StyleVerdict>;
  private readonly client: UpstreamClient;
  private overTimeInFlight = 0;
  private readonly pacer: Pacer;

  constructor(options: DataCiteServiceOptions) {
    const budget = options.budget ?? (options.contactEmail ? 800 : 400);
    this.pacer =
      options.pacer ??
      createPacer({
        name: 'datacite',
        limits: [{ requests: budget, perMs: 5 * MINUTE }],
        minStartGapMs: 100,
        maxConcurrent: 6,
        cooldown: COOLDOWN,
      });
    this.overTimeCache = options.overTimeCache ?? createOverTimeCache();
    this.styleVerdicts = options.styleVerdicts ?? createStyleVerdictCache();
    this.client = new UpstreamClient({
      service: 'DataCite',
      fetch: options.fetch,
      cache: options.cache ?? createResponseCache(),
      pacer: this.pacer,
      cooldown: COOLDOWN,
      userAgent: userAgent(options.version ?? config.mcpServerVersion, options.contactEmail),
    });
  }

  /** Releases the pacer's timer and rejects queued waiters. */
  dispose(): void {
    this.pacer.dispose();
  }

  /** One page of a `/dois` search, with the included client objects. */
  searchWorks(request: WorkSearchRequest, ctx: Context, timeoutHint?: string): Promise<RawDoiList> {
    return this.search<RawDoiList>(
      worksSearchUrl(request),
      'DataCite work search',
      5 * MINUTE,
      request.callerQuery,
      ctx,
      timeoutHint,
    );
  }

  /**
   * The full public record for one DOI and its repository, or `undefined` when
   * DataCite holds none. Cached up to {@link LARGE_RESPONSE_CACHE_BYTES}, past
   * the default ceiling, so paging a long record's lists reads it once.
   */
  async getWork(
    doi: string,
    ctx: Context,
  ): Promise<{ client?: RawClientResource; record: RawDoiResource } | undefined> {
    const url = buildUrl('/dois', [
      ['query', doiQuery(doi)],
      ['sort', '-created'],
      ['include', 'client'],
      ['affiliation', 'true'],
      ['publisher', 'true'],
      ['page[size]', 1],
    ]);
    const list = await this.getJson<RawDoiList>(url, 'DataCite work lookup', 15 * MINUTE, ctx, {
      maxCachedBytes: LARGE_RESPONSE_CACHE_BYTES,
    });
    const record = list.data.find((item) => item.attributes.doi?.toLowerCase() === doi);
    if (!record) return;
    const clientId = record.relationships?.client?.data?.id;
    const client = list.included?.find((item) => item.id === clientId);
    return { record, ...(client && { client }) };
  }

  /**
   * Best-effort per-year citations and per-month views/downloads from
   * `GET /dois/{doi}`. Caps concurrent optional fetches at
   * {@link OVER_TIME_MAX_CONCURRENT} so at least four of DataCite's six pacer
   * slots remain open for required calls, passes `maxCachedBytes: 0` so multi-MB
   * raw `/dois/{doi}` bodies never enter the shared HTTP cache, and caches only
   * the normalized {@link OverTime} payload in {@link overTimeCache}. Rethrows
   * caller cancellation and `rate_limited`; degrades every other failure
   * cleanly without caching.
   */
  async getOverTime(doi: string, ctx: Context): Promise<OverTimeResult> {
    ctx.signal.throwIfAborted();
    const key = doi.toLowerCase();
    const cached = this.overTimeCache.get(key);
    if (cached) return { ok: true, overTime: structuredClone(cached) };
    if (this.overTimeInFlight >= OVER_TIME_MAX_CONCURRENT) {
      ctx.log.debug('DataCite over-time lookup skipped: concurrency cap reached', {
        doi: key,
        inFlight: this.overTimeInFlight,
      });
      return { ok: false, reason: 'saturated' };
    }

    const url = buildUrl(`/dois/${encodeURIComponent(key)}`, []);
    const timer = new AbortController();
    const handle = setTimeout(() => timer.abort(), OVER_TIME_TIMEOUT_MS);
    this.overTimeInFlight += 1;
    try {
      const document = await this.getJson<RawDoiDocument>(
        url,
        'DataCite over-time lookup',
        OVER_TIME_TTL_MS,
        ctx,
        {
          attempts: 1,
          attemptTimeoutMs: OVER_TIME_TIMEOUT_MS,
          maxCachedBytes: 0,
          signal: timer.signal,
        },
      );
      const attributes =
        isObject(document) && isObject(document.data) ? document.data.attributes : undefined;
      if (!isObject(attributes)) {
        ctx.log.warning('DataCite over-time lookup returned unexpected payload shape', {
          doi: key,
        });
        return { ok: false, reason: 'unavailable' };
      }
      const overTime = mapOverTime(attributes);
      this.overTimeCache.set(key, overTime);
      return { ok: true, overTime: structuredClone(overTime) };
    } catch (error) {
      if (ctx.signal.aborted) throw error;
      if (error instanceof McpError && error.code === JsonRpcErrorCode.RateLimited) throw error;
      if (
        !timer.signal.aborted &&
        error instanceof McpError &&
        error.code === JsonRpcErrorCode.RequestCancelled
      ) {
        throw error;
      }
      ctx.log.warning('DataCite over-time lookup failed; returning work record without overTime', {
        doi: key,
        ...(error instanceof McpError && {
          code: error.code,
          ...(error.data?.status !== undefined && { status: error.data.status }),
        }),
      });
      return { ok: false, reason: 'unavailable' };
    } finally {
      clearTimeout(handle);
      this.overTimeInFlight -= 1;
    }
  }

  /** One DOI's record with the given `fields[dois]`, or `undefined` when DataCite holds none. */
  async getRecord(doi: string, fields: string, ctx: Context): Promise<RawDoiResource | undefined> {
    const url = buildUrl('/dois', [
      ['query', doiQuery(doi)],
      ['sort', '-created'],
      ['fields[dois]', fields],
      ['affiliation', 'true'],
      ['publisher', 'true'],
      ['page[size]', 1],
    ]);
    const list = await this.getJson<RawDoiList>(url, 'DataCite record lookup', 15 * MINUTE, ctx);
    return list.data.find((item) => item.attributes.doi?.toLowerCase() === doi);
  }

  /** Records matching a composed query, newest first — the reverse-relation lookup. */
  queryRecords(
    query: string,
    fields: string,
    size: number,
    ctx: Context,
    options?: Pick<UpstreamRequest, 'attempts' | 'signal'>,
  ): Promise<RawDoiList> {
    return this.getJson<RawDoiList>(
      queryUrl(query, fields, size),
      'DataCite reverse-relation lookup',
      15 * MINUTE,
      ctx,
      options,
    );
  }

  /**
   * Records for a set of DOIs, in `ids=` batches of {@link HYDRATE_BATCH}, at most
   * {@link HYDRATE_CONCURRENCY} in flight. `ids=` silently drops DOIs it does not
   * hold, so the result is keyed rather than positional. A DOI containing a comma
   * would split the `ids` list, so those go through one `doi:("…")` query instead.
   *
   * Without `deadline`, every request is retried and any failure throws. With it
   * (epoch ms), each request gets one attempt: past the deadline no further batch
   * is sent (and an already-elapsed deadline returns all DOIs unanswered with no
   * requests) and those in flight are cancelled, and the DOIs of a batch that did
   * not answer — cancelled by the deadline, timed out, or failed as an outage —
   * come back in `unanswered`. A spent request budget, a cancelled call, an
   * external `signal` abort, and any other failure still throw.
   */
  async hydrate(
    dois: readonly string[],
    fields: string,
    ctx: Context,
    deadline?: number,
    signal?: AbortSignal,
  ): Promise<Hydration> {
    if (dois.length === 0) return { records: new Map(), unanswered: new Set() };
    ctx.signal.throwIfAborted();
    signal?.throwIfAborted();
    if (deadline !== undefined && deadline <= Date.now()) {
      return { records: new Map(), unanswered: new Set(dois) };
    }
    const plain = dois.filter((doi) => !doi.includes(','));
    const withComma = dois.filter((doi) => doi.includes(','));
    const jobs: Array<{ dois: string[]; url: string }> = [];
    for (let i = 0; i < plain.length; i += HYDRATE_BATCH) {
      const batch = plain.slice(i, i + HYDRATE_BATCH);
      const url = buildUrl('/dois', [
        ['ids', batch.join(',')],
        ['sort', '-created'],
        ['fields[dois]', fields],
        ['affiliation', 'true'],
        ['publisher', 'true'],
        ['page[size]', HYDRATE_BATCH],
      ]);
      jobs.push({ dois: batch, url });
    }
    if (withComma.length > 0) {
      const url = queryUrl(anyPhrase('doi', withComma), fields, withComma.length);
      jobs.push({ dois: withComma, url });
    }

    /** Answers by job index, merged in job order so the result does not depend on timing. */
    const lists: RawDoiList[] = [];
    const unanswered = new Set<string>();
    /** Stops the workers and cancels what they have in flight: at the deadline, or on a failure. */
    const stop = new AbortController();
    const timer =
      deadline === undefined ? undefined : setTimeout(() => stop.abort(), deadline - Date.now());
    const requestSignal =
      deadline === undefined
        ? signal
        : signal
          ? AbortSignal.any([stop.signal, signal])
          : stop.signal;
    const options = {
      ...(deadline !== undefined && { attempts: 1 }),
      ...(requestSignal !== undefined && { signal: requestSignal }),
    };
    let next = 0;
    const worker = async () => {
      while (!stop.signal.aborted && !signal?.aborted) {
        const index = next++;
        const job = jobs[index];
        if (!job) return;
        try {
          lists[index] = await this.getJson<RawDoiList>(
            job.url,
            'DataCite batch lookup',
            15 * MINUTE,
            ctx,
            options,
          );
        } catch (error) {
          const skipped =
            deadline !== undefined &&
            !ctx.signal.aborted &&
            !signal?.aborted &&
            (stop.signal.aborted ||
              (isUnanswered(error) && error.code !== JsonRpcErrorCode.RateLimited));
          if (!skipped) {
            stop.abort();
            throw error;
          }
          for (const doi of job.dois) unanswered.add(doi);
        }
      }
    };
    try {
      await Promise.all(Array.from({ length: Math.min(HYDRATE_CONCURRENCY, jobs.length) }, worker));
    } finally {
      clearTimeout(timer);
    }
    for (const job of jobs.slice(next)) for (const doi of job.dois) unanswered.add(doi);
    const requested = new Set(dois);
    const records = new Map<string, RawDoiResource>();
    for (const item of lists.flatMap((list) => list.data)) {
      const doi = recordDoi(item);
      if (requested.has(doi)) records.set(doi, item);
    }
    return { records, unanswered };
  }

  /** One page (≤ 100) of Event Data events. */
  getEvents(request: EventRequest, ctx: Context): Promise<RawEventList> {
    const url = buildUrl('/events', [
      ['doi', request.doi],
      ['subj-id', request.subjId],
      ['relation-type-id', request.relationTypeIds.join(',')],
      ['page[size]', 100],
      ['page[number]', request.page],
    ]);
    return this.getJson<RawEventList>(url, 'DataCite Event Data lookup', 15 * MINUTE, ctx);
  }

  /** One page of repository accounts, by search or by id batch. */
  searchRepositories(
    request: RepositorySearchRequest,
    ctx: Context,
    timeoutHint?: string,
  ): Promise<RawRepositoryList> {
    return this.search<RawRepositoryList>(
      repositoriesSearchUrl(request),
      'DataCite repository search',
      60 * MINUTE,
      request.callerQuery,
      ctx,
      timeoutHint,
    );
  }

  /**
   * One page of repository accounts, retrying once literally with `fallbackQuery`
   * when the primary search yields `total === 0` or a syntax/lexical
   * `invalid_query` (never `too_complex_to_determinize_exception`). Caller
   * cancellation and `rate_limited` always rethrow. A transient fallback failure
   * after a 0-hit primary returns the primary answer with `fallbackFailed: true`;
   * after a primary parse error, transient upstream failures (`Timeout` mapped
   * to `search_timeout`, `ServiceUnavailable`) propagate instead of masking as
   * `invalid_query`.
   */
  async searchRepositoriesWithFallback(
    request: RepositorySearchRequest,
    fallbackQuery: string | undefined,
    ctx: Context,
    timeoutHint?: string,
  ): Promise<{
    fallbackFailed?: boolean;
    fallbackReason?: 'parse_error' | 'zero_hits';
    list: RawRepositoryList;
  }> {
    let primaryList: RawRepositoryList | undefined;
    let primaryError: unknown;
    try {
      primaryList = await this.searchRepositories(request, ctx, timeoutHint);
      if (!fallbackQuery || (primaryList.meta.total ?? 0) > 0) {
        return { list: primaryList };
      }
    } catch (error) {
      if (!fallbackQuery || !isRetriableParseError(error)) throw error;
      primaryError = error;
    }

    try {
      const fallbackList = await this.getJson<RawRepositoryList>(
        repositoriesSearchUrl({ ...request, query: fallbackQuery }),
        'DataCite repository search',
        60 * MINUTE,
        ctx,
        { attempts: 1, attemptTimeoutMs: CALL_DEADLINE_MS },
      );
      if ((fallbackList.meta.total ?? 0) > 0) {
        return {
          list: fallbackList,
          fallbackReason: primaryError !== undefined ? 'parse_error' : 'zero_hits',
        };
      }
    } catch (fallbackError) {
      if (
        ctx.signal.aborted ||
        (fallbackError instanceof Error && fallbackError.name === 'AbortError') ||
        (fallbackError instanceof McpError &&
          (fallbackError.code === JsonRpcErrorCode.RequestCancelled ||
            fallbackError.code === JsonRpcErrorCode.RateLimited))
      ) {
        throw fallbackError;
      }
      ctx.log.warning('Repository literal fallback failed', {
        code: fallbackError instanceof McpError ? fallbackError.code : undefined,
      });
      if (primaryList !== undefined) return { list: primaryList, fallbackFailed: true };
      const mappedTimeout = this.toSearchTimeout(fallbackError, ctx, timeoutHint);
      if (mappedTimeout) throw mappedTimeout;
      if (
        fallbackError instanceof McpError &&
        fallbackError.code === JsonRpcErrorCode.ServiceUnavailable
      ) {
        throw fallbackError;
      }
    }

    if (primaryList !== undefined) return { list: primaryList };
    throw primaryError;
  }

  /**
   * Content negotiation for one DOI: `/dois/<mime>/<doi>`. The MIME stays
   * unencoded in the path (an encoded slash 404s); the DOI is encoded whole.
   * A 400 is a result: every parameter is validated before it is sent, so
   * DataCite answers 400 only when its renderer fails on the record. A 5xx still
   * failing after retries carries `render_failed`, because DataCite answers both
   * a renderer fault on one record and a brief outage with 5xx. Its data names
   * the status only; the upstream body never reaches the caller. A rendering is
   * cached up to {@link LARGE_RESPONSE_CACHE_BYTES}, past the default ceiling.
   */
  async negotiate(
    doi: string,
    mediaType: string,
    params: { locale?: string; style?: string },
    ctx: Context,
  ): Promise<NegotiationResult> {
    const url = buildUrl(`/dois/${mediaType}/${encodeURIComponent(doi)}`, [
      ['style', params.style],
      ['locale', params.locale],
    ]);
    try {
      return await this.client.get(
        {
          url,
          operation: 'DataCite content negotiation',
          acceptStatuses: [200, 204, 400, 404],
          maxCachedBytes: LARGE_RESPONSE_CACHE_BYTES,
          ttlMs: (status) => (status === 200 ? 60 * MINUTE : 5 * MINUTE),
        },
        ctx,
        (response) => ({
          status: response.status as NegotiationResult['status'],
          body: response.body,
          downloadUrl: url,
        }),
      );
    } catch (error) {
      if (!isUpstream5xx(error)) throw error;
      const { status, statusText, retryAfter } = error.data ?? {};
      throw serviceUnavailable(
        error.message,
        {
          status,
          ...(statusText !== undefined && { statusText }),
          ...(retryAfter !== undefined && { retryAfter }),
          reason: 'render_failed',
          retryable: true,
        },
        { cause: error },
      );
    }
  }

  /** A GET answered 200 with a JSON body. */
  private getJson<T>(
    url: string,
    operation: string,
    ttlMs: number,
    ctx: Context,
    options: Pick<
      UpstreamRequest,
      'attempts' | 'attemptTimeoutMs' | 'maxCachedBytes' | 'signal'
    > = {},
  ): Promise<T> {
    return this.client.get(
      { url, operation, acceptStatuses: [200], ttlMs: () => ttlMs, ...options },
      ctx,
      (response) => {
        try {
          return JSON.parse(response.body) as T;
        } catch (error) {
          throw internalError(`${operation} returned unparseable JSON.`, undefined, {
            cause: error,
          });
        }
      },
    );
  }

  /** Converts a non-cancelled search `Timeout` into a typed `search_timeout` error with `timeoutHint`. */
  private toSearchTimeout(
    error: unknown,
    ctx: Context,
    timeoutHint?: string,
  ): McpError | undefined {
    if (
      ctx.signal.aborted ||
      !(error instanceof McpError) ||
      error.code !== JsonRpcErrorCode.Timeout
    ) {
      return undefined;
    }
    const status = typeof error.data?.status === 'number' ? error.data.status : undefined;
    return timeout(
      status !== undefined
        ? `DataCite timed out answering the search (HTTP ${status}).`
        : `DataCite did not answer the search before the ${CALL_DEADLINE_MS / 1000} s deadline.`,
      {
        reason: 'search_timeout',
        retryable: true,
        ...(timeoutHint && { recovery: { hint: timeoutHint } }),
      },
      { cause: error },
    );
  }

  /**
   * A search GET bounded by {@link CALL_DEADLINE_MS} per attempt so slow
   * searches DataCite answers in 20–45 s are not cut off and restarted. Maps a
   * non-cancelled `Timeout` to `search_timeout` and classifies a 400 parse
   * error against whether the caller wrote query syntax.
   */
  private async search<T>(
    url: string,
    operation: string,
    ttlMs: number,
    callerQuery: boolean,
    ctx: Context,
    timeoutHint?: string,
  ): Promise<T> {
    try {
      return await this.getJson<T>(url, operation, ttlMs, ctx, {
        attemptTimeoutMs: CALL_DEADLINE_MS,
      });
    } catch (error) {
      const mappedTimeout = this.toSearchTimeout(error, ctx, timeoutHint);
      if (mappedTimeout) throw mappedTimeout;
      if (!isQueryParseError(error)) throw error;
      if (!callerQuery) {
        throw internalError(
          'DataCite could not parse a query clause this server composed; this is a server bug, not an input error.',
          undefined,
          { cause: error },
        );
      }
      const body = upstreamErrorBody(error) ?? '';
      if (body.includes('too_complex_to_determinize_exception')) {
        throw validationError(
          'DataCite declined a wildcard term in the query as too complex to run: shorten or simplify it.',
          { reason: 'invalid_query' },
          { cause: error },
        );
      }
      const position = /line (\d+), column (\d+)/.exec(body);
      throw validationError(
        `DataCite could not parse the query syntax${position ? ` (line ${position[1]}, column ${position[2]})` : ''}: check for unbalanced parentheses or quotes, a dangling operator, or an unescaped reserved character.`,
        { reason: 'invalid_query' },
        { cause: error },
      );
    }
  }
}

/** Production wiring for every network boundary; each field is overridable. */
export interface DataCiteServicesInit {
  budget?: number;
  cache?: ResponseCache;
  contactEmail?: string;
  fetch?: typeof globalThis.fetch;
  overTimeCache?: BoundedCache<OverTime>;
  pacer?: Pacer;
  raPacer?: Pacer;
  rorPacer?: Pacer;
  version?: string;
}

let _service: DataCiteService | undefined;

/**
 * Creates the DataCite, registration-agency and ROR services over one shared
 * response cache. Defaults read the server config; tests pass a fake `fetch`.
 */
export function initDataCiteServices(options: DataCiteServicesInit = {}): void {
  shutdownDataCiteServices();
  const serverConfig = getServerConfig();
  const contactEmail = options.contactEmail ?? serverConfig.contactEmail;
  const budget = options.budget ?? serverConfig.maxRequestsPer5Min;
  const shared = {
    cache: options.cache ?? createResponseCache(),
    fetch: options.fetch ?? globalThis.fetch,
    version: options.version ?? config.mcpServerVersion,
    ...(contactEmail && { contactEmail }),
  };
  _service = new DataCiteService({
    ...shared,
    ...(budget !== undefined && { budget }),
    ...(options.overTimeCache && { overTimeCache: options.overTimeCache }),
    ...(options.pacer && { pacer: options.pacer }),
  });
  initRegistrationAgencyService({ ...shared, ...(options.raPacer && { pacer: options.raPacer }) });
  initRorService({ ...shared, ...(options.rorPacer && { pacer: options.rorPacer }) });
}

/** The initialized DataCite service. */
export function getDataCiteService(): DataCiteService {
  if (!_service) {
    throw new Error('DataCiteService not initialized — call initDataCiteServices() in setup()');
  }
  return _service;
}

/** Disposes all upstream services' pacers. Wired through `createApp({ teardown })`. */
export function shutdownDataCiteServices(): void {
  _service?.dispose();
  _service = undefined;
  shutdownRegistrationAgencyService();
  shutdownRorService();
}
