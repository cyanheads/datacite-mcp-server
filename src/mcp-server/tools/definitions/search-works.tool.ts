/**
 * @fileoverview `datacite_search_works` — search DataCite DOI metadata by text or
 * query syntax plus structured filters, in ranked pages (first 10,000 matches)
 * or a registration-ordered cursor walk over the whole result set, with
 * optional facet counts.
 * @module mcp-server/tools/definitions/search-works
 */

import { tool, z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import type { Bbox } from '@/services/datacite/bbox.js';
import {
  decodeCursor,
  encodeCursor,
  upstreamCursorToken,
  type WorkCursor,
} from '@/services/datacite/cursor.js';
import {
  getDataCiteService,
  MAX_URL_CHARS,
  requestTooLong,
  type UrlShare,
  type WorkSearchFilters,
  type WorkSearchRequest,
  worksSearchFits,
  worksSearchUrlLength,
} from '@/services/datacite/datacite-service.js';
import { mapWorkRow } from '@/services/datacite/mappers.js';
import {
  looksLikeFunderId,
  looksLikeOrcid,
  looksLikeRor,
  normalizeCountry,
  normalizeDoi,
  normalizeFunderId,
  normalizeLanguage,
  normalizeOrcid,
  normalizeRor,
} from '@/services/datacite/normalize.js';
import {
  affiliationNameClause,
  affiliationRorClause,
  anyPhrase,
  bboxClause,
  composeQuery,
  escapeQueryText,
  exactPlaceClause,
  funderIdClause,
  nameProximityClause,
  orcidClause,
  PLACE_SUBSTRING_MAX_CHARS,
  phrase,
  placeClause,
  providerIdsClause,
  punctuationClause,
  singleLine,
  stableHash,
  yearRangeClause,
} from '@/services/datacite/query-builder.js';
import type { RawClientResource, RawFacet } from '@/services/datacite/types.js';
import { SEARCH_INCLUDES } from '@/services/datacite/types.js';
import { CALL_DEADLINE_MS } from '@/services/http/upstream-client.js';
import {
  FIELD_OF_SCIENCE_IDS,
  fieldOfScienceLabels,
  resolveFieldOfScience,
} from '@/services/reference/fields-of-science.js';
import { buildResolver } from '@/services/reference/lookup.js';
import { unknownFieldPrefix } from '@/services/reference/query-syntax.js';
import {
  CERTIFICATE_IDS,
  LICENSES,
  RESOURCE_TYPE_IDS,
  resolveCertificate,
  resolveResourceType,
  SORT_ORDER_IDS,
  SORT_ORDERS,
  type SortOrder,
} from '@/services/reference/vocabularies.js';
import { getRorService } from '@/services/ror/ror-service.js';
import { CreatorIdentifierSchema, FundingReferenceSchema, fundingLine } from './_attribution.js';
import { applyCount, countInput, SEARCH_PAGE_CAP } from './_counts.js';
import {
  blankAsUnset,
  enumish,
  MAX_CHARS,
  optionalArray,
  optionalString,
  providerIdString,
  repositoryIdString,
} from './_schemas.js';
import { blockquote, flattenInline, num, numOrNA, orNA, tableCell, urlLink } from './_text.js';
import { withdrawalLine, withdrawalSchema } from './_withdrawal.js';

/** Disjunction formatter for multi-action recovery hints and missing-field lists. */
const OR_LIST = new Intl.ListFormat('en', { type: 'disjunction' });

/** Page numbers reach only this many matches upstream. */
const PAGE_CEILING = 10_000;
const resolveInclude = buildResolver(SEARCH_INCLUDES.map((id) => ({ id })));

/** Error options for a message or hint that quotes the cursor "*" for the caller to send back verbatim. */
const START_CURSOR = { literals: ['*'] };

/** The notice for a place matched exactly, whichever limit sent it there. */
const PLACE_EXACT_NOTICE = `place matched whole deposited place names exactly and case-sensitively, since one of the case forms it is tried in is over ${PLACE_SUBSTRING_MAX_CHARS} characters or matching inside place names would make the request longer than DataCite accepts; pass a shorter part of it to match inside place names.`;

/**
 * A single ASCII alphanumeric token of at least 5 characters carrying both a
 * letter and a digit — the shape of a bare IGSN such as `IEUHM0001` or
 * `AU6801740`, excluding plain words, years, short formulas (`CO2`), DOIs, and
 * multi-word queries. Uses three simple non-backtracking patterns (linear time).
 */
function bareIgsnToken(text: string): string | undefined {
  const trimmed = text.trim();
  if (!/^[A-Za-z0-9]{5,}$/.test(trimmed)) return undefined;
  if (!/[A-Za-z]/.test(trimmed) || !/\d/.test(trimmed)) return undefined;
  return trimmed.toLowerCase();
}

/**
 * The URI path of a Creative Commons SPDX id: CC0 1.0, and the six CC BY licenses
 * at 2.0 through 4.0. A `rightsUri` wildcard on it matches the http and https,
 * deed and legalcode forms alike. Ported, 1.0, and non-CC ids have none.
 */
function creativeCommonsPath(id: string): string | undefined {
  if (id === 'cc0-1.0') return 'creativecommons.org/publicdomain/zero/1.0';
  const match = /^cc-(by(?:-nc)?(?:-sa|-nd)?)-(2\.0|2\.5|3\.0|4\.0)$/.exec(id);
  return match ? `creativecommons.org/licenses/${match[1]}/${match[2]}` : undefined;
}

/** Lowercases and strips spaces, hyphens, and underscores (preserving dots) for license-id suggestion lookup. */
const normalizeLicenseKey = (value: string): string => value.toLowerCase().replace(/[\s_-]+/g, '');

/**
 * Common license ids and labels from {@link LICENSES} indexed by
 * {@link normalizeLicenseKey} (`Map`-keyed for prototype safety). Strips an
 * optional `DataCite:` prefix or trailing parenthetical note so spellings such
 * as `"MIT License"`, `"Creative Commons Zero 1.0"`, and `"Public Domain Mark"`
 * resolve to their canonical deposited id.
 */
const CANONICAL_LICENSE_BY_KEY: ReadonlyMap<string, string> = (() => {
  const map = new Map<string, string>();
  for (const { value, label } of LICENSES) {
    map.set(normalizeLicenseKey(value), value);
    map.set(normalizeLicenseKey(label), value);
    const trimmed = label.replace(/^DataCite:\s*/i, '').replace(/\s*\([^)]*\)$/, '');
    if (trimmed !== label) map.set(normalizeLicenseKey(trimmed), value);
  }
  return map;
})();

/**
 * The zero-hit notice for the licenses filter, which reads deposited ids only: it
 * names a case-sensitive `rightsUri` query that reaches works depositing the
 * license as a URI, for each requested id (or its resolved canonical id) with a
 * Creative Commons path, and suggests the canonical deposited id when a
 * requested spelling matches an id or label in {@link LICENSES}.
 */
function licensesZeroHitNotice(licenses: readonly string[]): string {
  const seenClauses = new Set<string>();
  const clauses: string[] = [];
  const seenSuggestions = new Set(licenses);
  const suggestions: string[] = [];
  for (const id of licenses) {
    const canonical = CANONICAL_LICENSE_BY_KEY.get(normalizeLicenseKey(id));
    const path = creativeCommonsPath(canonical ?? id);
    if (path) {
      const clause = `rightsList.rightsUri:*${path}*`;
      if (!seenClauses.has(clause)) {
        seenClauses.add(clause);
        clauses.push(clause);
      }
    }
    if (canonical && !seenSuggestions.has(canonical)) {
      seenSuggestions.add(canonical);
      suggestions.push(`"${id}" is usually deposited as ${canonical}.`);
    }
  }
  const reach =
    clauses.length > 0
      ? `query ${clauses.join(' OR ')} reaches such works, matching the URI case-sensitively`
      : 'query on rightsList.rightsUri reaches such works, matching the URI case-sensitively, e.g. rightsList.rightsUri:*creativecommons.org/licenses/by/4.0* for CC BY 4.0';
  const suffix = suggestions.length > 0 ? ` ${suggestions.join(' ')}` : '';
  return `The licenses filter matches deposited license ids (rightsIdentifier) only, exactly as DataCite lowercases them, including internal spaces; check the licenses facet or datacite_list_reference topic licenses. A license deposited only as a URI has no id; ${reach}.${suffix}`;
}

const VERSION_SCOPE_IDS = ['all', 'series', 'releases'] as const;
const resolveVersionScope = buildResolver(VERSION_SCOPE_IDS.map((id) => ({ id })));

