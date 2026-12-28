/**
 * @fileoverview Tests for `DataCiteService` behavior above the HTTP boundary —
 * query-parse classification, the parameters every `/dois` call pins, the
 * exact-DOI record lookup — and for the service wiring `setup()` / `teardown()`
 * run: shared cache, pacer disposal, accessors, and env-derived defaults.
 * @module tests/services/datacite/datacite-service.test
 */

import { JsonRpcErrorCode, McpError } from '@cyanheads/mcp-ts-core/errors';
import { createFetchMock, createMockContext } from '@cyanheads/mcp-ts-core/testing';
import { createPacer } from '@cyanheads/mcp-ts-core/utils';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  createOverTimeCache,
  DataCiteService,
  getDataCiteService,
  MAX_URL_CHARS,
  NODE_FIELDS,
  type RepositorySearchRequest,
  repositoriesSearchUrlLength,
  requestTooLong,
  shutdownDataCiteServices,
  type WorkSearchRequest,
  worksSearchFits,
  worksSearchUrlLength,
} from '@/services/datacite/datacite-service.js';
import type { RawDoiList } from '@/services/datacite/types.js';
import { getRegistrationAgencyService } from '@/services/doi-ra/doi-ra-service.js';
import { CALL_DEADLINE_MS, createResponseCache } from '@/services/http/upstream-client.js';
import {
  doiList,
  emptyDoiList,
  fixtureJson,
  fixtureResponse,
  rateLimitResponse,
} from '../../helpers/fixtures.js';
import {
  DATACITE,
  dataCite,
  doiRa,
  fastPacer,
  hang,
  initServices,
  json,
  manualClock,
  onPath,
  param,
  requestUrls,
  TEST_VERSION,
  teardownServices,
  text,
} from '../../helpers/harness.js';

const SEARCH: WorkSearchRequest = {
  callerQuery: true,
  facets: false,
  filters: {},
  page: { number: 1 },
  query: 'titles.title:(glacier',
  size: 20,
  sort: 'relevance',
};

const services: DataCiteService[] = [];

afterEach(() => {
  for (const svc of services.splice(0)) svc.dispose();
  teardownServices();
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.resetModules();
});

function build(routes: Parameters<typeof createFetchMock>[0]) {
  const http = createFetchMock(routes);
  const svc = new DataCiteService({ fetch: http.fetch, pacer: fastPacer(), version: TEST_VERSION });
  services.push(svc);
  return { http, svc };
}

const rejection = async (promise: Promise<unknown>): Promise<McpError> => {
  const error = await promise.then(
    () => {
      throw new Error('Expected a rejection.');
    },
    (e: unknown) => e,
  );
  expect(error).toBeInstanceOf(McpError);
  return error as McpError;
};

describe('query parse errors', () => {
  const parse400 = (path: string) =>
    fixtureResponse(path, { status: 400, headers: { 'content-type': 'application/json' } });

  it('reports a parse_exception on caller query syntax as invalid_query with its position', async () => {
    const { http, svc } = build([
      { match: dataCite('/dois'), respond: parse400('datacite/errors/parse-exception-query.json') },
    ]);
    const error = await rejection(svc.searchWorks(SEARCH, createMockContext()));
    expect(error.code).toBe(JsonRpcErrorCode.ValidationError);
    expect(error.data?.reason).toBe('invalid_query');
    expect(error.message).toBe(
      'DataCite could not parse the query syntax (line 1, column 12): check for unbalanced parentheses or quotes, a dangling operator, or an unescaped reserved character.',
    );
    expect(http.calls).toHaveLength(1);
  });

  it('reads the "failed to parse" prefix as a parse error too', async () => {
    const { svc } = build([
      { match: dataCite('/dois'), respond: parse400('datacite/errors/failed-to-parse-date.json') },
    ]);
    const error = await rejection(svc.searchWorks(SEARCH, createMockContext()));
    expect(error.data?.reason).toBe('invalid_query');
    expect(error.message).toMatch(/^DataCite could not parse the query syntax: check/);
  });

  // Both paths answered the same too-complex wildcard with this body, captured live.
  it.each(['/dois', '/repositories'])(
    'reads a wildcard term too complex to run on %s as a query error, never as a bare 400',
    async (path) => {
      const { http, svc } = build([
        { match: dataCite(path), respond: parse400('datacite/errors/too-complex-query.json') },
      ]);
      const search = (callerQuery: boolean) =>
        path === '/dois'
          ? svc.searchWorks(
              { ...SEARCH, callerQuery, query: 'titles.title:*glacier*' },
              createMockContext(),
            )
          : svc.searchRepositories(
              { callerQuery, page: 1, size: 20, query: 'name:*glacier*' },
              createMockContext(),
            );
      const caller = await rejection(search(true));
      expect(caller.code).toBe(JsonRpcErrorCode.ValidationError);
      expect(caller.data?.reason).toBe('invalid_query');
      expect(caller.message).toBe(
        'DataCite declined a wildcard term in the query as too complex to run: shorten or simplify it.',
      );
      const server = await rejection(search(false));
      expect(server.code).toBe(JsonRpcErrorCode.InternalError);
      expect(server.data?.reason).toBeUndefined();
      expect(http.calls).toHaveLength(2);
    },
  );

  it.each([
    { path: '/dois', fixture: 'token-mgr-error-query.json', position: '(line 1, column 24)' },
    {
      path: '/repositories',
      fixture: 'token-mgr-error-repositories.json',
      position: '(line 1, column 19)',
    },
  ])(
    'reads a token_mgr_error lexical error from $path as a parse error too',
    async ({ path, fixture, position }) => {
      const { svc } = build([
        { match: dataCite(path), respond: parse400(`datacite/errors/${fixture}`) },
      ]);
      const search = (callerQuery: boolean) =>
        path === '/dois'
          ? svc.searchWorks({ ...SEARCH, callerQuery }, createMockContext())
          : svc.searchRepositories(
              { callerQuery, page: 1, size: 20, query: 'name:"unbalanced' },
              createMockContext(),
            );
      const caller = await rejection(search(true));
      expect(caller.code).toBe(JsonRpcErrorCode.ValidationError);
      expect(caller.data?.reason).toBe('invalid_query');
      expect(caller.message).toContain(position);
      const server = await rejection(search(false));
      expect(server.code).toBe(JsonRpcErrorCode.InternalError);
      expect(server.data?.reason).toBeUndefined();
    },
  );

  it('reports a parse error on a server-composed query as an InternalError, never invalid_query', async () => {
    const { svc } = build([
      { match: dataCite('/dois'), respond: parse400('datacite/errors/parse-exception-query.json') },
    ]);
    const error = await rejection(
      svc.searchWorks({ ...SEARCH, callerQuery: false }, createMockContext()),
    );
    expect(error.code).toBe(JsonRpcErrorCode.InternalError);
    expect(error.data?.reason).toBeUndefined();
    expect(error.message).toBe(
      'DataCite could not parse a query clause this server composed; this is a server bug, not an input error.',
    );
  });

  it('classifies repository search parse errors the same way', async () => {
    const { svc } = build([
      {
        match: dataCite('/repositories'),
        respond: parse400('datacite/errors/parse-exception-repositories.json'),
      },
    ]);
    const request = { callerQuery: true, page: 1, size: 20, query: '(glacier' };
    const caller = await rejection(svc.searchRepositories(request, createMockContext()));
    expect(caller.data?.reason).toBe('invalid_query');
    const server = await rejection(
      svc.searchRepositories({ ...request, callerQuery: false }, createMockContext()),
    );
    expect(server.code).toBe(JsonRpcErrorCode.InternalError);
  });

  it('lets any other 400 propagate with its upstream status, unclassified', async () => {
    const { http, svc } = build([
      {
        match: dataCite('/dois'),
        respond: json({ errors: [{ status: '400', title: 'Bad sort value' }] }, { status: 400 }),
      },
    ]);
    const error = await rejection(svc.searchWorks(SEARCH, createMockContext()));
    expect(error.code).toBe(JsonRpcErrorCode.InvalidParams);
    expect(error.data).toMatchObject({ status: 400 });
    expect(error.data?.reason).toBeUndefined();
    expect(http.calls).toHaveLength(1);
  });
});

