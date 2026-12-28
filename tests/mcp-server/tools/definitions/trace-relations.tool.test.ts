/**
 * @fileoverview Tests for `datacite_trace_relations` through its public contract
 * (`runToolContract` over a fake `fetch`): the DataCite root with own, reverse,
 * and Event Data edges merged; a journal-article root reaching DataCite works
 * through its outgoing events; depth 2; the node cap; relation-type narrowing;
 * Event Data degradation; notices; and the declared error reasons — each on
 * both `structuredContent` and `content[]`.
 * @module tests/mcp-server/tools/definitions/trace-relations.tool.test
 */

import type { z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import {
  createMockContext,
  type FetchMockHarness,
  runToolContract,
} from '@cyanheads/mcp-ts-core/testing';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { traceRelationsTool } from '@/mcp-server/tools/definitions/trace-relations.tool.js';
import { getDataCiteService } from '@/services/datacite/datacite-service.js';
import { traceRelations } from '@/services/datacite/relation-graph.js';
import type {
  RawDoiAttributes,
  RawDoiList,
  RawDoiResource,
  RawEventList,
} from '@/services/datacite/types.js';
import { RELATION_TYPE_IDS } from '@/services/reference/vocabularies.js';
import {
  doiList,
  dryad8515Part,
  dryad8515ReversePage,
  emptyDoiList,
  fixtureJson,
  fixtureResponse,
  gbifS6ctusRecord,
  linkingCopyRecord,
  rateLimitResponse,
} from '../../../helpers/fixtures.js';
import {
  contentText,
  DATACITE,
  dataCite,
  declaredSeverities,
  hang,
  initServices,
  json,
  param,
  refuseLongUrls,
  requestUrls,
  structured,
  type ToolResultLike,
  teardownServices,
  toolError,
} from '../../../helpers/harness.js';
import { markdownText } from '../../../helpers/markdown.js';

type Input = z.input<typeof traceRelationsTool.input>;
type Output = z.infer<typeof traceRelationsTool.output> & {
  cap?: number;
  edgesFound?: number;
  notice?: string;
  shown?: number;
  truncated?: boolean;
};

const ROOT = '10.5061/dryad.8515';
const PPAT = '10.1371/journal.ppat.1000446';
const PART1 = '10.5061/dryad.8515/1';
const PART2 = '10.5061/dryad.8515/2';
const ARTICLE = '10.1016/j.jag.2021.102408';

const ROOT_FIELDS =
  'doi,titles,types,publicationYear,version,citationCount,versionCount,client,relatedIdentifiers,relatedItems,referenceCount,versionOfCount,partCount,partOfCount';
const REVERSE_FIELDS =
  'doi,titles,types,publicationYear,version,citationCount,versionCount,client,relatedIdentifiers,relatedItems';
const NODE_FIELDS = 'doi,titles,types,publicationYear,version,citationCount,versionCount,client';
const NODE_WITH_RELATIONS_FIELDS = `${NODE_FIELDS},relatedIdentifiers,relatedItems`;
const CITATION_KEBAB =
  'cites,is-cited-by,references,is-referenced-by,is-supplement-to,is-supplemented-by';

afterEach(() => {
  teardownServices();
  vi.useRealTimers();
});

const run = (input: Input) => runToolContract(traceRelationsTool, input);
const output = (result: ToolResultLike) => structured<Output>(result);
const eventRecovery = (doi: string, cap: number) =>
  `To read Event Data without metadata consuming the node cap, call datacite_trace_relations with ${JSON.stringify({ doi, event_offset: 0, max_nodes: Math.max(2, cap) })} and the same filters. Upstream ordering can change between calls; only the first 10,000 ranked events are accessible.`;

/** The five stored forms of a DOI, written out as the design lists them. */
const doiForms = (doi: string) => [
  doi,
  `https://doi.org/${doi}`,
  `http://doi.org/${doi}`,
  `https://dx.doi.org/${doi}`,
  `http://dx.doi.org/${doi}`,
];

/** The reverse-relation query the design specifies for `dois`, optionally narrowed. */
const reverseQuery = (dois: string[], types?: string[]) => {
  const forms = dois
    .flatMap(doiForms)
    .map((form) => `"${form}"`)
    .join(' OR ');
  return `((relatedIdentifiers.relatedIdentifier:(${forms})${types ? ` AND relatedIdentifiers.relationType:(${types.join(' OR ')})` : ''}) OR (relatedItems.relatedItemIdentifier.relatedItemIdentifier:(${forms})${types ? ` AND relatedItems.relationType:(${types.join(' OR ')})` : ''}))`;
};

/** `/dois` routes by call shape: the exact-DOI root read, a reverse query, an `ids=` batch. */
const rootRead = (doi: string) => dataCite('/dois', param('query', `doi:"${doi}"`));
const reverseRead = (dois: string[], types?: string[]) =>
  dataCite('/dois', param('query', reverseQuery(dois, types)));
const idsRead = dataCite('/dois', (url) => url.searchParams.has('ids'));
const eventsRead = dataCite('/events');

/**
 * A fake of `/dois?ids=`: answers with the known records the batch names,
 * case-insensitively, and silently drops the rest — as the upstream does.
 */
const byIds =
  (records: RawDoiResource[]) =>
  (request: Request): Response => {
    const wanted = new Set(
      (new URL(request.url).searchParams.get('ids') ?? '').toLowerCase().split(','),
    );
    return json(doiList(records.filter((record) => wanted.has(record.id.toLowerCase()))));
  };

/**
 * A fake of a `/dois` query page: the first `page[size]` records, with `meta.total`
 * counting every match (`total`, by default the records given) — as the upstream pages.
 */
const paged =
  (records: RawDoiResource[], total = records.length) =>
  (request: Request): Response => {
    const size = Number(new URL(request.url).searchParams.get('page[size]'));
    return json(doiList(records.slice(0, size), { total }));
  };

const eventList = (events: RawEventList['data'] = []): RawEventList => ({
  data: events,
  meta: { total: events.length },
});

/** An Event Data link between two DOIs, as the upstream stores it. */
const event = (
  subj: string,
  relationTypeId: string,
  obj: string,
): RawEventList['data'][number] => ({
  id: `${subj} ${relationTypeId} ${obj}`,
  attributes: {
    'subj-id': `https://doi.org/${subj}`,
    'relation-type-id': relationTypeId,
    'obj-id': `https://doi.org/${obj}`,
    'source-id': 'crossref',
  },
});

/** A DataCite record, `client` set to a repository unless given `null`. */
const record = (
  doi: string,
  attributes: RawDoiAttributes = {},
  client: string | null = 'dryad.dryad',
): RawDoiResource => ({
  id: doi,
  type: 'dois',
  attributes: { doi, ...attributes },
  relationships: { client: { data: client === null ? null : { id: client, type: 'clients' } } },
});

/** `count` DataCite spokes each asserting IsPartOf `hub`, as the hub's reverse page returns them. */
const spokesOf = (hub: string, count: number) =>
  Array.from({ length: count }, (_, i) =>
    record(`${hub}-spoke-${String(i + 1).padStart(3, '0')}`, {
      relatedIdentifiers: [
        { relationType: 'IsPartOf', relatedIdentifier: hub, relatedIdentifierType: 'DOI' },
      ],
    }),
  );

const PPAT_COPY = linkingCopyRecord({
  doi: PPAT,
  title: 'A new malaria agent in African hominids',
  publicationYear: 2009,
  citationCount: 7,
});

/** The dryad.8515 world: recorded root and events, constructed reverse page and hydration. */
const dryad8515Routes = (hydrated: RawDoiResource[] = [PPAT_COPY]) => [
  { match: rootRead(ROOT), respond: fixtureResponse('datacite/graph/root-dryad-8515.json') },
  { match: reverseRead([ROOT]), respond: paged(dryad8515ReversePage().data) },
  { match: eventsRead, respond: fixtureResponse('datacite/graph/events-dryad-8515.json') },
  { match: idsRead, respond: byIds(hydrated) },
];

const expectToolError = (result: ToolResultLike, reason: string, code: number) => {
  const error = toolError(result);
  expect(error.code).toBe(code);
  expect(error.data?.reason).toBe(reason);
  expect(contentText(result)).toContain(`(reason ${reason}`);
  return error;
};

describe('related-item assertion paths', () => {
  it('verifies related-item pairs, deduplicates mixed lists, and applies inverse filters at both hops', async () => {
    const item = (target: string, relationType = 'IsPartOf') => ({
      relationType,
      relatedItemIdentifier: { relatedItemIdentifier: target, relatedItemIdentifierType: 'URL' },
    });
    const first = record(PART1, {
      relatedIdentifiers: [
        { relationType: 'IsPartOf', relatedIdentifier: ROOT, relatedIdentifierType: 'DOI' },
      ],
      relatedItems: [item(`https://doi.org/${ROOT.toUpperCase()}`), item(ROOT, 'Cites')],
    });
    const second = record(PART2, { relatedItems: [item(`https://doi.org/${PART1}`)] });
    const falsePositive = record(PPAT, { relatedItems: [item(ROOT, 'Cites'), item(PPAT)] });
    const { http } = initServices([
      { match: rootRead(ROOT), respond: json(doiList([record(ROOT)])) },
      {
        match: reverseRead([ROOT], ['IsPartOf']),
        respond: (request) => {
          expect(new URL(request.url).searchParams.get('fields[dois]')).toContain('relatedItems');
          return json(doiList([first, falsePositive]));
        },
      },
      {
        match: reverseRead([PART1], ['IsPartOf']),
        respond: json(doiList([second, falsePositive])),
      },
      { match: idsRead, respond: byIds([first, second]) },
    ]);
    const result = await run({
      doi: ROOT,
      depth: 2,
      relation_types: ['HasPart'],
      include_event_data: false,
    });
    const out = output(result);
    expect(out.edges).toEqual([
      { from: PART1, to: ROOT, relationType: 'IsPartOf', sources: ['reverse_metadata'] },
      { from: PART2, to: PART1, relationType: 'IsPartOf', sources: ['reverse_metadata'] },
    ]);
    expect(out.nodes.map((node) => [node.id, node.depth])).toEqual([
      [ROOT, 0],
      [PART1, 1],
      [PART2, 2],
    ]);
    expect(contentText(result)).toContain(`${PART2} —IsPartOf→ ${PART1} [reverse_metadata]`);
    expect(contentText(result)).not.toContain(`${PPAT} —`);
    expect(
      requestUrls(http).filter((url) => url.searchParams.get('query')?.includes('relatedItems')),
    ).toHaveLength(2);
  });

  it('counts heavy relatedItems against the first-page reverse bound', async () => {
    const records = Array.from({ length: 10 }, (_, i) =>
      record(`${PART1}-${i}`, {
        relatedItems: Array.from({ length: 1001 }, () => ({
          relationType: 'IsPartOf',
          relatedItemIdentifier: { relatedItemIdentifier: ROOT, relatedItemIdentifierType: 'DOI' },
        })),
      }),
    );
    const { http } = initServices([
      { match: rootRead(ROOT), respond: json(doiList([record(ROOT)])) },
      { match: reverseRead([ROOT]), respond: paged(records, 100) },
    ]);
    const result = await run({ doi: ROOT, include_event_data: false });
    expect(output(result).coverage.reverseMetadata).toMatchObject({ fetched: 10, total: 100 });
    expect(output(result).notice).toContain('10,010 related identifiers');
    expect(output(result).notice).toContain(
      'relatedItems.relatedItemIdentifier.relatedItemIdentifier',
    );
    expect(contentText(result)).toContain(output(result).notice);
    expect(
      requestUrls(http).filter((url) => url.searchParams.get('query') === reverseQuery([ROOT])),
    ).toHaveLength(1);
  });
  it('characterizes own related items and mixed-list deduplication on both surfaces', async () => {
    initServices([
      {
        match: rootRead(ROOT),
        respond: json(
          doiList([
            record(ROOT, {
              relatedIdentifiers: [
                { relationType: 'HasPart', relatedIdentifier: PART1, relatedIdentifierType: 'DOI' },
              ],
              relatedItems: [
                {
                  relationType: 'HasPart',
                  relatedItemIdentifier: {
                    relatedItemIdentifier: `https://doi.org/${PART1}`,
                    relatedItemIdentifierType: 'URL',
                  },
                },
              ],
            }),
          ]),
        ),
      },
      { match: reverseRead([ROOT]), respond: json(emptyDoiList()) },
      { match: idsRead, respond: byIds([]) },
    ]);
    const result = await run({ doi: ROOT, include_event_data: false });
    expect(output(result).edges).toEqual([
      { from: ROOT, to: PART1, relationType: 'HasPart', sources: ['metadata'] },
    ]);
    expect(contentText(result)).toContain(`${ROOT} —HasPart→ ${PART1} [metadata]`);
  });
});

describe('Event Data offset continuations', () => {
  it('offers offset zero when default totals are absent but upstream advertises another page', async () => {
    initServices([
      { match: rootRead(ROOT), respond: json(doiList([record(ROOT)])) },
      { match: reverseRead([ROOT]), respond: json(emptyDoiList()) },
      {
        match: eventsRead,
        respond: json({
          data: Array.from({ length: 100 }, () => event(ROOT, 'cites', PPAT)),
          meta: { page: 1 },
          links: { next: 'https://api.datacite.org/events?page[number]=2' },
        }),
      },
      { match: idsRead, respond: byIds([]) },
    ]);
    const result = await run({ doi: ROOT });
    expect(output(result).notice).toContain('"event_offset":0');
    expect(output(result).coverage.eventData.hasNextPage).toBe(true);
    expect(contentText(result)).toContain('"event_offset":0');
    expect(contentText(result)).toContain('hasNextPage true');
  });

  it.each([{ rows: [] }, { rows: [event(ROOT, 'cites', PPAT)] }])(
    'does not exhaust an inconsistent in-range page with $rows',
    async ({ rows }) => {
      initServices(
        offsetRoutes({
          data: rows,
          meta: { total: 273, page: 2, 'total-pages': 3 },
          links: { next: 'next' },
        }),
      );
      const result = await run({ doi: ROOT, event_offset: 100 });
      expect(output(result).coverage.eventData.status).toBe('unavailable');
      expect(output(result).coverage.eventData.nextEventOffset).toBeUndefined();
      expect(output(result).coverage.eventData.progress).toBeUndefined();
      expect(contentText(result)).toContain('retry the same event_offset');
      expect(contentText(result)).not.toContain('progress exhausted');
      expect(contentText(result)).not.toContain('No relations');
    },
  );
  const offsetRoutes = (list: RawEventList) => [
    { match: rootRead(ROOT), respond: json(doiList([record(ROOT)])) },
    { match: eventsRead, respond: json(list) },
    { match: idsRead, respond: byIds([]) },
  ];

  it('treats an unknown-total ranked ceiling as a ceiling even without a next link', async () => {
    initServices(
      offsetRoutes({
        data: Array.from({ length: 100 }, () => event(ROOT, 'cites', PPAT)),
        meta: { page: 100, 'total-pages': 100 },
        links: { next: null },
      }),
    );
    const result = await run({ doi: ROOT, event_offset: 9900 });
    expect(output(result).coverage.eventData.progress).toBe('ceiling');
    expect(output(result).coverage.eventData.nextEventOffset).toBeUndefined();
    expect(contentText(result)).toContain('not exhaustion');
  });

  it('treats a short unknown-total page with a next link as unavailable', async () => {
    initServices(offsetRoutes({ data: [], meta: { page: 2 }, links: { next: 'next' } }));
    const result = await run({ doi: ROOT, event_offset: 100 });
    expect(output(result).coverage.eventData.status).toBe('unavailable');
    expect(output(result).coverage.eventData.progress).toBeUndefined();
    expect(contentText(result)).toContain('retry the same event_offset');
  });

  it('keeps incoming event direction when filtering from the root side', async () => {
    initServices(
      offsetRoutes(eventList([event(PPAT, 'cites', ROOT), event(ROOT, 'cites', ARTICLE)])),
    );
    const result = await run({
      doi: ROOT,
      event_offset: 0,
      relation_types: ['IsCitedBy'],
      max_nodes: 2,
    });
    expect(output(result).edges).toEqual([
      {
        from: PPAT,
        to: ROOT,
        relationType: 'Cites',
        sources: ['event_data'],
        eventSources: ['crossref'],
      },
    ]);
    expect(output(result).coverage.eventData.progress).toBe('exhausted');
    expect(contentText(result)).toContain(`${PPAT} —Cites→ ${ROOT}`);
    expect(contentText(result)).not.toContain(`${ROOT} —Cites→ ${ARTICLE}`);
  });

  it('retries an uncertain non-DataCite endpoint at its raw position rather than skipping it', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    let answer = false;
    initServices([
      { match: rootRead(ARTICLE), respond: json(emptyDoiList()) },
      {
        match: eventsRead,
        respond: json(eventList([event(ARTICLE, 'cites', PPAT), event(ARTICLE, 'cites', PART1)])),
      },
      {
        match: idsRead,
        respond: (request) =>
          !answer && new URL(request.url).searchParams.get('ids')?.includes(PPAT)
            ? hang(request)
            : byIds([record(PPAT), record(PART1)])(request),
      },
    ]);
    const pending = run({ doi: ARTICLE, event_offset: 0, depth: 2 });
    await vi.advanceTimersByTimeAsync(20_000);
    const first = await pending;
    expect(output(first).edges).toEqual([]);
    expect(output(first).coverage.eventData).toMatchObject({
      progress: 'blocked',
      nextEventOffset: 0,
      kept: 0,
    });
    expect(contentText(first)).toContain('retry nextEventOffset before advancing');
    answer = true;
    const retried = await run({ doi: ARTICLE, event_offset: 0 });
    expect(output(retried).edges.map((edge) => edge.to)).toEqual([PPAT, PART1]);
    expect(output(retried).coverage.eventData.progress).toBe('exhausted');
    expect(contentText(retried)).toContain(`${ARTICLE} —Cites→ ${PPAT}`);
  });

  it('preserves root-side direction, provenance and non-DataCite exclusions', async () => {
    initServices([
      { match: rootRead(ARTICLE), respond: json(emptyDoiList()) },
      {
        match: eventsRead,
        respond: json(
          eventList([
            event(PART1, 'cites', ARTICLE),
            event(ARTICLE, 'cites', PPAT),
            event(ARTICLE, 'cites', PART1),
            event(ARTICLE, 'cites', PART1),
            { id: 'malformed', attributes: { 'obj-id': `https://doi.org/${PART2}` } },
          ]),
        ),
      },
      { match: idsRead, respond: byIds([record(PPAT, {}, null), record(PART1)]) },
    ]);
    const result = await run({
      doi: ARTICLE,
      event_offset: 0,
      max_nodes: 2,
      relation_types: ['Cites'],
    });
    expect(output(result).edges).toEqual([
      {
        from: ARTICLE,
        to: PART1,
        relationType: 'Cites',
        sources: ['event_data'],
        eventSources: ['crossref'],
      },
    ]);
    expect(output(result).coverage.eventData).toMatchObject({ kept: 2, progress: 'exhausted' });
    expect(contentText(result)).toContain(
      `${ARTICLE} —Cites→ ${PART1} [event_data, event source crossref]`,
    );
  });

  it.each(['outage', 'clamped'])('does not claim completion when the page is %s', async (kind) => {
    initServices([
      { match: rootRead(ROOT), respond: json(doiList([record(ROOT)])) },
      {
        match: eventsRead,
        respond:
          kind === 'outage'
            ? rateLimitResponse()
            : json({ data: [], meta: { total: 150, page: 1 } }),
      },
    ]);
    const result = await run({ doi: ROOT, event_offset: 100 });
    expect(output(result).coverage.eventData).toMatchObject({ status: 'unavailable', offset: 100 });
    expect(output(result).coverage.eventData.progress).toBeUndefined();
    expect(output(result).coverage.eventData.nextEventOffset).toBeUndefined();
    expect(contentText(result)).toContain('retry the same event_offset');
  });

  it('never converts caller cancellation during the page read into degraded success', async () => {
    const controller = new AbortController();
    const started = Promise.withResolvers<void>();
    initServices([
      { match: rootRead(ROOT), respond: json(doiList([record(ROOT)])) },
      {
        match: eventsRead,
        respond: (request) => {
          started.resolve();
          return hang(request);
        },
      },
    ]);
    const pending = runToolContract(
      traceRelationsTool,
      { doi: ROOT, event_offset: 100 },
      { context: { signal: controller.signal } },
    );
    await started.promise;
    controller.abort();
    const result = await pending;
    expect(toolError(result).code).toBe(JsonRpcErrorCode.RequestCancelled);
    expect(contentText(result)).toContain('aborted');
  });

  it('walks raw first, second, last and past-end pages with duplicates and excluded events', async () => {
    const raw = Array.from({ length: 273 }, (_, i) =>
      i % 4 === 0
        ? event(PART1, 'has-part', ROOT)
        : event(ROOT, 'cites', i % 3 === 0 ? PPAT : `${ARTICLE}-${i}`),
    );
    const { http } = initServices([
      { match: rootRead(ROOT), respond: json(doiList([record(ROOT)])) },
      {
        match: eventsRead,
        respond: (request) => {
          const page = Number(new URL(request.url).searchParams.get('page[number]'));
          return json({
            data: raw.slice((page - 1) * 100, page * 100),
            meta: { total: raw.length, page, 'total-pages': 3 },
            links: { next: page < 3 ? 'next' : null },
          });
        },
      },
      { match: idsRead, respond: byIds([]) },
    ]);
    const represented = new Set<string>();
    let offset: number | undefined = 0;
    let calls = 0;
    while (offset !== undefined) {
      expect(++calls).toBeLessThan(150);
      const result = await run({
        doi: ROOT,
        event_offset: offset,
        max_nodes: 4,
        depth: 2,
        relation_types: ['Cites'],
      });
      const out = output(result);
      expect(out.coverage.ownMetadata.status).toBe('skipped');
      expect(out.coverage.reverseMetadata.status).toBe('skipped');
      expect(out.nodes.every((node) => node.depth <= 1)).toBe(true);
      expect(out.edges.every((edge) => edge.sources.join() === 'event_data')).toBe(true);
      for (const edge of out.edges) {
        represented.add(edge.to);
        expect(contentText(result)).toContain(`${edge.from} —${edge.relationType}→ ${edge.to}`);
      }
      const next = out.coverage.eventData.nextEventOffset;
      if (next !== undefined) expect(next).toBeGreaterThan(offset);
      offset = next;
    }
    expect(represented).toEqual(
      new Set(
        raw
          .filter((row) => row.attributes['relation-type-id'] === 'cites')
          .map((row) => row.attributes['obj-id']?.replace('https://doi.org/', '')),
      ),
    );
    const past = await run({ doi: ROOT, event_offset: 300 });
    expect(output(past).coverage.eventData).toMatchObject({
      page: 4,
      progress: 'exhausted',
      fetched: 0,
    });
    expect(output(past).coverage.eventData.nextEventOffset).toBeUndefined();
    expect(contentText(past)).toContain('progress exhausted');
    expect(
      requestUrls(http)
        .filter((url) => url.pathname === '/dois' && !url.searchParams.has('ids'))
        .every((url) => url.searchParams.get('query') === `doi:"${ROOT}"`),
    ).toBe(true);
  });

  it.each([
    [0, [], { total: 0, page: 1 }, undefined, 'exhausted'],
    [
      100,
      Array.from({ length: 100 }, () => event(PART1, 'has-part', ROOT)),
      { total: 250, page: 2 },
      200,
      'more',
    ],
    [
      9900,
      Array.from({ length: 100 }, () => event(ROOT, 'cites', PPAT)),
      { total: 10001, page: 100 },
      undefined,
      'ceiling',
    ],
  ] as const)(
    'reports terminal and empty-admission boundaries at offset %s',
    async (offset, rows, meta, next, progress) => {
      initServices(offsetRoutes({ data: [...rows], meta }));
      const result = await run({ doi: ROOT, event_offset: offset, max_nodes: 2 });
      expect(output(result).coverage.eventData).toMatchObject({ offset, progress });
      expect(output(result).coverage.eventData.nextEventOffset).toBe(next);
      expect(contentText(result)).toContain(`progress ${progress}`);
      if (progress === 'ceiling') expect(output(result).notice).toContain('not exhaustion');
    },
  );

  it('keeps a root-only call actionable and preserves filters in its recipe', async () => {
    initServices([
      ...offsetRoutes(eventList([event(ROOT, 'cites', PPAT)])),
      // Were this mode to read the records pointing at the root, it would find 150 and name the query.
      { match: reverseRead([ROOT], ['IsCitedBy']), respond: json(doiList([], { total: 150 })) },
    ]);
    const result = await run({
      doi: ROOT,
      event_offset: 0,
      max_nodes: 1,
      relation_types: ['Cites'],
    });
    expect(output(result).coverage.eventData.nextEventOffset).toBe(0);
    expect(output(result).notice).toContain('Raise max_nodes to at least 2');
    expect(output(result).notice).toContain('"relation_types":["Cites"]');
    expect(contentText(result)).toContain('Raise max_nodes to at least 2');
    expect(contentText(result)).not.toContain('No relations');
    // Event-Data-only mode sends no reverse query, so it names none.
    expect(output(result).coverage.reverseMetadata).toEqual({
      status: 'skipped',
      total: 0,
      fetched: 0,
    });
    expect(contentText(result)).not.toContain('datacite_search_works');
  });

  it('returns no reverseQuery from an Event-Data-only trace, which sends no reverse read', async () => {
    const query = reverseQuery([ROOT], ['IsCitedBy']);
    const { http } = initServices([
      ...offsetRoutes(eventList([event(ROOT, 'cites', PPAT)])),
      { match: reverseRead([ROOT], ['IsCitedBy']), respond: json(emptyDoiList()) },
    ]);
    const reverseReads = () =>
      requestUrls(http).filter((url) => url.searchParams.get('query') === query);
    const request = {
      root: ROOT,
      depth: 1,
      includeEventData: true,
      maxNodes: 50,
      relationTypes: ['Cites'],
    } as const;
    const eventOnly = await traceRelations(
      getDataCiteService(),
      { ...request, eventOffset: 0 },
      createMockContext(),
    );
    expect(eventOnly).not.toHaveProperty('reverseQuery');
    expect(reverseReads()).toHaveLength(0);
    // The same trace in default mode sends the query and returns it.
    const traced = await traceRelations(getDataCiteService(), request, createMockContext());
    expect(traced.reverseQuery).toBe(query);
    expect(reverseReads()).toHaveLength(1);
  });

  it.each([{ include_event_data: false }, { relation_types: ['HasVersion'] }])(
    'does not claim progress after a skipped read %j',
    async (options) => {
      initServices(offsetRoutes(eventList()));
      const result = await run({ doi: ROOT, event_offset: 100, ...options });
      expect(output(result).coverage.eventData.status).toBe('skipped');
      expect(output(result).coverage.eventData.nextEventOffset).toBeUndefined();
      expect(output(result).coverage.eventData.progress).toBeUndefined();
      expect(contentText(result)).toContain('Event Data:** skipped');
      expect(contentText(result)).not.toContain('No relations');
    },
  );

  it.each([-1, 1.5, 10000, true])(
    'rejects invalid offset %s on both error surfaces',
    async (event_offset) => {
      // Deliberately exercise wrong-type contract input.
      const result = await runToolContract(traceRelationsTool, { doi: ROOT, event_offset });
      expect(result.isError).toBe(true);
      expect(toolError(result).code).toBe(JsonRpcErrorCode.InvalidParams);
      expect(contentText(result)).toContain('event_offset');
    },
  );
  it('resumes before the next endpoint that cannot fit and emits no metadata', async () => {
    initServices([
      {
        match: rootRead(ROOT),
        respond: json(
          doiList([
            record(ROOT, {
              relatedIdentifiers: [
                { relationType: 'HasPart', relatedIdentifier: PART2, relatedIdentifierType: 'DOI' },
              ],
            }),
          ]),
        ),
      },
      { match: reverseRead([ROOT]), respond: json(emptyDoiList()) },
      {
        match: eventsRead,
        respond: json(eventList([event(ROOT, 'cites', PPAT), event(ROOT, 'cites', ARTICLE)])),
      },
      { match: idsRead, respond: byIds([]) },
    ]);
    const result = await run({ doi: ROOT, event_offset: 0, max_nodes: 2 });
    expect(result.isError).toBeFalsy();
    expect(output(result).edges).toEqual([
      {
        from: ROOT,
        to: PPAT,
        relationType: 'Cites',
        sources: ['event_data'],
        eventSources: ['crossref'],
      },
    ]);
    expect(output(result).coverage.eventData).toMatchObject({ offset: 0, nextEventOffset: 1 });
    expect(contentText(result)).toContain('nextEventOffset 1');
  });
});