/** The records each version_scope drops, by the version relation they assert (relationType is case-sensitive upstream). */
const VERSION_SCOPE_CLAUSES = {
  all: undefined,
  series: 'NOT relatedIdentifiers.relationType:IsVersionOf',
  releases: 'NOT relatedIdentifiers.relationType:HasVersion',
} satisfies Record<(typeof VERSION_SCOPE_IDS)[number], string | undefined>;

const resolveSort = (value: string) =>
  SORT_ORDER_IDS.find(
    (id) =>
      id ===
      value
        .trim()
        .toLowerCase()
        .replace(/[\s-]+/g, '_'),
  );

const FacetSchema = z
  .array(
    z
      .object({
        id: z.string().describe('Facet value id — the form the matching filter takes.'),
        title: z.string().describe('Display title.'),
        count: z.number().describe('Matching works with this value.'),
      })
      .describe('One facet bucket.'),
  )
  .describe('Top values (10, resource types can list more), with counts.');

const AppliedFiltersSchema = z
  .object({
    resource_types: z.string().optional().describe('resource-type-id as sent.'),
    creator: z.string().optional().describe('Creator clause as sent.'),
    affiliation: z.string().optional().describe('Affiliation clause as sent.'),
    affiliation_country: z.string().optional().describe('affiliation-country as sent.'),
    funder: z.string().optional().describe('funded-by or funder clause as sent.'),
    subject: z.string().optional().describe('Subject clause as sent.'),
    fields_of_science: z.string().optional().describe('Field-of-science clause as sent.'),
    repository_ids: z.string().optional().describe('client-id as sent.'),
    provider_ids: z.string().optional().describe('Provider clause as sent.'),
    certificates: z.string().optional().describe('certificate as sent.'),
    licenses: z.string().optional().describe('license as sent.'),
    language: z.string().optional().describe('Language clause as sent.'),
    place: z.string().optional().describe('Place clause as sent.'),
    bbox: z.string().optional().describe('Bounding-box clause as sent.'),
    published: z.string().optional().describe('Publication-year clause as sent.'),
    version_scope: z.string().optional().describe('Version-relation clause as sent.'),
    min_citations: z.string().optional().describe('has-citations as sent.'),
  })
  .describe('Every applied filter as sent upstream; {} when none.');

type AppliedFilters = z.infer<typeof AppliedFiltersSchema>;

const facetList = (list: RawFacet[] | undefined) =>
  (list ?? []).map((f) => ({ id: f.id, title: f.title?.trim() || f.id, count: f.count }));

/** The input, by its appliedFilters key, that sets each `/dois` parameter filter. */
const FILTER_INPUTS = {
  affiliationCountry: 'affiliation_country',
  certificates: 'certificates',
  clientIds: 'repository_ids',
  fundedBy: 'funder',
  includeFunderChildOrganizations: 'funder',
  licenses: 'licenses',
  minCitations: 'min_citations',
  resourceTypeIds: 'resource_types',
} as const satisfies Record<keyof WorkSearchFilters, keyof AppliedFilters>;

/** The hint for a later page of a walk whose URL is over DataCite's limit, where page 1's was not. */
const RESTART_WALK_HINT =
  'Shorten or drop the inputs this error names, then start a new walk with cursor "*": a later page of a walk sends DataCite a longer cursor token than its first page, and a walk cannot continue under changed inputs.';

/**
 * Each input's share of a work search's request URL: the bytes the URL would lose
 * without it. An input `echoed` as one of the query's `clauses` loses that clause
 * (bbox also loses the `geoLocations` it adds to `fields[dois]`); a parameter
 * filter loses the parameters it sets.
 */
function workUrlShares(
  request: WorkSearchRequest,
  clauses: readonly string[],
  echoed: Readonly<Record<string, string | undefined>>,
): UrlShare[] {
  const urlBytes = worksSearchUrlLength(request);
  const shares: UrlShare[] = [];
  for (const [input, sent] of Object.entries(echoed)) {
    const at = sent === undefined ? -1 : clauses.indexOf(sent);
    if (at < 0) continue;
    const without = {
      ...request,
      query: composeQuery(clauses.toSpliced(at, 1)),
      ...(input === 'bbox' && { withGeoLocations: false }),
    };
    shares.push({ input, bytes: urlBytes - worksSearchUrlLength(without) });
  }
  const fields = Object.keys(request.filters) as Array<keyof WorkSearchFilters>;
  for (const [input, set] of Map.groupBy(fields, (field) => FILTER_INPUTS[field])) {
    const filters = { ...request.filters };
    for (const field of set) delete filters[field];
    shares.push({ input, bytes: urlBytes - worksSearchUrlLength({ ...request, filters }) });
  }
  if (request.facets) {
    shares.push({
      input: 'include_facets',
      bytes: urlBytes - worksSearchUrlLength({ ...request, facets: false }),
    });
  }
  if (request.include) {
    shares.push({
      input: 'include',
      bytes: urlBytes - worksSearchUrlLength({ ...request, include: [] }),
    });
  }
  return shares;
}

/** Recovery guidance for a timed-out work search, naming only inputs active on that call. */
function workSearchTimeoutHint(options: {
  hasBbox: boolean;
  hasInclude: boolean;
  hasOtherFilters: boolean;
  hasPlace: boolean;
  hasQuery: boolean;
  hasText: boolean;
  includeFacets: boolean;
  limit: number;
  publishedFrom?: number;
  publishedTo?: number;
}): string {
  const actions: string[] = [];
  if (options.includeFacets) actions.push('drop include_facets');
  if (options.hasText && options.hasQuery) actions.push('narrow text and query');
  else if (options.hasText) actions.push('narrow text');
  else if (options.hasQuery) actions.push('narrow query');
  if (options.hasPlace) actions.push('drop place');
  if (options.hasBbox) actions.push('narrow bbox');
  if (options.hasInclude) actions.push('drop include');
  if (options.publishedFrom !== undefined && options.publishedTo !== undefined) {
    if (options.publishedFrom < options.publishedTo) {
      actions.push('narrow the published_from/published_to year range');
    }
  } else if (options.publishedFrom !== undefined) {
    actions.push('bound published_from with published_to');
  } else if (options.publishedTo !== undefined) {
    actions.push('bound published_to with published_from');
  } else if (!options.hasOtherFilters || actions.length === 0) {
    actions.push(
      actions.length === 0 && options.limit <= 20
        ? 'add a published_from/published_to year range or other filters'
        : 'add a published_from/published_to year range',
    );
  }
  if (actions.length === 0) {
    actions.push('add more filters');
  }
  if (options.limit > 20) actions.push('lower limit');
  return `Retry the call; if it times out again, ${OR_LIST.format(actions)}.`;
}