describe('/dois requests', () => {
  it('requests structured publishers on every /dois call and structured affiliations outside search', async () => {
    const { http, svc } = build([{ match: dataCite('/dois'), respond: json(emptyDoiList()) }]);
    const ctx = createMockContext();
    await svc.searchWorks({ ...SEARCH, query: '*', callerQuery: false }, ctx);
    await svc.getWork('10.5061/dryad.234', ctx);
    await svc.getRecord('10.5061/dryad.234', NODE_FIELDS, ctx);
    await svc.queryRecords('doi:"10.5061/dryad.234"', NODE_FIELDS, 5, ctx);
    await svc.hydrate(['10.5061/dryad.234', '10.5061/a,b'], NODE_FIELDS, ctx);
    const urls = requestUrls(http);
    expect(urls).toHaveLength(6);
    const [search, ...recordUrls] = urls;
    expect(search?.searchParams.has('affiliation')).toBe(false);
    expect(search?.searchParams.get('fields[dois]')?.split(',')).toContain('dates');
    for (const url of recordUrls) {
      expect(url.searchParams.get('affiliation')).toBe('true');
    }
    for (const url of urls) {
      expect(url.searchParams.get('publisher')).toBe('true');
    }
  });

  it('returns the exact-DOI record with its included repository client', async () => {
    const { svc } = build([
      {
        match: dataCite('/dois'),
        respond: fixtureResponse('datacite/works/record-dryad-234.json'),
      },
    ]);
    const found = await svc.getWork('10.5061/dryad.234', createMockContext());
    expect(found?.record.id).toBe('10.5061/dryad.234');
    expect(found?.client?.id).toBe('dryad.dryad');
    expect(found?.client?.relationships?.provider?.data?.id).toBe('dryad');
  });

  it('treats a hit for a different DOI as no record', async () => {
    const other = fixtureJson<RawDoiList>('datacite/works/record-dryad-234.json');
    const { svc } = build([{ match: dataCite('/dois'), respond: json(other) }]);
    await expect(svc.getWork('10.5061/dryad.2345', createMockContext())).resolves.toBeUndefined();
    await expect(
      svc.getRecord('10.5061/dryad.2345', NODE_FIELDS, createMockContext()),
    ).resolves.toBeUndefined();
  });

  it('caches a work record past the default 1,000,000-byte ceiling, so paging its lists fetches it once', async () => {
    const list = fixtureJson<RawDoiList>('datacite/works/record-dryad-234.json');
    const record = list.data[0];
    if (!record) throw new Error('fixture holds no record');
    record.attributes.relatedIdentifiers = Array.from({ length: 20_000 }, (_, index) => ({
      relatedIdentifier: `10.5555/related.${index}`,
      relatedIdentifierType: 'DOI',
      relationType: 'IsDerivedFrom',
    }));
    const body = JSON.stringify(list);
    expect(body.length).toBeGreaterThan(1_000_000);
    expect(body.length).toBeLessThan(10_000_000);
    const { http, svc } = build([{ match: dataCite('/dois'), respond: () => json(body) }]);
    const ctx = createMockContext();
    const first = await svc.getWork('10.5061/dryad.234', ctx);
    const second = await svc.getWork('10.5061/dryad.234', ctx);
    expect(first?.record.attributes.relatedIdentifiers).toHaveLength(20_000);
    expect(second?.record.attributes.relatedIdentifiers).toHaveLength(20_000);
    expect(http.calls).toHaveLength(1);
  });

  it('returns a record without a client when the list includes none', async () => {
    const list = fixtureJson<RawDoiList>('datacite/works/record-dryad-234.json');
    delete list.included;
    const { svc } = build([{ match: dataCite('/dois'), respond: json(list) }]);
    const found = await svc.getWork('10.5061/dryad.234', createMockContext());
    expect(found?.record.id).toBe('10.5061/dryad.234');
    expect(found).not.toHaveProperty('client');
  });
});