describe('a DataCite root', () => {
  it('merges own, reverse, and Event Data edges and hydrates every node on both surfaces', async () => {
    const { http } = initServices(dryad8515Routes());
    const result = await run({ doi: ROOT });
    expect(result.isError).toBeFalsy();
    const out = output(result);

    expect(out.root).toEqual({
      doi: ROOT,
      isDataCiteDoi: true,
      title: 'Data from: A new malaria agent in African hominids.',
      resourceTypeGeneral: 'Dataset',
      publicationYear: 2011,
      repositoryId: 'dryad.dryad',
    });
    expect(out.nodes).toEqual([
      {
        id: ROOT,
        idType: 'DOI',
        depth: 0,
        hydrated: true,
        isDataCiteDoi: true,
        title: 'Data from: A new malaria agent in African hominids.',
        resourceTypeGeneral: 'Dataset',
        publicationYear: 2011,
        repositoryId: 'dryad.dryad',
        citationCount: 1,
        versionCount: 0,
      },
      {
        id: PPAT,
        idType: 'DOI',
        depth: 1,
        hydrated: true,
        isDataCiteDoi: false,
        title: 'A new malaria agent in African hominids',
        resourceTypeGeneral: 'Text',
        publicationYear: 2009,
        citationCount: 7,
        versionCount: 0,
      },
      ...[PART1, PART2].map((id, i) => ({
        id,
        idType: 'DOI',
        depth: 1,
        hydrated: true,
        isDataCiteDoi: true,
        title: `Data from: A new malaria agent in African hominids. — file ${i + 1}`,
        resourceTypeGeneral: 'Dataset',
        publicationYear: 2011,
        repositoryId: 'dryad.dryad',
        citationCount: 0,
        versionCount: 0,
      })),
    ]);
    expect(out.edges).toEqual([
      {
        from: ROOT,
        to: PPAT,
        relationType: 'IsCitedBy',
        sources: ['metadata', 'event_data'],
        eventSources: ['datacite-crossref'],
      },
      { from: PART1, to: ROOT, relationType: 'IsPartOf', sources: ['reverse_metadata'] },
      { from: PART2, to: ROOT, relationType: 'IsPartOf', sources: ['reverse_metadata'] },
      {
        from: ROOT,
        to: PPAT,
        relationType: 'IsReferencedBy',
        sources: ['event_data'],
        eventSources: ['datacite-crossref'],
      },
      {
        from: ROOT,
        to: PPAT,
        relationType: 'IsSupplementTo',
        sources: ['event_data'],
        eventSources: ['datacite-crossref'],
      },
    ]);
    expect(out.rootCounts).toEqual({
      citationCount: 1,
      referenceCount: 1,
      versionCount: 0,
      versionOfCount: 0,
      partCount: 2,
      partOfCount: 0,
    });
    expect(out.coverage).toEqual({
      ownMetadata: { status: 'ok', edgeCount: 1 },
      reverseMetadata: { status: 'ok', total: 2, fetched: 2 },
      eventData: { status: 'ok', scope: 'both_sides', total: 3, fetched: 3, kept: 3 },
    });
    for (const key of ['notice', 'truncated', 'shown', 'cap']) expect(out).not.toHaveProperty(key);

    const text = contentText(result);
    expect(text).toContain(`# Relations of ${ROOT}`);
    expect(text).toContain(
      '**Title:** Data from: A new malaria agent in African hominids. · **Type:** Dataset · **Year:** 2011 · **Repository:** dryad.dryad · **DataCite DOI:** true',
    );
    expect(text).toContain(
      '**DataCite counts:** 1 citations · 1 references · 0 versions · version of 0 · 2 parts · part of 0',
    );
    expect(text).toContain(
      `## Edges (5)\n**IsCitedBy**\n- ${ROOT} —IsCitedBy→ ${PPAT} [metadata, event_data, event source datacite-crossref]\n**IsPartOf**\n- ${PART1} —IsPartOf→ ${ROOT} [reverse_metadata]\n- ${PART2} —IsPartOf→ ${ROOT} [reverse_metadata]\n**IsReferencedBy**\n- ${ROOT} —IsReferencedBy→ ${PPAT} [event_data, event source datacite-crossref]`,
    );
    expect(text).toContain('## Nodes (4)');
    expect(text).toContain(
      `| ${PPAT} | DOI | false | 1 | true | 2009 | Text | Not available | Not available | 7 | 0 | A new malaria agent in African hominids |`,
    );
    expect(text).toContain(
      `| ${PART2} | DOI | true | 1 | true | 2011 | Dataset | dryad.dryad | Not available | 0 | 0 | Data from: A new malaria agent in African hominids. — file 2 |`,
    );
    expect(text).toContain(
      '## Coverage\n- **Own metadata:** ok · 1 asserted relations\n- **Reverse metadata:** ok · fetched 2 of 2 records\n- **Event Data:** ok · scope both_sides · total 3 · fetched 3 · kept 3',
    );
    expect(http.calls).toHaveLength(4);
  });

  it('reads the root, a first reverse page of 10, Event Data on both sides, then one ids= batch, newest first', async () => {
    const { http } = initServices(dryad8515Routes());
    await run({ doi: 'https://doi.org/10.5061/DRYAD.8515' });
    const [rootUrl, ...rest] = requestUrls(http);
    const byPath = (path: string) => rest.filter((url) => url.pathname === path);
    expect(Object.fromEntries(rootUrl?.searchParams ?? [])).toEqual({
      query: `doi:"${ROOT}"`,
      sort: '-created',
      'fields[dois]': ROOT_FIELDS,
      affiliation: 'true',
      publisher: 'true',
      'page[size]': '1',
    });
    const [reverse, hydrate] = byPath('/dois');
    expect(Object.fromEntries(reverse?.searchParams ?? [])).toEqual({
      query: reverseQuery([ROOT]),
      sort: '-created',
      'page[size]': '10',
      'fields[dois]': REVERSE_FIELDS,
      affiliation: 'true',
      publisher: 'true',
    });
    expect(Object.fromEntries(hydrate?.searchParams ?? [])).toEqual({
      ids: PPAT,
      sort: '-created',
      'fields[dois]': NODE_FIELDS,
      affiliation: 'true',
      publisher: 'true',
      'page[size]': '10',
    });
    const [events] = byPath('/events');
    expect(`${events?.origin}${events?.pathname}`).toBe(`${DATACITE}/events`);
    expect(Object.fromEntries(events?.searchParams ?? [])).toEqual({
      doi: ROOT,
      'relation-type-id': CITATION_KEBAB,
      'page[size]': '100',
    });
  });

  it('keeps only the relation a reverse match asserts on the root itself, and every one it does', async () => {
    const mixed = record('10.5061/dryad.9999', {
      relatedIdentifiers: [
        { relationType: 'References', relatedIdentifier: ROOT, relatedIdentifierType: 'DOI' },
        {
          relationType: 'Cites',
          relatedIdentifier: `http://dx.doi.org/${ROOT}`,
          relatedIdentifierType: 'URL',
        },
        {
          relationType: 'IsPartOf',
          relatedIdentifier: '10.5555/other',
          relatedIdentifierType: 'DOI',
        },
      ],
    });
    initServices([
      { match: rootRead(ROOT), respond: fixtureResponse('datacite/graph/root-dryad-8515.json') },
      { match: reverseRead([ROOT]), respond: json(doiList([mixed])) },
      { match: eventsRead, respond: json(eventList()) },
      { match: idsRead, respond: byIds([PPAT_COPY]) },
    ]);
    const out = output(await run({ doi: ROOT, include_event_data: false }));
    expect(out.edges.filter((e) => e.from === '10.5061/dryad.9999')).toEqual([
      {
        from: '10.5061/dryad.9999',
        to: ROOT,
        relationType: 'References',
        sources: ['reverse_metadata'],
      },
      {
        from: '10.5061/dryad.9999',
        to: ROOT,
        relationType: 'Cites',
        sources: ['reverse_metadata'],
      },
    ]);
    expect(out.nodes.map((n) => n.id)).not.toContain('10.5555/other');
  });

  it('keeps own-metadata identifiers of every kind as leaves, typed as deposited', async () => {
    const root = record('10.5555/hub', {
      titles: [{ title: 'Hub\nrecord' }],
      relatedIdentifiers: [
        {
          relationType: 'IsDocumentedBy',
          relatedIdentifier: 'https://example.org/protocol',
          relatedIdentifierType: 'URL',
        },
        {
          relationType: 'References',
          relatedIdentifier: 'arXiv:2101.00001',
          relatedIdentifierType: 'arXiv',
        },
        { relationType: 'IsVariantFormOf', relatedIdentifier: 'local-id-7' },
        {
          relationType: 'HasVersion',
          relatedIdentifier: 'https://doi.org/10.5555/HUB.V2',
          relatedIdentifierType: 'URL',
        },
        { relationType: 'IsCitedBy', relatedIdentifier: '  ' },
        { relatedIdentifier: '10.5555/no-relation-type', relatedIdentifierType: 'DOI' },
      ],
      relatedItems: [
        {
          relationType: 'IsPublishedIn',
          relatedItemIdentifier: {
            relatedItemIdentifier: '1234-5678',
            relatedItemIdentifierType: 'ISSN',
          },
        },
        { relationType: 'Cites', titles: [{ title: 'No identifier' }] },
      ],
      citationCount: 0,
    });
    const v2 = record('10.5555/hub.v2', { titles: [{ title: 'Tab | separated' }] });
    const { http } = initServices([
      { match: rootRead('10.5555/hub'), respond: json(doiList([root])) },
      { match: reverseRead(['10.5555/hub']), respond: json(emptyDoiList()) },
      { match: eventsRead, respond: json(eventList()) },
      { match: idsRead, respond: byIds([v2]) },
    ]);
    const result = await run({ doi: '10.5555/hub' });
    const out = output(result);
    expect(
      out.nodes.slice(1).map(({ id, idType, hydrated }) => ({ id, idType, hydrated })),
    ).toEqual([
      { id: 'https://example.org/protocol', idType: 'URL', hydrated: false },
      { id: 'arXiv:2101.00001', idType: 'arXiv', hydrated: false },
      { id: 'local-id-7', idType: 'Unknown', hydrated: false },
      { id: '10.5555/hub.v2', idType: 'DOI', hydrated: true },
      { id: '1234-5678', idType: 'ISSN', hydrated: false },
    ]);
    expect(out.nodes.find((n) => n.id === 'arXiv:2101.00001')).not.toHaveProperty('isDataCiteDoi');
    expect(out.coverage.ownMetadata).toEqual({ status: 'ok', edgeCount: 5 });
    expect(out.edges.map((e) => `${e.relationType} ${e.to}`)).toEqual([
      'IsDocumentedBy https://example.org/protocol',
      'References arXiv:2101.00001',
      'IsVariantFormOf local-id-7',
      'HasVersion 10.5555/hub.v2',
      'IsPublishedIn 1234-5678',
    ]);
    expect(
      requestUrls(http)
        .find((url) => url.searchParams.has('ids'))
        ?.searchParams.get('ids'),
    ).toBe('10.5555/hub.v2');

    const text = contentText(result);
    expect(text).toContain('**Title:** Hub record · ');
    expect(text).toContain(
      '| https://example.org/protocol | URL | — | 1 | false | Not available | Not available | Not available | Not available | Not available | Not available | Not available |',
    );
    expect(text).toContain('| Tab \\| separated |');
  });

  it('answers a root with no relations with the zero-edge and uncounted-citation notices', async () => {
    initServices([
      {
        match: rootRead('10.5555/lonely'),
        respond: json(doiList([record('10.5555/lonely', { citationCount: 3 })])),
      },
      { match: reverseRead(['10.5555/lonely']), respond: json(emptyDoiList()) },
      { match: eventsRead, respond: json(eventList()) },
    ]);
    const result = await run({ doi: '10.5555/lonely' });
    const out = output(result);
    // No version DOIs and nothing cut short: the count has no cause this call can name.
    const notice =
      "No relations were found in DataCite metadata or Event Data. Relations exist only where depositors asserted them or an Event Data link was harvested; this is not evidence that none exist. DataCite records 3 citations for this DOI; 0 are shown. Every source was read in full, so DataCite's count includes citations no edge records.";
    expect(out).toMatchObject({ edges: [], notice });
    expect(out.nodes).toEqual([
      expect.objectContaining({ id: '10.5555/lonely', depth: 0, hydrated: true }),
    ]);
    expect(out.coverage.eventData).toEqual({
      status: 'ok',
      scope: 'both_sides',
      total: 0,
      fetched: 0,
      kept: 0,
    });
    const text = contentText(result);
    expect(text).toContain('## Edges (0)');
    expect(text).toContain(`> ${notice}`);
  });

  const noRelations =
    'No relations were found in DataCite metadata. Relations exist only where depositors asserted them or an Event Data link was harvested; this is not evidence that none exist.';

  it.each([
    {
      name: 'is disabled',
      input: { include_event_data: false },
      events: undefined,
      notice: noRelations,
    },
    {
      name: 'does not answer',
      input: {},
      events: rateLimitResponse,
      notice: `${noRelations} Event Data did not answer, so harvested links (citation and requested part links, mostly from Crossref) are missing; own and reverse metadata edges are complete up to the cap. Retry to include them.`,
    },
  ])(
    'names only DataCite metadata as searched when Event Data $name',
    async ({ input, events, notice }) => {
      const lonely = '10.5555/lonely';
      initServices([
        { match: rootRead(lonely), respond: json(doiList([record(lonely)])) },
        { match: reverseRead([lonely]), respond: json(emptyDoiList()) },
        ...(events ? [{ match: eventsRead, respond: events() }] : []),
      ]);
      const result = await run({ doi: lonely, ...input });
      expect(result.isError).toBeFalsy();
      const out = output(result);
      expect(out).toMatchObject({ edges: [], notice });
      expect(out.coverage.eventData.status).not.toBe('ok');
      expect(contentText(result)).toContain(`> ${notice}`);
    },
  );
});

describe('a journal-article root', () => {
  const HNHRG3 = fixtureJson<RawDoiList>('datacite/graph/hydrate-dryad-234-gbif-hnhrg3.json')
    .data[0] as RawDoiResource;
  const articleRoutes = () => [
    { match: rootRead(ARTICLE), respond: json(emptyDoiList()) },
    {
      match: reverseRead([ARTICLE]),
      respond: fixtureResponse('datacite/graph/article-reverse.json'),
    },
    {
      match: dataCite('/events', param('subj-id', `https://doi.org/${ARTICLE}`)),
      respond: fixtureResponse('datacite/graph/article-events.json'),
    },
    {
      match: idsRead,
      respond: byIds([
        gbifS6ctusRecord(),
        HNHRG3,
        linkingCopyRecord({
          doi: '10.1016/j.rse.2005.05.011',
          title: 'A Crossref reference DataCite holds a copy of',
          publicationYear: 2005,
        }),
        linkingCopyRecord({
          doi: ARTICLE,
          title: 'Article title from the linking copy',
          publicationYear: 2021,
        }),
      ]),
    },
  ];

  it('reaches the DataCite works its reference list cites and titles the root from a linking copy', async () => {
    const { http } = initServices(articleRoutes());
    const result = await run({ doi: ARTICLE, max_nodes: 3 });
    expect(result.isError).toBeFalsy();
    const out = output(result);
    expect(out.root).toEqual({
      doi: ARTICLE,
      isDataCiteDoi: false,
      title: 'Article title from the linking copy',
      resourceTypeGeneral: 'Text',
      publicationYear: 2021,
    });
    expect(
      out.nodes.map(({ id, depth, isDataCiteDoi, repositoryId }) => ({
        id,
        depth,
        isDataCiteDoi,
        repositoryId,
      })),
    ).toEqual([
      { id: ARTICLE, depth: 0, isDataCiteDoi: false, repositoryId: undefined },
      { id: '10.15468/s6ctus', depth: 1, isDataCiteDoi: true, repositoryId: 'gbif.gbif' },
      { id: '10.15468/hnhrg3', depth: 1, isDataCiteDoi: true, repositoryId: 'gbif.gbif' },
    ]);
    expect(out.edges).toEqual(
      ['10.15468/s6ctus', '10.15468/hnhrg3'].map((to) => ({
        from: ARTICLE,
        to,
        relationType: 'References',
        sources: ['event_data'],
        eventSources: ['crossref'],
      })),
    );
    expect(out).not.toHaveProperty('rootCounts');
    expect(out.coverage).toEqual({
      ownMetadata: { status: 'not_datacite', edgeCount: 0 },
      reverseMetadata: { status: 'ok', total: 0, fetched: 0 },
      eventData: {
        status: 'ok',
        scope: 'outgoing_to_datacite',
        total: 118,
        fetched: 5,
        kept: 2,
      },
    });
    const notice = `${eventRecovery(ARTICLE, 3)} ${ARTICLE} is not a DataCite DOI, so it has no DataCite metadata of its own; edges shown are DataCite records that point at it and, from Event Data, its outgoing links to confirmed DataCite works.`;
    expect(out.notice).toBe(notice);
    // The dropped Crossref objects never spent the node budget: 3 nodes fit max_nodes 3.
    expect(out).not.toHaveProperty('truncated');

    const text = contentText(result);
    expect(text).toContain('**DataCite DOI:** false');
    expect(text).not.toContain('**DataCite counts:**');
    expect(text).toContain('- **Own metadata:** not_datacite · 0 asserted relations');
    expect(text).toContain(
      '- **Event Data:** ok · scope outgoing_to_datacite · total 118 · fetched 5 · kept 2',
    );
    expect(text).toContain(`> ${notice}`);

    const urls = requestUrls(http);
    expect(urls).toHaveLength(5);
    const events = urls.find((url) => url.pathname === '/events');
    expect(Object.fromEntries(events?.searchParams ?? [])).toEqual({
      'subj-id': `https://doi.org/${ARTICLE}`,
      'relation-type-id': CITATION_KEBAB,
      'page[size]': '100',
    });
    expect(
      urls.filter((url) => url.searchParams.has('ids')).map((u) => u.searchParams.get('ids')),
    ).toEqual([
      '10.1071/wr13028,10.1016/j.rse.2005.05.011,10.1016/j.rse.2018.02.064,10.15468/s6ctus,10.15468/hnhrg3',
      ARTICLE,
    ]);
  });

  it('asks Event Data only for the outgoing citation types relation_types admits', async () => {
    const { http } = initServices([
      {
        match: reverseRead([ARTICLE], ['IsReferencedBy']),
        respond: fixtureResponse('datacite/graph/article-reverse.json'),
      },
      ...articleRoutes(),
    ]);
    const result = await run({ doi: ARTICLE, max_nodes: 3, relation_types: ['References'] });
    expect(output(result).edges.map((e) => [e.from, e.relationType, e.to])).toEqual([
      [ARTICLE, 'References', '10.15468/s6ctus'],
      [ARTICLE, 'References', '10.15468/hnhrg3'],
    ]);
    const text = contentText(result);
    expect(text).toContain('## Edges (2)');
    expect(text).toContain(`- ${ARTICLE} —References→ 10.15468/s6ctus [event_data`);
    // The root is only ever the subject of an outgoing event, so the inverse type is not asked for.
    const events = requestUrls(http).find((url) => url.pathname === '/events');
    expect(events?.searchParams.get('relation-type-id')).toBe('references');
  });

  it('names Event Data as a source in the root notice only when it was read', async () => {
    const { http } = initServices(articleRoutes());
    const result = await run({ doi: ARTICLE, include_event_data: false });
    const out = output(result);
    expect(out.coverage.eventData).toEqual({
      status: 'skipped',
      detail: 'include_event_data is false.',
    });
    const notice = `${ARTICLE} is not a DataCite DOI, so it has no DataCite metadata of its own; edges shown are DataCite records that point at it. No relations were found in DataCite metadata. Relations exist only where depositors asserted them or an Event Data link was harvested; this is not evidence that none exist.`;
    expect(out.notice).toBe(notice);
    const text = contentText(result);
    expect(text).toContain(`> ${notice}`);
    expect(text).not.toContain('from Event Data');
    expect(requestUrls(http).some((url) => url.pathname === '/events')).toBe(false);
  });

  it('says DataCite holds no record, not that another agency does, when no linking copy comes back', async () => {
    const unknown = '10.5061/dryad.zzzz9999notreal';
    initServices([
      { match: rootRead(unknown), respond: json(emptyDoiList()) },
      { match: reverseRead([unknown]), respond: json(emptyDoiList()) },
      {
        match: dataCite('/events', param('subj-id', `https://doi.org/${unknown}`)),
        respond: json(eventList()),
      },
      { match: idsRead, respond: byIds([]) },
    ]);
    const result = await run({ doi: unknown });
    const out = output(result);
    expect(out.root).toEqual({ doi: unknown, isDataCiteDoi: false });
    expect(out.nodes).toEqual([{ id: unknown, idType: 'DOI', depth: 0, hydrated: false }]);
    const notice = `DataCite holds no public record for ${unknown}, so it has no DataCite metadata of its own; edges shown are DataCite records that point at it and, from Event Data, its outgoing links to confirmed DataCite works. datacite_get_work says whether another agency registered it, no agency did, or it is a DataCite DOI without public metadata. No relations were found in DataCite metadata or Event Data. Relations exist only where depositors asserted them or an Event Data link was harvested; this is not evidence that none exist.`;
    expect(out.notice).toBe(notice);
    const text = contentText(result);
    expect(text).toContain(`> ${notice}`);
    expect(text).not.toContain('is not a DataCite DOI');
  });
});