export const searchWorksTool = tool('datacite_search_works', {
  title: 'Search DataCite works',
  description:
    'Search DataCite DOI metadata for datasets, software, samples, workflows, and other research outputs. Combine plain words (`text`) or OpenSearch query syntax (`query`) with filters for resource type, creator (ORCID iD or name), affiliation (ROR ID or name), affiliation country, funder (ROR ID, Crossref Funder ID, or name), subject, field of science, repository, provider, repository certificate, license, language, geographic place name or bounding box, publication-year range, and minimum citation count. Returns the total match count and compact rows — DOI, title, first creators, year, deposited issue date, type, repository, licenses, citation/view/download counts, any deposited withdrawal marker, and, with a bounding box, whether the work lies in it — plus optional top facet counts. The total counts DOIs, so a versioned work counts once per DOI — its concept DOI and each version DOI, as Zenodo registers them; set version_scope to series to count each version series once, or releases to count only the versions. Page numbers reach the first 10,000 ranked matches; pass cursor "*" to walk any result set in full, in registration order.',
  annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: true },

  errors: [
    {
      reason: 'invalid_text',
      code: JsonRpcErrorCode.ValidationError,
      when: 'Supplied nonblank text has no searchable literal clause after escaping.',
      severity: 'notice',
      recovery:
        'Set text to searchable literal input, or omit text for an intentional unfiltered search.',
    },
    {
      reason: 'invalid_query',
      code: JsonRpcErrorCode.ValidationError,
      when: 'DataCite rejects the query input: its syntax (unbalanced parentheses or quotes, dangling operator), or a wildcard term too complex for DataCite to run.',
      severity: 'notice',
      thrownBy: 'service',
      recovery:
        'Fix the query syntax or shorten and simplify its wildcard terms, or move plain words to text, which escapes every reserved character; datacite_list_reference topic query_syntax lists field paths and operators.',
    },
    {
      reason: 'invalid_filter',
      code: JsonRpcErrorCode.ValidationError,
      when: 'A filter value is malformed: an ORCID iD failing its checksum, a ror.org or 10.13039/ value that is not a ROR ID or Crossref Funder ID, a language outside ISO 639-1, a never-assigned affiliation country code, a creator or funder with no letters or digits, a reversed year range, a bbox missing a side or with south greater than north, or include_child_funders with a funder name, no funder, or a Crossref Funder ID that ROR maps to no single organization.',
      severity: 'notice',
      recovery:
        'Correct the filter the error names to the form it states (identifier forms: datacite_list_reference topic identifier_formats), then retry.',
    },
    {
      reason: 'page_ceiling',
      code: JsonRpcErrorCode.ValidationError,
      when: 'page × limit exceeds 10,000, or the upstream reports a page other than the one requested.',
      severity: 'notice',
      recovery:
        'Page numbers reach only the first 10,000 matches; narrow the filters, or restart with cursor "*" to walk the whole result set in registration order.',
    },
    {
      reason: 'invalid_cursor',
      code: JsonRpcErrorCode.ValidationError,
      when: 'cursor is neither "*" nor an envelope this tool returned, belongs to a different query or filter set, or the upstream restarted the walk.',
      severity: 'notice',
      recovery:
        'Pass cursor "*" to start a walk, or pass the nextCursor from the previous page unchanged with the same query and filters.',
    },
    {
      reason: 'conflicting_paging',
      code: JsonRpcErrorCode.ValidationError,
      when: 'cursor combined with page or sort.',
      severity: 'notice',
      recovery:
        'A cursor walk runs in registration order and ignores ranking; drop page and sort, or drop cursor to use ranked pages.',
    },
    {
      reason: 'request_too_long',
      code: JsonRpcErrorCode.ValidationError,
      when: `The request URL would be longer than the ${num(MAX_URL_CHARS)} bytes DataCite accepts, checked before sending the search: each non-Latin letter or escaped punctuation mark in text, query, or a name filter takes several bytes, and an affiliation is sent twice.`,
      severity: 'notice',
      recovery:
        'Shorten or drop the inputs this error names, largest first; each non-Latin letter or escaped punctuation mark takes several bytes of the request URL, so search a few distinctive words rather than a whole passage.',
    },
    {
      reason: 'ror_unavailable',
      code: JsonRpcErrorCode.ServiceUnavailable,
      when: 'include_child_funders is true with a Crossref Funder ID, and ROR gave no answer to its lookup: an outage, a rate limit, a timeout, or a block page.',
      retryable: true,
      recovery:
        "Retry the same call shortly; to search now, set funder to the funder's ROR ID (bare or a ror.org URL), which needs no lookup, or set include_child_funders to false to match the Crossref Funder ID without child organizations.",
    },
    {
      reason: 'search_timeout',
      code: JsonRpcErrorCode.Timeout,
      when: `DataCite did not answer the work search within the ${CALL_DEADLINE_MS / 1000} s call deadline.`,
      retryable: true,
      thrownBy: 'service',
      recovery:
        'Retry the call; if it times out again, drop include_facets, narrow text or query, add a published_from/published_to year range or other filters, or drop place/bbox.',
    },
    {
      reason: 'rate_limited',
      code: JsonRpcErrorCode.RateLimited,
      when: "This deployment's shared DataCite request budget is spent: its request queue could not start a request before the call's deadline, or DataCite answered HTTP 429.",
      retryable: true,
      thrownBy: 'service',
      recovery:
        "Wait the number of seconds this error states, then retry; this deployment's shared DataCite request budget is spent for the current 5-minute window.",
    },
  ],

  input: z.object({
    text: optionalString(z.string().max(MAX_CHARS.query)).describe(
      'Accent-sensitive plain text. Query syntax is escaped, so "Climate change: impacts" works. Searches whole text alternatives with straight, curly and modifier-letter apostrophes when they fit. For explicit AND use query. A single DOI in any accepted form (doi.org / dx.doi.org URL, doi:, info:doi/, %2F-encoded, or bare) is normalized to its bare lowercase DOI before escaping. Angle brackets are removed. Nonblank text with no searchable clause is rejected. Blank text is unset.',
    ),
    query: optionalString(z.string().max(MAX_CHARS.query)).describe(
      'OpenSearch query-string syntax — field paths (titles.title:"…", creators.name:…, relatedIdentifiers.relationType:…), AND/OR/NOT, ranges, wildcards. Field paths: datacite_list_reference topic query_syntax. ANDed with text and the filters.',
    ),
    resource_types: optionalArray(enumish(RESOURCE_TYPE_IDS, resolveResourceType), 10).describe(
      'resourceTypeGeneral values (any match): dataset, software, computational-notebook, workflow, model, physical-object, … PascalCase accepted. Full list: datacite_list_reference topic resource_types.',
    ),
    creator: optionalString(z.string().max(MAX_CHARS.phrase)).describe(
      'A creator ORCID iD (0000-0002-1825-0097, 16 digits, or an orcid.org URL; checksum verified) or an accent-sensitive name. Every name token must appear in one creator field. Includes apostrophe variants when they fit.',
    ),
    affiliation: optionalString(z.string().max(MAX_CHARS.phrase)).describe(
      'A ROR ID (021nxhr62 or a ror.org URL) or an accent-sensitive affiliation name phrase. Matches creators and contributors. Includes apostrophe variants when they fit. A ROR ID matches only affiliations deposited with that identifier; a name reaches the others.',
    ),
    affiliation_country: optionalString(
      z
        .string()
        .regex(
          /^\s*[A-Za-z]{2}\s*$/,
          'Expected a two-letter ISO 3166-1 alpha-2 code such as DE or US; alpha-3 codes and country names match nothing upstream.',
        ),
    ).describe(
      'Current or formerly assigned ISO 3166 alpha-2 country of a creator or contributor affiliation, plus XK; any case (DE, us). UK aliases to GB with a notice. Unassigned codes, alpha-3 codes and names are rejected. Matches mostly works whose affiliation carries an identifier such as a ROR ID; affiliation by name reaches the others.',
    ),
    funder: optionalString(z.string().max(MAX_CHARS.phrase)).describe(
      'A funder ROR ID, Crossref Funder ID (10.13039/100000001 or bare digits without a leading zero), or accent-sensitive name. The DOI accepts doi:, info:doi/, %2F for the separator, and HTTP(S) doi.org or dx.doi.org URLs with an optional trailing slash. All name tokens must appear in one funding reference. Includes apostrophe variants when they fit.',
    ),
    include_child_funders: z
      .boolean()
      .default(false)
      .describe(
        "Also match the funder's child organizations in ROR. Needs funder as a ROR ID, or a Crossref Funder ID that resolves to exactly one ROR ID; rejected with a funder name or no funder.",
      ),
    subject: optionalString(z.string().max(MAX_CHARS.phrase)).describe(
      'An accent-sensitive subject phrase, matched case-insensitively against subject terms. Includes apostrophe variants when they fit.',
    ),
    fields_of_science: optionalArray(
      enumish(FIELD_OF_SCIENCE_IDS, resolveFieldOfScience),
      10,
    ).describe(
      'OECD Fields of Science ids or labels (any match), e.g. computer_and_information_sciences or "Earth and related environmental sciences". Matches only works carrying a Fields of Science subject (under 10% of DataCite works); text or subject reaches the others. List: datacite_list_reference topic fields_of_science.',
    ),
    repository_ids: optionalArray(repositoryIdString(), 10).describe(
      'Repository ids (any match), shaped provider.repository — e.g. dryad.dryad or cern.zenodo — as datacite_search_repositories returns them in repositoryId. Any case.',
    ),
    provider_ids: optionalArray(providerIdString(), 10).describe(
      'Provider ids (any match), e.g. dryad — the providerId datacite_search_repositories returns (search there by provider_name to find one). Any case.',
    ),
    certificates: optionalArray(enumish(CERTIFICATE_IDS, resolveCertificate), 7).describe(
      'Repository certificates (any match): CoreTrustSeal, WDS, DSA, DINI, RatSWD, CLARIN, DIN 31644; any case or separator. Few DataCite accounts list a certificate, so an unlisted repository is not necessarily uncertified. List: datacite_list_reference topic certificates.',
    ),
    licenses: optionalArray(
      z
        .string()
        .trim()
        .max(MAX_CHARS.id)
        .regex(
          /^\s*[A-Za-z0-9.+_-](?:[A-Za-z0-9.+_ -]*[A-Za-z0-9.+_-])?\s*$/,
          'Expected a license id such as cc-by-4.0, cc0 1.0, or mit, without commas or control characters; common ids: datacite_list_reference topic licenses.',
        ),
      10,
    ).describe(
      "The work's own license ids (any match), e.g. cc-by-4.0, cc0-1.0, cc0 1.0, mit. Matches the deposited rightsIdentifier only, so a work that deposits its license only as a URI is not matched; reach those with query rightsList.rightsUri:*creativecommons.org/licenses/by/4.0* (case-sensitive). Trimmed and lowercased, then matched exactly, preserving internal spaces; reuse ids from the licenses facet or datacite_list_reference topic licenses.",
    ),
    language: optionalString(
      z
        .string()
        .regex(
          /^\s*[A-Za-z]{2}\s*$/,
          'Expected a two-letter ISO 639-1 code such as en or de; three-letter codes and language names are not matched.',
        ),
    ).describe(
      'ISO 639-1 language code of the work, any case (en, de). Matches only works that deposit a language (roughly half do not); omit unless language itself is the question.',
    ),
    place: optionalString(z.string().max(MAX_CHARS.phrase)).describe(
      'An accent-sensitive place name, matched anywhere inside deposited place names, so India also matches Indiana. Includes hyphen and en dash variants when they fit. Tried as typed, in lowercase, in uppercase, with every word capitalized, with every word capitalized except non-initial connectors (of, the, and, de, la, del, da, von, van), and with the first word capitalized. For one exact, case-sensitive name, use query geoLocations.geoLocationPlace:"Svalbard" instead.',
    ),
    // Strict, as the tool's own input is: a box under other keys (minLon, xmin, West) would otherwise read as all sides unset and search unfiltered.
    bbox: z
      .strictObject({
        west: blankAsUnset(z.number().min(-180).max(180).optional()).describe(
          'Western edge: a longitude in decimal degrees, -180 to 180.',
        ),
        south: blankAsUnset(z.number().min(-90).max(90).optional()).describe(
          'Southern edge: a latitude in decimal degrees, -90 to 90, no greater than north.',
        ),
        east: blankAsUnset(z.number().min(-180).max(180).optional()).describe(
          'Eastern edge: a longitude in decimal degrees, -180 to 180. Less than west crosses the antimeridian.',
        ),
        north: blankAsUnset(z.number().min(-90).max(90).optional()).describe(
          'Northern edge: a latitude in decimal degrees, -90 to 90.',
        ),
      })
      .optional()
      .describe(
        "A bounding box, all four sides in decimal degrees: matches works that deposit a point inside it, a box intersecting it, or a polygon vertex inside it. Reversed deposited longitude bounds entirely east or entirely west of zero can be missed. DataCite pools each work's coordinates, so values from different locations can match together; every row carries inBbox, false for such a work. Reaches deposited coordinates only; place matches place names. All sides blank is unset.",
      ),
    published_from: blankAsUnset(z.number().int().min(1000).max(2100).optional()).describe(
      'Earliest publication year (inclusive). Alone, the range is open-ended.',
    ),
    published_to: blankAsUnset(z.number().int().min(1000).max(2100).optional()).describe(
      'Latest publication year (inclusive). Alone, the range is open-ended.',
    ),
    min_citations: blankAsUnset(z.number().int().min(1).optional()).describe(
      'Only works DataCite records at least this many citations for.',
    ),
    version_scope: blankAsUnset(
      enumish(VERSION_SCOPE_IDS, resolveVersionScope).default('all'),
    ).describe(
      "Which DOIs of a versioned work count. all (default): every DOI, so a Zenodo upload counts at least twice — its concept DOI and each version DOI. series: drops every record asserting IsVersionOf, so a version series counts once, through its concept DOI; a version whose concept DOI fails another filter (a later publication year, a changed creator or affiliation) or lies outside DataCite is not counted at all. releases: drops every record asserting HasVersion, so each version counts and concept DOIs drop out. Neither collapses Figshare's .vN DOIs, which point at their base DOI with IsIdenticalTo, so those pairs still count twice.",
    ),
    sort: blankAsUnset(enumish(SORT_ORDER_IDS, resolveSort).optional()).describe(
      'relevance, newest, oldest, recently_updated, most_cited, most_viewed, or most_downloaded. Omitted: relevance when text or query is set, else newest. Not with cursor.',
    ),
    limit: countInput(SEARCH_PAGE_CAP, 20).describe(
      'Requested rows per page, a positive integer (default 20); values above 1,000 apply 1,000 with a notice unless strict limits are configured.',
    ),
    page: blankAsUnset(z.number().int().min(1).optional()).describe(
      'Ranked page number, 1 when omitted. page × limit may not exceed 10,000; not with cursor.',
    ),
    cursor: optionalString(
      z
        .string()
        .max(MAX_CHARS.cursor)
        .regex(
          /^\s*(?:\*|[A-Za-z0-9_-]+)\s*$/,
          'Expected "*" to start a walk, or the nextCursor of the previous page, unchanged.',
        ),
    ).describe(
      'Cursor walk over the full result set in registration order: "*" to start, then the nextCursor of the previous page, unchanged, with the same query and filters. Not with page or sort.',
    ),
    include: optionalArray(
      enumish(SEARCH_INCLUDES, resolveInclude),
      SEARCH_INCLUDES.length,
    ).describe(
      'Add all fundingReferences and/or creatorIdentifiers (first 100 creators with any ORCID and affiliations) per work. Large pages can be much larger. For remaining creators call datacite_get_work with list "creators" and offset 100.',
    ),
    include_facets: z
      .boolean()
      .default(false)
      .describe(
        'Add top facet counts (resource types, years, repositories, providers, affiliations, fields of science, licenses). Facet counts can substantially slow the search.',
      ),
  }),

  output: z.object({
    rankedCeilingReached: z
      .boolean()
      .optional()
      .describe(
        'True when ranked paging stops before all matches have been delivered; restart with cursor "*".',
      ),
    works: z
      .array(
        z
          .object({
            doi: z.string().describe('DOI, lowercase — pass to datacite_get_work.'),
            title: z
              .string()
              .optional()
              .describe(
                'First title, as plain text: formatting tags removed, entities decoded once, and DataCite Appendix 3 unknown-value codes expanded.',
              ),
            creators: z
              .array(z.string())
              .describe(
                'First five creator names, as plain text: formatting tags removed, entities decoded once, and DataCite Appendix 3 unknown-value codes expanded.',
              ),
            creatorCount: z.number().describe('Total creators.'),
            creatorIdentifiers: z
              .array(CreatorIdentifierSchema)
              .optional()
              .describe(
                'First 100 creators in deposit order, even without identifiers, when requested.',
              ),
            fundingReferences: z
              .array(FundingReferenceSchema)
              .optional()
              .describe('All mapped funding references when requested.'),
            withdrawal: withdrawalSchema,
            publicationYear: z.number().optional().describe('Publication year.'),
            issued: z
              .string()
              .optional()
              .describe(
                'First informative deposited Issued date verbatim (e.g. YYYY-MM-DD, YYYY-MM, ISO 8601 timestamp, date range, or a year differing from publicationYear); absent when not deposited or identical to publicationYear.',
              ),
            resourceTypeGeneral: z
              .string()
              .optional()
              .describe('resourceTypeGeneral, e.g. Dataset.'),
            resourceType: z.string().optional().describe('Free-text resource type.'),
            publisher: z
              .string()
              .optional()
              .describe(
                'Publisher name, as plain text: formatting tags removed, entities decoded once, and DataCite Appendix 3 unknown-value codes expanded.',
              ),
            repositoryId: z.string().optional().describe('Repository id (repository_ids filter).'),
            repositoryName: z.string().optional().describe('Repository name.'),
            providerId: z
              .string()
              .optional()
              .describe("The repository's provider id (provider_ids filter)."),
            version: z.string().optional().describe('Version string.'),
            licenses: z
              .array(z.string())
              .describe(
                "The work's own license ids, each deposited rightsIdentifier; empty when none is deposited, though a license may still be given as a URI (rightsUris) or only as a statement (datacite_get_work rights).",
              ),
            rightsUris: z
              .array(z.string())
              .optional()
              .describe(
                'Every deposited rights or license URI, in deposit order; absent when none is deposited. No license id is derived from a URI.',
              ),
            citationCount: z
              .number()
              .optional()
              .describe(
                'Citations DataCite records for this DOI. Absent when DataCite did not report it.',
              ),
            viewCount: z
              .number()
              .optional()
              .describe('Views the repository reported. Absent when DataCite did not report it.'),
            downloadCount: z
              .number()
              .optional()
              .describe(
                'Downloads the repository reported. Absent when DataCite did not report it.',
              ),
            versionCount: z
              .number()
              .optional()
              .describe('Versions of this DOI. Absent when DataCite did not report it.'),
            created: z
              .string()
              .optional()
              .describe(
                "When DataCite created the DOI record (ISO 8601), not the work's publication or issue date (see issued and publicationYear); the newest and oldest sorts and cursor walks order by it.",
              ),
            landingUrl: z.string().optional().describe('Landing page URL.'),
            descriptionSnippet: z
              .string()
              .optional()
              .describe('First 300 characters of the abstract, else of the first description.'),
            inBbox: z
              .boolean()
              .optional()
              .describe(
                "Only with bbox: true when one of the work's own deposited points lies in the box, or one of its boxes or polygons intersects it; false when it matched only by pairing coordinates from different deposited locations or polygon vertices.",
              ),
          })
          .describe('One matching work.'),
      )
      .describe('Matching works on this page.'),
    nextPage: z
      .number()
      .optional()
      .describe('Next ranked page number, when more results lie within the 10,000 ceiling.'),
    nextCursor: z
      .string()
      .optional()
      .describe(
        'Pass as cursor, unchanged and with the same query and filters, to read the next page of a walk; absent on the last page.',
      ),
    facets: z
      .object({
        resourceTypes: FacetSchema.describe('Resource types (resource_types ids).'),
        publicationYears: FacetSchema.describe('Publication years.'),
        repositories: FacetSchema.describe('Repositories (repository_ids).'),
        providers: FacetSchema.describe('Providers (provider_ids).'),
        affiliations: FacetSchema.describe('Creator affiliations (ROR ids).'),
        fieldsOfScience: FacetSchema.describe('Fields of science (fields_of_science ids).'),
        licenses: FacetSchema.describe(
          'License ids (licenses), counted from the deposited rightsIdentifier only; works that deposit a license only as a URI are not counted.',
        ),
      })
      .optional()
      .describe('Top facet counts — only with include_facets.'),
  }),

  enrichment: {
    totalCount: z
      .number()
      .describe(
        'Total DOIs matching the query and filters; a versioned work counts once per DOI (see version_scope).',
      ),
    effectiveQuery: z.string().describe('The composed query string sent upstream.'),
    sortApplied: z
      .enum(SORT_ORDER_IDS)
      .describe('The sort order applied; a cursor walk is always oldest (registration order).'),
    appliedFilters: AppliedFiltersSchema,
    notice: z
      .string()
      .optional()
      .describe(
        'Guidance when nothing matched, paging stops short of the total, or the page is past the end.',
      ),
  },
  enrichmentTrailer: {
    notice: { render: (notice) => (notice === undefined ? '' : blockquote(notice)) },
    sortApplied: { label: 'sort' },
    appliedFilters: {
      render: (filters: AppliedFilters) => {
        const entries = Object.entries(filters).filter(([, value]) => value !== undefined);
        return entries.length === 0
          ? '**Applied filters:** none'
          : `**Applied filters:**\n${entries.map(([key, value]) => `- ${key} → ${flattenInline(String(value))}`).join('\n')}`;
      },
    },
  },

  async handler(input, ctx) {
    const notices: string[] = [];
    const limit = applyCount(
      input.limit,
      SEARCH_PAGE_CAP,
      'limit',
      'datacite_search_works',
      ctx,
      notices,
    );
    const cursor = input.cursor;
    const continuing = cursor !== undefined && cursor !== '*';
    const envelope = continuing ? decodeCursor(cursor) : undefined;
    if (continuing && !envelope) {
      throw ctx.fail(
        'invalid_cursor',
        'cursor is neither "*" nor a nextCursor this tool returned.',
        {
          recovery: {
            hint: 'Pass cursor "*" to start a walk, or pass the nextCursor from the previous page unchanged.',
          },
        },
        START_CURSOR,
      );
    }
    /** A continuation whose query, filters, or funder identity differ from the walk that issued it. */
    const cursorMismatch = () =>
      ctx.fail(
        'invalid_cursor',
        'cursor belongs to a different query or filter set.',
        {
          recovery: {
            hint: 'Repeat the exact query and filters that produced this cursor, or start a new walk with cursor "*".',
          },
        },
        START_CURSOR,
      );
    let funderIdentity: WorkCursor['f'];
    /** Error data naming the rejected field and the form it expects — never the rejected value. */
    const expected = (field: string, form: string) => ({
      field,
      recovery: {
        hint: `Set ${field} to ${form} (datacite_list_reference topic identifier_formats lists every accepted form), then retry.`,
      },
    });

    const clauses: string[] = [];
    const filters: WorkSearchFilters = {};
    const applied: AppliedFilters = {};
    const legacyClauses = new Map<number, { filter: keyof AppliedFilters; clause: string }>();
    const variants = new Map<
      number,
      { filter: keyof AppliedFilters | 'text'; clause: string | null }
    >();
    const addVariants = (
      filter: keyof AppliedFilters | 'text',
      value: string,
      render: (form: string) => string,
    ) => {
      const clause = punctuationClause(
        value,
        filter === 'place' ? 'dash' : 'apostrophe',
        render,
        MAX_URL_CHARS,
      );
      if (clause !== undefined) variants.set(clauses.length, { filter, clause });
    };
    /** Adds a query clause and echoes it as the filter's applied value. */
    const addClause = (filter: keyof AppliedFilters, clause: string, legacy?: string) => {
      if (legacy !== undefined) legacyClauses.set(clauses.length, { filter, clause: legacy });
      clauses.push(clause);
      applied[filter] = clause;
    };
    const query = input.query ? singleLine(input.query) || undefined : undefined;
    const doi = input.text ? normalizeDoi(input.text) : undefined;
    const text = input.text ? escapeQueryText(doi ?? input.text) : undefined;
    if (input.text !== undefined && text === '') {
      throw ctx.fail('invalid_text', 'text has no searchable literal clause after escaping.');
    }
    if (query) clauses.push(`(${query})`);
    if (text) {
      if (!doi) addVariants('text', text, (form) => `(${form})`);
      clauses.push(`(${text})`);
    }
    const addPhrase = (
      filter: 'creator' | 'affiliation' | 'funder' | 'subject',
      value: string,
      render: (form: string) => string,
    ) => {
      const name = singleLine(value);
      addVariants(filter, name, render);
      addClause(filter, render(name));
    };

    if (input.resource_types) {
      filters.resourceTypeIds = [...new Set(input.resource_types)];
      applied.resource_types = `resource-type-id=${filters.resourceTypeIds.join(',')}`;
    }

    let creatorIsName = false;
    if (input.creator) {
      if (looksLikeOrcid(input.creator)) {
        const orcid = normalizeOrcid(input.creator);
        if (!orcid) {
          throw ctx.fail(
            'invalid_filter',
            'creator is shaped like an ORCID iD but fails the ISO 7064 mod 11-2 checksum.',
            expected('creator', 'a valid ORCID iD such as 0000-0002-1825-0097, or a creator name'),
          );
        }
        addClause('creator', orcidClause(orcid), orcidClause(orcid, true));
      } else {
        if (!/[\p{L}\p{N}]/u.test(input.creator)) {
          throw ctx.fail(
            'invalid_filter',
            'creator contains no letters or digits.',
            expected('creator', 'an ORCID iD or a creator name'),
          );
        }
        creatorIsName = true;
        addPhrase('creator', input.creator, (form) => nameProximityClause('creators.name', form));
      }
    }

    if (input.affiliation) {
      if (looksLikeRor(input.affiliation)) {
        const ror = normalizeRor(input.affiliation);
        if (!ror) {
          throw ctx.fail(
            'invalid_filter',
            'affiliation carries a ror.org prefix but is not a ROR ID.',
            expected(
              'affiliation',
              'a ROR ID such as 021nxhr62 (bare or a ror.org URL), or an affiliation name',
            ),
          );
        }
        addClause('affiliation', affiliationRorClause(ror), affiliationRorClause(ror, true));
      } else {
        addPhrase('affiliation', input.affiliation, affiliationNameClause);
      }
    }

    if (input.affiliation_country) {
      const country = normalizeCountry(input.affiliation_country);
      if (!country)
        throw ctx.fail(
          'invalid_filter',
          'affiliation_country is not a current or formerly assigned ISO 3166 alpha-2 code or XK.',
          expected(
            'affiliation_country',
            'a current or formerly assigned ISO 3166 alpha-2 code such as GB or DE, or XK',
          ),
        );
      filters.affiliationCountry = country;
      if (input.affiliation_country.toUpperCase() === 'UK')
        notices.push('Normalized affiliation_country UK → GB.');
      applied.affiliation_country = `affiliation-country=${filters.affiliationCountry}`;
    }

    let funderIsName = false;
    let priorFunderName: { index: number; clause: string } | undefined;
    if (input.funder) {
      if (looksLikeRor(input.funder)) {
        const ror = normalizeRor(input.funder);
        if (!ror) {
          throw ctx.fail(
            'invalid_filter',
            'funder carries a ror.org prefix but is not a ROR ID.',
            expected(
              'funder',
              'a ROR ID such as 021nxhr62, a Crossref Funder ID such as 10.13039/100000001, or a funder name',
            ),
          );
        }
        filters.fundedBy = ror;
      } else if (looksLikeFunderId(input.funder)) {
        const funderId = normalizeFunderId(input.funder);
        if (!funderId) {
          throw ctx.fail(
            'invalid_filter',
            'funder carries the 10.13039/ prefix but is not a Crossref Funder ID.',
            expected(
              'funder',
              'a Crossref Funder ID such as 10.13039/100000001 (digits without a leading zero, bare or after 10.13039/, with trailing slashes only on resolver URLs)',
            ),
          );
        }
        if (envelope?.f && envelope.f.id !== funderId) {
          throw ctx.fail(
            'invalid_cursor',
            'cursor belongs to a different funder.',
            {
              recovery: {
                hint: 'Repeat the exact funder that produced this cursor, or start a new walk with cursor "*".',
              },
            },
            START_CURSOR,
          );
        }
        // A continuation keeps its original match set; legacy envelopes used the literal ID.
        const lookup = continuing ? undefined : await getRorService().resolveFunder(funderId, ctx);
        const resolved = lookup?.status === 'resolved' ? lookup.ror : envelope?.f?.ror;
        funderIdentity = { id: funderId, ...(resolved && { ror: resolved }) };
        if (resolved) {
          filters.fundedBy = resolved;
        } else if (input.include_child_funders) {
          // Child organizations come from ROR's hierarchy; literal matching cannot reach them.
          if (continuing) throw cursorMismatch();
          if (lookup?.status === 'unavailable') {
            throw ctx.fail(
              'ror_unavailable',
              "include_child_funders needs the funder's ROR identity, and ROR was unavailable to look up the Crossref Funder ID in funder.",
            );
          }
          throw ctx.fail(
            'invalid_filter',
            "include_child_funders needs the funder's ROR identity, and ROR maps the Crossref Funder ID in funder to no single organization: it lists none, lists several, or answered incompletely.",
            {
              field: 'funder',
              recovery: {
                hint: "Set funder to the funder's ROR ID (bare or a ror.org URL), or set include_child_funders to false to match this Crossref Funder ID without child organizations.",
              },
            },
          );
        } else {
          // Wrapped and encoded FundRef inputs once started name walks without an identity.
          if (envelope && !envelope.f) {
            priorFunderName = {
              index: clauses.length,
              clause: nameProximityClause('fundingReferences.funderName', input.funder),
            };
          }
          addClause('funder', funderIdClause(funderId), funderIdClause(funderId, true));
          if (!continuing)
            notices.push(
              'The Crossref Funder ID could not be resolved to one exact ROR identity; matching its literal deposited identifier only, so works deposited with a ROR may be omitted.',
            );
        }
      } else {
        if (!/[\p{L}\p{N}]/u.test(input.funder)) {
          throw ctx.fail(
            'invalid_filter',
            'funder contains no letters or digits.',
            expected('funder', 'a ROR ID, a Crossref Funder ID, or a funder name'),
          );
        }
        funderIsName = true;
        addPhrase('funder', input.funder, (form) =>
          nameProximityClause('fundingReferences.funderName', form),
        );
      }
    }
    if (filters.fundedBy) {
      if (input.include_child_funders) filters.includeFunderChildOrganizations = true;
      applied.funder = `funded-by=${filters.fundedBy}${input.include_child_funders ? ' (+ child organizations)' : ''}`;
    } else if (input.include_child_funders) {
      throw ctx.fail(
        'invalid_filter',
        'include_child_funders applies only when funder is a ROR ID or a Crossref Funder ID.',
        expected(
          'funder',
          "the funder's ROR ID or Crossref Funder ID when include_child_funders is true, or set include_child_funders to false",
        ),
      );
    }

    if (input.subject) {
      addPhrase('subject', input.subject, (form) => `subjects.subject:${phrase(form)}`);
    }

    if (input.fields_of_science) {
      const phrases = [...new Set(input.fields_of_science)]
        .flatMap(fieldOfScienceLabels)
        .map((label) => `FOS: ${label}`);
      addClause('fields_of_science', anyPhrase('subjects.subject', phrases));
    }

    if (input.repository_ids) {
      filters.clientIds = [...new Set(input.repository_ids.map((id) => id.toLowerCase()))];
      applied.repository_ids = `client-id=${filters.clientIds.join(',')}`;
    }

    if (input.provider_ids) {
      const providerIds = [...new Set(input.provider_ids.map((id) => id.toLowerCase()))];
      addClause('provider_ids', providerIdsClause(providerIds));
    }

    if (input.certificates) {
      filters.certificates = [...new Set(input.certificates)];
      applied.certificates = `certificate=${filters.certificates.join(',')}`;
    }

    if (input.licenses) {
      filters.licenses = [...new Set(input.licenses.map((l) => l.toLowerCase()))];
      applied.licenses = `license=${filters.licenses.join(',')}`;
    }

    if (input.language) {
      const language = normalizeLanguage(input.language);
      if (!language) {
        throw ctx.fail(
          'invalid_filter',
          'language is not an ISO 639-1 code.',
          expected('language', 'a two-letter ISO 639-1 code such as en or de'),
        );
      }
      addClause('language', `language:${language}`);
    }

    // A value of line-break characters alone survives the schema's trim but is blank here.
    const placeValue = input.place && singleLine(input.place);
    const place = placeValue ? placeClause(placeValue) : undefined;
    /** The place clause's position, should the request length send it exact below. */
    const placeAt = clauses.length;
    if (placeValue && place?.match === 'substring')
      addVariants('place', placeValue, (form) => placeClause(form).clause);
    if (place) addClause('place', place.clause);

    // Form clients send every side; all of them blank leaves the box unset.
    const { west, south, east, north } = input.bbox ?? {};
    let bbox: Bbox | undefined;
    if (west !== undefined && south !== undefined && east !== undefined && north !== undefined) {
      if (south > north) {
        throw ctx.fail(
          'invalid_filter',
          'bbox.south is greater than bbox.north, so the latitude range is reversed.',
          {
            field: 'bbox.south',
            recovery: {
              hint: 'Set bbox.south to a latitude no greater than bbox.north (swap the two if they were reversed), then retry; a west greater than east is valid and crosses the antimeridian.',
            },
          },
        );
      }
      bbox = { west, south, east, north };
      addClause('bbox', bboxClause(bbox), bboxClause(bbox, true));
    } else if (
      west !== undefined ||
      south !== undefined ||
      east !== undefined ||
      north !== undefined
    ) {
      const missing = Object.entries({ west, south, east, north })
        .filter(([, value]) => value === undefined)
        .map(([side]) => side);
      throw ctx.fail(
        'invalid_filter',
        `bbox has no ${OR_LIST.format(missing)}; a box needs west, south, east, and north.`,
        {
          field: `bbox.${missing[0]}`,
          recovery: {
            hint: 'Give bbox all four sides in decimal degrees (west and east as longitudes, south and north as latitudes), or leave every side blank to search without a box.',
          },
        },
      );
    }

    if (input.published_from !== undefined || input.published_to !== undefined) {
      if (
        input.published_from !== undefined &&
        input.published_to !== undefined &&
        input.published_from > input.published_to
      ) {
        throw ctx.fail(
          'invalid_filter',
          'published_from is later than published_to, so the year range is reversed.',
          {
            field: 'published_from',
            recovery: {
              hint: 'Set published_from to a year no later than published_to (swap the two if they were reversed), then retry.',
            },
          },
        );
      }
      addClause('published', yearRangeClause(input.published_from, input.published_to));
    }

    const versionClause = VERSION_SCOPE_CLAUSES[input.version_scope];
    if (versionClause) addClause('version_scope', versionClause);

    if (input.min_citations !== undefined) {
      filters.minCitations = input.min_citations;
      applied.min_citations = `has-citations=${input.min_citations}`;
    }

    // Paging mode.
    const cursorMode = input.cursor !== undefined;
    if (cursorMode && (input.page !== undefined || input.sort !== undefined)) {
      throw ctx.fail(
        'conflicting_paging',
        `cursor cannot be combined with ${input.page !== undefined ? 'page' : 'sort'}.`,
      );
    }
    const page = input.page ?? 1;
    if (!cursorMode && page * limit > PAGE_CEILING) {
      throw ctx.fail(
        'page_ceiling',
        `page ${page} × limit ${limit} = ${page * limit} exceeds the ${num(PAGE_CEILING)}-match ceiling of ranked paging.`,
        undefined,
        START_CURSOR,
      );
    }

    const sortApplied: SortOrder = cursorMode
      ? 'oldest'
      : (input.sort ?? (query || text ? 'relevance' : 'newest'));
    const requestFields: Omit<WorkSearchRequest, 'query'> = {
      callerQuery: query !== undefined,
      filters,
      page: cursorMode ? { cursor: envelope?.t ?? '1' } : { number: page },
      size: limit,
      sort: SORT_ORDERS[sortApplied],
      facets: input.include_facets,
      ...(input.include && { include: input.include }),
      withGeoLocations: bbox !== undefined,
    };

    const fitsWalk = (q: string, legacy = false) =>
      worksSearchFits(q, filters, requestFields.withGeoLocations, legacy, input.include);
    /** Compose each revision with the place sizing rule in effect when it issued a cursor. */
    const buildSearch = (revision: 'expanded' | 'original' | 'legacy', name = false) => {
      const legacy = revision === 'legacy';
      const queryClauses = [...clauses];
      const appliedFilters = { ...applied };
      if (legacy) {
        for (const [index, { filter, clause }] of legacyClauses) {
          queryClauses[index] = clause;
          appliedFilters[filter] = clause;
        }
      }
      if (name && priorFunderName) {
        queryClauses[priorFunderName.index] = priorFunderName.clause;
        appliedFilters.funder = priorFunderName.clause;
      }
      let q = composeQuery(queryClauses);
      let placeExact = place?.match === 'exact';
      if (placeValue && place?.match === 'substring' && !fitsWalk(q, legacy)) {
        placeExact = true;
        const clause = exactPlaceClause(placeValue);
        queryClauses[placeAt] = clause;
        appliedFilters.place = clause;
        q = composeQuery(queryClauses);
      }
      // Size the original substring first. Expansion alone must never force exact matching.
      if (revision === 'expanded') {
        for (const [index, { filter, clause }] of variants) {
          if (!clause || (filter === 'place' && placeExact)) continue;
          queryClauses[index] = clause;
          if (filter !== 'text') appliedFilters[filter] = clause;
        }
        q = composeQuery(queryClauses);
      }
      const request: WorkSearchRequest = { ...requestFields, query: q };
      return {
        request,
        queryClauses,
        appliedFilters,
        placeExact,
        fingerprint: stableHash(JSON.stringify({ q, f: filters })),
        urlBytes: worksSearchUrlLength(request),
      };
    };

    const original = buildSearch('original');
    if (original.placeExact) variants.delete(placeAt);
    const expanded =
      variants.size && ![...variants.values()].some(({ clause }) => clause === null)
        ? buildSearch('expanded')
        : undefined;
    let selected = original;
    if (expanded) {
      // Reserve the final ranked page's digits so nextPage never changes the query.
      const fits = cursorMode
        ? fitsWalk(expanded.request.query)
        : worksSearchUrlLength({
            ...expanded.request,
            page: { number: Math.floor(PAGE_CEILING / limit) },
          }) <= MAX_URL_CHARS;
      if (envelope ? envelope.q === expanded.fingerprint : fits) selected = expanded;
    }
    if (priorFunderName && envelope && envelope.q !== selected.fingerprint) {
      const named = buildSearch('original', true);
      if (
        named.fingerprint === envelope.q ||
        buildSearch('legacy', true).fingerprint === envelope.q
      ) {
        selected = named;
        legacyClauses.delete(priorFunderName.index);
        funderIdentity = undefined;
        funderIsName = true;
        notices.push(
          'This cursor retains the original funder name search. Start a new walk with cursor "*" to match the Crossref Funder ID.',
        );
      }
    }
    if (continuing && funderIdentity && !funderIdentity.ror)
      notices.push(
        'This cursor walk retains literal Crossref Funder ID matching; works deposited with a ROR may be omitted.',
      );
    const checkPrevious = envelope
      ? envelope.q !== selected.fingerprint
      : selected.urlBytes > MAX_URL_CHARS ||
        (cursorMode && legacyClauses.size > 0 && !fitsWalk(selected.request.query));
    if (checkPrevious) {
      const previous = buildSearch('legacy', funderIsName);
      if (envelope ? envelope.q === previous.fingerprint : previous.urlBytes <= MAX_URL_CHARS) {
        selected = previous;
        if (legacyClauses.size) {
          const names = [...legacyClauses.values()].map(({ filter }) => filter).join(', ');
          notices.push(
            envelope
              ? `This cursor walk retains the previous query for ${names}; some matches may be omitted. To use expanded filters, start a new walk with cursor "*" and shorten the search if it still uses the previous filters.`
              : `The expanded query for ${names} leaves too little room within DataCite's URL limit. This search uses the previous filters, which can omit matches. Shorten the search to use expanded matching.`,
          );
        }
      }
    }
    const { request, fingerprint, urlBytes, queryClauses, appliedFilters, placeExact } = selected;
    if (envelope && (envelope.q !== fingerprint || (envelope.f && !funderIdentity))) {
      throw cursorMismatch();
    }
    if (placeExact) notices.push(PLACE_EXACT_NOTICE);
    if (variants.size && selected !== expanded) {
      const names = [...variants.values()]
        .filter(({ filter }) => filter !== 'place' || !placeExact)
        .map(({ filter }) => filter);
      if (names.length)
        notices.push(
          envelope
            ? `This cursor retains the original spelling for ${names.join(', ')} without punctuation variants. Start a new walk with cursor "*" and shorter inputs to include them.`
            : `Matching punctuation variants for ${names.join(', ')} would exceed DataCite's URL budget. This search uses the original spelling. Shorten the search to include variants.`,
        );
    }
    const effectiveQuery = request.query;
    const cursorFloor = envelope?.c;
    const deliveredBefore = envelope?.n ?? 0;
    ctx.enrich.echo(effectiveQuery);
    ctx.enrich({ sortApplied, appliedFilters });
    if (urlBytes > MAX_URL_CHARS) {
      const echoed = {
        ...(query !== undefined && { query: `(${query})` }),
        ...(text !== undefined && { text: queryClauses[query ? 1 : 0] }),
        ...appliedFilters,
      };
      const shares = workUrlShares(request, queryClauses, echoed);
      const { message, data } = requestTooLong('search', urlBytes, shares);
      throw continuing
        ? ctx.fail(
            'request_too_long',
            message,
            { ...data, recovery: { hint: RESTART_WALK_HINT } },
            START_CURSOR,
          )
        : ctx.fail('request_too_long', message, data);
    }
    const timeoutHint = workSearchTimeoutHint({
      hasBbox: bbox !== undefined,
      hasInclude: Boolean(input.include?.length),
      hasOtherFilters: Object.keys(appliedFilters).some(
        (key) => key !== 'place' && key !== 'bbox' && key !== 'published',
      ),
      hasPlace: place !== undefined,
      hasQuery: query !== undefined,
      hasText: text !== undefined,
      includeFacets: input.include_facets,
      limit,
      ...(input.published_from !== undefined && { publishedFrom: input.published_from }),
      ...(input.published_to !== undefined && { publishedTo: input.published_to }),
    });
    const list = await getDataCiteService().searchWorks(request, ctx, timeoutHint);
    const total = list.meta.total ?? 0;
    ctx.enrich.total(total);

    if (!cursorMode && typeof list.meta.page === 'number' && list.meta.page !== page) {
      throw ctx.fail(
        'page_ceiling',
        `DataCite served page ${list.meta.page} instead of the requested page ${page}.`,
        undefined,
        START_CURSOR,
      );
    }
    const firstCreated = Date.parse(list.data[0]?.attributes.created ?? '');
    if (cursorFloor !== undefined && firstCreated < cursorFloor) {
      throw ctx.fail(
        'invalid_cursor',
        'DataCite restarted the walk from the beginning instead of continuing it.',
        {
          recovery: {
            hint: 'Start the walk again with cursor "*"; the previous position could not be resumed.',
          },
        },
        START_CURSOR,
      );
    }

    const clients = new Map<string, RawClientResource>((list.included ?? []).map((c) => [c.id, c]));
    const works = list.data.map((record) => mapWorkRow(record, clients, bbox, input.include));
    const crossPaired = works.filter((work) => work.inBbox === false).length;
    if (crossPaired > 0) {
      const one = crossPaired === 1;
      notices.push(
        `${num(crossPaired)} of the ${num(works.length)} ${works.length === 1 ? 'work' : 'works'} on this page ${one ? 'has' : 'have'} inBbox false: ${one ? 'it' : 'they'} matched bbox only by pairing coordinates from different deposited locations or polygon vertices, and none of ${one ? 'its' : 'their'} own points, boxes, or polygons lies in or intersects the box. totalCount includes works matched this way.`,
      );
    }

    let nextPage: number | undefined;
    let nextCursor: string | undefined;
    if (cursorMode) {
      // DataCite can link a next page from the full page that ends the walk; the row count decides.
      const token = upstreamCursorToken(list.links?.next);
      const delivered = deliveredBefore + works.length;
      const lastCreated = Date.parse(list.data.at(-1)?.attributes.created ?? '');
      if (token && works.length > 0 && delivered < (list.meta.total ?? Number.POSITIVE_INFINITY)) {
        nextCursor = encodeCursor({
          t: token,
          q: fingerprint,
          c: Number.isNaN(lastCreated) ? 0 : lastCreated,
          n: delivered,
          ...(funderIdentity && { f: funderIdentity }),
        });
      }
    } else if (page * limit < total && (page + 1) * limit <= PAGE_CEILING) {
      nextPage = page + 1;
    }

    const rankedCeilingReached = !cursorMode && nextPage === undefined && page * limit < total;
    if (total === 0) {
      notices.push('No DataCite works matched.');
      const igsnToken = input.text ? bareIgsnToken(input.text) : undefined;
      if (igsnToken) {
        notices.push(
          `If this is a bare IGSN physical-sample identifier, DataCite stores IGSNs as DOI suffixes under catalog prefixes; try query doi:*/${igsnToken}.`,
        );
      }
      const unknownField = query ? unknownFieldPrefix(query) : undefined;
      if (unknownField) {
        notices.push(
          `"${singleLine(unknownField)}:" is not a DataCite field, so the query searched a field that does not exist; put plain words in text instead, or see datacite_list_reference topic query_syntax.`,
        );
      }
      if (query?.includes('\\*')) {
        notices.push(
          'The query escapes an asterisk (\\*), which matches a literal * rather than a wildcard; a query copied from content[] carries its Markdown escapes, so copy it from structuredContent or drop the backslashes.',
        );
      }
      if (filters.licenses) notices.push(licensesZeroHitNotice(filters.licenses));
      if (filters.clientIds || appliedFilters.provider_ids) {
        notices.push('Confirm the repository or provider ids with datacite_search_repositories.');
      }
      if (creatorIsName) {
        notices.push(
          "Name matching needs every token in one creator field; try a surname alone or the creator's ORCID iD.",
        );
      }
      if (funderIsName) {
        notices.push(
          "Funder-name matching needs every token in one funding reference; try one distinctive word of the name, or the funder's ROR ID or Crossref Funder ID.",
        );
      }
      if (place && !placeExact) {
        notices.push(
          'Place matching looks for the value inside deposited place names as typed, in lowercase, in uppercase, with every word capitalized, with every word capitalized except non-initial connectors (of, the, and, de, la, del, da, von, van), and with the first word capitalized; give a name with other mixed capitalization as deposited, or try one word of it.',
        );
      }
      if (bbox) {
        notices.push(
          'bbox matches only works that deposit coordinates (a point, box, or polygon). Reversed deposited longitude bounds entirely east or entirely west of zero can be missed. place reaches works that name a place without coordinates.',
        );
      }
      if (filters.minCitations !== undefined) {
        const countLabel =
          filters.minCitations === 1
            ? '1 recorded citation'
            : `${num(filters.minCitations)} recorded citations`;
        notices.push(
          `No matching work has at least ${countLabel}; most works have few or none — try lowering min_citations or using sort: most_cited.`,
        );
      }
      if (Object.keys(appliedFilters).length >= 3) {
        notices.push(
          'Several filters are ANDed together; drop one at a time to find the one excluding everything.',
        );
      }
    } else if (rankedCeilingReached) {
      notices.push(
        `Ranked pages stop at the first ${num(PAGE_CEILING)} of ${num(total)} matches; restart with cursor "*" to walk them all in registration order, or narrow the filters.`,
      );
    } else if (!cursorMode && (page - 1) * limit >= total) {
      notices.push(
        `Page ${page} is past the end of the results; at limit ${limit} the last page is ${num(Math.ceil(total / limit))}, so request that page or an earlier one.`,
      );
    }
    if (notices.length > 0) ctx.enrich.notice(notices.join(' '));

    ctx.log.info('Work search completed', { total, returned: works.length, cursorMode });
    return {
      works,
      ...(rankedCeilingReached && { rankedCeilingReached: true }),
      ...(nextPage !== undefined && { nextPage }),
      ...(nextCursor !== undefined && { nextCursor }),
      ...(input.include_facets && {
        facets: {
          resourceTypes: facetList(list.meta.resourceTypes),
          publicationYears: facetList(list.meta.published),
          repositories: facetList(list.meta.clients),
          providers: facetList(list.meta.providers),
          affiliations: facetList(list.meta.affiliations),
          fieldsOfScience: facetList(list.meta.fieldsOfScience),
          licenses: facetList(list.meta.licenses),
        },
      }),
    };
  },

  format: (result) => {
    const lines = [`**${result.works.length} works on this page**`, ''];
    for (const w of result.works) {
      lines.push(`### ${flattenInline(w.title ?? w.doi)}`);
      const repository = w.repositoryId
        ? `${w.repositoryName ? `${flattenInline(w.repositoryName)} ` : ''}(${flattenInline(w.repositoryId)})${w.providerId ? `, provider ${flattenInline(w.providerId)}` : ''}`
        : 'Not available';
      const creators =
        w.creators.length > 0
          ? `${w.creators.map(flattenInline).join('; ')}${w.creatorCount > w.creators.length ? ` +${num(w.creatorCount - w.creators.length)} more` : ''}`
          : 'Not available';
      lines.push(
        `- **DOI:** ${flattenInline(w.doi)} · **Year:** ${orNA(w.publicationYear)}${w.issued ? ` · **Issued:** ${flattenInline(w.issued)}` : ''} · **Type:** ${orNA(w.resourceTypeGeneral)}${w.resourceType ? ` (${flattenInline(w.resourceType)})` : ''} · **Version:** ${orNA(w.version)} · **Created:** ${orNA(w.created)}`,
        `- **Repository:** ${repository} · **Publisher:** ${orNA(w.publisher)}`,
        `- **Licenses:** ${w.licenses.length > 0 ? w.licenses.map(flattenInline).join(', ') : 'no license id'} · **Citations:** ${numOrNA(w.citationCount)} · **Views:** ${numOrNA(w.viewCount)} · **Downloads:** ${numOrNA(w.downloadCount)} · **Versions:** ${numOrNA(w.versionCount)}`,
        ...(w.rightsUris ? [`- **Rights URIs:** ${w.rightsUris.map(urlLink).join(', ')}`] : []),
        `- **Creators (${num(w.creatorCount)}):** ${creators}`,
        `- **Landing page:** ${w.landingUrl === undefined ? 'Not available' : urlLink(w.landingUrl)}`,
      );
      if (w.creatorIdentifiers) {
        lines.push(`- **Creator identifiers:**${w.creatorIdentifiers.length ? '' : ' none'}`);
        for (const c of w.creatorIdentifiers) {
          const parts = [
            c.name,
            c.orcid && `ORCID ${c.orcid}`,
            ...c.affiliations.map((a) => (a.rorId ? `${a.name} (ROR ${a.rorId})` : a.name)),
          ];
          lines.push(`  - ${flattenInline(parts.filter(Boolean).join('; '))}`);
        }
        if (w.creatorCount > w.creatorIdentifiers.length) {
          lines.push(
            `  - Remaining creators: datacite_get_work with doi ${flattenInline(w.doi)}, list "creators", offset ${w.creatorIdentifiers.length}.`,
          );
        }
      }
      if (w.fundingReferences) {
        lines.push(`- **Funding references:**${w.fundingReferences.length ? '' : ' none'}`);
        for (const f of w.fundingReferences) lines.push(`  - ${fundingLine(f)}`);
      }
      if (w.inBbox !== undefined) {
        lines.push(
          `- **In bbox:** ${w.inBbox ? 'yes, one of its own deposited locations lies in or intersects the box' : 'no, matched only by pairing coordinates from different deposited locations or polygon vertices'}`,
        );
      }
      if (w.withdrawal) lines.push(`- ${withdrawalLine(w.withdrawal)}`);
      if (w.descriptionSnippet) lines.push('', blockquote(w.descriptionSnippet));
      lines.push('');
    }
    if (result.facets) {
      lines.push('## Facets');
      const groups: Array<[string, typeof result.facets.licenses]> = [
        ['Resource types', result.facets.resourceTypes],
        ['Publication years', result.facets.publicationYears],
        ['Repositories', result.facets.repositories],
        ['Providers', result.facets.providers],
        ['Affiliations', result.facets.affiliations],
        ['Fields of science', result.facets.fieldsOfScience],
        ['Licenses', result.facets.licenses],
      ];
      for (const [name, buckets] of groups) {
        lines.push(
          `**${name}:** ${buckets.length > 0 ? buckets.map((b) => `${tableCell(b.id)} (${tableCell(b.title)}) — ${num(b.count)}`).join('; ') : 'none'}`,
        );
      }
      lines.push('');
    }
    if (result.nextPage !== undefined) lines.push(`**Next page:** page ${result.nextPage}`);
    if (result.nextCursor !== undefined)
      lines.push(`**Next cursor:** ${flattenInline(result.nextCursor)}`);
    if (result.rankedCeilingReached) lines.push('**Ranked ceiling reached.**');
    if (
      !result.rankedCeilingReached &&
      result.nextPage === undefined &&
      result.nextCursor === undefined
    )
      lines.push('**Last page.**');
    return [{ type: 'text', text: lines.join('\n') }];
  },
});