describe('request URL length', () => {
  it('measures exactly the /dois URL each work search sends', async () => {
    const { http, svc } = build([{ match: dataCite('/dois'), respond: json(emptyDoiList()) }]);
    const requests: WorkSearchRequest[] = [
      { ...SEARCH, query: '*', callerQuery: false, sort: '-created' },
      {
        ...SEARCH,
        query: `(${'д'.repeat(40)})`,
        page: { cursor: 'T'.repeat(57) },
        facets: true,
        size: 1000,
        sort: '-download-count',
      },
      {
        ...SEARCH,
        query:
          '(glacier) AND (creators.affiliation.affiliationIdentifier:("05gq02987" OR "https://ror.org/05gq02987") OR contributors.affiliation.affiliationIdentifier:("05gq02987" OR "https://ror.org/05gq02987")) AND subjects.subject:"Ice sheets" AND provider_id:"kadq"',
        withGeoLocations: true,
        filters: {
          affiliationCountry: 'CH',
          clientIds: ['ethz.wgms', 'cern.zenodo'],
          fundedBy: '021nxhr62',
          includeFunderChildOrganizations: true,
          licenses: ['cc by 4.0'],
          minCitations: 3,
          resourceTypeIds: ['dataset', 'software'],
        },
      },
    ];
    const ctx = createMockContext();
    for (const request of requests) await svc.searchWorks(request, ctx);
    expect(requests.map(worksSearchUrlLength)).toEqual(
      http.calls.map((call) => call.request.url.length),
    );
  });

  it('sends certificate= on /dois and counts it in worksSearchUrlLength and worksSearchFits', async () => {
    const { http, svc } = build([{ match: dataCite('/dois'), respond: json(emptyDoiList()) }]);
    const request: WorkSearchRequest = {
      ...SEARCH,
      query: '*',
      callerQuery: false,
      filters: { certificates: ['CoreTrustSeal', 'DIN 31644'] },
    };
    await svc.searchWorks(request, createMockContext());
    const sent = requestUrls(http)[0];
    expect(sent?.searchParams.get('certificate')).toBe('CoreTrustSeal,DIN 31644');
    expect(sent?.search).toContain('certificate=CoreTrustSeal%2CDIN+31644');
    expect(worksSearchUrlLength(request)).toBe(sent?.href.length);

    // Measure the exact query budget so adding &certificate=CoreTrustSeal%2CDIN+31644 (38 bytes) tips over MAX_URL_CHARS.
    const emptyBase = worksSearchUrlLength({
      query: 'a',
      filters: {},
      sort: '-download-count',
      size: 1000,
      facets: true,
      page: { cursor: 'x'.repeat(512) },
    });
    const edgeQuery = 'a'.repeat(MAX_URL_CHARS - emptyBase + 1);
    expect(worksSearchFits(edgeQuery, {})).toBe(true);
    expect(worksSearchFits(edgeQuery, { certificates: ['CoreTrustSeal', 'DIN 31644'] })).toBe(
      false,
    );
  });

  it('measures exactly the /repositories URL each search or id lookup sends', async () => {
    const { http, svc } = build([
      { match: dataCite('/repositories'), respond: json({ data: [], meta: { total: 0 } }) },
    ]);
    const requests: RepositorySearchRequest[] = [
      { callerQuery: false, page: 1, size: 20 },
      {
        callerQuery: true,
        page: 3,
        size: 100,
        query: '(данные) AND subjects.subject:("Psychology")',
        repositoryTypes: ['disciplinary', 'other'],
        certificates: ['CoreTrustSeal', 'DIN 31644'],
        software: 'dataverse',
        clientType: 'repository',
        providerId: 'dryad',
      },
      { callerQuery: false, page: 1, size: 25, ids: ['dryad.dryad', 'ethz.wgms'] },
    ];
    const ctx = createMockContext();
    for (const request of requests) await svc.searchRepositories(request, ctx);
    expect(requests.map(repositoriesSearchUrlLength)).toEqual(
      http.calls.map((call) => call.request.url.length),
    );
  });

  it('names the inputs largest first, equal shares in the order given, against the 8,201-byte limit', () => {
    // The tied shares are given out of alphabetical order, so only the given order puts language first.
    expect(
      requestTooLong('search', 8202, [
        { input: 'language', bytes: 5 },
        { input: 'text', bytes: 7000 },
        { input: 'creator', bytes: 5 },
      ]),
    ).toEqual({
      message:
        'This search would send DataCite an 8,202-byte request URL; DataCite refuses URLs over 8,201 bytes. Shorten `text` (7,000 bytes), `language` (5 bytes), `creator` (5 bytes).',
      data: {
        urlBytes: 8202,
        maxUrlBytes: 8201,
        inputs: [
          { input: 'text', bytes: 7000 },
          { input: 'language', bytes: 5 },
          { input: 'creator', bytes: 5 },
        ],
      },
    });
  });

  it('names a trace input it carries rather than one to shorten, since a DOI cannot be shortened', () => {
    expect(requestTooLong('trace', 8257, [{ input: 'doi', bytes: 7600 }]).message).toBe(
      'This trace would send DataCite an 8,257-byte request URL; DataCite refuses URLs over 8,201 bytes. It carries `doi` (7,600 bytes).',
    );
  });

  it.each([
    [9417, 'a 9,417'],
    [11_945, 'an 11,945'],
    [12_282, 'a 12,282'],
    [18_569, 'an 18,569'],
    [80_001, 'an 80,001'],
    [180_000, 'a 180,000'],
    [1_100_000, 'a 1,100,000'],
    [11_000_000, 'an 11,000,000'],
  ])('reads %i bytes aloud as "%s", naming the call it fails', (urlBytes, spoken) => {
    expect(requestTooLong('trace', urlBytes, [{ input: 'doi', bytes: 1 }]).message).toContain(
      `This trace would send DataCite ${spoken}-byte request URL;`,
    );
  });
});