describe('depth 2', () => {
  it('normalizes root, hydrated first-hop and second-hop titles once on both surfaces', async () => {
    const root = record(ROOT, {
      titles: [{ title: '<b>Root</b> &lt;i&gt;' }],
      relatedIdentifiers: [
        { relationType: 'HasPart', relatedIdentifier: PART1, relatedIdentifierType: 'DOI' },
      ],
    });
    const first = record(PART1, {
      titles: [{ title: '<em>First</em> &amp;lt;i&amp;gt;' }],
      relatedIdentifiers: [
        { relationType: 'HasPart', relatedIdentifier: PART2, relatedIdentifierType: 'DOI' },
      ],
    });
    const second = record(PART2, { titles: [{ title: '<p>Second</p><p>T < 5 and p > 0</p>' }] });
    initServices([
      { match: rootRead(ROOT), respond: json(doiList([root])) },
      { match: reverseRead([ROOT]), respond: json(emptyDoiList()) },
      { match: reverseRead([PART1]), respond: json(emptyDoiList()) },
      { match: idsRead, respond: byIds([first, second]) },
    ]);
    const result = await run({ doi: ROOT, depth: 2, include_event_data: false });
    const out = output(result);
    expect(out.root.title).toBe('Root <i>');
    expect(out.nodes.find((n) => n.id === PART1)).toMatchObject({
      title: 'First &lt;i&gt;',
      depth: 1,
    });
    expect(out.nodes.find((n) => n.id === PART2)).toMatchObject({
      title: 'Second T < 5 and p > 0',
      depth: 2,
    });
    expect(markdownText(contentText(result))).toContain('Title: Root <i>');
    expect(markdownText(contentText(result))).toContain('First &lt;i&gt;');
    expect(markdownText(contentText(result))).toContain('Second T < 5 and p > 0');
  });

  it('expands DataCite Appendix 3 unknown-value codes in root and node titles on both surfaces without Markdown escapes', async () => {
    const root = record(ROOT, {
      titles: [{ title: '(:Unav)' }],
      relatedIdentifiers: [
        { relationType: 'HasPart', relatedIdentifier: PART1, relatedIdentifierType: 'DOI' },
        {
          relationType: 'HasPart',
          relatedIdentifier: '10.5555/literal',
          relatedIdentifierType: 'DOI',
        },
      ],
    });
    const first = record(PART1, {
      titles: [{ title: ':none' }],
      relatedIdentifiers: [
        { relationType: 'HasPart', relatedIdentifier: PART2, relatedIdentifierType: 'DOI' },
      ],
    });
    const second = record(PART2, { titles: [{ title: '(:TBA)' }] });
    const literal = record('10.5555/literal', { titles: [{ title: '(:unkn) unknown' }] });
    initServices([
      { match: rootRead(ROOT), respond: json(doiList([root])) },
      { match: reverseRead([ROOT]), respond: json(emptyDoiList()) },
      { match: reverseRead([PART1, '10.5555/literal']), respond: json(emptyDoiList()) },
      { match: idsRead, respond: byIds([first, literal, second]) },
    ]);
    const result = await run({ doi: ROOT, depth: 2, include_event_data: false });
    const out = output(result);
    const unav = 'Unknown value (:unav — value unavailable, possibly unknown)';
    const none = 'Unknown value (:none — never had a value, never will)';
    const tba = 'Unknown value (:tba — to be assigned or announced later)';
    expect(out.root.title).toBe(unav);
    expect(out.nodes.find((n) => n.id === ROOT)?.title).toBe(unav);
    expect(out.nodes.find((n) => n.id === PART1)?.title).toBe(none);
    expect(out.nodes.find((n) => n.id === PART2)?.title).toBe(tba);
    expect(out.nodes.find((n) => n.id === '10.5555/literal')?.title).toBe('(:unkn) unknown');
    const raw = contentText(result);
    expect(raw).toContain(`**Title:** ${unav} · `);
    expect(raw).toContain(`| ${none} |`);
    expect(raw).toContain(`| ${tba} |`);
    expect(raw).toContain('| (:unkn) unknown |');
    expect(raw).not.toContain('\\');
  });
  const PART1_WITH_RELATIONS = dryad8515Part(1);
  PART1_WITH_RELATIONS.attributes.relatedIdentifiers?.push(
    {
      relationType: 'IsDerivedFrom',
      relatedIdentifier: '10.5555/raw-reads',
      relatedIdentifierType: 'DOI',
    },
    {
      relationType: 'IsDocumentedBy',
      relatedIdentifier: 'https://example.org/protocol',
      relatedIdentifierType: 'URL',
    },
  );
  const REUSE = record('10.5555/reuse', {
    titles: [{ title: 'Reanalysis' }],
    relatedIdentifiers: [
      { relationType: 'IsDerivedFrom', relatedIdentifier: PART1, relatedIdentifierType: 'DOI' },
    ],
  });

  it('expands DataCite neighbours through own and reverse metadata and merges the sources of one assertion', async () => {
    const { http } = initServices([
      ...dryad8515Routes([PPAT_COPY, PART1_WITH_RELATIONS, dryad8515Part(2)]),
      { match: reverseRead([PART1, PART2]), respond: json(doiList([REUSE])) },
    ]);
    const result = await run({ doi: ROOT, depth: 2 });
    const out = output(result);
    expect(out.nodes.map(({ id, depth, hydrated }) => [id, depth, hydrated])).toEqual([
      [ROOT, 0, true],
      [PPAT, 1, true],
      [PART1, 1, true],
      [PART2, 1, true],
      ['10.5555/raw-reads', 2, false],
      ['https://example.org/protocol', 2, false],
      ['10.5555/reuse', 2, true],
    ]);
    expect(out.nodes.find((n) => n.id === '10.5555/raw-reads')).not.toHaveProperty('isDataCiteDoi');
    expect(out.edges).toEqual([
      expect.objectContaining({ from: ROOT, to: PPAT, relationType: 'IsCitedBy' }),
      {
        from: PART1,
        to: ROOT,
        relationType: 'IsPartOf',
        sources: ['reverse_metadata', 'metadata'],
      },
      {
        from: PART2,
        to: ROOT,
        relationType: 'IsPartOf',
        sources: ['reverse_metadata', 'metadata'],
      },
      expect.objectContaining({ from: ROOT, to: PPAT, relationType: 'IsReferencedBy' }),
      expect.objectContaining({ from: ROOT, to: PPAT, relationType: 'IsSupplementTo' }),
      {
        from: PART1,
        to: '10.5555/raw-reads',
        relationType: 'IsDerivedFrom',
        sources: ['metadata'],
      },
      {
        from: PART1,
        to: 'https://example.org/protocol',
        relationType: 'IsDocumentedBy',
        sources: ['metadata'],
      },
      {
        from: '10.5555/reuse',
        to: PART1,
        relationType: 'IsDerivedFrom',
        sources: ['reverse_metadata'],
      },
    ]);
    expect(out).not.toHaveProperty('truncated');
    expect(contentText(result)).toContain(
      `- ${PART1} —IsPartOf→ ${ROOT} [reverse_metadata, metadata]`,
    );

    // root, reverse ∥ events, ids=ppat, frontier ids= ∥ reverse2, ids= second hop.
    const dois = requestUrls(http).filter((url) => url.pathname === '/dois');
    expect(http.calls).toHaveLength(7);
    for (const url of dois) expect(url.searchParams.get('sort')).toBe('-created');
    const frontier = dois.find(
      (url) =>
        url.searchParams.has('ids') &&
        url.searchParams.get('fields[dois]') === NODE_WITH_RELATIONS_FIELDS,
    );
    expect(frontier?.searchParams.get('ids')).toBe(`${PART1},${PART2}`);
    const reverse2 = dois.find(
      (url) => url.searchParams.get('query') === reverseQuery([PART1, PART2]),
    );
    expect(reverse2?.searchParams.get('page[size]')).toBe('10');
    expect(
      dois
        .filter((url) => url.searchParams.get('fields[dois]') === NODE_FIELDS)
        .map((u) => u.searchParams.get('ids')),
    ).toEqual([PPAT, '10.5555/raw-reads']);
  });

  /** Records deriving from PART1 that only the second hop's reverse query finds. */
  const reuses = (count: number) =>
    Array.from({ length: count }, (_, i) =>
      record(`10.5555/reuse-${i + 1}`, {
        relatedIdentifiers: [
          { relationType: 'IsDerivedFrom', relatedIdentifier: PART1, relatedIdentifierType: 'DOI' },
        ],
      }),
    );

  it('counts every record the second-hop reverse query returns, not only those that fit the room left', async () => {
    const { http } = initServices([
      ...dryad8515Routes([PPAT_COPY, dryad8515Part(1), dryad8515Part(2)]),
      { match: reverseRead([PART1, PART2]), respond: paged(reuses(3)) },
    ]);
    // Root + 3 first-hop nodes leave room for one second-hop node of the three found.
    const result = await run({ doi: ROOT, depth: 2, max_nodes: 5 });
    const out = output(result);
    const notice =
      '4 of 6 related identifiers fit max_nodes=5; raise max_nodes (≤ 100), narrow relation_types, or trace a depth-1 neighbour directly to follow its relations.';
    expect(out.nodes.map(({ id, depth }) => [id, depth])).toEqual([
      [ROOT, 0],
      [PPAT, 1],
      [PART1, 1],
      [PART2, 1],
      ['10.5555/reuse-1', 2],
    ]);
    expect(out).toMatchObject({ truncated: true, shown: 5, cap: 5, notice });
    expect(out.coverage.reverseMetadata).toEqual({
      status: 'ok',
      total: 2,
      fetched: 2,
      secondHop: { total: 3, fetched: 3 },
    });
    const text = contentText(result);
    expect(text).toContain('**truncated:** true');
    expect(text).toContain(`> ${notice}`);
    expect(text).toContain(
      '- **Reverse metadata:** ok · fetched 2 of 2 records · second hop fetched 3 of 3 records',
    );
    const reverse2 = requestUrls(http).find(
      (url) => url.searchParams.get('query') === reverseQuery([PART1, PART2]),
    );
    expect(reverse2?.searchParams.get('page[size]')).toBe('10');
  });

  it('discloses the records the second-hop reverse query matched past the 100 it reads', async () => {
    const { http } = initServices([
      ...dryad8515Routes([PPAT_COPY, dryad8515Part(1), dryad8515Part(2)]),
      { match: reverseRead([PART1, PART2]), respond: paged(reuses(100), 250) },
    ]);
    const result = await run({ doi: ROOT, depth: 2, max_nodes: 100 });
    const out = output(result);
    expect(out.coverage.reverseMetadata.secondHop).toEqual({ total: 250, fetched: 100 });
    // A first page of 10 small records, then the page of 100.
    const reverse2 = requestUrls(http).filter(
      (url) => url.searchParams.get('query') === reverseQuery([PART1, PART2]),
    );
    expect(reverse2.map((url) => url.searchParams.get('page[size]'))).toEqual(['10', '100']);
    expect(out.nodes).toHaveLength(100);
    // At the maximum, only the steps that still reach the second-hop nodes left out.
    const notice =
      '99 of 103 related identifiers fit max_nodes=100 (the maximum); narrow relation_types or trace a depth-1 neighbour directly to follow its relations.';
    expect(out).toMatchObject({ truncated: true, shown: 100, cap: 100, notice });
    const text = contentText(result);
    expect(text).toContain(
      '- **Reverse metadata:** ok · fetched 2 of 2 records · second hop fetched 100 of 250 records',
    );
    expect(text).toContain(`> ${notice}`);
    expect(text).not.toContain('raise max_nodes');
  });

  it("reads relation_types from each expanded neighbour's side on the second hop", async () => {
    const part1 = dryad8515Part(1);
    part1.attributes.relatedIdentifiers?.push(
      {
        relationType: 'HasPart',
        relatedIdentifier: '10.5555/file-a',
        relatedIdentifierType: 'DOI',
      },
      {
        relationType: 'IsDerivedFrom',
        relatedIdentifier: '10.5555/raw-reads',
        relatedIdentifierType: 'DOI',
      },
    );
    const subpart = record('10.5555/file-b', {
      relatedIdentifiers: [
        { relationType: 'IsPartOf', relatedIdentifier: PART2, relatedIdentifierType: 'DOI' },
      ],
    });
    // Matched upstream on an IsPartOf attached to another identifier.
    const derived = record('10.5555/derived', {
      relatedIdentifiers: [
        { relationType: 'IsDerivedFrom', relatedIdentifier: PART1, relatedIdentifierType: 'DOI' },
        {
          relationType: 'IsPartOf',
          relatedIdentifier: '10.5555/elsewhere',
          relatedIdentifierType: 'DOI',
        },
      ],
    });
    const { http } = initServices([
      { match: rootRead(ROOT), respond: fixtureResponse('datacite/graph/root-dryad-8515.json') },
      { match: reverseRead([ROOT], ['IsPartOf']), respond: paged(dryad8515ReversePage().data) },
      { match: eventsRead, respond: json(eventList()) },
      {
        match: reverseRead([PART1, PART2], ['IsPartOf']),
        respond: json(doiList([subpart, derived])),
      },
      { match: idsRead, respond: byIds([part1, dryad8515Part(2)]) },
    ]);
    const result = await run({ doi: ROOT, depth: 2, relation_types: ['HasPart'] });
    const out = output(result);
    // PART1's own IsPartOf the root is its parent, not a part, so its own read adds no source.
    expect(out.edges).toEqual([
      { from: PART1, to: ROOT, relationType: 'IsPartOf', sources: ['reverse_metadata'] },
      { from: PART2, to: ROOT, relationType: 'IsPartOf', sources: ['reverse_metadata'] },
      { from: PART1, to: '10.5555/file-a', relationType: 'HasPart', sources: ['metadata'] },
      {
        from: '10.5555/file-b',
        to: PART2,
        relationType: 'IsPartOf',
        sources: ['reverse_metadata'],
      },
    ]);
    expect(out.nodes.map(({ id, depth }) => [id, depth])).toEqual([
      [ROOT, 0],
      [PART1, 1],
      [PART2, 1],
      ['10.5555/file-a', 2],
      ['10.5555/file-b', 2],
    ]);
    const text = contentText(result);
    expect(text).toContain(`- ${PART1} —HasPart→ 10.5555/file-a [metadata]`);
    expect(text).toContain(`- 10.5555/file-b —IsPartOf→ ${PART2} [reverse_metadata]`);
    const eventUrls = requestUrls(http).filter((url) => url.pathname === '/events');
    expect(eventUrls).toHaveLength(1);
    expect(eventUrls[0]?.searchParams.get('doi')).toBe(ROOT);
    expect(eventUrls[0]?.searchParams.get('relation-type-id')).toBe('has-part,is-part-of');
  });

  /** A hub whose 12 DataCite spokes each assert IsPartOf the hub. */
  const HUB = '10.5555/hub';
  const SPOKES = Array.from(
    { length: 12 },
    (_, i) => `10.5555/spoke-${String(i + 1).padStart(2, '0')}`,
  );
  const SPOKE_RECORDS = SPOKES.map((doi) =>
    record(doi, {
      relatedIdentifiers: [
        { relationType: 'IsPartOf', relatedIdentifier: HUB, relatedIdentifierType: 'DOI' },
      ],
    }),
  );
  const hubRoutes = () => [
    { match: rootRead(HUB), respond: json(doiList([record(HUB)])) },
    { match: reverseRead([HUB]), respond: json(doiList(SPOKE_RECORDS)) },
    { match: eventsRead, respond: json(eventList()) },
    { match: reverseRead(SPOKES.slice(0, 10)), respond: json(emptyDoiList()) },
    { match: idsRead, respond: byIds(SPOKE_RECORDS) },
  ];

  it('expands at most 10 DataCite frontier nodes, in admission order', async () => {
    const hub = HUB;
    const first10 = SPOKES.slice(0, 10);
    const { http } = initServices(hubRoutes());
    const result = await run({ doi: hub, depth: 2 });
    const out = output(result);
    expect(out.nodes).toHaveLength(13);
    const notice =
      'The second hop expanded the first 10 of 12 DataCite neighbours in node order (at most 10 per call), so the relations of the other 2 went untraced; trace one directly to follow its relations.';
    expect(out.notice).toBe(notice);
    expect(out).not.toHaveProperty('truncated');
    expect(contentText(result)).toContain(`> ${notice}`);
    const urls = requestUrls(http);
    expect(urls).toHaveLength(5);
    const frontier = urls.find((url) => url.searchParams.has('ids'));
    expect(frontier?.searchParams.get('ids')).toBe(first10.join(','));
    expect(frontier?.searchParams.get('fields[dois]')).toBe(NODE_WITH_RELATIONS_FIELDS);
    const reverse2 = urls.find((url) => url.searchParams.get('query') === reverseQuery(first10));
    expect(reverse2?.searchParams.get('page[size]')).toBe('10');
  });

  it('promises only the frontier when a filled first hop leaves more than 10 DataCite neighbours untraced', async () => {
    const { http } = initServices(hubRoutes());
    const result = await run({ doi: HUB, depth: 2, max_nodes: 13 });
    const out = output(result);
    const notice =
      'The first hop filled max_nodes=13, so the second hop was not expanded and the relations of 12 DataCite neighbours went untraced; raise max_nodes to at least 14 (≤ 100) to trace the first 10 of them.';
    expect(out).toMatchObject({ truncated: true, shown: 13, cap: 13, notice });
    expect(contentText(result)).toContain(`> ${notice}`);
    // root, reverse ∥ events — the spokes arrive hydrated from the reverse page, and no second hop.
    expect(http.calls).toHaveLength(3);
  });

  it('discloses the cap when the first hop fills max_nodes exactly and leaves no room for the second hop', async () => {
    const { http } = initServices(
      dryad8515Routes([PPAT_COPY, PART1_WITH_RELATIONS, dryad8515Part(2)]),
    );
    // Root + 3 first-hop nodes; PART1 and PART2 are DataCite nodes the second hop would expand.
    const result = await run({ doi: ROOT, depth: 2, max_nodes: 4 });
    const out = output(result);
    const notice =
      'The first hop filled max_nodes=4, so the second hop was not expanded and the relations of 2 DataCite neighbours went untraced; raise max_nodes to at least 5 (≤ 100) to trace them.';
    expect(out.nodes.map((n) => n.id)).toEqual([ROOT, PPAT, PART1, PART2]);
    expect(out).toMatchObject({ truncated: true, shown: 4, cap: 4, notice });
    const text = contentText(result);
    expect(text).toContain('**truncated:** true');
    expect(text).toContain('**cap:** 4');
    expect(text).toContain(`> ${notice}`);
    // root, reverse ∥ events, ids=ppat — no frontier ids= and no second reverse query.
    expect(http.calls).toHaveLength(4);
    expect(out.coverage.reverseMetadata).not.toHaveProperty('secondHop');
    expect(text).not.toContain('second hop fetched');
  });

  it('names both the left-out identifiers and the unexpanded second hop when the first hop overflows', async () => {
    const { http } = initServices(
      dryad8515Routes([PPAT_COPY, PART1_WITH_RELATIONS, dryad8515Part(2)]),
    );
    const result = await run({ doi: ROOT, depth: 2, max_nodes: 3 });
    const out = output(result);
    const notice =
      '2 of 3 related identifiers fit max_nodes=3; raise max_nodes (≤ 100) or narrow relation_types. The first hop filled max_nodes=3, so the second hop was not expanded and the relations of 1 DataCite neighbour went untraced; raise max_nodes to at least 5 (≤ 100) to trace them.';
    expect(out.nodes.map((n) => n.id)).toEqual([ROOT, PPAT, PART1]);
    expect(out).toMatchObject({ truncated: true, shown: 3, cap: 3, notice });
    expect(contentText(result)).toContain(`> ${notice}`);
    expect(http.calls).toHaveLength(4);
  });

  const noRoom = 'no max_nodes value leaves the second hop room, so';

  it.each([
    {
      name: 'names the one max_nodes value that leaves the second hop room',
      spokes: 98,
      maxNodes: 99,
      relationTypes: undefined,
      notice:
        'The first hop filled max_nodes=99, so the second hop was not expanded and the relations of 98 DataCite neighbours went untraced; raise max_nodes to 100 to trace the first 10 of them.',
    },
    {
      name: 'offers no max_nodes value when the first hop alone needs every node',
      spokes: 99,
      maxNodes: 99,
      relationTypes: undefined,
      notice: `98 of 99 related identifiers fit max_nodes=99; raise max_nodes (≤ 100) or narrow relation_types. The first hop filled max_nodes=99, so the second hop was not expanded and the relations of 98 DataCite neighbours went untraced; ${noRoom} narrow relation_types or trace a neighbour directly to follow its relations.`,
    },
    {
      name: 'names only the steps left at max_nodes 100',
      spokes: 100,
      maxNodes: 100,
      relationTypes: undefined,
      notice: `99 of 100 related identifiers fit max_nodes=100 (the maximum); narrow relation_types. The first hop filled max_nodes=100, so the second hop was not expanded and the relations of 99 DataCite neighbours went untraced; ${noRoom} narrow relation_types or trace a neighbour directly to follow its relations.`,
    },
    {
      name: 'drops narrowing when relation_types already names one type',
      spokes: 100,
      maxNodes: 100,
      relationTypes: ['HasPart'],
      // The query the reverse read sent: HasPart reads the spokes asserting IsPartOf the hub.
      notice: `99 of 100 related identifiers fit max_nodes=100 (the maximum); pass query ${reverseQuery(['10.5555/wide-hub'], ['IsPartOf'])} to datacite_search_works to list matching DataCite records (which can include non-paired matches because DataCite indexes relatedIdentifiers and relatedItems flat, so records can match on different entries). The first hop filled max_nodes=100, so the second hop was not expanded and the relations of 99 DataCite neighbours went untraced; ${noRoom} trace a neighbour directly to follow its relations.`,
    },
  ])('$name', async ({ spokes, maxNodes, relationTypes, notice }) => {
    const hub = '10.5555/wide-hub';
    initServices([
      { match: rootRead(hub), respond: json(doiList([record(hub)])) },
      {
        match: reverseRead([hub], relationTypes && ['IsPartOf']),
        respond: paged(spokesOf(hub, spokes)),
      },
      { match: eventsRead, respond: json(eventList()) },
    ]);
    const result = await run({
      doi: hub,
      depth: 2,
      max_nodes: maxNodes,
      ...(relationTypes && { relation_types: relationTypes }),
    });
    const out = output(result);
    expect(out).toMatchObject({ truncated: true, shown: maxNodes, cap: maxNodes, notice });
    expect(out.coverage.reverseMetadata).not.toHaveProperty('secondHop');
    const text = contentText(result);
    expect(text).toContain(`> ${notice}`);
    expect(text).not.toContain('(≤ 100) to trace');
  });

  it('does not bind the cap when the first hop fills max_nodes with no DataCite neighbour to expand', async () => {
    const leafy = '10.5555/leafy';
    const { http } = initServices([
      {
        match: rootRead(leafy),
        respond: json(
          doiList([
            record(leafy, {
              relatedIdentifiers: [
                {
                  relationType: 'IsDocumentedBy',
                  relatedIdentifier: 'https://example.org/protocol',
                  relatedIdentifierType: 'URL',
                },
              ],
            }),
          ]),
        ),
      },
      { match: reverseRead([leafy]), respond: json(emptyDoiList()) },
      { match: eventsRead, respond: json(eventList()) },
    ]);
    const result = await run({ doi: leafy, depth: 2, max_nodes: 2 });
    const out = output(result);
    expect(out.nodes.map((n) => n.id)).toEqual([leafy, 'https://example.org/protocol']);
    expect(out).not.toHaveProperty('truncated');
    expect(out).not.toHaveProperty('notice');
    const text = contentText(result);
    expect(text).not.toContain('**truncated:**');
    expect(text).not.toContain('max_nodes');
    expect(http.calls).toHaveLength(3);
  });
});

describe('the node cap', () => {
  it('fills the cap in budget order and discloses it in the enrichment and trailer', async () => {
    const { http } = initServices(dryad8515Routes());
    const result = await run({ doi: ROOT, max_nodes: 2 });
    const out = output(result);
    const notice =
      '1 of 3 related identifiers fit max_nodes=2; raise max_nodes (≤ 100) or narrow relation_types.';
    expect(out).toMatchObject({ truncated: true, shown: 2, cap: 2, notice });
    expect(out.nodes.map((n) => n.id)).toEqual([ROOT, PPAT]);
    expect(out.edges.map((e) => e.relationType)).toEqual([
      'IsCitedBy',
      'IsReferencedBy',
      'IsSupplementTo',
    ]);
    const text = contentText(result);
    expect(text).toContain('**truncated:** true');
    expect(text).toContain('**shown:** 2');
    expect(text).toContain('**cap:** 2');
    expect(text).toContain(`> ${notice}`);
    const reverse = requestUrls(http).find(
      (url) => url.searchParams.get('query') === reverseQuery([ROOT]),
    );
    expect(reverse?.searchParams.get('page[size]')).toBe('10');
  });

  it.each([1, 2, 3])(
    'counts every record the reverse query returns whatever max_nodes is (max_nodes %i)',
    async (maxNodes) => {
      const { http } = initServices(dryad8515Routes());
      const result = await run({ doi: ROOT, max_nodes: maxNodes });
      const out = output(result);
      const notice = `${maxNodes - 1} of 3 related identifiers fit max_nodes=${maxNodes}; raise max_nodes (≤ 100) or narrow relation_types.`;
      expect(out.notice).toContain(notice);
      expect(out.coverage.reverseMetadata).toEqual({ status: 'ok', total: 2, fetched: 2 });
      const text = contentText(result);
      expect(text).toContain(notice);
      expect(text).toContain('- **Reverse metadata:** ok · fetched 2 of 2 records\n');
      const reverse = requestUrls(http).find(
        (url) => url.searchParams.get('query') === reverseQuery([ROOT]),
      );
      expect(reverse?.searchParams.get('page[size]')).toBe('10');
    },
  );

  it('does not claim no relations were found when the cap removed them', async () => {
    initServices(dryad8515Routes());
    const result = await run({ doi: ROOT, max_nodes: 1 });
    const out = output(result);
    const notice = `${eventRecovery(ROOT, 1)} 0 of 3 related identifiers fit max_nodes=1; raise max_nodes (≤ 100) or narrow relation_types. DataCite records 1 citation for this DOI; 0 are shown. max_nodes=1 left 1 citing work out.`;
    expect(out).toMatchObject({ truncated: true, shown: 1, cap: 1, edges: [], notice });
    const text = contentText(result);
    expect(text).toContain(`> ${notice}`);
    expect(text).not.toContain('No relations were found');
  });

  /** A root asserting `count` URL leaves of one relation type. */
  const WIDE = '10.5555/wide';
  const wideRoot = (count: number) =>
    record(WIDE, {
      relatedIdentifiers: Array.from({ length: count }, (_, i) => ({
        relationType: 'IsDocumentedBy',
        relatedIdentifier: `https://example.org/doc-${i + 1}`,
        relatedIdentifierType: 'URL',
      })),
    });

  it.each([
    {
      name: 'offers narrowing, not a higher max_nodes, at the maximum',
      maxNodes: 100,
      relationTypes: undefined,
      notice:
        '99 of 101 related identifiers fit max_nodes=100 (the maximum); narrow relation_types.',
    },
    {
      name: 'names no step at the maximum when relation_types names one type and no record points at the DOI',
      maxNodes: 100,
      relationTypes: ['IsDocumentedBy'],
      notice: '99 of 101 related identifiers fit max_nodes=100 (the maximum).',
    },
    {
      name: 'uses the applied cap throughout admission and guidance at the hard ceiling',
      maxNodes: 10_000,
      relationTypes: undefined,
      notice:
        'Requested max_nodes=10000; applied max_nodes=100. 99 of 101 related identifiers fit max_nodes=100 (the maximum); narrow relation_types.',
    },
  ])('$name', async ({ relationTypes, notice, maxNodes }) => {
    initServices([
      { match: rootRead(WIDE), respond: json(doiList([wideRoot(101)])) },
      {
        match: reverseRead([WIDE], relationTypes && ['Documents']),
        respond: json(emptyDoiList()),
      },
      { match: eventsRead, respond: json(eventList()) },
    ]);
    const result = await run({
      doi: WIDE,
      max_nodes: maxNodes,
      ...(relationTypes && { relation_types: relationTypes }),
    });
    const out = output(result);
    expect(out).toMatchObject({ truncated: true, shown: 100, cap: 100, notice });
    const text = contentText(result);
    expect(text).toContain(`> ${notice}`);
    expect(text).not.toContain('raise max_nodes');
  });

  it('points to datacite_search_works when no step is left and records point at the DOI', async () => {
    const hub = '10.5555/wide-hub';
    const { http } = initServices([
      { match: rootRead(hub), respond: json(doiList([record(hub)])) },
      { match: reverseRead([hub], ['IsPartOf']), respond: paged(spokesOf(hub, 101)) },
      { match: eventsRead, respond: json(eventList()) },
    ]);
    const result = await run({ doi: hub, max_nodes: 100, relation_types: ['HasPart'] });
    const out = output(result);
    // The query the reverse read sent (IsPartOf), named once: the cap step points back at it.
    const query = reverseQuery([hub], ['IsPartOf']);
    const notice = `This call read 100 of 101 DataCite records matching the reverse query for this DOI and relation_types (an upper bound — DataCite indexes relatedIdentifiers and relatedItems flat, so records can match on different entries; at most 100 per call); pass query ${query} to datacite_search_works to list all matching records (which can include non-paired matches). 99 of 100 related identifiers fit max_nodes=100 (the maximum); pass the query above to datacite_search_works to list matching DataCite records (which can include non-paired matches).`;
    expect(out).toMatchObject({ truncated: true, shown: 100, cap: 100, notice });
    expect(out.notice?.split(query)).toHaveLength(2);
    expect(out.coverage.reverseMetadata).toEqual({ status: 'ok', total: 101, fetched: 100 });
    // The first 10 spokes list one related identifier each, so the page of 100 is read.
    const reverse = requestUrls(http).filter(
      (url) => url.searchParams.get('query') === reverseQuery([hub], ['IsPartOf']),
    );
    expect(reverse.map((url) => url.searchParams.get('page[size]'))).toEqual(['10', '100']);
    const text = contentText(result);
    expect(text).toContain(`> ${notice}`);
    expect(text).toContain('- **Reverse metadata:** ok · fetched 100 of 101 records\n');
  });
});

describe('the edge cap', () => {
  const DENSE = '10.5555/dense';
  const TARGET = '10.5555/dense-target';
  /** `count` distinct free-text relation types, numbered in assertion order. */
  const relationTypes = (count: number) =>
    Array.from({ length: count }, (_, i) => `Relation${String(i + 1).padStart(4, '0')}`);
  /** A root asserting `count` distinct relation types toward one DOI. */
  const denseRoot = (count: number, attributes: RawDoiAttributes = {}) =>
    record(DENSE, {
      ...attributes,
      relatedIdentifiers: relationTypes(count).map((relationType) => ({
        relationType,
        relatedIdentifier: TARGET,
        relatedIdentifierType: 'DOI',
      })),
    });
  const denseRoutes = (root: RawDoiResource, events: RawEventList['data'] = []) => [
    { match: rootRead(DENSE), respond: json(doiList([root])) },
    { match: reverseRead([DENSE]), respond: json(emptyDoiList()) },
    { match: eventsRead, respond: json(eventList(events)) },
    { match: idsRead, respond: byIds([]) },
  ];

  it('returns the first 1,000 edges found and discloses the cap on both surfaces', async () => {
    initServices(denseRoutes(denseRoot(1200)));
    const result = await run({ doi: DENSE });
    const out = output(result);
    const notice =
      '1,000 of 1,200 edges between the returned nodes are shown (at most 1,000 per call), in the order found: own metadata, records pointing at the root, Event Data, then the second hop; narrow relation_types or trace a returned node directly to see the rest of its edges.';
    expect(out).toMatchObject({ truncated: true, edgesFound: 1200, notice });
    expect(out.shown).toBeUndefined();
    expect(out.cap).toBeUndefined();
    expect(out.nodes.map((n) => n.id)).toEqual([DENSE, TARGET]);
    expect(out.edges.map((e) => e.relationType)).toEqual(relationTypes(1000));
    expect(out.coverage.ownMetadata).toEqual({ status: 'ok', edgeCount: 1200 });
    const text = contentText(result);
    expect(text).toContain('## Edges (1000)');
    expect(text).toContain(`- ${DENSE} —Relation1000→ ${TARGET} [metadata]`);
    expect(text).not.toContain('Relation1001');
    expect(text).toContain('**truncated:** true');
    expect(text).toContain('**edgesFound:** 1200');
    expect(text).not.toContain('**shown:**');
    expect(text).toContain(`> ${notice}`);
  });

  it('attributes citing works cut by each cap to that cap when both bind', async () => {
    const citers = ['10.5555/citer-1', '10.5555/citer-2', '10.5555/citer-3'];
    const events = citers.flatMap((citer) => [
      event(citer, 'cites', DENSE),
      event(DENSE, 'is-cited-by', citer),
    ]);
    initServices(denseRoutes(denseRoot(1000, { citationCount: 3 }), events));
    const result = await run({ doi: DENSE, max_nodes: 4 });
    const out = output(result);
    const notice = [
      eventRecovery(DENSE, 4),
      '3 of 4 related identifiers fit max_nodes=4; raise max_nodes (≤ 100) or narrow relation_types.',
      '1,000 of 1,004 edges between the returned nodes are shown (at most 1,000 per call), in the order found: own metadata, records pointing at the root, Event Data, then the second hop; narrow relation_types or trace a returned node directly to see the rest of its edges.',
      'DataCite records 3 citations for this DOI; 0 are shown. max_nodes=4 left 1 citing work out. The 1,000-edge cap dropped the edges recording 2 citing works.',
    ].join(' ');
    expect(out).toMatchObject({ truncated: true, shown: 4, cap: 4, edgesFound: 1004, notice });
    expect(out.nodes.map((n) => n.id)).toEqual([DENSE, TARGET, citers[0], citers[1]]);
    expect(out.edges).toHaveLength(1000);
    expect(out.edges.every((e) => e.to === TARGET)).toBe(true);
    const text = contentText(result);
    expect(text).toContain('**shown:** 4');
    expect(text).toContain('**cap:** 4');
    expect(text).toContain('**edgesFound:** 1004');
    expect(text).toContain(`> ${notice}`);
    expect(text).not.toContain('—Cites→');
  });

  it('returns exactly 1,000 edges whole, with no cap disclosed', async () => {
    initServices(denseRoutes(denseRoot(1000)));
    const result = await run({ doi: DENSE });
    const out = output(result);
    expect(out.edges.map((e) => e.relationType)).toEqual(relationTypes(1000));
    expect(out.truncated).toBeUndefined();
    expect(out.edgesFound).toBeUndefined();
    expect(out.notice).toBeUndefined();
    const text = contentText(result);
    expect(text).toContain(`- ${DENSE} —Relation1000→ ${TARGET} [metadata]`);
    expect(text).not.toContain('truncated');
    expect(text).not.toContain('edgesFound');
  });
});