describe('hydrate batching', () => {
  /** A `/dois` page holding `dois` as upper-case records, the case the upstream may answer in. */
  const answer = (dois: readonly string[]) =>
    json(
      doiList(
        dois.map((doi) => ({
          id: doi.toUpperCase(),
          type: 'dois',
          attributes: { doi: doi.toUpperCase() },
        })),
      ),
    );

  it('batches ids= at 10, sends comma DOIs through a doi: query, and keys records by lowercase DOI', async () => {
    const plain = Array.from({ length: 60 }, (_, i) => `10.5555/n${i}`);
    const comma = ['10.5555/a,b', '10.5555/c,d'];
    const commaQuery = 'doi:("10.5555/a,b" OR "10.5555/c,d")';
    const { http, svc } = build([
      {
        match: dataCite('/dois', (url) => url.searchParams.has('ids')),
        respond: (request) =>
          answer((new URL(request.url).searchParams.get('ids') ?? '').split(',')),
      },
      {
        match: dataCite('/dois', param('query', commaQuery)),
        respond: answer([...comma, '10.5555/unrequested']),
      },
    ]);
    const { records, unanswered } = await svc.hydrate(
      [...plain, ...comma],
      NODE_FIELDS,
      createMockContext(),
    );

    const urls = requestUrls(http);
    expect(urls).toHaveLength(7);
    const idsUrls = urls.filter((url) => url.searchParams.has('ids'));
    expect(idsUrls.map((url) => url.searchParams.get('ids'))).toEqual(
      Array.from({ length: 6 }, (_, i) => plain.slice(i * 10, i * 10 + 10).join(',')),
    );
    expect(idsUrls.map((url) => url.searchParams.get('page[size]'))).toEqual(Array(6).fill('10'));
    const byQuery = urls.find((url) => url.searchParams.has('query'));
    expect(Object.fromEntries(byQuery?.searchParams ?? [])).toEqual({
      query: commaQuery,
      sort: '-created',
      'page[size]': '2',
      'fields[dois]': NODE_FIELDS,
      affiliation: 'true',
      publisher: 'true',
    });
    expect([...records.keys()]).toEqual([...plain, ...comma]);
    expect(records.get('10.5555/a,b')?.id).toBe('10.5555/A,B');
    expect(unanswered.size).toBe(0);
  });

  it('makes no request for an empty batch', async () => {
    const { http, svc } = build([]);
    await expect(svc.hydrate([], NODE_FIELDS, createMockContext())).resolves.toEqual({
      records: new Map(),
      unanswered: new Set(),
    });
    expect(http.calls).toHaveLength(0);
  });

  it('characterizes default queryRecords retries (3 attempts on 503)', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    const { http, svc } = build([
      { match: dataCite('/dois'), respond: () => json({ errors: [] }, { status: 503 }) },
    ]);
    const pending = rejection(
      svc.queryRecords('doi:"10.5061/dryad.234"', NODE_FIELDS, 10, createMockContext()),
    );
    await vi.advanceTimersByTimeAsync(10_000);
    const error = await pending;
    expect(error.code).toBe(JsonRpcErrorCode.ServiceUnavailable);
    expect(http.calls).toHaveLength(3);
  });

  it('characterizes hydrate with a future deadline: single attempt on 503 marks unanswered while 429 still throws', async () => {
    const { http, svc } = build([
      {
        match: dataCite('/dois', (url) => url.searchParams.get('ids') === '10.5555/outage'),
        respond: () => json({ errors: [] }, { status: 503 }),
      },
      {
        match: dataCite('/dois', (url) => url.searchParams.get('ids') === '10.5555/limited'),
        respond: () => rateLimitResponse(),
      },
    ]);
    const ctx = createMockContext();
    const degraded = await svc.hydrate(['10.5555/outage'], NODE_FIELDS, ctx, Date.now() + 30_000);
    expect(degraded.records.size).toBe(0);
    expect([...degraded.unanswered]).toEqual(['10.5555/outage']);
    expect(http.calls).toHaveLength(1);

    const limited = await rejection(
      svc.hydrate(['10.5555/limited'], NODE_FIELDS, ctx, Date.now() + 30_000),
    );
    expect(limited.code).toBe(JsonRpcErrorCode.RateLimited);
    expect(limited.data?.reason).toBe('rate_limited');
  });

  it('returns all DOIs unanswered with zero HTTP requests when hydrate deadline <= Date.now()', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    const now = Date.now();
    const { http, svc } = build([
      { match: dataCite('/dois'), respond: () => json(emptyDoiList()) },
    ]);
    const ctx = createMockContext();
    const atNow = await svc.hydrate(['10.5555/a', '10.5555/b,c'], NODE_FIELDS, ctx, now);
    expect(atNow.records.size).toBe(0);
    expect([...atNow.unanswered]).toEqual(['10.5555/a', '10.5555/b,c']);
    const inPast = await svc.hydrate(['10.5555/a'], NODE_FIELDS, ctx, now - 5_000);
    expect(inPast.records.size).toBe(0);
    expect([...inPast.unanswered]).toEqual(['10.5555/a']);
    expect(http.calls).toHaveLength(0);

    // Caller cancellation still rejects even when the deadline is already elapsed.
    const abort = new AbortController();
    abort.abort(new DOMException('Caller cancelled', 'AbortError'));
    const cancelledCtx = createMockContext({ signal: abort.signal });
    await expect(
      svc.hydrate(['10.5555/a'], NODE_FIELDS, cancelledCtx, now - 5_000),
    ).rejects.toThrow('Caller cancelled');
  });

  it('forwards optional attempts and signal on queryRecords', async () => {
    let capturedSignal: AbortSignal | undefined;
    const { http, svc } = build([
      {
        match: dataCite('/dois', param('query', 'doi:"10.5555/once"')),
        respond: () => json({ errors: [] }, { status: 503 }),
      },
      {
        match: dataCite('/dois', param('query', 'doi:"10.5555/hang"')),
        respond: (request) => {
          capturedSignal = request.signal;
          return hang(request);
        },
      },
    ]);
    const ctx = createMockContext();
    const err = await rejection(
      svc.queryRecords('doi:"10.5555/once"', NODE_FIELDS, 100, ctx, { attempts: 1 }),
    );
    expect(err.code).toBe(JsonRpcErrorCode.ServiceUnavailable);
    expect(http.calls).toHaveLength(1);

    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    const sibling = new AbortController();
    const pending = svc.queryRecords('doi:"10.5555/hang"', NODE_FIELDS, 10, ctx, {
      attempts: 1,
      signal: sibling.signal,
    });
    await vi.advanceTimersByTimeAsync(0);
    sibling.abort(new DOMException('Sibling failed', 'AbortError'));
    await expect(pending).rejects.toThrow('Sibling failed');
    expect(capturedSignal?.aborted).toBe(true);
  });

  it('forwards optional signal on hydrate so aborting it cancels in-flight batches instead of marking unanswered', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    let capturedSignal: AbortSignal | undefined;
    const { svc } = build([
      {
        match: dataCite('/dois'),
        respond: (request) => {
          capturedSignal = request.signal;
          return hang(request);
        },
      },
    ]);
    const ctx = createMockContext();
    const sibling = new AbortController();
    const pending = svc.hydrate(
      ['10.5555/hang'],
      NODE_FIELDS,
      ctx,
      Date.now() + 30_000,
      sibling.signal,
    );
    await vi.advanceTimersByTimeAsync(0);
    sibling.abort(new DOMException('Sibling failed', 'AbortError'));
    await expect(pending).rejects.toThrow('Sibling failed');
    expect(capturedSignal?.aborted).toBe(true);
  });
});

describe('service wiring', () => {
  it('retains the exact negotiated URL including the MIME path, whole encoded DOI, and parameters', async () => {
    const { svc, http } = build([
      {
        match: dataCite('/dois/text/x-bibliography/10.5555%2Fa%2Fb'),
        respond: new Response('citation'),
      },
    ]);
    const result = await svc.negotiate(
      '10.5555/a/b',
      'text/x-bibliography',
      { style: 'ieee', locale: 'de-DE' },
      createMockContext(),
    );
    expect(result).toEqual({
      status: 200,
      body: 'citation',
      downloadUrl:
        'https://api.datacite.org/dois/text/x-bibliography/10.5555%2Fa%2Fb?style=ieee&locale=de-DE',
    });
    expect(requestUrls(http).map((url) => url.href)).toEqual([
      'https://api.datacite.org/dois/text/x-bibliography/10.5555%2Fa%2Fb?style=ieee&locale=de-DE',
    ]);
  });
  it('throws from both accessors before init and after shutdown', async () => {
    vi.resetModules();
    const fresh = await import('@/services/datacite/datacite-service.js');
    const freshRa = await import('@/services/doi-ra/doi-ra-service.js');
    expect(() => fresh.getDataCiteService()).toThrow(
      'DataCiteService not initialized — call initDataCiteServices() in setup()',
    );
    expect(() => freshRa.getRegistrationAgencyService()).toThrow(
      'RegistrationAgencyService not initialized — call initDataCiteServices() in setup()',
    );

    initServices();
    expect(getDataCiteService()).toBeInstanceOf(DataCiteService);
    expect(getRegistrationAgencyService()).toBeDefined();
    shutdownDataCiteServices();
    expect(() => getDataCiteService()).toThrow('not initialized');
    expect(() => getRegistrationAgencyService()).toThrow('not initialized');
  });

  it('builds both services over one shared response cache', async () => {
    const { cache } = initServices([
      {
        match: dataCite('/dois'),
        respond: fixtureResponse('datacite/works/record-dryad-234.json'),
      },
      { match: doiRa('10.1038/nature12373'), respond: fixtureResponse('doi-ra/crossref.json') },
    ]);
    const ctx = createMockContext();
    await getDataCiteService().getRecord('10.5061/dryad.234', NODE_FIELDS, ctx);
    await getRegistrationAgencyService().classifyMiss('10.1038/nature12373', ctx);
    expect(cache.get('https://doi.org/ra/10.1038%2Fnature12373')).toMatchObject({ status: 200 });
    const doisKey = `${DATACITE}/dois?${new URLSearchParams([
      ['query', 'doi:"10.5061/dryad.234"'],
      ['sort', '-created'],
      ['fields[dois]', NODE_FIELDS],
      ['affiliation', 'true'],
      ['publisher', 'true'],
      ['page[size]', '1'],
    ])}`;
    expect(cache.get(doisKey)).toMatchObject({ status: 200 });
  });

  it('disposes both pacers on shutdown and on re-init', async () => {
    const first = initServices();
    const second = initServices();
    await expect(first.pacer.run(async () => 'ran')).rejects.toMatchObject({
      code: JsonRpcErrorCode.RequestCancelled,
    });
    await expect(first.raPacer.run(async () => 'ran')).rejects.toMatchObject({
      code: JsonRpcErrorCode.RequestCancelled,
    });
    await expect(second.pacer.run(async () => 'ran')).resolves.toBe('ran');
    shutdownDataCiteServices();
    await expect(second.pacer.run(async () => 'ran')).rejects.toMatchObject({
      code: JsonRpcErrorCode.RequestCancelled,
    });
    await expect(second.raPacer.run(async () => 'ran')).rejects.toMatchObject({
      code: JsonRpcErrorCode.RequestCancelled,
    });
  });

  it('reads the contact email from DATACITE_CONTACT_EMAIL, and an explicit option wins', async () => {
    vi.resetModules();
    vi.stubEnv('DATACITE_CONTACT_EMAIL', 'env@example.org');
    const wiring = await import('@/services/datacite/datacite-service.js');
    const ra = await import('@/services/doi-ra/doi-ra-service.js');
    const http = createFetchMock([
      { match: onPath(DATACITE, '/dois'), respond: json(emptyDoiList()) },
      { match: doiRa('10.1038/nature12373'), respond: fixtureResponse('doi-ra/crossref.json') },
    ]);
    const agents = async (options: { contactEmail?: string }) => {
      const seen = http.calls.length;
      wiring.initDataCiteServices({
        fetch: http.fetch,
        pacer: fastPacer(),
        raPacer: fastPacer(),
        version: TEST_VERSION,
        ...options,
      });
      const ctx = createMockContext();
      await wiring.getDataCiteService().getRecord('10.5061/dryad.234', NODE_FIELDS, ctx);
      await ra.getRegistrationAgencyService().classifyMiss('10.1038/nature12373', ctx);
      wiring.shutdownDataCiteServices();
      return http.calls.slice(seen).map((call) => call.request.headers.get('user-agent'));
    };
    const suffix = (email: string) =>
      `(+https://github.com/cyanheads/datacite-mcp-server; mailto:${email})`;
    expect(await agents({})).toEqual([
      expect.stringContaining(suffix('env@example.org')),
      expect.stringContaining(suffix('env@example.org')),
    ]);
    expect(await agents({ contactEmail: 'option@example.org' })).toEqual([
      expect.stringContaining(suffix('option@example.org')),
      expect.stringContaining(suffix('option@example.org')),
    ]);
  });

  it('sizes the default pacer from DATACITE_MAX_REQUESTS_PER_5MIN', async () => {
    vi.resetModules();
    vi.stubEnv('DATACITE_CONTACT_EMAIL', '');
    vi.stubEnv('DATACITE_MAX_REQUESTS_PER_5MIN', '50');
    const wiring = await import('@/services/datacite/datacite-service.js');
    const http = createFetchMock([
      { match: onPath(DATACITE, '/dois'), respond: json(emptyDoiList()) },
    ]);
    wiring.initDataCiteServices({ fetch: http.fetch, version: TEST_VERSION });
    const svc = wiring.getDataCiteService();
    const ctx = createMockContext();
    const calls = Array.from({ length: 51 }, (_, n) =>
      svc.getRecord(`10.5555/item.${n}`, NODE_FIELDS, ctx).catch((e: unknown) => e),
    );
    const last = (await calls[50]) as McpError;
    expect(last.data?.reason).toBe('rate_limited');
    expect(last.data?.retryAfter).toBeGreaterThanOrEqual(299);
    wiring.shutdownDataCiteServices();
    await Promise.all(calls);
  });
});