describe('large reverse records', () => {
  const DATASET = '10.15468/m8zqqy';
  /** 3,999 other datasets a download derives from — about 400 KB of related identifiers. */
  const OTHER_DATASETS = Array.from({ length: 3_999 }, (_, i) => ({
    relationType: 'IsDerivedFrom',
    relatedIdentifier: `10.15468/${String(i).padStart(6, '0')}`,
    relatedIdentifierType: 'DOI',
  }));
  /** `count` GBIF-download-like records, each deriving from `root` among 4,000 datasets. */
  const downloads = (root: string, count: number) =>
    Array.from({ length: count }, (_, i) =>
      record(
        `10.15468/dl.${String(i + 1).padStart(4, '0')}`,
        {
          relatedIdentifiers: [
            {
              relationType: 'IsDerivedFrom',
              relatedIdentifier: root,
              relatedIdentifierType: 'DOI',
            },
            ...OTHER_DATASETS,
          ],
        },
        'gbif.gbif',
      ),
    );

  it('reads 10 records, not a 100-record page past the body limit, and discloses the cut on both surfaces', async () => {
    // A page of 100 of these records is about 40 MB, over the 32,000,000-byte body limit.
    const { http } = initServices([
      { match: rootRead(DATASET), respond: json(doiList([record(DATASET, {}, 'gbif.gbif')])) },
      { match: reverseRead([DATASET]), respond: paged(downloads(DATASET, 100), 9262) },
      { match: eventsRead, respond: json(eventList()) },
      { match: idsRead, respond: byIds([]) },
    ]);
    const result = await run({ doi: DATASET });
    const out = output(result);
    expect(out.coverage.reverseMetadata).toEqual({ status: 'ok', total: 9262, fetched: 10 });
    expect(out.nodes).toHaveLength(11);
    expect(out.edges).toHaveLength(10);
    expect(out.edges[0]).toEqual({
      from: '10.15468/dl.0001',
      to: DATASET,
      relationType: 'IsDerivedFrom',
      sources: ['reverse_metadata'],
    });
    const notice = `The DataCite records that point at this DOI are large (the first 10 list 40,000 related identifiers between them), so this call read 10 of the 9,262 rather than up to 100; pass query ${reverseQuery([DATASET])} to datacite_search_works to list them all.`;
    expect(out.notice).toBe(notice);
    expect(out).not.toHaveProperty('truncated');
    const text = contentText(result);
    expect(text).toContain(`> ${notice}`);
    expect(text).toContain('- **Reverse metadata:** ok · fetched 10 of 9,262 records\n');
    expect(text).toContain(`- 10.15468/dl.0001 —IsDerivedFrom→ ${DATASET} [reverse_metadata]`);
    const reverse = requestUrls(http).filter(
      (url) => url.searchParams.get('query') === reverseQuery([DATASET]),
    );
    expect(reverse.map((url) => url.searchParams.get('page[size]'))).toEqual(['10']);
  });

  it('names the reverse cut among the causes of uncounted citations', async () => {
    initServices([
      {
        match: rootRead(DATASET),
        respond: json(doiList([record(DATASET, { citationCount: 50 }, 'gbif.gbif')])),
      },
      { match: reverseRead([DATASET]), respond: paged(downloads(DATASET, 100), 9262) },
      { match: eventsRead, respond: json(eventList()) },
    ]);
    const result = await run({ doi: DATASET });
    // The counts appear once; the citation notice keeps the cut as a cause without restating them.
    const notice = `The DataCite records that point at this DOI are large (the first 10 list 40,000 related identifiers between them), so this call read 10 of the 9,262 rather than up to 100; pass query ${reverseQuery([DATASET])} to datacite_search_works to list them all. DataCite records 50 citations for this DOI; 0 are shown. Not every DataCite record that points at this DOI was read.`;
    expect(output(result).notice).toBe(notice);
    expect(contentText(result)).toContain(`> ${notice}`);
  });

  it('names the query the reverse read sent, relation types included, and adds no second shortfall sentence', async () => {
    // IsSourceOf reads, from the dataset's side, the downloads asserting IsDerivedFrom it.
    const { http } = initServices([
      { match: rootRead(DATASET), respond: json(doiList([record(DATASET, {}, 'gbif.gbif')])) },
      {
        match: reverseRead([DATASET], ['IsDerivedFrom']),
        respond: paged(downloads(DATASET, 100), 9262),
      },
    ]);
    const result = await run({ doi: DATASET, relation_types: ['issourceof'] });
    const out = output(result);
    expect(out.coverage.reverseMetadata).toEqual({ status: 'ok', total: 9262, fetched: 10 });
    const notice = `The DataCite records matching the reverse query for this DOI are large (the first 10 list 40,000 related identifiers between them), so this call read 10 of 9,262 matching records (an upper bound under relation_types — DataCite indexes relatedIdentifiers and relatedItems flat, so records can match on different entries) rather than up to 100; pass query ${reverseQuery([DATASET], ['IsDerivedFrom'])} to datacite_search_works to list all matching records (which can include non-paired matches).`;
    expect(out.notice).toBe(notice);
    expect(contentText(result)).toContain(`> ${notice}`);
    expect(
      requestUrls(http).filter(
        (url) => url.searchParams.get('query') === reverseQuery([DATASET], ['IsDerivedFrom']),
      ),
    ).toHaveLength(1);
  });

  it('names no query past the 2,000-character query limit of datacite_search_works', async () => {
    const long = `10.15468/${'m'.repeat(200)}`;
    expect(reverseQuery([long]).length).toBeGreaterThan(2000);
    initServices([
      { match: rootRead(long), respond: json(doiList([record(long, {}, 'gbif.gbif')])) },
      { match: reverseRead([long]), respond: paged(downloads(long, 100), 9262) },
      { match: eventsRead, respond: json(eventList()) },
      { match: idsRead, respond: byIds([]) },
    ]);
    const result = await run({ doi: long });
    const notice =
      'The DataCite records that point at this DOI are large (the first 10 list 40,000 related identifiers between them), so this call read 10 of the 9,262 rather than up to 100.';
    expect(output(result).notice).toBe(notice);
    const text = contentText(result);
    expect(text).toContain(`> ${notice}`);
    expect(text).not.toContain('pass query');
  });

  it('reads 10 records on the second hop too, and says so', async () => {
    const collection = '10.5555/collection';
    const member = record(
      DATASET,
      {
        relatedIdentifiers: [
          { relationType: 'IsPartOf', relatedIdentifier: collection, relatedIdentifierType: 'DOI' },
        ],
      },
      'gbif.gbif',
    );
    const { http } = initServices([
      { match: rootRead(collection), respond: json(doiList([record(collection)])) },
      { match: reverseRead([collection]), respond: paged([member]) },
      { match: eventsRead, respond: json(eventList()) },
      { match: reverseRead([DATASET]), respond: paged(downloads(DATASET, 100), 9262) },
      { match: idsRead, respond: byIds([member]) },
    ]);
    const result = await run({ doi: collection, depth: 2 });
    const out = output(result);
    expect(out.coverage.reverseMetadata).toEqual({
      status: 'ok',
      total: 1,
      fetched: 1,
      secondHop: { total: 9262, fetched: 10 },
    });
    expect(out.nodes.map(({ id, depth }) => [id, depth])).toEqual([
      [collection, 0],
      [DATASET, 1],
      ...downloads(DATASET, 10).map((download) => [download.id, 2]),
    ]);
    const notice =
      'The DataCite records that point at the neighbours the second hop expanded are large (the first 10 list 40,000 related identifiers between them), so the second hop read 10 of the 9,262 rather than up to 100.';
    expect(out.notice).toBe(notice);
    const text = contentText(result);
    expect(text).toContain(`> ${notice}`);
    expect(text).toContain(
      '- **Reverse metadata:** ok · fetched 1 of 1 records · second hop fetched 10 of 9,262 records',
    );
    const reverse2 = requestUrls(http).filter(
      (url) => url.searchParams.get('query') === reverseQuery([DATASET]),
    );
    expect(reverse2.map((url) => url.searchParams.get('page[size]'))).toEqual(['10']);
  });
});

describe('the reverse-read shortfall', () => {
  /** A journal article DataCite holds a linking copy of: its graph is the records pointing at it. */
  const NUMPY = '10.1038/s41586-020-2649-2';
  const notDataCite = (doi: string) =>
    `${doi} is not a DataCite DOI, so it has no DataCite metadata of its own; edges shown are DataCite records that point at it and, from Event Data, its outgoing links to confirmed DataCite works.`;
  /** `count` DataCite records asserting `relationType` on `doi`. */
  const pointing = (doi: string, relationType: string, count: number, prefix: string) =>
    Array.from({ length: count }, (_, i) =>
      record(`10.5555/${prefix}-${String(i + 1).padStart(3, '0')}`, {
        relatedIdentifiers: [
          { relationType, relatedIdentifier: doi, relatedIdentifierType: 'DOI' },
        ],
      }),
    );
  const articleRoutes = (
    doi: string,
    reverse: RawDoiResource[],
    total: number,
    types?: string[],
  ) => [
    { match: rootRead(doi), respond: json(emptyDoiList()) },
    { match: reverseRead([doi], types), respond: paged(reverse, total) },
    { match: eventsRead, respond: json(eventList()) },
    {
      match: idsRead,
      respond: byIds([linkingCopyRecord({ doi, title: 'An article', publicationYear: 2020 })]),
    },
  ];
  const expectNotice = (result: ToolResultLike, notice: string) => {
    expect(output(result).notice).toBe(notice);
    expect(contentText(result)).toContain(`> ${notice}`);
  };

  it('names the records left unread when no cap binds, with the query the reverse read sent', async () => {
    // 4 records assert IsSupplementTo; 96 matched on another entry and assert only References.
    initServices(
      articleRoutes(
        NUMPY,
        [
          ...pointing(NUMPY, 'IsSupplementTo', 4, 'supplement'),
          ...pointing(NUMPY, 'References', 96, 'referencing'),
        ],
        129,
        ['IsSupplementTo'],
      ),
    );
    const result = await run({ doi: NUMPY, max_nodes: 100, relation_types: ['IsSupplementedBy'] });
    const out = output(result);
    expect(out.coverage.reverseMetadata).toEqual({ status: 'ok', total: 129, fetched: 100 });
    expect(out.nodes).toHaveLength(5);
    expect(out.edges).toHaveLength(4);
    expect(out).not.toHaveProperty('truncated');
    expectNotice(
      result,
      `${notDataCite(NUMPY)} This call read 100 of 129 DataCite records matching the reverse query for this DOI and relation_types (an upper bound — DataCite indexes relatedIdentifiers and relatedItems flat, so records can match on different entries; at most 100 per call); pass query ${reverseQuery([NUMPY], ['IsSupplementTo'])} to datacite_search_works to list all matching records (which can include non-paired matches).`,
    );
  });

  it.each([
    {
      name: 'at max_nodes 100, naming the inverse types the reverse read sent',
      maxNodes: 100,
      relationTypes: ['IsSupplementedBy', 'IsCitedBy', 'IsReferencedBy'],
      reverseTypes: ['IsSupplementTo', 'Cites', 'References'],
      total: 411,
      cap: '99 of 100 related identifiers fit max_nodes=100 (the maximum); narrow relation_types.',
    },
    {
      name: 'below max_nodes 100, unfiltered',
      maxNodes: 50,
      relationTypes: undefined,
      reverseTypes: undefined,
      total: 419,
      cap: '49 of 100 related identifiers fit max_nodes=50; raise max_nodes (≤ 100) or narrow relation_types.',
    },
  ])(
    'sends the shortfall and the node cap in one notice $name',
    async ({ maxNodes, relationTypes, reverseTypes, total, cap }) => {
      initServices(
        articleRoutes(NUMPY, pointing(NUMPY, 'Cites', 100, 'citing'), total, reverseTypes),
      );
      const result = await run({
        doi: NUMPY,
        max_nodes: maxNodes,
        ...(relationTypes && { relation_types: relationTypes }),
      });
      const out = output(result);
      expect(out.coverage.reverseMetadata).toEqual({ status: 'ok', total, fetched: 100 });
      expect(out).toMatchObject({ truncated: true, shown: maxNodes, cap: maxNodes });
      expectNotice(
        result,
        relationTypes
          ? `${notDataCite(NUMPY)} This call read 100 of ${total} DataCite records matching the reverse query for this DOI and relation_types (an upper bound — DataCite indexes relatedIdentifiers and relatedItems flat, so records can match on different entries; at most 100 per call); pass query ${reverseQuery([NUMPY], reverseTypes)} to datacite_search_works to list all matching records (which can include non-paired matches). ${cap}`
          : `${notDataCite(NUMPY)} This call read 100 of the ${total} DataCite records that point at this DOI (at most 100 per call); pass query ${reverseQuery([NUMPY], reverseTypes)} to datacite_search_works to list them all. ${cap}`,
      );
    },
  );

  it('names the records left unread when no relation was found among those read', async () => {
    initServices(
      articleRoutes(NUMPY, pointing(NUMPY, 'References', 100, 'referencing'), 150, [
        'IsSupplementTo',
      ]),
    );
    const result = await run({ doi: NUMPY, relation_types: ['IsSupplementedBy'] });
    expect(output(result).edges).toEqual([]);
    expectNotice(
      result,
      `${notDataCite(NUMPY)} No relations of the requested relation_types were found in DataCite metadata or Event Data. Relations exist only where depositors asserted them or an Event Data link was harvested; this is not evidence that none exist. This call read 100 of 150 DataCite records matching the reverse query for this DOI and relation_types (an upper bound — DataCite indexes relatedIdentifiers and relatedItems flat, so records can match on different entries; at most 100 per call); pass query ${reverseQuery([NUMPY], ['IsSupplementTo'])} to datacite_search_works to list all matching records (which can include non-paired matches).`,
    );
  });

  it('keeps the counts but names no query past the 2,000-character query limit, in the cap step too', async () => {
    const long = `10.5555/${'a'.repeat(200)}`;
    expect(reverseQuery([long], ['Cites']).length).toBeGreaterThan(2000);
    initServices(articleRoutes(long, pointing(long, 'Cites', 100, 'citing'), 150, ['Cites']));
    const result = await run({ doi: long, max_nodes: 100, relation_types: ['IsCitedBy'] });
    expect(output(result)).toMatchObject({ truncated: true, shown: 100, cap: 100 });
    expectNotice(
      result,
      `${notDataCite(long)} This call read 100 of 150 DataCite records matching the reverse query for this DOI and relation_types (an upper bound — DataCite indexes relatedIdentifiers and relatedItems flat, so records can match on different entries; at most 100 per call). 99 of 100 related identifiers fit max_nodes=100 (the maximum).`,
    );
    expect(contentText(result)).not.toContain('pass query');
  });

  it.each([
    { letters: 110, named: true },
    { letters: 115, named: false },
  ])(
    'names a query of $letters-letter Cyrillic DOIs only if every page of its datacite_search_works search fits the URL limit: $named',
    async ({ letters, named }) => {
      const doi = `10.5555/${'д'.repeat(letters)}`;
      const query = reverseQuery([doi], ['HasMetadata']);
      // Under the 2,000-character query bound either way: the URL limit alone decides.
      expect(query.length).toBeLessThan(2000);
      initServices(
        articleRoutes(
          doi,
          [
            ...pointing(doi, 'HasMetadata', 4, 'metadata'),
            ...pointing(doi, 'References', 96, 'referencing'),
          ],
          150,
          ['HasMetadata'],
        ),
      );
      const result = await run({ doi, relation_types: ['IsMetadataFor'] });
      expect(output(result).coverage.reverseMetadata).toMatchObject({ total: 150, fetched: 100 });
      expectNotice(
        result,
        `${doi} is not a DataCite DOI, so it has no DataCite metadata of its own; edges shown are DataCite records that point at it. This call read 100 of 150 DataCite records matching the reverse query for this DOI and relation_types (an upper bound — DataCite indexes relatedIdentifiers and relatedItems flat, so records can match on different entries; at most 100 per call)${named ? `; pass query ${query} to datacite_search_works to list all matching records (which can include non-paired matches)` : ''}.`,
      );
    },
  );

  it.each([
    { name: 'names the query at exactly', suffix: 153, length: 2000, named: true },
    { name: 'names no query 10 characters past', suffix: 154, length: 2010, named: false },
  ])(
    '$name the 2,000-character query limit of datacite_search_works',
    async ({ suffix, length, named }) => {
      const doi = `10.5555/${'a'.repeat(suffix)}`;
      const query = reverseQuery([doi], ['HasMetadata']);
      expect(query).toHaveLength(length);
      // 4 records assert HasMetadata; 96 matched on another entry and assert only References.
      initServices(
        articleRoutes(
          doi,
          [
            ...pointing(doi, 'HasMetadata', 4, 'metadata'),
            ...pointing(doi, 'References', 96, 'referencing'),
          ],
          150,
          ['HasMetadata'],
        ),
      );
      const result = await run({ doi, relation_types: ['IsMetadataFor'] });
      expect(output(result).coverage.reverseMetadata).toEqual({
        status: 'ok',
        total: 150,
        fetched: 100,
      });
      // No citation type is requested, so Event Data is not read.
      expectNotice(
        result,
        `${doi} is not a DataCite DOI, so it has no DataCite metadata of its own; edges shown are DataCite records that point at it. This call read 100 of 150 DataCite records matching the reverse query for this DOI and relation_types (an upper bound — DataCite indexes relatedIdentifiers and relatedItems flat, so records can match on different entries; at most 100 per call)${named ? `; pass query ${query} to datacite_search_works to list all matching records (which can include non-paired matches)` : ''}.`,
      );
    },
  );

  it('adds nothing when every matching record was read', async () => {
    initServices(articleRoutes(NUMPY, pointing(NUMPY, 'Cites', 100, 'citing'), 100));
    const result = await run({ doi: NUMPY, max_nodes: 100 });
    expect(output(result).coverage.reverseMetadata).toEqual({
      status: 'ok',
      total: 100,
      fetched: 100,
    });
    expect(output(result).notice).not.toContain('This call read');
    expect(contentText(result)).not.toContain('This call read');
  });
});

describe('node version string', () => {
  it('requests version in fields[dois] across root, reverse, frontier, and ids= calls, populates nodes[].version, keeps root unchanged, and renders an escaped version column', async () => {
    const concept = '10.5281/zenodo.4448355';
    const v1 = '10.5281/zenodo.4448356';
    const v2 = '10.5281/zenodo.6342069';
    const v3 = '10.5281/zenodo.7000000';
    const rootRec = record(
      concept,
      {
        titles: [{ title: 'akpetty/NESOSIM: Version 1.1' }],
        version: 'v1.1.1',
        relatedIdentifiers: [
          { relationType: 'HasVersion', relatedIdentifier: v1, relatedIdentifierType: 'DOI' },
        ],
      },
      'cern.zenodo',
    );
    const v1Rec = record(
      v1,
      {
        titles: [{ title: 'akpetty/NESOSIM: Version 1.1' }],
        version: '  v1.1  ',
        relatedIdentifiers: [
          { relationType: 'IsVersionOf', relatedIdentifier: concept, relatedIdentifierType: 'DOI' },
          { relationType: 'HasVersion', relatedIdentifier: v3, relatedIdentifierType: 'DOI' },
        ],
      },
      'cern.zenodo',
    );
    const v2Rec = record(
      v2,
      {
        titles: [{ title: 'akpetty/NESOSIM: Version 1.1' }],
        version: 'v1.2 | beta\nrc1',
        relatedIdentifiers: [
          { relationType: 'IsVersionOf', relatedIdentifier: concept, relatedIdentifierType: 'DOI' },
        ],
      },
      'cern.zenodo',
    );
    const v3Rec = record(
      v3,
      {
        titles: [{ title: 'akpetty/NESOSIM: Version 1.1' }],
        version: 'v1.3',
      },
      'cern.zenodo',
    );
    const { http } = initServices([
      { match: rootRead(concept), respond: json(doiList([rootRec])) },
      { match: reverseRead([concept], ['IsVersionOf']), respond: json(doiList([v2Rec])) },
      { match: reverseRead([v1, v2], ['IsVersionOf']), respond: json(emptyDoiList()) },
      { match: idsRead, respond: byIds([v1Rec, v2Rec, v3Rec]) },
    ]);
    const result = await run({
      doi: concept,
      depth: 2,
      relation_types: ['HasVersion'],
      include_event_data: false,
    });
    const out = output(result);
    // output.root stays unchanged (no version field, like citationCount/versionCount).
    expect(out.root).not.toHaveProperty('version');
    expect(out.nodes.find((n) => n.id === concept)).toMatchObject({
      depth: 0,
      hydrated: true,
      version: 'v1.1.1',
    });
    expect(out.nodes.find((n) => n.id === v1)).toMatchObject({
      depth: 1,
      hydrated: true,
      version: 'v1.1',
    });
    expect(out.nodes.find((n) => n.id === v2)).toMatchObject({
      depth: 1,
      hydrated: true,
      version: 'v1.2 | beta\nrc1',
    });
    expect(out.nodes.find((n) => n.id === v3)).toMatchObject({
      depth: 2,
      hydrated: true,
      version: 'v1.3',
    });

    const text = contentText(result);
    expect(text).toContain(
      '| id | idType | DataCite | depth | hydrated | year | type | repository | version | citations | versions | title |',
    );
    expect(text).toContain('| cern.zenodo | v1.1.1 |');
    expect(text).toContain('| cern.zenodo | v1.1 |');
    expect(text).toContain('| cern.zenodo | v1.2 \\| beta rc1 |');
    expect(text).toContain('| cern.zenodo | v1.3 |');

    const doiUrls = requestUrls(http).filter((url) => url.pathname === '/dois');
    expect(doiUrls.length).toBeGreaterThanOrEqual(4);
    for (const url of doiUrls) {
      const fields = url.searchParams.get('fields[dois]')?.split(',') ?? [];
      expect(fields).toContain('version');
    }
  });

  it('omits version when absent, null, blank, or unhydrated and renders Not available in the table', async () => {
    const hub = '10.5555/ver-hub';
    const absent = '10.5555/ver-absent';
    const nulled = '10.5555/ver-null';
    const blank = '10.5555/ver-blank';
    const leaf = 'https://example.org/spec';
    const rootRec = record(hub, {
      version: null,
      relatedIdentifiers: [
        { relationType: 'HasVersion', relatedIdentifier: absent, relatedIdentifierType: 'DOI' },
        { relationType: 'HasVersion', relatedIdentifier: nulled, relatedIdentifierType: 'DOI' },
        { relationType: 'HasVersion', relatedIdentifier: blank, relatedIdentifierType: 'DOI' },
        { relationType: 'HasVersion', relatedIdentifier: leaf, relatedIdentifierType: 'URL' },
      ],
    });
    initServices([
      { match: rootRead(hub), respond: json(doiList([rootRec])) },
      { match: reverseRead([hub], ['IsVersionOf']), respond: json(emptyDoiList()) },
      {
        match: idsRead,
        respond: byIds([
          record(absent, { titles: [{ title: 'Absent' }] }),
          record(nulled, { titles: [{ title: 'Nulled' }], version: null }),
          record(blank, { titles: [{ title: 'Blank' }], version: '   ' }),
        ]),
      },
    ]);
    const result = await run({
      doi: hub,
      relation_types: ['HasVersion'],
      include_event_data: false,
    });
    const out = output(result);
    for (const id of [hub, absent, nulled, blank, leaf]) {
      expect(out.nodes.find((n) => n.id === id)).not.toHaveProperty('version');
    }
    const text = contentText(result);
    expect(text).toContain(
      `| ${leaf} | URL | — | 1 | false | Not available | Not available | Not available | Not available | Not available | Not available | Not available |`,
    );
    expect(text).toContain(
      `| ${blank} | DOI | true | 1 | true | Not available | Not available | dryad.dryad | Not available | Not available | Not available | Blank |`,
    );
  });
});

describe('flat-indexed reverse relation totals', () => {
  const FLAT_CAVEAT =
    'DataCite indexes relatedIdentifiers and relatedItems flat, so records can match on different entries';

  it('documents reverseMetadata.total, secondHop.total, and notice as flat-indexed upper bounds under relation_types', () => {
    const coverageShape = traceRelationsTool.output.shape.coverage.shape.reverseMetadata.shape;
    const totalDesc = coverageShape.total.description ?? '';
    const secondHopDesc = coverageShape.secondHop.unwrap().shape.total.description ?? '';
    const noticeDesc = traceRelationsTool.enrichment?.notice?.description ?? '';
    for (const desc of [totalDesc, secondHopDesc, noticeDesc]) {
      expect(desc).toContain('upper bound');
      expect(desc).toContain('relatedIdentifiers');
      expect(desc).toContain('relatedItems');
      expect(desc).toContain('flat');
    }
    expect(noticeDesc).toContain('non-paired');
  });

  it('qualifies the shortfall notice and search query caveat under relation_types while keeping total numeric', async () => {
    const concept = '10.5281/zenodo.592536';
    const versions = Array.from({ length: 98 }, (_, i) =>
      record(
        `10.5281/zenodo.${100000 + i}`,
        {
          relatedIdentifiers: [
            {
              relationType: 'IsVersionOf',
              relatedIdentifier: concept,
              relatedIdentifierType: 'DOI',
            },
          ],
        },
        'cern.zenodo',
      ),
    );
    // Two records that match the flat-indexed reverse query on different entries (Requires on concept + IsVersionOf another).
    const nonPaired = [17218872, 17218596].map((n) =>
      record(
        `10.5281/zenodo.${n}`,
        {
          relatedIdentifiers: [
            { relationType: 'Requires', relatedIdentifier: concept, relatedIdentifierType: 'DOI' },
            {
              relationType: 'IsVersionOf',
              relatedIdentifier: '10.5281/zenodo.9999999',
              relatedIdentifierType: 'DOI',
            },
          ],
        },
        'cern.zenodo',
      ),
    );
    initServices([
      { match: rootRead(concept), respond: json(doiList([record(concept, {}, 'cern.zenodo')])) },
      {
        match: reverseRead([concept], ['IsVersionOf']),
        respond: paged([...versions, ...nonPaired], 105),
      },
    ]);
    const result = await run({
      doi: concept,
      relation_types: ['HasVersion'],
      max_nodes: 100,
      include_event_data: false,
    });
    const out = output(result);
    expect(out.coverage.reverseMetadata).toEqual({ status: 'ok', total: 105, fetched: 100 });
    expect(out.edges).toHaveLength(98);
    const query = reverseQuery([concept], ['IsVersionOf']);
    const notice = `This call read 100 of 105 DataCite records matching the reverse query for this DOI and relation_types (an upper bound — ${FLAT_CAVEAT}; at most 100 per call); pass query ${query} to datacite_search_works to list all matching records (which can include non-paired matches).`;
    expect(out.notice).toBe(notice);
    expect(contentText(result)).toContain(`> ${notice}`);
  });

  it('qualifies the large-records notice on the second hop under relation_types', async () => {
    const collection = '10.5555/flat-collection';
    const memberId = '10.5555/flat-member';
    const member = record(memberId, {
      relatedIdentifiers: [
        { relationType: 'IsPartOf', relatedIdentifier: collection, relatedIdentifierType: 'DOI' },
      ],
    });
    const heavySecondHop = Array.from({ length: 100 }, (_, i) =>
      record(`10.5555/heavy-${String(i + 1).padStart(3, '0')}`, {
        relatedIdentifiers: [
          { relationType: 'IsPartOf', relatedIdentifier: memberId, relatedIdentifierType: 'DOI' },
          ...Array.from({ length: 1_500 }, (__, j) => ({
            relationType: 'References',
            relatedIdentifier: `10.5555/ref-${j}`,
            relatedIdentifierType: 'DOI',
          })),
        ],
      }),
    );
    initServices([
      { match: rootRead(collection), respond: json(doiList([record(collection)])) },
      { match: reverseRead([collection], ['IsPartOf']), respond: paged([member]) },
      { match: reverseRead([memberId], ['IsPartOf']), respond: paged(heavySecondHop, 500) },
      { match: idsRead, respond: byIds([member]) },
    ]);
    const result = await run({
      doi: collection,
      depth: 2,
      relation_types: ['HasPart'],
      include_event_data: false,
    });
    const out = output(result);
    expect(out.coverage.reverseMetadata.secondHop).toEqual({ total: 500, fetched: 10 });
    const notice = `The DataCite records matching the reverse query for the neighbours the second hop expanded are large (the first 10 list 15,010 related identifiers between them), so the second hop read 10 of 500 matching records (an upper bound under relation_types — ${FLAT_CAVEAT}) rather than up to 100.`;
    expect(out.notice).toBe(notice);
    expect(contentText(result)).toContain(`> ${notice}`);
  });
});