describe('getOverTime', () => {
  const singleDoiDoc = (
    doi: string,
    attributes: Record<string, unknown> = {
      citationsOverTime: [{ year: '2025', total: 12 }],
      viewsOverTime: [{ yearMonth: '2025-01', total: 40 }],
      downloadsOverTime: [{ yearMonth: '2025-01', total: 15 }],
    },
  ) => ({
    data: { id: doi, type: 'dois', attributes: { doi, ...attributes } },
  });

  it('encodes /, #, and literal % in /dois/{doi}, caches normalized OverTime for 15 min, and excludes raw bodies from shared HTTP cache', async () => {
    const clock = manualClock();
    const cache = createResponseCache({ now: clock.now });
    const overTimeCache = createOverTimeCache({ now: clock.now });
    expect(overTimeCache.name).toBe('datacite-over-time');

    const dois = [
      '10.15468/ab3s5x',
      '10.15475/dhz/kfn/1914/1/2#page-8',
      '10.18716/nmrshiftdb2/60004113/mrc_methanol-d4%20%28cd3od%29',
    ];
    const largePadding = 'x'.repeat(1_200_000);
    const http = createFetchMock([
      {
        match: dataCite(`/dois/${encodeURIComponent(dois[0]!)}`),
        respond: () =>
          json({
            data: {
              id: dois[0],
              type: 'dois',
              attributes: {
                doi: dois[0],
                xml: largePadding,
                citationsOverTime: [
                  { year: '2019', total: 832 },
                  { year: '2020', total: 29_839 },
                ],
                viewsOverTime: [],
                downloadsOverTime: [],
              },
            },
          }),
      },
      {
        match: dataCite(`/dois/${encodeURIComponent(dois[1]!)}`),
        respond: () =>
          json(
            singleDoiDoc(dois[1]!, {
              citationsOverTime: [],
              viewsOverTime: [],
              downloadsOverTime: [],
            }),
          ),
      },
      {
        match: dataCite(`/dois/${encodeURIComponent(dois[2]!)}`),
        respond: () =>
          json(
            singleDoiDoc(dois[2]!, {
              citationsOverTime: [],
              viewsOverTime: [],
              downloadsOverTime: [],
            }),
          ),
      },
    ]);
    const svc = new DataCiteService({
      fetch: http.fetch,
      cache,
      overTimeCache,
      pacer: fastPacer(),
      version: TEST_VERSION,
    });
    services.push(svc);
    const ctx = createMockContext();

    // Large (>1 MB) and small (<1 MB) single-DOI bodies both stay out of the shared HTTP cache.
    const first = await svc.getOverTime('10.15468/AB3S5X', ctx);
    expect(first).toEqual({
      ok: true,
      overTime: {
        citations: [
          { year: 2019, total: 832 },
          { year: 2020, total: 29_839 },
        ],
        views: [],
        downloads: [],
      },
    });
    expect(await svc.getOverTime(dois[1]!, ctx)).toEqual({
      ok: true,
      overTime: { citations: [], views: [], downloads: [] },
    });
    expect(await svc.getOverTime(dois[2]!, ctx)).toEqual({
      ok: true,
      overTime: { citations: [], views: [], downloads: [] },
    });
    expect(http.calls).toHaveLength(3);
    expect(requestUrls(http).map((u) => u.pathname)).toEqual([
      '/dois/10.15468%2Fab3s5x',
      '/dois/10.15475%2Fdhz%2Fkfn%2F1914%2F1%2F2%23page-8',
      '/dois/10.18716%2Fnmrshiftdb2%2F60004113%2Fmrc_methanol-d4%2520%2528cd3od%2529',
    ]);
    expect(cache.size).toBe(0);
    expect(overTimeCache.size).toBe(3);
    // Compact normalized cache bytes stay tiny even though raw body was >1.2 MB.
    expect(overTimeCache.bytes).toBeLessThan(2048);

    // Repeat call within 15 minutes hits overTimeCache with 0 requests, and mutating a returned
    // value cannot poison the cached entry.
    clock.advance(14 * 60_000);
    const cached = await svc.getOverTime(dois[0]!, ctx);
    expect(cached).toEqual(first);
    if (cached.ok) {
      cached.overTime.citations.push({ year: 2099, total: 999 });
      cached.overTime.views.push({ yearMonth: '2099-01', total: 999 });
    }
    const afterMutation = await svc.getOverTime(dois[0]!, ctx);
    expect(afterMutation).toEqual(first);
    expect(http.calls).toHaveLength(3);

    // Past 15-minute TTL, it fetches fresh.
    clock.advance(2 * 60_000);
    const refreshed = await svc.getOverTime(dois[0]!, ctx);
    expect(refreshed).toEqual(first);
    expect(http.calls).toHaveLength(4);
    expect(cache.size).toBe(0);
  });

  it('caps concurrent optional fetches at 2, leaves >=4 of 6 pacer slots free for getWork, and allows cached hits while saturated', async () => {
    const releases: Array<() => void> = [];
    const started: string[] = [];
    const onStarted: Array<() => void> = [];
    const waitForStarted = (count: number) =>
      started.length >= count
        ? Promise.resolve()
        : new Promise<void>((resolve) => {
            onStarted.push(() => {
              if (started.length >= count) resolve();
            });
          });
    const http = createFetchMock([
      {
        match: dataCite('/dois'),
        respond: (req) => {
          const q = new URL(req.url).searchParams.get('query') ?? '';
          const match = /doi:"([^"]+)"/.exec(q);
          const doi = match?.[1] ?? '10.5555/req';
          return json(doiList([{ id: doi, type: 'dois', attributes: { doi } }]));
        },
      },
      {
        match: (req) => new URL(req.url).pathname.startsWith('/dois/10.5555%2Fslow-'),
        respond: (req) =>
          new Promise<Response>((resolve) => {
            started.push(new URL(req.url).pathname);
            releases.push(() =>
              resolve(
                json(
                  singleDoiDoc('10.5555/slow', {
                    citationsOverTime: [{ year: '2026', total: 1 }],
                    viewsOverTime: [],
                    downloadsOverTime: [],
                  }),
                ),
              ),
            );
            for (const notify of [...onStarted]) notify();
          }),
      },
      {
        match: dataCite('/dois/10.5555%2Fcached'),
        respond: () => json(singleDoiDoc('10.5555/cached')),
      },
    ]);
    const pacer = createPacer({
      name: 'datacite-slots',
      limits: [{ requests: 1000, perMs: 60_000 }],
      maxConcurrent: 6,
    });
    const svc = new DataCiteService({ fetch: http.fetch, pacer, version: TEST_VERSION });
    services.push(svc);
    const ctx = createMockContext();

    // Prime one cached DOI before saturating.
    expect((await svc.getOverTime('10.5555/cached', ctx)).ok).toBe(true);

    // Hold 2 concurrent optional fetches open.
    const p1 = svc.getOverTime('10.5555/slow-1', ctx);
    const p2 = svc.getOverTime('10.5555/slow-2', ctx);
    await waitForStarted(2);
    expect(started).toHaveLength(2);

    // 3rd concurrent uncached optional fetch degrades immediately without issuing a request or caching failure.
    const p3 = await svc.getOverTime('10.5555/slow-3', ctx);
    expect(p3).toEqual({ ok: false, reason: 'saturated' });
    expect(started).toHaveLength(2);
    expect(svc.overTimeCache.get('10.5555/slow-3')).toBeUndefined();

    // Already-cached DOI still succeeds immediately while saturated.
    expect((await svc.getOverTime('10.5555/cached', ctx)).ok).toBe(true);

    // 4 concurrent required getWork calls succeed immediately in the 4 free pacer slots.
    const required = await Promise.all(
      [1, 2, 3, 4].map((n) => svc.getWork(`10.5555/req-${n}`, ctx)),
    );
    expect(required.every((r) => r !== undefined)).toBe(true);

    // Release the 2 held fetches; previously saturated DOI now fetches and succeeds.
    for (const release of releases) release();
    expect((await p1).ok).toBe(true);
    expect((await p2).ok).toBe(true);

    const retry = svc.getOverTime('10.5555/slow-3', ctx);
    await waitForStarted(3);
    expect(started).toHaveLength(3);
    releases[2]?.();
    expect((await retry).ok).toBe(true);
  });

  it.each([
    { label: 'HTTP 500', respond: () => json({ errors: [{ status: '500' }] }, { status: 500 }) },
    { label: 'HTTP 503', respond: () => json({ errors: [{ status: '503' }] }, { status: 503 }) },
    {
      label: 'HTTP 404 (Crossref linking copy)',
      respond: () => json({ errors: [{ status: '404' }] }, { status: 404 }),
    },
    { label: 'HTTP 400', respond: () => json({ errors: [{ status: '400' }] }, { status: 400 }) },
    { label: 'HTTP 403', respond: () => json({ errors: [{ status: '403' }] }, { status: 403 }) },
    {
      label: 'HTTP 302 redirect',
      respond: () =>
        new Response(null, { status: 302, headers: { location: 'https://evil.example/doi' } }),
    },
    {
      label: 'HTML 200 body',
      respond: () => text('<!DOCTYPE html><html><body>Maintenance</body></html>'),
    },
    { label: 'malformed JSON', respond: () => text('{not-valid-json') },
    { label: 'missing data object', respond: () => json({}) },
    { label: 'null data', respond: () => json({ data: null }) },
    { label: 'array data', respond: () => json({ data: [] }) },
    {
      label: 'missing attributes',
      respond: () => json({ data: { id: '10.5555/fail', type: 'dois' } }),
    },
    { label: 'network error', respond: () => Promise.reject(new TypeError('fetch failed')) },
    {
      label: '>32 MB body',
      respond: () => {
        const chunk = new Uint8Array(1_000_000).fill(0x20);
        let sent = 0;
        const stream = new ReadableStream<Uint8Array>({
          pull(controller) {
            if (sent >= 34) {
              controller.close();
              return;
            }
            sent += 1;
            controller.enqueue(chunk);
          },
        });
        return new Response(stream, { status: 200 });
      },
    },
  ])('degrades cleanly on $label in 1 attempt without caching the failure', async ({ respond }) => {
    const doi = '10.5555/fail';
    const path = `/dois/${encodeURIComponent(doi)}`;
    let fail = true;
    const { http, svc } = build([
      {
        match: dataCite(path),
        respond: () => (fail ? respond() : json(singleDoiDoc(doi))),
      },
    ]);
    const ctx = createMockContext();
    const first = await svc.getOverTime(doi, ctx);
    expect(first).toEqual({ ok: false, reason: 'unavailable' });
    expect(http.calls).toHaveLength(1);
    expect(svc.overTimeCache.get(doi)).toBeUndefined();

    // Subsequent call after upstream recovers succeeds.
    fail = false;
    const second = await svc.getOverTime(doi, ctx);
    expect(second.ok).toBe(true);
    expect(http.calls).toHaveLength(2);
  });

  it('bounds a hanging /dois/{doi} call at 15 s (1 attempt) and respects a shorter remaining call deadline', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    const doi = '10.5555/hang';
    const { http, svc } = build([
      { match: dataCite(`/dois/${encodeURIComponent(doi)}`), respond: hang },
    ]);

    // Full budget: degrades at 15 s, not before.
    const ctx1 = createMockContext();
    let settled1 = false;
    const p1 = svc.getOverTime(doi, ctx1).then((r) => {
      settled1 = true;
      return r;
    });
    await vi.advanceTimersByTimeAsync(14_999);
    expect(settled1).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(await p1).toEqual({ ok: false, reason: 'unavailable' });
    expect(http.calls).toHaveLength(1);
    expect(svc.overTimeCache.get(doi)).toBeUndefined();

    // Only 5 s left of the 45 s call deadline: aborts at 5 s, not 15 s.
    const ctx2 = createMockContext();
    await vi.advanceTimersByTimeAsync(CALL_DEADLINE_MS - 5_000);
    let settled2 = false;
    const p2 = svc.getOverTime(doi, ctx2).then((r) => {
      settled2 = true;
      return r;
    });
    await vi.advanceTimersByTimeAsync(4_999);
    expect(settled2).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(await p2).toEqual({ ok: false, reason: 'unavailable' });
    expect(http.calls).toHaveLength(2);

    // Already expired call deadline: degrades immediately with 0 requests.
    const ctx3 = createMockContext();
    await vi.advanceTimersByTimeAsync(CALL_DEADLINE_MS + 1);
    expect(await svc.getOverTime(doi, ctx3)).toEqual({ ok: false, reason: 'unavailable' });
    expect(http.calls).toHaveLength(2);
  });

  it('rethrows caller cancellation (mid-flight and pre-aborted even when saturated) and RateLimited (429 and pacer_shed)', async () => {
    const doi = '10.5555/rethrow';
    // 1. Mid-flight cancellation
    {
      const { svc } = build([
        { match: dataCite(`/dois/${encodeURIComponent(doi)}`), respond: hang },
      ]);
      const controller = new AbortController();
      const reason = new DOMException('Cancelled by caller.', 'AbortError');
      const pending = svc.getOverTime(doi, createMockContext({ signal: controller.signal }));
      controller.abort(reason);
      await expect(pending).rejects.toBe(reason);
    }

    // 2. Pre-aborted caller throws even when concurrency cap is full
    {
      const releases: Array<() => void> = [];
      const { svc } = build([
        {
          match: (req) => new URL(req.url).pathname.startsWith('/dois/10.5555%2Fcap-'),
          respond: () =>
            new Promise<Response>((resolve) => {
              releases.push(() => resolve(json(singleDoiDoc('10.5555/cap'))));
            }),
        },
      ]);
      const ctx = createMockContext();
      const h1 = svc.getOverTime('10.5555/cap-1', ctx);
      const h2 = svc.getOverTime('10.5555/cap-2', ctx);
      const controller = new AbortController();
      const reason = new DOMException('Already cancelled.', 'AbortError');
      controller.abort(reason);
      await expect(
        svc.getOverTime('10.5555/cap-3', createMockContext({ signal: controller.signal })),
      ).rejects.toBe(reason);
      for (const release of releases) release();
      await Promise.all([h1, h2]);
    }

    // 3. HTTP 429 rethrows RateLimited without caching
    {
      const { svc } = build([
        { match: dataCite(`/dois/${encodeURIComponent(doi)}`), respond: rateLimitResponse() },
      ]);
      const err = await rejection(svc.getOverTime(doi, createMockContext()));
      expect(err.code).toBe(JsonRpcErrorCode.RateLimited);
      expect(err.data?.reason).toBe('rate_limited');
      expect(svc.overTimeCache.get(doi)).toBeUndefined();
    }

    // 4. Pacer budget shed rethrows RateLimited
    {
      const http = createFetchMock([
        {
          match: dataCite(`/dois/${encodeURIComponent('10.5555/b1')}`),
          respond: json(singleDoiDoc('10.5555/b1')),
        },
        {
          match: dataCite(`/dois/${encodeURIComponent('10.5555/b2')}`),
          respond: json(singleDoiDoc('10.5555/b2')),
        },
      ]);
      const pacer = createPacer({
        name: 'tight',
        limits: [{ requests: 1, perMs: 5 * 60_000 }],
      });
      const svc = new DataCiteService({ fetch: http.fetch, pacer, version: TEST_VERSION });
      services.push(svc);
      const ctx = createMockContext();
      expect((await svc.getOverTime('10.5555/b1', ctx)).ok).toBe(true);
      const err = await rejection(svc.getOverTime('10.5555/b2', ctx));
      expect(err.code).toBe(JsonRpcErrorCode.RateLimited);
      expect(err.data?.reason).toBe('rate_limited');
    }
  });
});