describe('hydration within the time budget', () => {
  const DATASET = '10.15468/m8zqqy';
  /** `count` GBIF download DOIs. */
  const downloadIds = (count: number) =>
    Array.from({ length: count }, (_, i) => `10.15468/dl.${String(i + 1).padStart(4, '0')}`);
  const citing = downloadIds(89);
  /** `ids=` asks for node fields only, so a hydrated record carries no related identifiers. */
  const hydrated = citing.map((doi) => record(doi, {}, 'gbif.gbif'));
  const idsOf = (request: Request) =>
    new URL(request.url).searchParams.get('ids')?.split(',') ?? [];
  /** Answers an `ids=` batch after `ms`, unless the request is cancelled first. */
  const answerAfter = (ms: number, request: Request): Promise<Response> =>
    new Promise((resolve, reject) => {
      const timer = setTimeout(() => resolve(byIds(hydrated)(request)), ms);
      request.signal.addEventListener(
        'abort',
        () => {
          clearTimeout(timer);
          reject(request.signal.reason);
        },
        { once: true },
      );
    });
  /** A DataCite root that the 89 downloads reference through Event Data, and nothing else. */
  const citedRoot = (hydrate: (request: Request) => Response | Promise<Response>) => [
    { match: rootRead(DATASET), respond: json(doiList([record(DATASET, {}, 'gbif.gbif')])) },
    { match: reverseRead([DATASET]), respond: json(emptyDoiList()) },
    {
      match: eventsRead,
      respond: json(eventList(citing.map((doi) => event(doi, 'references', DATASET)))),
    },
    { match: idsRead, respond: hydrate },
  ];
  /** The size of every `ids=` batch requested, in order. */
  const batchSizes = (http: FetchMockHarness) =>
    requestUrls(http)
      .filter((url) => url.searchParams.has('ids'))
      .map((url) => url.searchParams.get('ids')?.split(',').length);

  it('returns the graph with the nodes DataCite did not hydrate in time as unhydrated leaves, and says so on both surfaces', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    // Only the batch of the first 10 downloads answers, in 3.5 s; every other batch hangs.
    const firstTen = citing.slice(0, 10);
    const { http } = initServices(
      citedRoot((request) =>
        idsOf(request).every((id) => firstTen.includes(id))
          ? answerAfter(3_500, request)
          : hang(request),
      ),
    );
    let settled = false;
    const pending = run({ doi: DATASET, max_nodes: 100 }).finally(() => {
      settled = true;
    });
    // The hydration deadline, 40 s into the call, cancels the two batches still in flight.
    await vi.advanceTimersByTimeAsync(39_999);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(settled).toBe(true);
    const result = await pending;
    expect(result.isError).toBeFalsy();
    const out = output(result);
    expect(out.nodes).toHaveLength(90);
    expect(out.nodes.filter((n) => n.depth === 1 && n.hydrated).map((n) => n.id)).toEqual(firstTen);
    expect(out.nodes[11]).toEqual({
      id: '10.15468/dl.0011',
      idType: 'DOI',
      depth: 1,
      hydrated: false,
    });
    expect(out.edges).toHaveLength(89);
    expect(out.edges).toContainEqual({
      from: '10.15468/dl.0089',
      to: DATASET,
      relationType: 'References',
      sources: ['event_data'],
      eventSources: ['crossref'],
    });
    const notice =
      "DataCite did not return the records of 79 DOI nodes within this call's time budget, so they are listed unhydrated (hydrated: false) with their DOIs and edges; datacite_get_work fetches any one of them.";
    expect(out.notice).toBe(notice);
    const text = contentText(result);
    expect(text).toContain(`> ${notice}`);
    expect(text).toContain('| 10.15468/dl.0011 | DOI | — | 1 | false | Not available |');
    expect(text).toContain(
      `- 10.15468/dl.0089 —References→ ${DATASET} [event_data, event source crossref]`,
    );
    // One attempt each: two batches time out at 20 s, two are cancelled at 40 s, four are never sent.
    expect(batchSizes(http)).toEqual([10, 10, 10, 10, 10]);
  });

  it('hydrates 10 nodes per request, two requests at a time, and every node when the batches answer in time', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    let inFlight = 0;
    let mostInFlight = 0;
    const { http } = initServices(
      citedRoot(async (request) => {
        inFlight++;
        mostInFlight = Math.max(mostInFlight, inFlight);
        try {
          // 350 ms per record: a batch of 10 answers in 3.5 s.
          return await answerAfter(idsOf(request).length * 350, request);
        } finally {
          inFlight--;
        }
      }),
    );
    let settled = false;
    const pending = run({ doi: DATASET, max_nodes: 100 }).finally(() => {
      settled = true;
    });
    // Four rounds of two batches of 10, then the last 9: 17.15 s, where one at a time takes 31.15 s.
    await vi.advanceTimersByTimeAsync(17_150);
    expect(settled).toBe(true);
    const result = await pending;
    const out = output(result);
    expect(out.nodes).toHaveLength(90);
    expect(out.nodes.every((n) => n.hydrated)).toBe(true);
    expect(out).not.toHaveProperty('notice');
    expect(contentText(result)).toContain(
      '| 10.15468/dl.0089 | DOI | true | 1 | true | Not available | Not available | gbif.gbif |',
    );
    expect(mostInFlight).toBe(2);
    expect(batchSizes(http)).toEqual([10, 10, 10, 10, 10, 10, 10, 10, 9]);
  });

  it('leaves out the Event Data objects of a non-DataCite root whose lookup did not answer, and counts them', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    const article = '10.5555/article';
    const cited = downloadIds(12);
    const lastTwo = cited.slice(10);
    initServices([
      { match: rootRead(article), respond: json(emptyDoiList()) },
      { match: reverseRead([article]), respond: json(emptyDoiList()) },
      {
        match: eventsRead,
        respond: json(eventList(cited.map((doi) => event(article, 'cites', doi)))),
      },
      // The batch holding the last two objects hangs until its one attempt times out at 20 s.
      {
        match: idsRead,
        respond: (request: Request) =>
          idsOf(request).some((id) => lastTwo.includes(id))
            ? hang(request)
            : byIds(hydrated)(request),
      },
    ]);
    const pending = run({ doi: article });
    await vi.advanceTimersByTimeAsync(20_000);
    const result = await pending;
    const out = output(result);
    expect(out.nodes.map((n) => n.id)).toEqual([article, ...cited.slice(0, 10)]);
    expect(out.coverage.eventData).toMatchObject({ total: 12, fetched: 12, kept: 10 });
    const sentence =
      "Event Data links this DOI to 2 more DOIs whose DataCite lookups did not answer within this call's time budget, so they are left out as unconfirmed (only DataCite DOIs are kept); retry to check them.";
    expect(out.notice).toContain(sentence);
    expect(out.notice).not.toContain('did not return the records');
    expect(contentText(result)).toContain(sentence);
  });

  it('stops hydrating the first hop 25 s into a depth-2 call, leaving the second hop a full attempt', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    const collection = '10.5555/collection';
    const member = record('10.5555/member', {
      relatedIdentifiers: [
        { relationType: 'IsPartOf', relatedIdentifier: collection, relatedIdentifierType: 'DOI' },
      ],
    });
    /** 21 parts the root asserts: three `ids=` batches that never answer. */
    const parts = downloadIds(21);
    const { http } = initServices([
      {
        match: rootRead(collection),
        respond: json(
          doiList([
            record(collection, {
              relatedIdentifiers: parts.map((doi) => ({
                relationType: 'HasPart',
                relatedIdentifier: doi,
                relatedIdentifierType: 'DOI',
              })),
            }),
          ]),
        ),
      },
      { match: reverseRead([collection]), respond: paged([member]) },
      { match: eventsRead, respond: json(eventList()) },
      { match: reverseRead([member.id]), respond: json(emptyDoiList()) },
      {
        match: idsRead,
        respond: (request: Request) =>
          idsOf(request).includes(member.id) ? byIds([member])(request) : hang(request),
      },
    ]);
    let settled = false;
    const pending = run({ doi: collection, depth: 2 }).finally(() => {
      settled = true;
    });
    // Two batches time out at 20 s; the deadline cancels the third at 25 s, then the second hop runs.
    await vi.advanceTimersByTimeAsync(24_999);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(settled).toBe(true);
    const out = output(await pending);
    expect(out.coverage.reverseMetadata.secondHop).toEqual({ total: 0, fetched: 0 });
    expect(requestUrls(http).some((url) => url.searchParams.get('ids') === member.id)).toBe(true);
    expect(out.nodes.filter((n) => !n.hydrated).map((n) => n.id)).toEqual(parts);
    expect(out.notice).toBe(
      "DataCite did not return the records of 21 DOI nodes within this call's time budget, so they are listed unhydrated (hydrated: false) with their DOIs and edges; datacite_get_work fetches any one of them.",
    );
    expect(batchSizes(http)).toEqual([10, 10, 1, 1]);
  });
});

describe('the request ceiling', () => {
  it('guard: a non-DataCite root at depth 2 and max_nodes 100 makes at most 31 requests: both reverse reads paged twice, and the event-object and final hydrations at ten ids= batches plus a comma query each', async () => {
    const root = '10.5555/article';
    const relation = (relationType: string, target: string) => ({
      relationType,
      relatedIdentifier: target,
      relatedIdentifierType: 'DOI',
    });
    /** 96 plain second-hop DOIs: with a comma DOI they fill the 97 nodes left, in ten ids= batches. */
    const secondPlain = Array.from(
      { length: 96 },
      (_, i) => `10.5555/second-${String(i + 1).padStart(3, '0')}`,
    );
    /**
     * relation_types Cites keeps the records the root cites, which assert IsCitedBy it. The
     * frontier is two of them, a comma DOI and a plain one, each citing second-hop DOIs.
     */
    const citedComma = record('10.5555/cited,comma', {
      relatedIdentifiers: [relation('IsCitedBy', root), relation('Cites', '10.5555/second,comma')],
    });
    const citedPlain = record('10.5555/cited-plain', {
      relatedIdentifiers: [
        relation('IsCitedBy', root),
        ...secondPlain.map((doi) => relation('Cites', doi)),
      ],
    });
    /**
     * Nine more records the reverse query matches, with IsCitedBy on another identifier; the
     * pair check drops them. The read takes both pages while the first hop holds two nodes,
     * the fewest that leave the second hop the 97 nodes that take the most batches.
     */
    const unverified = Array.from({ length: 9 }, (_, i) =>
      record(`10.5555/near-${i + 1}`, {
        relatedIdentifiers: [relation('References', root), relation('IsCitedBy', '10.5555/other')],
      }),
    );
    const frontier = [citedComma.id, citedPlain.id];
    /** 11 records the plain frontier node cites, so the second reverse read takes both pages too. */
    const reusing = Array.from({ length: 11 }, (_, i) =>
      record(`10.5555/reuse-${i + 1}`, {
        relatedIdentifiers: [relation('IsCitedBy', citedPlain.id)],
      }),
    );
    /** 100 outgoing event objects, 99 plain and one comma DOI, none of them a DataCite DOI. */
    const references = [
      ...Array.from({ length: 99 }, (_, i) => `10.5555/ref-${String(i + 1).padStart(3, '0')}`),
      '10.5555/ref,comma',
    ];
    const commaRead = (doi: string) => dataCite('/dois', param('query', `doi:("${doi}")`));
    const { http } = initServices([
      { match: rootRead(root), respond: json(emptyDoiList()) },
      {
        match: reverseRead([root], ['IsCitedBy']),
        respond: paged([citedComma, citedPlain, ...unverified]),
      },
      {
        match: eventsRead,
        respond: json(eventList(references.map((object) => event(root, 'cites', object)))),
      },
      { match: commaRead('10.5555/ref,comma'), respond: json(emptyDoiList()) },
      { match: commaRead(citedComma.id), respond: json(doiList([citedComma])) },
      { match: commaRead('10.5555/second,comma'), respond: json(emptyDoiList()) },
      { match: reverseRead(frontier, ['IsCitedBy']), respond: paged(reusing) },
      { match: idsRead, respond: byIds([citedPlain]) },
    ]);
    const result = await run({ doi: root, depth: 2, max_nodes: 100, relation_types: ['Cites'] });
    const out = output(result);
    expect(out.nodes).toHaveLength(100);
    expect(out.nodes.filter((n) => n.depth === 1).map((n) => n.id)).toEqual(frontier);
    // The second-hop pool fills in order found: the frontier's own metadata first.
    expect(out.nodes.filter((n) => n.depth === 2).map((n) => n.id)).toEqual([
      ...secondPlain,
      '10.5555/second,comma',
    ]);
    expect(out.coverage.reverseMetadata).toEqual({
      status: 'ok',
      total: 11,
      fetched: 11,
      secondHop: { total: 11, fetched: 11 },
    });
    expect(out.coverage.eventData).toMatchObject({ total: 100, fetched: 100, kept: 0 });
    const urls = requestUrls(http);
    const pageSizes = (dois: string[]) =>
      urls
        .filter((url) => url.searchParams.get('query') === reverseQuery(dois, ['IsCitedBy']))
        .map((url) => url.searchParams.get('page[size]'));
    expect(pageSizes([root])).toEqual(['10', '100']);
    expect(pageSizes(frontier)).toEqual(['10', '100']);
    // Event objects, the root, the frontier's own records, then the second hop's nodes.
    expect(
      urls
        .filter((url) => url.searchParams.has('ids'))
        .map((url) => url.searchParams.get('ids')?.split(',').length),
    ).toEqual([10, 10, 10, 10, 10, 10, 10, 10, 10, 9, 1, 1, 10, 10, 10, 10, 10, 10, 10, 10, 10, 6]);
    expect(urls.filter((url) => url.searchParams.get('query')?.startsWith('doi:('))).toHaveLength(
      3,
    );
    expect(http.calls).toHaveLength(31);
  });
});

describe('the citation-count notice', () => {
  const CITED = '10.5555/cited';
  /** `count` works citing CITED, each through one Event Data link per side. */
  const citationEvents = (count: number) =>
    Array.from(
      { length: count },
      (_, i) => `10.5555/citer-${String(i + 1).padStart(3, '0')}`,
    ).flatMap((citer) => [event(citer, 'cites', CITED), event(CITED, 'is-cited-by', citer)]);
  const citedRoutes = ({
    attributes = {},
    events = [],
    eventTotal = events.length,
    reverse = [],
    reverseTotal = reverse.length,
    reverseTypes,
  }: {
    attributes?: RawDoiAttributes;
    events?: RawEventList['data'];
    eventTotal?: number;
    reverse?: RawDoiResource[];
    reverseTotal?: number;
    reverseTypes?: string[];
  }) => [
    { match: rootRead(CITED), respond: json(doiList([record(CITED, attributes)])) },
    { match: reverseRead([CITED], reverseTypes), respond: paged(reverse, reverseTotal) },
    { match: eventsRead, respond: json({ data: events, meta: { total: eventTotal } }) },
    { match: idsRead, respond: byIds([]) },
  ];
  const noRelations =
    'No relations were found in DataCite metadata or Event Data. Relations exist only where depositors asserted them or an Event Data link was harvested; this is not evidence that none exist.';

  it('names the Event Data events left unread, and the per-type calls that read more', async () => {
    initServices(
      citedRoutes({
        attributes: { citationCount: 80 },
        events: citationEvents(50),
        eventTotal: 160,
      }),
    );
    const result = await run({ doi: CITED, max_nodes: 100 });
    const out = output(result);
    expect(out.coverage.eventData).toEqual({
      status: 'ok',
      scope: 'both_sides',
      total: 160,
      fetched: 100,
      kept: 100,
    });
    expect(out.nodes).toHaveLength(51);
    const notice = `${eventRecovery(CITED, 100)} DataCite records 80 citations for this DOI; 50 are shown. This call read 100 of the 160 Event Data events on this DOI, the most one call reads; a call per citation type (relation_types IsCitedBy, IsReferencedBy, or IsSupplementTo) reads the first 100 of each.`;
    expect(out.notice).toBe(notice);
    expect(out).not.toHaveProperty('truncated');
    const text = contentText(result);
    expect(text).toContain('**DataCite counts:** 80 citations');
    expect(text).toContain(`> ${notice}`);
    expect(text).not.toContain('accrue');
  });

  it('names the citing works max_nodes left out', async () => {
    initServices(citedRoutes({ attributes: { citationCount: 50 }, events: citationEvents(50) }));
    const result = await run({ doi: CITED, max_nodes: 20 });
    const out = output(result);
    const notice = `${eventRecovery(CITED, 20)} 19 of 50 related identifiers fit max_nodes=20; raise max_nodes (≤ 100) or narrow relation_types. DataCite records 50 citations for this DOI; 19 are shown. max_nodes=20 left 31 citing works out.`;
    expect(out).toMatchObject({ truncated: true, shown: 20, cap: 20, notice });
    expect(contentText(result)).toContain(`> ${notice}`);
  });

  it('names Event Data as unread when include_event_data is false', async () => {
    initServices(citedRoutes({ attributes: { citationCount: 3 } }));
    const result = await run({ doi: CITED, include_event_data: false });
    const notice =
      'No relations were found in DataCite metadata. Relations exist only where depositors asserted them or an Event Data link was harvested; this is not evidence that none exist. DataCite records 3 citations for this DOI; 0 are shown. Event Data, the source of most citation links, was not read (include_event_data is false).';
    expect(output(result).notice).toBe(notice);
    expect(contentText(result)).toContain(`> ${notice}`);
  });

  it('names the citation types relation_types leaves out', async () => {
    initServices(
      citedRoutes({ attributes: { citationCount: 3 }, reverseTypes: ['IsSupplementedBy'] }),
    );
    const result = await run({ doi: CITED, relation_types: ['IsSupplementTo'] });
    const notice =
      'No relations of the requested relation_types were found in DataCite metadata or Event Data. Relations exist only where depositors asserted them or an Event Data link was harvested; this is not evidence that none exist. DataCite records 3 citations for this DOI; 0 are shown. relation_types leaves out the citation types IsCitedBy and IsReferencedBy.';
    expect(output(result).notice).toBe(notice);
    expect(contentText(result)).toContain(`> ${notice}`);
  });

  it('counts the reverse-query records left unread once and keeps them as a cause', async () => {
    // Matched upstream on a Cites attached to another identifier; none asserts a citation of CITED.
    const documenting = Array.from({ length: 100 }, (_, i) =>
      record(`10.5555/doc-${i + 1}`, {
        relatedIdentifiers: [
          {
            relationType: 'IsDocumentedBy',
            relatedIdentifier: CITED,
            relatedIdentifierType: 'DOI',
          },
          {
            relationType: 'Cites',
            relatedIdentifier: '10.5555/elsewhere',
            relatedIdentifierType: 'DOI',
          },
        ],
      }),
    );
    const citationTypes = ['IsCitedBy', 'IsReferencedBy', 'IsSupplementTo'];
    initServices(
      citedRoutes({
        attributes: { citationCount: 5 },
        reverse: documenting,
        reverseTotal: 150,
        reverseTypes: ['Cites', 'References', 'IsSupplementedBy'],
      }),
    );
    const result = await run({ doi: CITED, relation_types: citationTypes });
    const out = output(result);
    expect(out.coverage.reverseMetadata).toEqual({ status: 'ok', total: 150, fetched: 100 });
    // Without the cause, "Every source was read in full" would claim a complete read.
    const notice = `No relations of the requested relation_types were found in DataCite metadata or Event Data. Relations exist only where depositors asserted them or an Event Data link was harvested; this is not evidence that none exist. This call read 100 of 150 DataCite records matching the reverse query for this DOI and relation_types (an upper bound — DataCite indexes relatedIdentifiers and relatedItems flat, so records can match on different entries; at most 100 per call); pass query ${reverseQuery([CITED], ['Cites', 'References', 'IsSupplementedBy'])} to datacite_search_works to list all matching records (which can include non-paired matches). DataCite records 5 citations for this DOI; 0 are shown. Not every DataCite record that points at this DOI was read.`;
    expect(out.notice).toBe(notice);
    expect(out.notice?.match(/150/g)).toHaveLength(1);
    expect(contentText(result)).toContain(`> ${notice}`);
  });

  it('points at version DOIs only for a DOI that has versions', async () => {
    initServices(
      citedRoutes({ attributes: { citationCount: 3, versionCount: 2 }, events: citationEvents(1) }),
    );
    const result = await run({ doi: CITED });
    const notice =
      'DataCite records 3 citations for this DOI; 1 is shown. Citations accrue per DOI — trace the concept DOI and its version DOIs separately.';
    expect(output(result).notice).toBe(notice);
    expect(contentText(result)).toContain(`> ${notice}`);
  });

  it('adds nothing when every citation DataCite counts is shown', async () => {
    initServices(citedRoutes({ attributes: { citationCount: 2 }, events: citationEvents(2) }));
    const result = await run({ doi: CITED });
    expect(output(result)).not.toHaveProperty('notice');
    expect(contentText(result)).not.toContain('DataCite records');
  });

  it('skips the notice when relation_types admits no citation of the DOI', async () => {
    // Cites keeps what the DOI cites; nothing it admits is a citation of the DOI.
    initServices(citedRoutes({ attributes: { citationCount: 3 }, reverseTypes: ['IsCitedBy'] }));
    const result = await run({ doi: CITED, relation_types: ['Cites'] });
    const out = output(result);
    expect(out.notice).toBe(
      noRelations.replace('No relations', 'No relations of the requested relation_types'),
    );
    expect(contentText(result)).not.toContain('DataCite records');
  });
});

describe('relation_types and Event Data', () => {
  it('reads each type from the root side: HasPart finds the parts asserting IsPartOf it, shown as asserted', async () => {
    // Both matched upstream on a type attached to another identifier; what each asserts on the root fails the filter.
    const citing = record('10.5061/dryad.9999', {
      relatedIdentifiers: [
        { relationType: 'References', relatedIdentifier: ROOT, relatedIdentifierType: 'DOI' },
        {
          relationType: 'IsPartOf',
          relatedIdentifier: '10.5555/other',
          relatedIdentifierType: 'DOI',
        },
      ],
    });
    const parent = record('10.5061/dryad.collection', {
      relatedIdentifiers: [
        { relationType: 'HasPart', relatedIdentifier: ROOT, relatedIdentifierType: 'DOI' },
        {
          relationType: 'IsPartOf',
          relatedIdentifier: '10.5555/archive',
          relatedIdentifierType: 'DOI',
        },
      ],
    });
    const { http } = initServices([
      { match: rootRead(ROOT), respond: fixtureResponse('datacite/graph/root-dryad-8515.json') },
      {
        match: reverseRead([ROOT], ['IsPartOf', 'Cites']),
        respond: json(doiList([...dryad8515ReversePage().data, citing, parent])),
      },
      { match: eventsRead, respond: fixtureResponse('datacite/graph/events-dryad-8515.json') },
      { match: idsRead, respond: byIds([PPAT_COPY]) },
    ]);
    const result = await run({ doi: ROOT, relation_types: ['hasPart', 'IS_CITED_BY', 'HasPart'] });
    const out = output(result);
    expect(out.edges.map((e) => [e.from, e.relationType, e.sources])).toEqual([
      [ROOT, 'IsCitedBy', ['metadata', 'event_data']],
      [PART1, 'IsPartOf', ['reverse_metadata']],
      [PART2, 'IsPartOf', ['reverse_metadata']],
    ]);
    expect(out.nodes.map((n) => n.id)).toEqual([ROOT, PPAT, PART1, PART2]);
    expect(out.coverage.ownMetadata.edgeCount).toBe(1);
    // Of the root's three outgoing events only is-cited-by passes.
    expect(out.coverage.eventData).toMatchObject({ status: 'ok', fetched: 3, kept: 1 });
    expect(out).not.toHaveProperty('notice');
    const text = contentText(result);
    expect(text).toContain(`- ${PART1} —IsPartOf→ ${ROOT} [reverse_metadata]`);
    expect(text).not.toContain('No relations');
    // Event Data holds a DataCite root's links on both sides: Cites reaches IsCitedBy, IsPartOf reaches HasPart.
    const events = requestUrls(http).find((url) => url.pathname === '/events');
    expect(events?.searchParams.get('relation-type-id')).toBe(
      'cites,is-cited-by,has-part,is-part-of',
    );
  });

  it('reads IsPartOf as the root being a part, and matches a type with no inverse on either side', async () => {
    const root = '10.5555/chapter-3';
    const rootRecord = record(root, {
      relatedIdentifiers: [
        {
          relationType: 'IsPartOf',
          relatedIdentifier: '10.5555/book',
          relatedIdentifierType: 'DOI',
        },
        {
          relationType: 'HasPart',
          relatedIdentifier: '10.5555/figure-1',
          relatedIdentifierType: 'DOI',
        },
        {
          relationType: 'IsPublishedIn',
          relatedIdentifier: '10.5555/series',
          relatedIdentifierType: 'DOI',
        },
      ],
    });
    const assertingOnRoot = (doi: string, relationType: string, elsewhere?: string) =>
      record(doi, {
        relatedIdentifiers: [
          { relationType, relatedIdentifier: root, relatedIdentifierType: 'DOI' },
          ...(elsewhere
            ? [
                {
                  relationType: 'HasPart',
                  relatedIdentifier: elsewhere,
                  relatedIdentifierType: 'DOI',
                },
              ]
            : []),
        ],
      });
    const book = assertingOnRoot('10.5555/book', 'HasPart');
    const section = assertingOnRoot('10.5555/section-3-1', 'IsPartOf', '10.5555/figure-2');
    const review = assertingOnRoot('10.5555/review', 'IsPublishedIn');
    const { http } = initServices([
      { match: rootRead(root), respond: json(doiList([rootRecord])) },
      {
        match: reverseRead([root], ['HasPart', 'IsPublishedIn']),
        respond: json(doiList([book, section, review])),
      },
      { match: eventsRead, respond: json(eventList()) },
      { match: idsRead, respond: byIds([]) },
    ]);
    const result = await run({ doi: root, relation_types: ['IsPartOf', 'IsPublishedIn'] });
    const out = output(result);
    expect(out.edges).toEqual([
      { from: root, to: '10.5555/book', relationType: 'IsPartOf', sources: ['metadata'] },
      { from: root, to: '10.5555/series', relationType: 'IsPublishedIn', sources: ['metadata'] },
      { from: '10.5555/book', to: root, relationType: 'HasPart', sources: ['reverse_metadata'] },
      {
        from: '10.5555/review',
        to: root,
        relationType: 'IsPublishedIn',
        sources: ['reverse_metadata'],
      },
    ]);
    expect(out.nodes.map((n) => n.id)).toEqual([
      root,
      '10.5555/book',
      '10.5555/series',
      '10.5555/review',
    ]);
    expect(out.coverage.ownMetadata.edgeCount).toBe(2);
    const text = contentText(result);
    expect(text).toContain(`- 10.5555/book —HasPart→ ${root} [reverse_metadata]`);
    expect(text).toContain(`- 10.5555/review —IsPublishedIn→ ${root} [reverse_metadata]`);
    const events = requestUrls(http).find((url) => url.pathname === '/events');
    expect(events?.searchParams.get('relation-type-id')).toBe('has-part,is-part-of');
  });

  it('keeps Event Data links on either side of a DataCite root by the type the root sees', async () => {
    const citing = '10.1000/citing-article';
    const { http } = initServices([
      { match: rootRead(ROOT), respond: fixtureResponse('datacite/graph/root-dryad-8515.json') },
      { match: reverseRead([ROOT], ['References']), respond: json(emptyDoiList()) },
      {
        match: eventsRead,
        respond: json(
          eventList([
            event(ROOT, 'is-referenced-by', PPAT),
            event(citing, 'references', ROOT),
            event(ROOT, 'references', '10.1000/cited-by-root'),
            event('10.1000/cited-article', 'is-referenced-by', ROOT),
          ]),
        ),
      },
      { match: idsRead, respond: byIds([PPAT_COPY]) },
    ]);
    const result = await run({ doi: ROOT, relation_types: ['IsReferencedBy'] });
    const out = output(result);
    expect(out.edges).toEqual([
      {
        from: ROOT,
        to: PPAT,
        relationType: 'IsReferencedBy',
        sources: ['event_data'],
        eventSources: ['crossref'],
      },
      {
        from: citing,
        to: ROOT,
        relationType: 'References',
        sources: ['event_data'],
        eventSources: ['crossref'],
      },
    ]);
    expect(out.nodes.map((n) => n.id)).toEqual([ROOT, PPAT, citing]);
    expect(out.coverage.eventData).toEqual({
      status: 'ok',
      scope: 'both_sides',
      total: 4,
      fetched: 4,
      kept: 2,
    });
    const text = contentText(result);
    expect(text).toContain(`- ${citing} —References→ ${ROOT} [event_data, event source crossref]`);
    expect(text).toContain(
      '- **Event Data:** ok · scope both_sides · total 4 · fetched 4 · kept 2',
    );
    const events = requestUrls(http).find((url) => url.pathname === '/events');
    expect(events?.searchParams.get('relation-type-id')).toBe('references,is-referenced-by');
  });

  it('skips Event Data when relation_types admits no citation or part type', async () => {
    const { http } = initServices([
      { match: rootRead(ROOT), respond: fixtureResponse('datacite/graph/root-dryad-8515.json') },
      { match: reverseRead([ROOT], ['IsReviewedBy']), respond: json(emptyDoiList()) },
    ]);
    const result = await run({ doi: ROOT, relation_types: ['reviews'] });
    const detail = 'relation_types admits no citation or part relation type read from Event Data.';
    const out = output(result);
    expect(out.coverage.eventData).toEqual({ status: 'skipped', detail });
    const zero =
      'No relations of the requested relation_types were found in DataCite metadata. Relations exist only where depositors asserted them or an Event Data link was harvested; this is not evidence that none exist.';
    // The root's one citation cannot be shown under this filter, so no citation-count fragment.
    expect(out.notice).toBe(zero);
    const text = contentText(result);
    expect(text).toContain(`- **Event Data:** skipped · ${detail}`);
    expect(text).toContain(zero);
    expect(text).not.toContain('DataCite records');
    expect(requestUrls(http).map((url) => url.pathname)).toEqual(['/dois', '/dois']);
  });

  it('skips Event Data when include_event_data is false', async () => {
    const { http } = initServices(dryad8515Routes());
    const out = output(await run({ doi: ROOT, include_event_data: false }));
    expect(out.coverage.eventData).toEqual({
      status: 'skipped',
      detail: 'include_event_data is false.',
    });
    expect(out.edges).toEqual([
      { from: ROOT, to: PPAT, relationType: 'IsCitedBy', sources: ['metadata'] },
      expect.objectContaining({ from: PART1 }),
      expect.objectContaining({ from: PART2 }),
    ]);
    expect(requestUrls(http).some((url) => url.pathname === '/events')).toBe(false);
  });

  const unavailableNotice =
    'Event Data did not answer, so harvested links (citation and requested part links, mostly from Crossref) are missing; own and reverse metadata edges are complete up to the cap. Retry to include them.';

  it('degrades a rate-limited Event Data read to unavailable with a notice', async () => {
    initServices([{ match: eventsRead, respond: rateLimitResponse() }, ...dryad8515Routes()]);
    const result = await run({ doi: ROOT });
    expect(result.isError).toBeFalsy();
    const out = output(result);
    expect(out.coverage.eventData).toEqual({
      status: 'unavailable',
      scope: 'both_sides',
      detail: expect.stringContaining(
        'Event Data did not answer (DataCite rate limit reached (HTTP 429)',
      ),
    });
    expect(out.edges).toHaveLength(3);
    expect(out.notice).toBe(unavailableNotice);
    expect(contentText(result)).toContain(`> ${unavailableNotice}`);
    expect(contentText(result)).toContain(
      '- **Event Data:** unavailable · scope both_sides · Event Data did not answer',
    );
  });

  it('degrades an Event Data outage to unavailable after its retries', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    const { http } = initServices([
      { match: eventsRead, respond: json({ errors: [] }, { status: 503 }) },
      ...dryad8515Routes(),
    ]);
    const pending = run({ doi: ROOT });
    await vi.advanceTimersByTimeAsync(10_000);
    const out = output(await pending);
    expect(out.coverage.eventData).toMatchObject({ status: 'unavailable', scope: 'both_sides' });
    expect(out.notice).toBe(unavailableNotice);
    expect(
      http.calls.filter((call) => new URL(call.request.url).pathname === '/events'),
    ).toHaveLength(3);
  });

  it('propagates an Event Data 400 instead of reading it as an outage', async () => {
    initServices([
      { match: eventsRead, respond: json({ errors: [{ status: '400' }] }, { status: 400 }) },
      ...dryad8515Routes(),
    ]);
    const result = await run({ doi: ROOT });
    const error = toolError(result);
    expect(error.code).toBe(JsonRpcErrorCode.InvalidParams);
    expect(error.data?.reason).toBeUndefined();
    expect(contentText(result)).toContain('DataCite returned HTTP 400');
  });

  it('characterizes omitted relation_types: queries only citation types in default and event_offset modes on both root kinds', async () => {
    const dataciteRoutes = [
      { match: rootRead(ROOT), respond: fixtureResponse('datacite/graph/root-dryad-8515.json') },
      { match: reverseRead([ROOT]), respond: json(emptyDoiList()) },
      { match: eventsRead, respond: json(eventList()) },
      { match: idsRead, respond: byIds([]) },
    ];
    for (const extra of [{}, { event_offset: 0 }]) {
      const { http } = initServices(dataciteRoutes);
      const result = await run({ doi: ROOT, ...extra });
      expect(result.isError).toBeFalsy();
      const events = requestUrls(http).find((url) => url.pathname === '/events');
      expect(events?.searchParams.get('doi')).toBe(ROOT);
      expect(events?.searchParams.get('relation-type-id')).toBe(CITATION_KEBAB);
      teardownServices();
    }
    const nonDataciteRoutes = [
      { match: rootRead(ARTICLE), respond: json(emptyDoiList()) },
      { match: reverseRead([ARTICLE]), respond: json(emptyDoiList()) },
      { match: eventsRead, respond: json(eventList()) },
      { match: idsRead, respond: byIds([]) },
    ];
    for (const extra of [{}, { event_offset: 0 }]) {
      const { http } = initServices(nonDataciteRoutes);
      const result = await run({ doi: ARTICLE, ...extra });
      expect(result.isError).toBeFalsy();
      const events = requestUrls(http).find((url) => url.pathname === '/events');
      expect(events?.searchParams.get('subj-id')).toBe(`https://doi.org/${ARTICLE}`);
      expect(events?.searchParams.get('relation-type-id')).toBe(CITATION_KEBAB);
      teardownServices();
    }
  });
});

describe('Event Data part relations', () => {
  const ERA5 = '10.24381/cds.adbb2d47';
  const NHESS = '10.5194/nhess-22-287-2022';
  const AMT = '10.5194/amt-15-677-2022';
  const CHILD = '10.24381/cds.adbb2d47.child';
  const PARENT = '10.24381/cds.collection';
  const ARCHIVE = '10.24381/cds.archive';

  it('reads HasPart and IsPartOf from Event Data on a DataCite root in one request, filtered from the root side, on both surfaces', async () => {
    const partEvents = eventList([
      event(NHESS, 'is-part-of', ERA5),
      event(ERA5, 'has-part', CHILD),
      event(ERA5, 'is-part-of', PARENT),
      event(ARCHIVE, 'has-part', ERA5),
    ]);
    const cases = [
      {
        relation_types: ['HasPart'] as const,
        reverseTypes: ['IsPartOf'],
        expectedEdges: [
          {
            from: NHESS,
            to: ERA5,
            relationType: 'IsPartOf',
            sources: ['event_data'],
            eventSources: ['crossref'],
          },
          {
            from: ERA5,
            to: CHILD,
            relationType: 'HasPart',
            sources: ['event_data'],
            eventSources: ['crossref'],
          },
        ],
        expectedKept: 2,
      },
      {
        relation_types: ['IsPartOf'] as const,
        reverseTypes: ['HasPart'],
        expectedEdges: [
          {
            from: ERA5,
            to: PARENT,
            relationType: 'IsPartOf',
            sources: ['event_data'],
            eventSources: ['crossref'],
          },
          {
            from: ARCHIVE,
            to: ERA5,
            relationType: 'HasPart',
            sources: ['event_data'],
            eventSources: ['crossref'],
          },
        ],
        expectedKept: 2,
      },
      {
        relation_types: ['HasPart', 'IsPartOf'] as const,
        reverseTypes: ['IsPartOf', 'HasPart'],
        expectedEdges: [
          {
            from: NHESS,
            to: ERA5,
            relationType: 'IsPartOf',
            sources: ['event_data'],
            eventSources: ['crossref'],
          },
          {
            from: ERA5,
            to: CHILD,
            relationType: 'HasPart',
            sources: ['event_data'],
            eventSources: ['crossref'],
          },
          {
            from: ERA5,
            to: PARENT,
            relationType: 'IsPartOf',
            sources: ['event_data'],
            eventSources: ['crossref'],
          },
          {
            from: ARCHIVE,
            to: ERA5,
            relationType: 'HasPart',
            sources: ['event_data'],
            eventSources: ['crossref'],
          },
        ],
        expectedKept: 4,
      },
    ];

    for (const c of cases) {
      const { http } = initServices([
        { match: rootRead(ERA5), respond: json(doiList([record(ERA5, { partCount: 327 })])) },
        { match: reverseRead([ERA5], c.reverseTypes), respond: json(emptyDoiList()) },
        { match: eventsRead, respond: json(partEvents) },
        {
          match: idsRead,
          respond: byIds([
            linkingCopyRecord({ doi: NHESS, title: 'NHESS article', publicationYear: 2022 }),
            record(CHILD),
            record(PARENT),
            record(ARCHIVE),
          ]),
        },
      ]);
      const result = await run({ doi: ERA5, relation_types: [...c.relation_types] });
      expect(result.isError).toBeFalsy();
      const out = output(result);
      expect(out.edges).toEqual(c.expectedEdges);
      expect(out.coverage.eventData).toEqual({
        status: 'ok',
        scope: 'both_sides',
        total: 4,
        fetched: 4,
        kept: c.expectedKept,
      });
      const eventUrls = requestUrls(http).filter((url) => url.pathname === '/events');
      expect(eventUrls).toHaveLength(1);
      expect(eventUrls[0]?.searchParams.get('doi')).toBe(ERA5);
      expect(eventUrls[0]?.searchParams.get('relation-type-id')).toBe('has-part,is-part-of');

      const text = contentText(result);
      for (const edge of c.expectedEdges) {
        expect(text).toContain(
          `- ${edge.from} —${edge.relationType}→ ${edge.to} [event_data, event source crossref]`,
        );
      }
      expect(text).toContain(
        `- **Event Data:** ok · scope both_sides · total 4 · fetched 4 · kept ${c.expectedKept}`,
      );
      teardownServices();
    }
  });

  it('pages DataCite-root part events with event_offset across pages, cap stop, and past-end exhaustion', async () => {
    const page1Events = Array.from({ length: 100 }, (_, i) =>
      event(`10.5194/part-${String(i).padStart(3, '0')}`, 'is-part-of', ERA5),
    );
    const page2Events = [event(NHESS, 'is-part-of', ERA5), event(AMT, 'is-part-of', ERA5)];
    const routes = [
      { match: rootRead(ERA5), respond: json(doiList([record(ERA5)])) },
      {
        match: eventsRead,
        respond: (request: Request) => {
          const page = Number(new URL(request.url).searchParams.get('page[number]') ?? '1');
          const data = page === 1 ? page1Events : page === 2 ? page2Events : [];
          return json({
            data,
            meta: { total: 102, page, 'total-pages': 2 },
            links: page === 1 ? { next: `${DATACITE}/events?page[number]=2` } : {},
          });
        },
      },
      { match: idsRead, respond: byIds([]) },
    ];
    const { http } = initServices(routes);

    // Offset 0 with max_nodes 2 stops before the second distinct part endpoint.
    const first = await run({
      doi: ERA5,
      relation_types: ['HasPart', 'IsPartOf'],
      event_offset: 0,
      max_nodes: 2,
    });
    const out1 = output(first);
    expect(out1.edges).toEqual([
      {
        from: '10.5194/part-000',
        to: ERA5,
        relationType: 'IsPartOf',
        sources: ['event_data'],
        eventSources: ['crossref'],
      },
    ]);
    expect(out1.coverage.ownMetadata).toEqual({ status: 'skipped', edgeCount: 0 });
    expect(out1.coverage.reverseMetadata).toEqual({ status: 'skipped', total: 0, fetched: 0 });
    expect(out1.coverage.eventData).toMatchObject({
      status: 'ok',
      scope: 'both_sides',
      offset: 0,
      nextEventOffset: 1,
      progress: 'more',
      total: 102,
      fetched: 100,
      kept: 1,
      page: 1,
      totalPages: 2,
      hasNextPage: true,
    });
    expect(contentText(first)).toContain(
      `- 10.5194/part-000 —IsPartOf→ ${ERA5} [event_data, event source crossref]`,
    );
    expect(contentText(first)).toContain('"event_offset":1');

    // Page 2 (offset 100) reads the final two part events and exhausts.
    const second = await run({
      doi: ERA5,
      relation_types: ['HasPart', 'IsPartOf'],
      event_offset: 100,
      max_nodes: 10,
    });
    const out2 = output(second);
    expect(out2.edges).toEqual([
      {
        from: NHESS,
        to: ERA5,
        relationType: 'IsPartOf',
        sources: ['event_data'],
        eventSources: ['crossref'],
      },
      {
        from: AMT,
        to: ERA5,
        relationType: 'IsPartOf',
        sources: ['event_data'],
        eventSources: ['crossref'],
      },
    ]);
    expect(out2.coverage.eventData).toMatchObject({
      status: 'ok',
      scope: 'both_sides',
      offset: 100,
      progress: 'exhausted',
      total: 102,
      fetched: 2,
      kept: 2,
      page: 2,
      totalPages: 2,
      hasNextPage: false,
    });
    expect(out2.coverage.eventData.nextEventOffset).toBeUndefined();
    expect(contentText(second)).toContain(
      `- ${NHESS} —IsPartOf→ ${ERA5} [event_data, event source crossref]`,
    );

    // Past-end offset exhausts cleanly with zero edges.
    const past = await run({
      doi: ERA5,
      relation_types: ['HasPart', 'IsPartOf'],
      event_offset: 200,
    });
    expect(output(past).edges).toEqual([]);
    expect(output(past).coverage.eventData).toMatchObject({
      status: 'ok',
      offset: 200,
      progress: 'exhausted',
      kept: 0,
      fetched: 0,
    });
    expect(output(past).coverage.eventData.nextEventOffset).toBeUndefined();
    const eventUrls = requestUrls(http).filter((url) => url.pathname === '/events');
    expect(
      eventUrls.every((u) => u.searchParams.get('relation-type-id') === 'has-part,is-part-of'),
    ).toBe(true);
  });

  it('reads outgoing part relations on a non-DataCite root, filtering to confirmed DataCite objects in default and event_offset modes', async () => {
    const crossrefObj = '10.1016/j.non-datacite.2022';
    const unknownObj = '10.9999/unknown.2022';
    const { http } = initServices([
      { match: rootRead(NHESS), respond: json(emptyDoiList()) },
      { match: reverseRead([NHESS], ['HasPart']), respond: json(emptyDoiList()) },
      {
        match: dataCite('/events', param('subj-id', `https://doi.org/${NHESS}`)),
        respond: json(
          eventList([
            event(NHESS, 'is-part-of', ERA5),
            event(NHESS, 'is-part-of', crossrefObj),
            event(NHESS, 'is-part-of', unknownObj),
            event(ERA5, 'has-part', NHESS),
          ]),
        ),
      },
      {
        match: idsRead,
        respond: byIds([
          record(
            ERA5,
            { titles: [{ title: 'ERA5 hourly data' }], publicationYear: 2018 },
            'cern.ecmwf',
          ),
          linkingCopyRecord({ doi: crossrefObj, title: 'Crossref copy', publicationYear: 2022 }),
          linkingCopyRecord({ doi: NHESS, title: 'NHESS article', publicationYear: 2022 }),
        ]),
      },
    ]);

    const result = await run({ doi: NHESS, relation_types: ['IsPartOf'] });
    expect(result.isError).toBeFalsy();
    const out = output(result);
    expect(out.edges).toEqual([
      {
        from: NHESS,
        to: ERA5,
        relationType: 'IsPartOf',
        sources: ['event_data'],
        eventSources: ['crossref'],
      },
    ]);
    expect(out.nodes.map((n) => ({ id: n.id, isDataCiteDoi: n.isDataCiteDoi }))).toEqual([
      { id: NHESS, isDataCiteDoi: false },
      { id: ERA5, isDataCiteDoi: true },
    ]);
    expect(out.coverage.eventData).toEqual({
      status: 'ok',
      scope: 'outgoing_to_datacite',
      total: 4,
      fetched: 4,
      kept: 1,
    });
    const events = requestUrls(http).find((url) => url.pathname === '/events');
    expect(events?.searchParams.get('subj-id')).toBe(`https://doi.org/${NHESS}`);
    expect(events?.searchParams.get('doi')).toBeNull();
    expect(events?.searchParams.get('relation-type-id')).toBe('is-part-of');

    const text = contentText(result);
    expect(text).toContain(`- ${NHESS} —IsPartOf→ ${ERA5} [event_data, event source crossref]`);
    expect(text).toContain('outgoing links to confirmed DataCite works');
    expect(text).not.toContain('reference list cites');
    expect(text).not.toContain(crossrefObj);
    expect(text).not.toContain(unknownObj);

    // Outgoing HasPart on a non-DataCite root asks only for has-part (never is-part-of).
    teardownServices();
    const { http: hasPartHttp } = initServices([
      { match: rootRead(NHESS), respond: json(emptyDoiList()) },
      { match: reverseRead([NHESS], ['IsPartOf']), respond: json(emptyDoiList()) },
      {
        match: dataCite('/events', param('subj-id', `https://doi.org/${NHESS}`)),
        respond: json(eventList()),
      },
      { match: idsRead, respond: byIds([]) },
    ]);
    await run({ doi: NHESS, relation_types: ['HasPart'] });
    const hasPartEvents = requestUrls(hasPartHttp).find((url) => url.pathname === '/events');
    expect(hasPartEvents?.searchParams.get('relation-type-id')).toBe('has-part');

    // Event-Data-only mode on a non-DataCite root retries a blocked part object, then exhausts.
    teardownServices();
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    let answer = false;
    initServices([
      { match: rootRead(NHESS), respond: json(emptyDoiList()) },
      {
        match: dataCite('/events', param('subj-id', `https://doi.org/${NHESS}`)),
        respond: json(eventList([event(NHESS, 'is-part-of', ERA5)])),
      },
      {
        match: idsRead,
        respond: (request) =>
          !answer && new URL(request.url).searchParams.get('ids')?.includes(ERA5)
            ? hang(request)
            : byIds([record(ERA5)])(request),
      },
    ]);
    const pending = run({ doi: NHESS, relation_types: ['IsPartOf'], event_offset: 0 });
    await vi.advanceTimersByTimeAsync(20_000);
    const blocked = await pending;
    expect(output(blocked).edges).toEqual([]);
    expect(output(blocked).coverage.eventData).toMatchObject({
      status: 'ok',
      scope: 'outgoing_to_datacite',
      progress: 'blocked',
      nextEventOffset: 0,
      kept: 0,
    });
    expect(contentText(blocked)).toContain('outgoing Event Data links to confirmed DataCite works');

    answer = true;
    const retried = await run({ doi: NHESS, relation_types: ['IsPartOf'], event_offset: 0 });
    expect(output(retried).edges).toEqual([
      {
        from: NHESS,
        to: ERA5,
        relationType: 'IsPartOf',
        sources: ['event_data'],
        eventSources: ['crossref'],
      },
    ]);
    expect(output(retried).coverage.eventData).toMatchObject({
      status: 'ok',
      scope: 'outgoing_to_datacite',
      progress: 'exhausted',
      kept: 1,
    });
    expect(contentText(retried)).toContain(
      `- ${NHESS} —IsPartOf→ ${ERA5} [event_data, event source crossref]`,
    );
  });

  it('combines citation and part types in one comma-separated Event Data request on DataCite and non-DataCite roots', async () => {
    const citing = '10.1000/citing-paper';
    const { http } = initServices([
      {
        match: rootRead(ERA5),
        respond: json(
          doiList([
            record(ERA5, {
              relatedIdentifiers: [
                { relationType: 'HasPart', relatedIdentifier: CHILD, relatedIdentifierType: 'DOI' },
              ],
            }),
          ]),
        ),
      },
      { match: reverseRead([ERA5], ['Cites', 'IsPartOf']), respond: json(emptyDoiList()) },
      {
        match: eventsRead,
        respond: json(
          eventList([
            event(citing, 'cites', ERA5),
            event(NHESS, 'is-part-of', ERA5),
            event(ERA5, 'has-part', CHILD),
          ]),
        ),
      },
      { match: idsRead, respond: byIds([record(CHILD)]) },
    ]);

    const result = await run({ doi: ERA5, relation_types: ['IsCitedBy', 'HasPart'] });
    const out = output(result);
    expect(out.edges).toEqual([
      {
        from: ERA5,
        to: CHILD,
        relationType: 'HasPart',
        sources: ['metadata', 'event_data'],
        eventSources: ['crossref'],
      },
      {
        from: citing,
        to: ERA5,
        relationType: 'Cites',
        sources: ['event_data'],
        eventSources: ['crossref'],
      },
      {
        from: NHESS,
        to: ERA5,
        relationType: 'IsPartOf',
        sources: ['event_data'],
        eventSources: ['crossref'],
      },
    ]);
    const eventUrls = requestUrls(http).filter((url) => url.pathname === '/events');
    expect(eventUrls).toHaveLength(1);
    expect(eventUrls[0]?.searchParams.get('relation-type-id')).toBe(
      'cites,is-cited-by,has-part,is-part-of',
    );
    const text = contentText(result);
    expect(text).toContain(
      `- ${ERA5} —HasPart→ ${CHILD} [metadata, event_data, event source crossref]`,
    );
    expect(text).toContain(`- ${citing} —Cites→ ${ERA5} [event_data, event source crossref]`);
    expect(text).toContain(`- ${NHESS} —IsPartOf→ ${ERA5} [event_data, event source crossref]`);

    // Non-DataCite root mixed call sends outgoing citation + part types in one request.
    teardownServices();
    const { http: nonDcHttp } = initServices([
      { match: rootRead(NHESS), respond: json(emptyDoiList()) },
      {
        match: reverseRead([NHESS], ['IsReferencedBy', 'HasPart']),
        respond: json(emptyDoiList()),
      },
      {
        match: dataCite('/events', param('subj-id', `https://doi.org/${NHESS}`)),
        respond: json(
          eventList([event(NHESS, 'references', ROOT), event(NHESS, 'is-part-of', ERA5)]),
        ),
      },
      { match: idsRead, respond: byIds([record(ROOT), record(ERA5)]) },
    ]);
    const nonDcResult = await run({ doi: NHESS, relation_types: ['References', 'IsPartOf'] });
    const nonDcOut = output(nonDcResult);
    expect(nonDcOut.edges).toEqual([
      {
        from: NHESS,
        to: ROOT,
        relationType: 'References',
        sources: ['event_data'],
        eventSources: ['crossref'],
      },
      {
        from: NHESS,
        to: ERA5,
        relationType: 'IsPartOf',
        sources: ['event_data'],
        eventSources: ['crossref'],
      },
    ]);
    const nonDcEventUrls = requestUrls(nonDcHttp).filter((url) => url.pathname === '/events');
    expect(nonDcEventUrls).toHaveLength(1);
    expect(nonDcEventUrls[0]?.searchParams.get('relation-type-id')).toBe('references,is-part-of');
  });

  it('handles empty part Event Data results and skips non-Event-Data relation_types with updated skip copy', async () => {
    initServices([
      { match: rootRead(ERA5), respond: json(doiList([record(ERA5)])) },
      { match: reverseRead([ERA5], ['IsPartOf']), respond: json(emptyDoiList()) },
      { match: eventsRead, respond: json(eventList()) },
    ]);
    const empty = await run({ doi: ERA5, relation_types: ['HasPart'] });
    const emptyOut = output(empty);
    expect(emptyOut.edges).toEqual([]);
    expect(emptyOut.coverage.eventData).toEqual({
      status: 'ok',
      scope: 'both_sides',
      total: 0,
      fetched: 0,
      kept: 0,
    });
    expect(emptyOut.notice).toContain(
      'No relations of the requested relation_types were found in DataCite metadata or Event Data.',
    );
    expect(contentText(empty)).toContain(
      '- **Event Data:** ok · scope both_sides · total 0 · fetched 0 · kept 0',
    );

    // Non-Event-Data types still skip Event Data in both default and event_offset modes.
    const skipDetail =
      'relation_types admits no citation or part relation type read from Event Data.';
    for (const relation_types of [['HasVersion'], ['IsPublishedIn']] as const) {
      teardownServices();
      const reverseTypes = relation_types[0] === 'HasVersion' ? ['IsVersionOf'] : ['IsPublishedIn'];
      const { http } = initServices([
        { match: rootRead(ERA5), respond: json(doiList([record(ERA5)])) },
        { match: reverseRead([ERA5], reverseTypes), respond: json(emptyDoiList()) },
      ]);
      const def = await run({ doi: ERA5, relation_types: [...relation_types] });
      expect(output(def).coverage.eventData).toEqual({ status: 'skipped', detail: skipDetail });
      expect(contentText(def)).toContain(`- **Event Data:** skipped · ${skipDetail}`);

      const offsetRes = await run({
        doi: ERA5,
        relation_types: [...relation_types],
        event_offset: 0,
      });
      expect(output(offsetRes).coverage.eventData).toEqual({
        status: 'skipped',
        offset: 0,
        detail: skipDetail,
      });
      expect(output(offsetRes).coverage.eventData.nextEventOffset).toBeUndefined();
      expect(output(offsetRes).coverage.eventData.progress).toBeUndefined();
      expect(contentText(offsetRes)).toContain(
        `- **Event Data:** skipped · offset 0 · ${skipDetail}`,
      );
      expect(requestUrls(http).some((url) => url.pathname === '/events')).toBe(false);
    }
  });
});

describe('declared errors and input', () => {
  it('clamps oversized max_nodes without claiming the cap was returned', async () => {
    initServices(dryad8515Routes());
    const result = await run({ doi: ROOT, max_nodes: 10001 });
    expect(result.isError).toBeFalsy();
    expect(output(result).notice).toContain('Requested max_nodes=10001; applied max_nodes=100.');
    expect(contentText(result)).toContain('Requested max_nodes=10001; applied max_nodes=100.');
    expect(output(result).nodes.length).toBeLessThanOrEqual(100);
  });
  it.each(['10.12/x', '10.5061/', 'https://doi.org/10.5061/'])(
    'rejects %j as invalid_doi before any request',
    async (doi) => {
      const { http } = initServices(dryad8515Routes());
      const result = await run({ doi });
      expectToolError(result, 'invalid_doi', JsonRpcErrorCode.ValidationError);
      expect(contentText(result)).toContain(
        'Recovery: Pass the root as a DOI such as 10.5061/dryad.234',
      );
      expect(http.calls).toHaveLength(0);
    },
  );

  it('surfaces an exhausted budget on the root read as rate_limited with the wait', async () => {
    const { http } = initServices([{ match: rootRead(ROOT), respond: rateLimitResponse() }]);
    const result = await run({ doi: ROOT });
    const error = expectToolError(result, 'rate_limited', JsonRpcErrorCode.RateLimited);
    expect(error.data).toMatchObject({ retryAfter: 30, retryable: true });
    expect(error.message).toContain('retry in 30 seconds');
    expect(contentText(result)).toContain('(reason rate_limited · retryable · retry after 30 s)');
    expect(http.calls).toHaveLength(1);
  });

  it.each([
    {
      hop: 'the second hop',
      input: { doi: ROOT, depth: 2 },
      routes: () => [
        { match: reverseRead([PART1, PART2]), respond: rateLimitResponse() },
        ...dryad8515Routes([PPAT_COPY, dryad8515Part(1), dryad8515Part(2)]),
      ],
    },
    {
      hop: "the hydration of a journal article's cited objects",
      input: { doi: ARTICLE },
      routes: () => [
        { match: rootRead(ARTICLE), respond: json(emptyDoiList()) },
        { match: reverseRead([ARTICLE]), respond: json(emptyDoiList()) },
        { match: eventsRead, respond: fixtureResponse('datacite/graph/article-events.json') },
        { match: idsRead, respond: rateLimitResponse() },
      ],
    },
  ])(
    'surfaces an exhausted budget on $hop as rate_limited rather than a partial graph',
    async ({ input, routes }) => {
      initServices(routes());
      const result = await run(input);
      const error = expectToolError(result, 'rate_limited', JsonRpcErrorCode.RateLimited);
      expect(error.data).toMatchObject({ retryAfter: 30, retryable: true });
      expect(error.message).toContain('retry in 30 seconds');
    },
  );

  it('logs invalid_doi and request_too_long at notice and a spent budget at error', () => {
    expect(declaredSeverities(traceRelationsTool.errors)).toEqual({
      invalid_doi: 'notice',
      rate_limited: 'error',
      request_too_long: 'notice',
    });
  });

  it('treats blank depth, max_nodes, and relation_types entries as unset', async () => {
    const { http } = initServices(dryad8515Routes());
    const input = {
      doi: ROOT,
      depth: '',
      max_nodes: ' ',
      event_offset: ' ',
      relation_types: ['', '  '],
    };
    expect(traceRelationsTool.input.parse(input)).toEqual({
      doi: ROOT,
      depth: 1,
      include_event_data: true,
      max_nodes: 50,
    });
    const out = output(await run(input as unknown as Input));
    expect(out.nodes).toHaveLength(4);
    expect(out).not.toHaveProperty('truncated');
    // An unnarrowed reverse query, and no second one: depth fell back to 1.
    const queries = requestUrls(http).flatMap((url) => url.searchParams.get('query') ?? []);
    expect(queries).toEqual([`doi:"${ROOT}"`, reverseQuery([ROOT])]);
  });

  it.each([
    { doi: 'dryad.8515' },
    { doi: ROOT, depth: 0 },
    { doi: ROOT, depth: 3 },
    { doi: ROOT, max_nodes: 0 },
    { doi: ROOT, relation_types: ['Likes'] },
  ])('rejects the malformed input %j at the schema', async (input) => {
    const { http } = initServices(dryad8515Routes());
    const result = await run(input as Input);
    const error = expectToolError(result, 'invalid_arguments', JsonRpcErrorCode.InvalidParams);
    expect(error.message).toContain(Object.keys(input).at(-1) as string);
    expect(http.calls).toHaveLength(0);
  });
});

describe("DataCite's request URL limit", () => {
  const cyrillic = (count: number) => 'д'.repeat(count);
  const isReverseLookup = (url: URL) =>
    (url.searchParams.get('query') ?? '').startsWith('((relatedIdentifiers.relatedIdentifier:(');
  /** A reverse lookup naming `doi` among its targets, whatever relation types narrow it. */
  const reverseNaming = (doi: string) =>
    dataCite(
      '/dois',
      (url) => isReverseLookup(url) && (url.searchParams.get('query') ?? '').includes(`"${doi}"`),
    );
  const reverseLookups = (http: FetchMockHarness) => requestUrls(http).filter(isReverseLookup);
  const recovery =
    "Recovery: A DOI cannot be shortened: drop or narrow relation_types when the error names them, read the DOI's own relations with datacite_get_work, or trace only its Event Data links with event_offset 0.";

  describe('the root lookup', () => {
    it('rejects a root whose reverse lookup would pass 8,201 bytes as request_too_long before any request', async () => {
      const doi = `10.1234/${cyrillic(125)}`;
      const { http } = initServices([
        refuseLongUrls,
        { match: rootRead(doi), respond: json(emptyDoiList()) },
        { match: eventsRead, respond: json(eventList()) },
      ]);
      const result = await run({ doi });
      const error = expectToolError(result, 'request_too_long', JsonRpcErrorCode.ValidationError);
      const message =
        'This trace would send DataCite an 8,267-byte request URL; DataCite refuses URLs over 8,201 bytes. It carries `doi` (7,600 bytes).';
      expect(error.message).toBe(message);
      expect(error.data).toMatchObject({
        urlBytes: 8267,
        maxUrlBytes: 8201,
        inputs: [{ input: 'doi', bytes: 7600 }],
      });
      // content[] escapes the backticks as Markdown, so they render as written.
      const text = markdownText(contentText(result));
      expect(text).toContain(message);
      expect(text).toContain(recovery);
      expect(http.calls).toHaveLength(0);
    });

    it('names relation_types after doi when they lengthen the lookup, and the same DOI unnarrowed runs', async () => {
      const doi = `10.1234/${cyrillic(115)}`;
      const { http } = initServices([
        refuseLongUrls,
        { match: rootRead(doi), respond: json(emptyDoiList()) },
        { match: reverseNaming(doi), respond: json(emptyDoiList()) },
        { match: eventsRead, respond: json(eventList()) },
      ]);
      const rejected = await run({ doi, relation_types: [...RELATION_TYPE_IDS] });
      const error = expectToolError(rejected, 'request_too_long', JsonRpcErrorCode.ValidationError);
      const message =
        'This trace would send DataCite an 8,943-byte request URL; DataCite refuses URLs over 8,201 bytes. It carries `doi` (7,000 bytes), `relation_types` (1,276 bytes).';
      expect(error.message).toBe(message);
      expect(error.data).toMatchObject({
        urlBytes: 8943,
        inputs: [
          { input: 'doi', bytes: 7000 },
          { input: 'relation_types', bytes: 1276 },
        ],
      });
      expect(markdownText(contentText(rejected))).toContain(message);
      expect(http.calls).toHaveLength(0);

      const ran = await run({ doi });
      expect(ran.isError).toBeFalsy();
      expect(reverseLookups(http).map((url) => url.href.length)).toEqual([7666]);
    });

    it('sends the reverse lookup of a 500-character DOI with every relation type (6,962 bytes)', async () => {
      const doi = `10.1234/${'a'.repeat(492)}`;
      const { http } = initServices([
        refuseLongUrls,
        { match: rootRead(doi), respond: json(emptyDoiList()) },
        { match: reverseNaming(doi), respond: json(emptyDoiList()) },
        { match: eventsRead, respond: json(eventList()) },
      ]);
      const result = await run({ doi, relation_types: [...RELATION_TYPE_IDS] });
      expect(result.isError).toBeFalsy();
      expect(output(result).coverage.reverseMetadata).toEqual({
        status: 'ok',
        total: 0,
        fetched: 0,
      });
      expect(reverseLookups(http).map((url) => url.href.length)).toEqual([6962]);
    });

    it('sends a lookup whose 100-record page is 8,201 bytes, and rejects the next longer one unsent', async () => {
      // relation_types IsCitedBy reads records asserting Cites: 8,200 bytes at 10 records, 8,201 at 100.
      const fits = `10.1234/${cyrillic(122)}aa`;
      // IsCitedBy and IsPartOf: 8,202 bytes at 10 records, 8,203 at 100.
      const over = `10.1234/${cyrillic(122)}`;
      const { http } = initServices([
        refuseLongUrls,
        { match: rootRead(fits), respond: json(emptyDoiList()) },
        // 11 match, so the 10-record page is followed by the 100-record one.
        { match: reverseNaming(fits), respond: paged([], 11) },
        { match: rootRead(over), respond: json(emptyDoiList()) },
        { match: eventsRead, respond: json(eventList()) },
      ]);
      const sent = await run({ doi: fits, relation_types: ['IsCitedBy'] });
      expect(sent.isError).toBeFalsy();
      expect(output(sent).coverage.reverseMetadata).toEqual({
        status: 'ok',
        total: 11,
        fetched: 0,
      });
      const lookups = reverseLookups(http);
      expect(lookups.map((url) => url.searchParams.get('page[size]'))).toEqual(['10', '100']);
      expect(lookups.map((url) => url.href.length)).toEqual([8200, 8201]);

      const calls = http.calls.length;
      const rejected = await run({ doi: over, relation_types: ['IsCitedBy', 'IsPartOf'] });
      const error = expectToolError(rejected, 'request_too_long', JsonRpcErrorCode.ValidationError);
      expect(error.message).toContain(
        'This trace would send DataCite an 8,203-byte request URL; DataCite refuses URLs over 8,201 bytes. It carries `doi`',
      );
      expect(http.calls).toHaveLength(calls);
    });

    it('reads a URL length that starts with a consonant sound with "a"', async () => {
      const doi = `10.1234/${cyrillic(140)}`;
      const { http } = initServices([
        refuseLongUrls,
        { match: rootRead(doi), respond: json(emptyDoiList()) },
        { match: eventsRead, respond: json(eventList()) },
      ]);
      const result = await run({ doi });
      const error = expectToolError(result, 'request_too_long', JsonRpcErrorCode.ValidationError);
      expect(error.message).toBe(
        'This trace would send DataCite a 9,167-byte request URL; DataCite refuses URLs over 8,201 bytes. It carries `doi` (8,500 bytes).',
      );
      expect(http.calls).toHaveLength(0);
    });

    it('never checks an event-only call, which sends no reverse lookup', async () => {
      const doi = `10.1234/${cyrillic(125)}`;
      const { http } = initServices([
        refuseLongUrls,
        { match: rootRead(doi), respond: json(emptyDoiList()) },
        { match: eventsRead, respond: json(eventList()) },
      ]);
      const result = await run({ doi, event_offset: 0 });
      expect(result.isError).toBeFalsy();
      expect(output(result).coverage.reverseMetadata).toEqual({
        status: 'skipped',
        total: 0,
        fetched: 0,
      });
      expect(http.calls.length).toBeGreaterThan(0);
      expect(reverseLookups(http)).toEqual([]);
      expect(requestUrls(http).every((url) => url.href.length <= 8201)).toBe(true);
    });
  });

  describe('the second-hop frontier', () => {
    const HUB = '10.5555/hub';
    /** `count` spokes with 49-character DOIs, as 4TU.ResearchData's uuid DOIs run, each IsPartOf the hub. */
    const uuidSpokes = (count: number) =>
      Array.from({ length: count }, (_, i) =>
        record(`10.4121/uuid:${String(i + 1).padStart(8, '0')}-aa39-454d-a0fa-656f36bf72d1`, {
          relatedIdentifiers: [
            { relationType: 'IsPartOf', relatedIdentifier: HUB, relatedIdentifierType: 'DOI' },
          ],
        }),
      );
    const ids = (records: RawDoiResource[]) => records.map((r) => r.id);
    /** The `ids=` batch the second hop reads the frontier's own metadata with. */
    const frontierRead = (http: FetchMockHarness) =>
      requestUrls(http).find(
        (url) =>
          url.searchParams.has('ids') &&
          url.searchParams.get('fields[dois]') === NODE_WITH_RELATIONS_FIELDS,
      );
    const hubRoutes = (spokes: RawDoiResource[], reverseTotal = spokes.length) => [
      refuseLongUrls,
      { match: rootRead(HUB), respond: json(doiList([record(HUB)])) },
      { match: reverseNaming(HUB), respond: paged(spokes, reverseTotal) },
      { match: eventsRead, respond: json(eventList()) },
      { match: idsRead, respond: byIds(spokes) },
    ];
    /** A spoke whose DOI alone takes the frontier lookup past the limit. */
    const longSpoke = record(`10.5555/${cyrillic(125)}`, {
      relatedIdentifiers: [
        { relationType: 'IsPartOf', relatedIdentifier: HUB, relatedIdentifierType: 'DOI' },
      ],
    });
    /** A DataCite record citing the hub, as a trace narrowed to IsCitedBy reads it. */
    const citingHub = (doi: string) =>
      record(doi, {
        relatedIdentifiers: [
          { relationType: 'Cites', relatedIdentifier: HUB, relatedIdentifierType: 'DOI' },
        ],
      });

    it('fills the frontier only while its reverse lookup fits, and names the real frontier', async () => {
      const spokes = uuidSpokes(12);
      const first9 = ids(spokes.slice(0, 9));
      const { http } = initServices([
        ...hubRoutes(spokes, 150),
        // 11 match the frontier, so its lookup reads the 100-record page too.
        { match: reverseNaming(first9[0] as string), respond: paged([], 11) },
      ]);
      const result = await run({ doi: HUB, depth: 2 });
      expect(result.isError).toBeFalsy();
      const out = output(result);
      // Two conditions fire together: the root's reverse-read shortfall and the URL-bound frontier.
      const notice = `This call read 12 of the 150 DataCite records that point at this DOI (at most 100 per call); pass query ${reverseQuery([HUB])} to datacite_search_works to list them all. The second hop expanded the first 9 of 12 DataCite neighbours in node order (at most 10 per call, and only as many as fit in one request URL under DataCite's 8,201-byte limit), so the relations of the other 3 went untraced; trace one directly to follow its relations.`;
      expect(out.notice).toBe(notice);
      expect(contentText(result)).toContain(`> ${notice}`);
      expect(out.coverage.reverseMetadata.secondHop).toEqual({ total: 11, fetched: 0 });
      expect(contentText(result)).toContain('second hop fetched 0 of 11 records');

      expect(frontierRead(http)?.searchParams.get('ids')).toBe(first9.join(','));
      const frontierLookups = reverseLookups(http).filter(
        (url) => !(url.searchParams.get('query') ?? '').includes(`"${HUB}"`),
      );
      expect(frontierLookups.map((url) => url.searchParams.get('page[size]'))).toEqual([
        '10',
        '100',
      ]);
      expect(frontierLookups.map((url) => url.href.length)).toEqual([7836, 7837]);
      const query = frontierLookups[0]?.searchParams.get('query') ?? '';
      expect(query).toBe(reverseQuery(first9));
      expect(requestUrls(http).every((url) => url.href.length <= 8201)).toBe(true);
    });

    it('measures the frontier lookup with the relation types it is narrowed to', async () => {
      const spokes = uuidSpokes(12);
      const first7 = ids(spokes.slice(0, 7));
      const { http } = initServices([
        ...hubRoutes(spokes),
        { match: reverseNaming(first7[0] as string), respond: json(emptyDoiList()) },
      ]);
      const result = await run({ doi: HUB, depth: 2, relation_types: [...RELATION_TYPE_IDS] });
      expect(result.isError).toBeFalsy();
      const notice =
        "The second hop expanded the first 7 of 12 DataCite neighbours in node order (at most 10 per call, and only as many as fit in one request URL under DataCite's 8,201-byte limit), so the relations of the other 5 went untraced; trace one directly to follow its relations.";
      expect(output(result).notice).toBe(notice);
      expect(contentText(result)).toContain(`> ${notice}`);
      expect(frontierRead(http)?.searchParams.get('ids')).toBe(first7.join(','));
      const frontierLookup = reverseLookups(http).find(
        (url) => !(url.searchParams.get('query') ?? '').includes(`"${HUB}"`),
      );
      expect(frontierLookup?.href.length).toBe(7452);
      expect(requestUrls(http).every((url) => url.href.length <= 8201)).toBe(true);
    });

    it('expands a neighbour whose frontier lookup takes an 8,201-byte 100-record page, and not one a letter longer', async () => {
      // relation_types IsCitedBy reads records asserting Cites: 8,200 bytes at 10 records, 8,201 at 100.
      const fits = citingHub(`10.1234/${cyrillic(122)}aa`);
      const { http } = initServices([
        ...hubRoutes([fits]),
        // 11 match the frontier, so its lookup reads the 100-record page too.
        { match: reverseNaming(fits.id), respond: paged([], 11) },
      ]);
      const result = await run({ doi: HUB, depth: 2, relation_types: ['IsCitedBy'] });
      expect(result.isError).toBeFalsy();
      expect(output(result).coverage.reverseMetadata.secondHop).toEqual({ total: 11, fetched: 0 });
      expect(frontierRead(http)?.searchParams.get('ids')).toBe(fits.id);
      const frontierLookups = reverseLookups(http).filter(
        (url) => !(url.searchParams.get('query') ?? '').includes(`"${HUB}"`),
      );
      expect(frontierLookups.map((url) => url.searchParams.get('page[size]'))).toEqual([
        '10',
        '100',
      ]);
      expect(frontierLookups.map((url) => url.href.length)).toEqual([8200, 8201]);

      // One letter longer: 8,211 bytes at 100 records, so the second hop expands nothing.
      const over = citingHub(`10.1234/${cyrillic(122)}aaa`);
      const second = initServices(hubRoutes([over]));
      const skipped = await run({ doi: HUB, depth: 2, relation_types: ['IsCitedBy'] });
      expect(skipped.isError).toBeFalsy();
      expect(output(skipped).coverage.reverseMetadata).not.toHaveProperty('secondHop');
      expect(frontierRead(second.http)).toBeUndefined();
      expect(
        reverseLookups(second.http).filter(
          (url) => !(url.searchParams.get('query') ?? '').includes(`"${HUB}"`),
        ),
      ).toEqual([]);
    });

    it.each([
      ['its only neighbour', [longSpoke], 'its relations'],
      ['one of two neighbours', [longSpoke, ...uuidSpokes(1)], 'the relations of all 2 neighbours'],
    ])(
      'expands no neighbour when the lookup of the first alone would pass the limit, %s',
      async (_name, spokes, untraced) => {
        const { http } = initServices(hubRoutes(spokes));
        const result = await run({ doi: HUB, depth: 2 });
        expect(result.isError).toBeFalsy();
        const out = output(result);
        const notice = `The second hop expanded no DataCite neighbour: looking up the records that point at the first one alone would take a request URL over DataCite's 8,201-byte limit, so ${untraced} went untraced; datacite_get_work lists a neighbour's own relations.`;
        expect(out.notice).toBe(notice);
        expect(contentText(result)).toContain(`> ${notice}`);
        expect(out.nodes.map(({ id, depth }) => [id, depth])).toEqual([
          [HUB, 0],
          ...spokes.map((spoke) => [spoke.id, 1]),
        ]);
        expect(out.coverage.reverseMetadata).not.toHaveProperty('secondHop');
        expect(out).not.toHaveProperty('truncated');
        // root, reverse ∥ events — no frontier read and no second lookup.
        expect(http.calls).toHaveLength(3);
        expect(frontierRead(http)).toBeUndefined();
      },
    );

    it.each([
      // 10 neighbours tell the frontier the URL holds (9) from the per-call ceiling (10).
      [10, 11, 12],
      [12, 13, 14],
    ])(
      'promises the real frontier when a filled first hop of %i neighbours at max_nodes %i leaves the second hop unexpanded',
      async (count, maxNodes, room) => {
        initServices(hubRoutes(uuidSpokes(count)));
        const result = await run({ doi: HUB, depth: 2, max_nodes: maxNodes });
        const notice = `The first hop filled max_nodes=${maxNodes}, so the second hop was not expanded and the relations of ${count} DataCite neighbours went untraced; raise max_nodes to at least ${room} (≤ 100) to trace the first 9 of them.`;
        expect(output(result)).toMatchObject({
          truncated: true,
          shown: maxNodes,
          cap: maxNodes,
          notice,
        });
        expect(contentText(result)).toContain(`> ${notice}`);
      },
    );

    it('offers no max_nodes value when the lookup of the first unexpanded neighbour alone would pass the limit', async () => {
      const { http } = initServices(hubRoutes([longSpoke, ...uuidSpokes(1)]));
      const result = await run({ doi: HUB, depth: 2, max_nodes: 3 });
      const notice =
        "The first hop filled max_nodes=3, so the second hop was not expanded and the relations of 2 DataCite neighbours went untraced; no max_nodes value lets the second hop expand them, since looking up the records that point at the first one alone would take a request URL over DataCite's 8,201-byte limit; datacite_get_work lists a neighbour's own relations.";
      expect(output(result)).toMatchObject({ truncated: true, shown: 3, cap: 3, notice });
      expect(contentText(result)).toContain(`> ${notice}`);
      expect(http.calls).toHaveLength(3);
    });
  });
});

describe('follow-up read preservation', () => {
  interface PangaeaFixture {
    hop1Hydrate: RawDoiList;
    hop2FrontierOwn: RawDoiList;
    hop2ReversePage1: RawDoiList;
    root: RawDoiList;
    rootEvents: RawEventList;
    rootReverse: RawDoiList;
  }

  const PANGAEA_ROOT = '10.1594/pangaea.867991';
  const PANGAEA_COLLECTION = '10.1594/pangaea.959213';
  const PANGAEA_V2 = '10.1594/pangaea.849721';
  const PANGAEA_FRONTIER = [PANGAEA_COLLECTION, PANGAEA_V2];
  const frontierIdsRead = dataCite(
    '/dois',
    (url) =>
      url.searchParams.has('ids') &&
      url.searchParams.get('fields[dois]') === NODE_WITH_RELATIONS_FIELDS,
  );
  const pangaeaFixture = () => fixtureJson<PangaeaFixture>('datacite/graph/pangaea-867991.json');

  const pangaeaHop1Routes = (fix = pangaeaFixture()) => [
    { match: rootRead(PANGAEA_ROOT), respond: () => json(fix.root) },
    { match: reverseRead([PANGAEA_ROOT]), respond: () => json(fix.rootReverse) },
    { match: eventsRead, respond: () => json(fix.rootEvents) },
    {
      match: dataCite(
        '/dois',
        (url) =>
          url.searchParams.get('ids') === PANGAEA_COLLECTION &&
          url.searchParams.get('fields[dois]') === NODE_FIELDS,
      ),
      respond: () => json(fix.hop1Hydrate),
    },
  ];

  it('characterizes hard failure invariants: root getRecord 503 (3 attempts), root reverse page 1 503 (3 attempts), and second-hop 400 fail the call', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    const rootOutage = initServices([
      { match: rootRead(ROOT), respond: () => json({ errors: [] }, { status: 503 }) },
    ]);
    const rootPending = run({ doi: ROOT });
    await vi.advanceTimersByTimeAsync(10_000);
    const rootResult = await rootPending;
    expect(toolError(rootResult).code).toBe(JsonRpcErrorCode.ServiceUnavailable);
    expect(rootOutage.http.calls).toHaveLength(3);
    teardownServices();

    const p1Outage = initServices([
      { match: rootRead(ROOT), respond: fixtureResponse('datacite/graph/root-dryad-8515.json') },
      { match: reverseRead([ROOT]), respond: () => json({ errors: [] }, { status: 503 }) },
      { match: eventsRead, respond: json(eventList()) },
    ]);
    const p1Pending = run({ doi: ROOT });
    await vi.advanceTimersByTimeAsync(10_000);
    const p1Result = await p1Pending;
    expect(toolError(p1Result).code).toBe(JsonRpcErrorCode.ServiceUnavailable);
    expect(
      requestUrls(p1Outage.http).filter(
        (url) => url.searchParams.get('query') === reverseQuery([ROOT]),
      ),
    ).toHaveLength(3);
    teardownServices();

    const fix = pangaeaFixture();
    initServices([
      ...pangaeaHop1Routes(fix),
      {
        match: frontierIdsRead,
        respond: () => json({ errors: [{ status: '400' }] }, { status: 400 }),
      },
      { match: reverseRead(PANGAEA_FRONTIER), respond: () => json(fix.hop2ReversePage1) },
    ]);
    const bad400 = await run({ doi: PANGAEA_ROOT, depth: 2, max_nodes: 60 });
    expect(toolError(bad400).code).toBe(JsonRpcErrorCode.InvalidParams);
  });

  it('characterizes recorded 10.1594/pangaea.867991 depth 1: returns 4 nodes and 3 edges with secondHopUnread omitted', async () => {
    const fix = pangaeaFixture();
    const { http } = initServices(pangaeaHop1Routes(fix));
    const result = await run({ doi: PANGAEA_ROOT, depth: 1 });
    expect(result.isError).toBeFalsy();
    const out = output(result);
    expect(out.nodes.map((n) => n.id)).toEqual([
      PANGAEA_ROOT,
      PANGAEA_COLLECTION,
      'ftp://ftp.bsrn.awi.de/tik/tik0812.dat.gz',
      PANGAEA_V2,
    ]);
    expect(out.edges).toHaveLength(3);
    expect(out.coverage.reverseMetadata).toEqual({ status: 'ok', total: 1, fetched: 1 });
    expect(out.coverage.reverseMetadata).not.toHaveProperty('secondHopUnread');
    expect(contentText(result)).not.toContain('second hop unread');
    expect(http.calls).toHaveLength(4);
  });

  it('documents narrowed reverseMetadata.status, failed page-2 fetched counts, optional secondHopUnread, and notice coverage', () => {
    const revShape = traceRelationsTool.output.shape.coverage.shape.reverseMetadata.shape;
    expect(revShape.status.description).toContain('first page');
    expect(revShape.status.description).not.toContain('fails the whole call');
    expect(revShape.fetched.description).toContain('100-record page');
    expect(revShape.secondHop.unwrap().shape.fetched.description).toContain('100-record page');
    expect('secondHopUnread' in revShape).toBe(true);
    expect(traceRelationsTool.enrichment?.notice?.description).toContain('second-hop');
    expect(traceRelationsTool.enrichment?.notice?.description).toContain('100-record page');
  });

  it('preserves root reverse page 1 when page 2 fails (503, single attempt), emits retry notice with query without calling records large, and keeps citationNotice', async () => {
    const hub = '10.5555/root-p2-fail';
    const spokes = spokesOf(hub, 25);
    const { http } = initServices([
      { match: rootRead(hub), respond: json(doiList([record(hub, { citationCount: 5 })])) },
      {
        match: dataCite(
          '/dois',
          (url) =>
            url.searchParams.get('query') === reverseQuery([hub]) &&
            url.searchParams.get('page[size]') === '10',
        ),
        respond: paged(spokes, 25),
      },
      {
        match: dataCite(
          '/dois',
          (url) =>
            url.searchParams.get('query') === reverseQuery([hub]) &&
            url.searchParams.get('page[size]') === '100',
        ),
        respond: () => json({ errors: [] }, { status: 503 }),
      },
      { match: eventsRead, respond: json(eventList()) },
    ]);
    const result = await run({ doi: hub });
    expect(result.isError).toBeFalsy();
    const out = output(result);
    expect(out.coverage.reverseMetadata).toEqual({ status: 'ok', total: 25, fetched: 10 });
    expect(out.coverage.reverseMetadata).not.toHaveProperty('secondHopUnread');
    expect(out.nodes).toHaveLength(11);
    expect(out.edges).toHaveLength(10);
    const query = reverseQuery([hub]);
    const expectedNotice = `DataCite did not answer the 100-record reverse-relation page for this DOI, so this call kept the first 10 of the 25 DataCite records that point at it; retry to read up to 100, or pass query ${query} to datacite_search_works to list them all. DataCite records 5 citations for this DOI; 0 are shown. Not every DataCite record that points at this DOI was read.`;
    expect(out.notice).toBe(expectedNotice);
    expect(out.notice).not.toContain('large');
    expect(out.notice).not.toContain('(at most 100 per call)');
    const text = contentText(result);
    expect(text).toContain(`> ${expectedNotice}`);
    expect(text).toContain('- **Reverse metadata:** ok · fetched 10 of 25 records\n');
    expect(text).not.toContain('second hop unread');
    // Page 2 gets exactly one attempt (no 3x retry loop).
    expect(
      requestUrls(http).filter(
        (url) =>
          url.searchParams.get('query') === query && url.searchParams.get('page[size]') === '100',
      ),
    ).toHaveLength(1);
  });

  it('omits the datacite_search_works query in the failed root page-2 notice when the query exceeds 2,000 chars', async () => {
    const long = `10.5555/${'p'.repeat(200)}`;
    expect(reverseQuery([long]).length).toBeGreaterThan(2000);
    const spokes = spokesOf(long, 25);
    initServices([
      { match: rootRead(long), respond: json(doiList([record(long)])) },
      {
        match: dataCite(
          '/dois',
          (url) =>
            url.searchParams.get('query') === reverseQuery([long]) &&
            url.searchParams.get('page[size]') === '10',
        ),
        respond: paged(spokes, 25),
      },
      {
        match: dataCite(
          '/dois',
          (url) =>
            url.searchParams.get('query') === reverseQuery([long]) &&
            url.searchParams.get('page[size]') === '100',
        ),
        respond: () => json({ errors: [] }, { status: 503 }),
      },
      { match: eventsRead, respond: json(eventList()) },
    ]);
    const result = await run({ doi: long });
    expect(result.isError).toBeFalsy();
    const expectedNotice =
      'DataCite did not answer the 100-record reverse-relation page for this DOI, so this call kept the first 10 of the 25 DataCite records that point at it; retry to read up to 100.';
    expect(output(result).notice).toBe(expectedNotice);
    expect(contentText(result)).toContain(`> ${expectedNotice}`);
    expect(contentText(result)).not.toContain('pass query');
  });

  it('preserves root reverse page 1 under relation_types when page 2 times out, keeping flat-index upper-bound and non-paired caveats', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    const hub = '10.5555/root-p2-typed';
    const spokes = spokesOf(hub, 25);
    const query = reverseQuery([hub], ['IsPartOf']);
    const { http } = initServices([
      { match: rootRead(hub), respond: json(doiList([record(hub)])) },
      {
        match: dataCite(
          '/dois',
          (url) =>
            url.searchParams.get('query') === query && url.searchParams.get('page[size]') === '10',
        ),
        respond: paged(spokes, 25),
      },
      {
        match: dataCite(
          '/dois',
          (url) =>
            url.searchParams.get('query') === query && url.searchParams.get('page[size]') === '100',
        ),
        respond: hang,
      },
    ]);
    const pending = run({ doi: hub, relation_types: ['HasPart'], include_event_data: false });
    await vi.advanceTimersByTimeAsync(20_000);
    const result = await pending;
    expect(result.isError).toBeFalsy();
    const out = output(result);
    expect(out.coverage.reverseMetadata).toEqual({ status: 'ok', total: 25, fetched: 10 });
    const expectedNotice = `DataCite did not answer the 100-record reverse-relation page for this DOI, so this call kept the first 10 of 25 matching records (an upper bound under relation_types — DataCite indexes relatedIdentifiers and relatedItems flat, so records can match on different entries); retry to read up to 100, or pass query ${query} to datacite_search_works to list all matching records (which can include non-paired matches).`;
    expect(out.notice).toBe(expectedNotice);
    expect(out.notice).not.toContain('large');
    expect(out.notice).not.toContain('(at most 100 per call)');
    expect(contentText(result)).toContain(`> ${expectedNotice}`);
    expect(
      requestUrls(http).filter(
        (url) =>
          url.searchParams.get('query') === query && url.searchParams.get('page[size]') === '100',
      ),
    ).toHaveLength(1);
  });

  it('still fails the call on rate_limited (429), HTTP 400, or caller cancellation during root reverse page 2', async () => {
    const hub = '10.5555/root-p2-fatal';
    const spokes = spokesOf(hub, 25);
    const baseRoutes = (page2Respond: (request: Request) => Response | Promise<Response>) => [
      { match: rootRead(hub), respond: json(doiList([record(hub)])) },
      {
        match: dataCite(
          '/dois',
          (url) =>
            url.searchParams.get('query') === reverseQuery([hub]) &&
            url.searchParams.get('page[size]') === '10',
        ),
        respond: paged(spokes, 25),
      },
      {
        match: dataCite(
          '/dois',
          (url) =>
            url.searchParams.get('query') === reverseQuery([hub]) &&
            url.searchParams.get('page[size]') === '100',
        ),
        respond: page2Respond,
      },
      { match: eventsRead, respond: json(eventList()) },
    ];

    initServices(baseRoutes(() => rateLimitResponse()));
    const limited = await run({ doi: hub });
    expectToolError(limited, 'rate_limited', JsonRpcErrorCode.RateLimited);
    teardownServices();

    initServices(baseRoutes(() => json({ errors: [{ status: '400' }] }, { status: 400 })));
    const bad400 = await run({ doi: hub });
    expect(toolError(bad400).code).toBe(JsonRpcErrorCode.InvalidParams);
    teardownServices();

    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    const abort = new AbortController();
    initServices(
      baseRoutes((request) => {
        setTimeout(() => abort.abort(new DOMException('Caller cancelled', 'AbortError')), 10);
        return hang(request);
      }),
    );
    const ctx = createMockContext({ signal: abort.signal });
    const pending = traceRelations(
      getDataCiteService(),
      { root: hub, depth: 1, includeEventData: false, maxNodes: 50 },
      ctx,
    );
    const assertion = expect(pending).rejects.toThrow('Caller cancelled');
    await vi.advanceTimersByTimeAsync(10);
    await assertion;
  });

  it('preserves the finished first hop on 10.1594/pangaea.867991 when both second-hop reads fail (timeout and 503, 1 attempt each)', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    const fix = pangaeaFixture();
    const { http } = initServices([
      ...pangaeaHop1Routes(fix),
      { match: frontierIdsRead, respond: hang },
      {
        match: reverseRead(PANGAEA_FRONTIER),
        respond: () => json({ errors: [] }, { status: 503 }),
      },
    ]);
    const pending = run({ doi: PANGAEA_ROOT, depth: 2, max_nodes: 60 });
    await vi.advanceTimersByTimeAsync(20_000);
    const result = await pending;
    expect(result.isError).toBeFalsy();
    const out = output(result);
    expect(out.nodes.map((n) => n.id)).toEqual([
      PANGAEA_ROOT,
      PANGAEA_COLLECTION,
      'ftp://ftp.bsrn.awi.de/tik/tik0812.dat.gz',
      PANGAEA_V2,
    ]);
    expect(out.edges).toHaveLength(3);
    expect(out.coverage.reverseMetadata).toEqual({
      status: 'ok',
      total: 1,
      fetched: 1,
      secondHopUnread: true,
    });
    expect(out.coverage.reverseMetadata).not.toHaveProperty('secondHop');
    const expectedNotice = `DataCite did not answer the second-hop reads for ${PANGAEA_COLLECTION}, ${PANGAEA_V2}, so their second-hop own and reverse relations were not read and the first hop was kept; retry or trace a neighbour directly to follow its relations.`;
    expect(out.notice).toBe(expectedNotice);
    const text = contentText(result);
    expect(text).toContain(`> ${expectedNotice}`);
    expect(text).toContain(
      '- **Reverse metadata:** ok · fetched 1 of 1 records · second hop unread\n',
    );
    // One attempt each on the two failed second-hop reads.
    expect(
      requestUrls(http).filter(
        (url) =>
          url.searchParams.has('ids') &&
          url.searchParams.get('fields[dois]') === NODE_WITH_RELATIONS_FIELDS,
      ),
    ).toHaveLength(1);
    expect(
      requestUrls(http).filter(
        (url) => url.searchParams.get('query') === reverseQuery(PANGAEA_FRONTIER),
      ),
    ).toHaveLength(1);
  });

  it('preserves frontier own metadata when second-hop reverse page 1 fails and keeps the neighbour-trace step in shown < available cap notices', async () => {
    const hub = '10.5555/hop2-rev-p1-fail';
    const child = '10.5555/hop2-child';
    const grandChildren = Array.from({ length: 4 }, (_, i) => `10.5555/grandchild-${i + 1}`);
    const childWithRels = record(child, {
      relatedIdentifiers: [
        { relationType: 'IsPartOf', relatedIdentifier: hub, relatedIdentifierType: 'DOI' },
        ...grandChildren.map((doi) => ({
          relationType: 'HasPart',
          relatedIdentifier: doi,
          relatedIdentifierType: 'DOI',
        })),
      ],
    });
    const { http } = initServices([
      { match: rootRead(hub), respond: json(doiList([record(hub)])) },
      { match: reverseRead([hub]), respond: json(doiList([childWithRels])) },
      { match: eventsRead, respond: json(eventList()) },
      { match: frontierIdsRead, respond: byIds([childWithRels]) },
      {
        match: reverseRead([child]),
        respond: () => json({ errors: [] }, { status: 503 }),
      },
      { match: idsRead, respond: byIds(grandChildren.map((doi) => record(doi))) },
    ]);
    // Root + child = 2, max_nodes = 4 leaves room for 2 of the 4 grandchildren.
    const result = await run({ doi: hub, depth: 2, max_nodes: 4 });
    expect(result.isError).toBeFalsy();
    const out = output(result);
    expect(out.nodes.map(({ id, depth }) => [id, depth])).toEqual([
      [hub, 0],
      [child, 1],
      ['10.5555/grandchild-1', 2],
      ['10.5555/grandchild-2', 2],
    ]);
    expect(out.coverage.reverseMetadata).toEqual({
      status: 'ok',
      total: 1,
      fetched: 1,
      secondHopUnread: true,
    });
    expect(out.coverage.reverseMetadata).not.toHaveProperty('secondHop');
    expect(out).toMatchObject({ truncated: true, shown: 4, cap: 4 });
    const expectedNotice = `DataCite did not answer the second-hop reverse-relation lookup for ${child}, so DataCite records pointing at it were not read and the records already read were kept; retry or trace it directly to follow its relations. 3 of 5 related identifiers fit max_nodes=4; raise max_nodes (≤ 100), narrow relation_types, or trace a depth-1 neighbour directly to follow its relations.`;
    expect(out.notice).toBe(expectedNotice);
    const text = contentText(result);
    expect(text).toContain(`> ${expectedNotice}`);
    expect(text).toContain(
      '- **Reverse metadata:** ok · fetched 1 of 1 records · second hop unread\n',
    );
    expect(
      requestUrls(http).filter((url) => url.searchParams.get('query') === reverseQuery([child])),
    ).toHaveLength(1);
  });

  it('preserves first hop and second-hop reverse records when frontier own-metadata fails completely (503, 1 attempt)', async () => {
    const fix = pangaeaFixture();
    const rev10: RawDoiList = {
      ...fix.hop2ReversePage1,
      meta: { total: 10 },
    };
    const { http } = initServices([
      ...pangaeaHop1Routes(fix),
      {
        match: frontierIdsRead,
        respond: () => json({ errors: [] }, { status: 503 }),
      },
      { match: reverseRead(PANGAEA_FRONTIER), respond: () => json(rev10) },
    ]);
    const result = await run({ doi: PANGAEA_ROOT, depth: 2, max_nodes: 60 });
    expect(result.isError).toBeFalsy();
    const out = output(result);
    expect(out.nodes).toHaveLength(14);
    expect(out.nodes.filter((n) => n.depth === 2)).toHaveLength(10);
    expect(out.coverage.reverseMetadata).toEqual({
      status: 'ok',
      total: 1,
      fetched: 1,
      secondHop: { total: 10, fetched: 10 },
      secondHopUnread: true,
    });
    const expectedNotice = `DataCite did not answer the second-hop own-metadata lookup for ${PANGAEA_COLLECTION}, ${PANGAEA_V2}, so their own outgoing relations were not read and the records already read were kept; retry or trace a neighbour directly to follow its relations.`;
    expect(out.notice).toBe(expectedNotice);
    const text = contentText(result);
    expect(text).toContain(`> ${expectedNotice}`);
    expect(text).toContain(
      '- **Reverse metadata:** ok · fetched 1 of 1 records · second hop fetched 10 of 10 records · second hop unread\n',
    );
    expect(
      requestUrls(http).filter(
        (url) =>
          url.searchParams.has('ids') &&
          url.searchParams.get('fields[dois]') === NODE_WITH_RELATIONS_FIELDS,
      ),
    ).toHaveLength(1);
  });

  it('preserves answered plain frontier batch when comma-DOI frontier batch fails on the second hop, naming only the unanswered neighbour', async () => {
    const hub = '10.5555/mixed-frontier';
    const plainDoi = '10.5555/plain-neighbour';
    const commaDoi = '10.5555/comma,neighbour';
    const plainRec = record(plainDoi, {
      relatedIdentifiers: [
        { relationType: 'IsPartOf', relatedIdentifier: hub, relatedIdentifierType: 'DOI' },
        {
          relationType: 'Cites',
          relatedIdentifier: '10.5555/from-plain',
          relatedIdentifierType: 'DOI',
        },
      ],
    });
    const commaRec = record(commaDoi, {
      relatedIdentifiers: [
        { relationType: 'IsPartOf', relatedIdentifier: hub, relatedIdentifierType: 'DOI' },
      ],
    });
    const revTarget = record('10.5555/from-rev2', {
      relatedIdentifiers: [
        {
          relationType: 'IsDerivedFrom',
          relatedIdentifier: commaDoi,
          relatedIdentifierType: 'DOI',
        },
      ],
    });
    const { http } = initServices([
      { match: rootRead(hub), respond: json(doiList([record(hub)])) },
      { match: reverseRead([hub]), respond: json(doiList([plainRec, commaRec])) },
      { match: eventsRead, respond: json(eventList()) },
      {
        match: dataCite(
          '/dois',
          (url) =>
            url.searchParams.get('ids') === plainDoi &&
            url.searchParams.get('fields[dois]') === NODE_WITH_RELATIONS_FIELDS,
        ),
        respond: byIds([plainRec]),
      },
      {
        match: dataCite(
          '/dois',
          (url) =>
            url.searchParams.get('query') === `doi:("${commaDoi}")` &&
            url.searchParams.get('fields[dois]') === NODE_WITH_RELATIONS_FIELDS,
        ),
        respond: () => json({ errors: [] }, { status: 503 }),
      },
      { match: reverseRead([plainDoi, commaDoi]), respond: json(doiList([revTarget])) },
      { match: idsRead, respond: byIds([record('10.5555/from-plain')]) },
    ]);
    const result = await run({ doi: hub, depth: 2 });
    expect(result.isError).toBeFalsy();
    const out = output(result);
    expect(out.nodes.map((n) => n.id)).toEqual([
      hub,
      plainDoi,
      commaDoi,
      '10.5555/from-plain',
      '10.5555/from-rev2',
    ]);
    expect(out.coverage.reverseMetadata).toEqual({
      status: 'ok',
      total: 2,
      fetched: 2,
      secondHop: { total: 1, fetched: 1 },
      secondHopUnread: true,
    });
    const expectedNotice = `DataCite did not answer the second-hop own-metadata lookup for ${commaDoi}, so its own outgoing relations were not read and the records already read were kept; retry or trace it directly to follow its relations.`;
    expect(out.notice).toBe(expectedNotice);
    expect(out.notice).not.toContain(plainDoi);
    expect(contentText(result)).toContain(`> ${expectedNotice}`);
    // Comma batch retried only once.
    expect(
      requestUrls(http).filter((url) => url.searchParams.get('query') === `doi:("${commaDoi}")`),
    ).toHaveLength(1);
  });

  it('preserves second-hop reverse page 1 on 10.1594/pangaea.867991 when page 2 fails (1 attempt), and keeps flat-index wording under relation_types', async () => {
    const fix = pangaeaFixture();
    const { http } = initServices([
      ...pangaeaHop1Routes(fix),
      { match: frontierIdsRead, respond: () => json(fix.hop2FrontierOwn) },
      {
        match: dataCite(
          '/dois',
          (url) =>
            url.searchParams.get('query') === reverseQuery(PANGAEA_FRONTIER) &&
            url.searchParams.get('page[size]') === '10',
        ),
        respond: () => json(fix.hop2ReversePage1),
      },
      {
        match: dataCite(
          '/dois',
          (url) =>
            url.searchParams.get('query') === reverseQuery(PANGAEA_FRONTIER) &&
            url.searchParams.get('page[size]') === '100',
        ),
        respond: () => json({ errors: [] }, { status: 503 }),
      },
    ]);
    const result = await run({ doi: PANGAEA_ROOT, depth: 2, max_nodes: 60 });
    expect(result.isError).toBeFalsy();
    const out = output(result);
    expect(out.nodes).toHaveLength(14);
    expect(out.nodes.filter((n) => n.depth === 2)).toHaveLength(10);
    expect(out.coverage.reverseMetadata).toEqual({
      status: 'ok',
      total: 1,
      fetched: 1,
      secondHop: { total: 94, fetched: 10 },
      secondHopUnread: true,
    });
    const expectedNotice = `DataCite did not answer the 100-record second-hop reverse-relation page for ${PANGAEA_COLLECTION}, ${PANGAEA_V2}, so the second hop kept the first 10 of the 94 DataCite records that point at them; retry or trace a neighbour directly to read the rest.`;
    expect(out.notice).toBe(expectedNotice);
    expect(out.notice).not.toContain('large');
    expect(out.notice).not.toContain('(at most 100 per call)');
    const text = contentText(result);
    expect(text).toContain(`> ${expectedNotice}`);
    expect(text).toContain(
      '- **Reverse metadata:** ok · fetched 1 of 1 records · second hop fetched 10 of 94 records · second hop unread\n',
    );
    expect(
      requestUrls(http).filter(
        (url) =>
          url.searchParams.get('query') === reverseQuery(PANGAEA_FRONTIER) &&
          url.searchParams.get('page[size]') === '100',
      ),
    ).toHaveLength(1);
    teardownServices();

    // Under relation_types, the failed second-hop page-2 notice preserves the flat-index upper-bound caveat.
    const collection = '10.5555/typed-hop2-p2';
    const memberId = '10.5555/typed-member';
    const member = record(memberId, {
      relatedIdentifiers: [
        { relationType: 'IsPartOf', relatedIdentifier: collection, relatedIdentifierType: 'DOI' },
      ],
    });
    const parts = spokesOf(memberId, 25);
    initServices([
      { match: rootRead(collection), respond: json(doiList([record(collection)])) },
      { match: reverseRead([collection], ['IsPartOf']), respond: paged([member]) },
      { match: frontierIdsRead, respond: byIds([member]) },
      {
        match: dataCite(
          '/dois',
          (url) =>
            url.searchParams.get('query') === reverseQuery([memberId], ['IsPartOf']) &&
            url.searchParams.get('page[size]') === '10',
        ),
        respond: paged(parts, 25),
      },
      {
        match: dataCite(
          '/dois',
          (url) =>
            url.searchParams.get('query') === reverseQuery([memberId], ['IsPartOf']) &&
            url.searchParams.get('page[size]') === '100',
        ),
        respond: () => json({ errors: [] }, { status: 503 }),
      },
    ]);
    const typedResult = await run({
      doi: collection,
      depth: 2,
      relation_types: ['HasPart'],
      include_event_data: false,
    });
    expect(typedResult.isError).toBeFalsy();
    const typedOut = output(typedResult);
    expect(typedOut.coverage.reverseMetadata.secondHop).toEqual({ total: 25, fetched: 10 });
    expect(typedOut.coverage.reverseMetadata.secondHopUnread).toBe(true);
    const typedNotice = `DataCite did not answer the 100-record second-hop reverse-relation page for ${memberId}, so the second hop kept the first 10 of 25 matching records (an upper bound under relation_types — DataCite indexes relatedIdentifiers and relatedItems flat, so records can match on different entries); retry or trace it directly to read the rest.`;
    expect(typedOut.notice).toBe(typedNotice);
    expect(contentText(typedResult)).toContain(`> ${typedNotice}`);
  });

  it('cancels the sibling second-hop leg immediately when a fatal error (429 or 400) hits either parallel leg', async () => {
    const fix = pangaeaFixture();

    // Case 1: reverse2 p1 hits 429 while frontier hydrate is hanging -> hydrate signal aborts, tool returns rate_limited.
    let hydrateSignal: AbortSignal | undefined;
    initServices([
      ...pangaeaHop1Routes(fix),
      {
        match: frontierIdsRead,
        respond: (request) => {
          hydrateSignal = request.signal;
          return hang(request);
        },
      },
      { match: reverseRead(PANGAEA_FRONTIER), respond: () => rateLimitResponse() },
    ]);
    const rev429 = await run({ doi: PANGAEA_ROOT, depth: 2, max_nodes: 60 });
    expectToolError(rev429, 'rate_limited', JsonRpcErrorCode.RateLimited);
    expect(hydrateSignal?.aborted).toBe(true);
    teardownServices();

    // Case 2: frontier hydrate hits 400 while reverse2 p1 is hanging -> reverse2 signal aborts, tool returns InvalidParams.
    let revSignal: AbortSignal | undefined;
    initServices([
      ...pangaeaHop1Routes(fix),
      {
        match: frontierIdsRead,
        respond: () => json({ errors: [{ status: '400' }] }, { status: 400 }),
      },
      {
        match: reverseRead(PANGAEA_FRONTIER),
        respond: (request) => {
          revSignal = request.signal;
          return hang(request);
        },
      },
    ]);
    const own400 = await run({ doi: PANGAEA_ROOT, depth: 2, max_nodes: 60 });
    expect(toolError(own400).code).toBe(JsonRpcErrorCode.InvalidParams);
    expect(revSignal?.aborted).toBe(true);
    teardownServices();

    // Case 3: reverse2 p2 hits 429 while frontier hydrate is hanging -> hydrate signal aborts, tool returns rate_limited.
    let hydrateSignalP2: AbortSignal | undefined;
    initServices([
      ...pangaeaHop1Routes(fix),
      {
        match: frontierIdsRead,
        respond: (request) => {
          hydrateSignalP2 = request.signal;
          return hang(request);
        },
      },
      {
        match: dataCite(
          '/dois',
          (url) =>
            url.searchParams.get('query') === reverseQuery(PANGAEA_FRONTIER) &&
            url.searchParams.get('page[size]') === '10',
        ),
        respond: () => json(fix.hop2ReversePage1),
      },
      {
        match: dataCite(
          '/dois',
          (url) =>
            url.searchParams.get('query') === reverseQuery(PANGAEA_FRONTIER) &&
            url.searchParams.get('page[size]') === '100',
        ),
        respond: () => rateLimitResponse(),
      },
    ]);
    const revP2429 = await run({ doi: PANGAEA_ROOT, depth: 2, max_nodes: 60 });
    expectToolError(revP2429, 'rate_limited', JsonRpcErrorCode.RateLimited);
    expect(hydrateSignalP2?.aborted).toBe(true);
  });

  it('never converts caller cancellation during second-hop reads into degraded success', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    const fix = pangaeaFixture();
    const abort = new AbortController();
    initServices([
      ...pangaeaHop1Routes(fix),
      { match: frontierIdsRead, respond: hang },
      {
        match: reverseRead(PANGAEA_FRONTIER),
        respond: (request) => {
          setTimeout(() => abort.abort(new DOMException('Caller cancelled', 'AbortError')), 500);
          return hang(request);
        },
      },
    ]);
    const ctx = createMockContext({ signal: abort.signal });
    const pending = traceRelations(
      getDataCiteService(),
      { root: PANGAEA_ROOT, depth: 2, includeEventData: true, maxNodes: 60 },
      ctx,
    );
    const assertion = expect(pending).rejects.toThrow('Caller cancelled');
    await vi.advanceTimersByTimeAsync(500);
    await assertion;
  });

  it('skips final hydration without launching aborted fetches when a slow second hop finishes past the 40 s hydration deadline', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    const hub = '10.5555/slow-hop2';
    const child = '10.5555/slow-child';
    const lateLeaf = '10.5555/late-depth2-leaf';
    const childRec = record(child, {
      relatedIdentifiers: [
        { relationType: 'IsPartOf', relatedIdentifier: hub, relatedIdentifierType: 'DOI' },
        { relationType: 'Cites', relatedIdentifier: lateLeaf, relatedIdentifierType: 'DOI' },
      ],
    });
    const { http } = initServices([
      { match: rootRead(hub), respond: json(doiList([record(hub)])) },
      { match: reverseRead([hub]), respond: json(doiList([childRec])) },
      { match: eventsRead, respond: json(eventList()) },
      {
        match: frontierIdsRead,
        respond: () => {
          // Simulate prior work + slow second hop ending past HYDRATION_DEADLINE_MS (40 s) yet inside 45 s.
          vi.setSystemTime(Date.now() + 41_000);
          return byIds([childRec])(new Request(`https://api.datacite.org/dois?ids=${child}`));
        },
      },
      { match: reverseRead([child]), respond: json(emptyDoiList()) },
      { match: idsRead, respond: byIds([record(lateLeaf)]) },
    ]);
    const result = await run({ doi: hub, depth: 2 });
    expect(result.isError).toBeFalsy();
    const out = output(result);
    const leafNode = out.nodes.find((n) => n.id === lateLeaf);
    expect(leafNode).toEqual({ id: lateLeaf, idType: 'DOI', depth: 2, hydrated: false });
    expect(out.notice).toContain(
      "DataCite did not return the record of 1 DOI node within this call's time budget",
    );
    // Final hydration made ZERO requests for lateLeaf.
    expect(requestUrls(http).some((url) => url.searchParams.get('ids')?.includes(lateLeaf))).toBe(
      false,
    );
  });

  it('discloses both unanswered sets when partial own-metadata and reverse page 1 fail, or when own-metadata and reverse page 2 fail', async () => {
    // Subcase 1: plain frontier own-metadata succeeds, comma own-metadata fails, and reverse page 1 fails.
    const hub = '10.5555/combo-partial';
    const plainDoi = '10.5555/combo-plain';
    const commaDoi = '10.5555/combo,comma';
    const plainRec = record(plainDoi, {
      relatedIdentifiers: [
        { relationType: 'IsPartOf', relatedIdentifier: hub, relatedIdentifierType: 'DOI' },
        {
          relationType: 'Cites',
          relatedIdentifier: '10.5555/combo-d2',
          relatedIdentifierType: 'DOI',
        },
      ],
    });
    const commaRec = record(commaDoi, {
      relatedIdentifiers: [
        { relationType: 'IsPartOf', relatedIdentifier: hub, relatedIdentifierType: 'DOI' },
      ],
    });
    initServices([
      { match: rootRead(hub), respond: json(doiList([record(hub)])) },
      { match: reverseRead([hub]), respond: json(doiList([plainRec, commaRec])) },
      { match: eventsRead, respond: json(eventList()) },
      {
        match: dataCite(
          '/dois',
          (url) =>
            url.searchParams.get('ids') === plainDoi &&
            url.searchParams.get('fields[dois]') === NODE_WITH_RELATIONS_FIELDS,
        ),
        respond: byIds([plainRec]),
      },
      {
        match: dataCite(
          '/dois',
          (url) =>
            url.searchParams.get('query') === `doi:("${commaDoi}")` &&
            url.searchParams.get('fields[dois]') === NODE_WITH_RELATIONS_FIELDS,
        ),
        respond: () => json({ errors: [] }, { status: 503 }),
      },
      {
        match: reverseRead([plainDoi, commaDoi]),
        respond: () => json({ errors: [] }, { status: 503 }),
      },
      { match: idsRead, respond: byIds([record('10.5555/combo-d2')]) },
    ]);
    const partialRes = await run({ doi: hub, depth: 2 });
    expect(partialRes.isError).toBeFalsy();
    const partialOut = output(partialRes);
    expect(partialOut.nodes.map((n) => n.id)).toEqual([
      hub,
      plainDoi,
      commaDoi,
      '10.5555/combo-d2',
    ]);
    expect(partialOut.coverage.reverseMetadata).toEqual({
      status: 'ok',
      total: 2,
      fetched: 2,
      secondHopUnread: true,
    });
    expect(partialOut.notice).toBe(
      `DataCite did not answer the second-hop own-metadata lookup for ${commaDoi} or the second-hop reverse-relation lookup for ${plainDoi}, ${commaDoi}, so those second-hop relations were not read and the records already read were kept; retry or trace a neighbour directly to follow its relations.`,
    );
    teardownServices();

    // Subcase 2: frontier own-metadata fails AND second-hop reverse page 2 fails (keeping page 1).
    const fix = pangaeaFixture();
    initServices([
      ...pangaeaHop1Routes(fix),
      { match: frontierIdsRead, respond: () => json({ errors: [] }, { status: 503 }) },
      {
        match: dataCite(
          '/dois',
          (url) =>
            url.searchParams.get('query') === reverseQuery(PANGAEA_FRONTIER) &&
            url.searchParams.get('page[size]') === '10',
        ),
        respond: () => json(fix.hop2ReversePage1),
      },
      {
        match: dataCite(
          '/dois',
          (url) =>
            url.searchParams.get('query') === reverseQuery(PANGAEA_FRONTIER) &&
            url.searchParams.get('page[size]') === '100',
        ),
        respond: () => json({ errors: [] }, { status: 503 }),
      },
    ]);
    const bothPartial = await run({ doi: PANGAEA_ROOT, depth: 2, max_nodes: 60 });
    expect(bothPartial.isError).toBeFalsy();
    const bothOut = output(bothPartial);
    expect(bothOut.nodes).toHaveLength(14);
    expect(bothOut.coverage.reverseMetadata).toEqual({
      status: 'ok',
      total: 1,
      fetched: 1,
      secondHop: { total: 94, fetched: 10 },
      secondHopUnread: true,
    });
    expect(bothOut.notice).toBe(
      `DataCite did not answer the 100-record second-hop reverse-relation page for ${PANGAEA_COLLECTION}, ${PANGAEA_V2}, so the second hop kept the first 10 of the 94 DataCite records that point at them; retry or trace a neighbour directly to read the rest. DataCite did not answer the second-hop own-metadata lookup for ${PANGAEA_COLLECTION}, ${PANGAEA_V2}, so their own outgoing relations were not read and the records already read were kept; retry or trace a neighbour directly to follow its relations.`,
    );
  });

  it('omits the reverse-metadata-complete claim from the Event Data unavailable notice when a reverse follow-up read also failed', async () => {
    const fix = pangaeaFixture();
    initServices([
      { match: rootRead(PANGAEA_ROOT), respond: () => json(fix.root) },
      { match: reverseRead([PANGAEA_ROOT]), respond: () => json(fix.rootReverse) },
      { match: eventsRead, respond: () => json({ errors: [] }, { status: 503 }) },
      {
        match: dataCite(
          '/dois',
          (url) =>
            url.searchParams.get('ids') === PANGAEA_COLLECTION &&
            url.searchParams.get('fields[dois]') === NODE_FIELDS,
        ),
        respond: () => json(fix.hop1Hydrate),
      },
      { match: frontierIdsRead, respond: () => json({ errors: [] }, { status: 503 }) },
      {
        match: reverseRead(PANGAEA_FRONTIER),
        respond: () => json({ errors: [] }, { status: 503 }),
      },
    ]);
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    const pending = run({ doi: PANGAEA_ROOT, depth: 2, max_nodes: 60 });
    await vi.advanceTimersByTimeAsync(10_000);
    const result = await pending;
    expect(result.isError).toBeFalsy();
    const out = output(result);
    expect(out.coverage.eventData.status).toBe('unavailable');
    expect(out.coverage.reverseMetadata.secondHopUnread).toBe(true);
    expect(out.notice).toContain('Event Data did not answer');
    expect(out.notice).not.toContain('own and reverse metadata edges are complete up to the cap');
  });
});
