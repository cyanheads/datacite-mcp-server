/**
 * @fileoverview Search attribution on both surfaces and the sparse request.
 * @module tests/mcp-server/tools/definitions/search-includes.test
 */
import { runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { afterEach, expect, it } from 'vitest';
import { getWorkTool } from '@/mcp-server/tools/definitions/get-work.tool.js';
import { searchWorksTool } from '@/mcp-server/tools/definitions/search-works.tool.js';
import { encodeCursor } from '@/services/datacite/cursor.js';
import { stableHash } from '@/services/datacite/query-builder.js';
import type { RawDoiAttributes } from '@/services/datacite/types.js';
import { doiList } from '../../../helpers/fixtures.js';
import {
  contentText,
  dataCite,
  initServices,
  json,
  requestUrl,
  structured,
  teardownServices,
  toolError,
} from '../../../helpers/harness.js';
import { markdownText } from '../../../helpers/markdown.js';

afterEach(teardownServices);
const doi = '10.1234/work';
const include = ['fundingReferences', 'creatorIdentifiers'];
async function search(
  input: Record<string, unknown>,
  attributes: RawDoiAttributes = {
    creators: [{ name: 'A' }],
    fundingReferences: [{ funderName: 'F', awardNumber: 'Grant1' }],
  },
) {
  const { http } = initServices([
    {
      match: dataCite('/dois'),
      respond: json(doiList([{ id: doi, type: 'dois', attributes: { doi, ...attributes } }])),
    },
  ]);
  const response = await runToolContract(searchWorksTool, input);
  expect(http.calls).toHaveLength(1);
  const { works } = searchWorksTool.output.parse(structured(response));
  return { row: works[0], text: contentText(response), params: requestUrl(http).searchParams };
}
it.each([{}, { include: [] }, { include: [' '] }])('preserves compact rows %j', async (input) => {
  const { row, text, params } = await search(input);
  expect(row).toMatchObject({ creators: ['A'], creatorCount: 1 });
  expect(row).not.toHaveProperty('fundingReferences');
  expect(row).not.toHaveProperty('creatorIdentifiers');
  expect(text).not.toContain('Grant1');
  expect(params.has('affiliation')).toBe(false);
  expect(params.get('fields[dois]')).not.toContain('fundingReferences');
});
it('selects both attribution fields', async () => {
  const { row, text, params } = await search({
    include: ['fundingReferences', 'creatorIdentifiers'],
  });
  expect(row).toMatchObject({
    creatorIdentifiers: [{ name: 'A', affiliations: [] }],
    fundingReferences: [{ funderName: 'F', awardNumber: 'Grant1' }],
  });
  expect(text).toContain('Grant1');
  expect(text).toContain('Creator identifiers');
  expect(params.get('affiliation')).toBe('true');
  expect(params.get('fields[dois]')).toContain('fundingReferences');
});

it('resumes an older ORCID cursor with both projections in the same request', async () => {
  const creator = '0000-0002-1825-0097';
  const q =
    'creators.nameIdentifiers.nameIdentifier:("0000-0002-1825-0097" OR "https://orcid.org/0000-0002-1825-0097")';
  const cursor = encodeCursor({
    q: stableHash(JSON.stringify({ q, f: {} })),
    t: 'second',
    c: 0,
    n: 1,
  });
  const { params, row, text } = await search({ creator, cursor, include });
  expect(params.get('query')).toBe(q);
  expect(params.get('page[cursor]')).toBe('second');
  expect(params.get('fields[dois]')).toContain('fundingReferences');
  expect(params.get('affiliation')).toBe('true');
  expect(row?.creatorIdentifiers).toEqual([{ name: 'A', affiliations: [] }]);
  expect(text).toContain('Grant1');
});

it('keeps all grants on bbox cursor searches without requesting affiliations', async () => {
  const { row, text, params } = await search(
    { include: ['FUNDINGREFERENCES'], bbox: { west: 1, east: 2, south: 1, north: 2 }, cursor: '*' },
    {
      fundingReferences: [
        {},
        ...Array.from({ length: 101 }, (_, i) => ({
          funderName: 'Grantor',
          awardNumber: String(i + 1),
        })),
        { funderName: 'Scheme only', funderIdentifierType: 'ISNI' },
      ],
    },
  );
  expect(row?.fundingReferences).toHaveLength(102);
  expect(row).not.toHaveProperty('creatorIdentifiers');
  expect(text).toContain('award 101');
  expect(text).toContain('ISNI');
  expect(text).not.toContain('Creator identifiers');
  expect(params.get('fields[dois]')).toContain('geoLocations');
  expect(params.get('fields[dois]')).toContain('fundingReferences');
  expect(params.has('affiliation')).toBe(false);
  expect(params.get('include')).toBe('client');
  expect(params.get('page[cursor]')).toBe('1');
});
it('collects identifiers from the first 100 named creators and continues by mapped offset', async () => {
  const creators = [
    {},
    ...Array.from({ length: 99 }, (_, i) => ({ givenName: `Creator${i}` })),
    {
      name: 'Last',
      nameIdentifiers: [{ nameIdentifier: 'https://orcid.org/0000-0002-0861-0511' }],
      affiliation: [
        {
          name: 'Institute',
          affiliationIdentifier: 'https://ror.org/00ysfqy60',
          affiliationIdentifierScheme: 'ROR',
        },
      ],
    },
    { name: 'Remaining' },
  ];
  const { row, text, params } = await search({ include: ['creatorIdentifiers'] }, { creators });
  expect(params.get('fields[dois]')).not.toContain('fundingReferences');
  expect(params.get('affiliation')).toBe('true');
  expect(row).not.toHaveProperty('fundingReferences');
  expect(text).not.toContain('Funding references');
  expect(row?.creatorCount).toBe(101);
  expect(row?.creators).toEqual(['Creator0', 'Creator1', 'Creator2', 'Creator3', 'Creator4']);
  expect(row?.creatorIdentifiers).toHaveLength(100);
  expect(row?.creatorIdentifiers?.at(-1)).toEqual({
    name: 'Last',
    orcid: '0000-0002-0861-0511',
    affiliations: [{ name: 'Institute', rorId: '00ysfqy60' }],
  });
  expect(text).toContain('0000-0002-0861-0511');
  expect(text).toContain('00ysfqy60');
  expect(text).toContain('list "creators", offset 100');
  const detail = await runToolContract(getWorkTool, { doi, list: 'creators', offset: 100 });
  expect(structured(detail)).toMatchObject({
    creators: [{ name: 'Remaining' }],
    listPage: { total: 101 },
  });
  expect(contentText(detail)).toContain('Remaining');
});
it('shows requested empty arrays without borrowing a contributor match', async () => {
  const { row, text } = await search(
    { include, affiliation: '00ysfqy60' },
    {
      contributors: [
        {
          name: 'Only contributor',
          affiliation: [{ name: 'Institute', affiliationIdentifier: 'https://ror.org/00ysfqy60' }],
        },
      ],
      fundingReferences: null,
    },
  );
  expect(row).toMatchObject({ creatorIdentifiers: [], fundingReferences: [] });
  expect(text).toContain('Creator identifiers:** none');
  expect(text).toContain('Funding references:** none');
  expect(text).not.toContain('Only contributor');
  expect(text).not.toContain('offset 100');
});
it('rejects unknown selectors before making a request', async () => {
  const { http } = initServices();
  const result = await runToolContract(searchWorksTool, { include: ['bad'] });
  expect(result.isError).toBe(true);
  expect(contentText(result)).toContain('include');
  expect(http.calls).toHaveLength(0);
});
it('keeps punctuation coverage across the last ranked page boundary', async () => {
  const { http } = initServices([
    {
      match: dataCite('/dois'),
      respond: () =>
        Response.json({
          data: [{ id: doi, type: 'dois', attributes: { doi } }],
          meta: { total: 10_000 },
        }),
    },
  ]);
  const base = { text: `O’Neil ${'a'.repeat(1925)}`, creator: 'Jane', include, limit: 1 };
  await runToolContract(searchWorksTool, base);
  const room = 8201 - requestUrl(http).href.length;
  for (const padding of [room - 4, room - 3]) {
    const input = { ...base, creator: base.creator + 'a'.repeat(padding) };
    const first = await runToolContract(searchWorksTool, { ...input, page: 9999 });
    const page = structured<{ nextPage: number; effectiveQuery: string }>(first);
    expect(page.nextPage).toBe(10000);
    const second = await runToolContract(searchWorksTool, { ...input, page: page.nextPage });
    expect(structured(second)).toMatchObject({ effectiveQuery: page.effectiveQuery });
    if (padding === room - 4) {
      expect(page.effectiveQuery).toContain("O'Neil");
      expect(requestUrl(http, 2).href).toHaveLength(8201);
    } else {
      expect(page.effectiveQuery).not.toContain("O'Neil");
      expect(contentText(first)).toContain('punctuation variants');
      expect(contentText(second)).toContain('punctuation variants');
    }
  }
});

it('names the cost of optional facets when they alone tip a search over the limit', async () => {
  const { http } = initServices([
    { match: dataCite('/dois'), respond: () => Response.json(doiList([])) },
  ]);
  const input = { text: `${'д'.repeat(1300)}${'a'.repeat(68)}` };
  await runToolContract(searchWorksTool, input);
  expect(requestUrl(http).href).toHaveLength(8201);
  const result = await runToolContract(searchWorksTool, { ...input, include_facets: true });
  const bytes = '&disable-facets=false'.length;
  expect(toolError(result).data).toMatchObject({
    reason: 'request_too_long',
    urlBytes: 8201 + bytes,
    inputs: [{ input: 'text' }, { input: 'include_facets', bytes }],
  });
  expect(contentText(result)).toContain('Shorten or drop');
  expect(markdownText(contentText(result))).toContain(`\`include_facets\` (${bytes} bytes)`);
  expect(http.calls).toHaveLength(1);
});

it('resumes a cursor that previously searched a wrapped FundRef as a name', async () => {
  const funder = 'doi:10.13039/501100001659';
  const q = 'fundingReferences.funderName:"doi:10.13039/501100001659"~50';
  const cursor = encodeCursor({
    q: stableHash(JSON.stringify({ q, f: {} })),
    t: 'second',
    c: 0,
    n: 1,
  });
  const { http } = initServices([
    { match: dataCite('/dois'), respond: () => Response.json(doiList([])) },
  ]);
  const result = await runToolContract(searchWorksTool, { funder, cursor });
  expect(structured(result)).toMatchObject({ effectiveQuery: q, appliedFilters: { funder: q } });
  expect(contentText(result)).toContain('funder name');
  expect(requestUrl(http).searchParams.get('query')).toBe(q);
  const changed = await runToolContract(searchWorksTool, { funder: 'doi:10.13039/123', cursor });
  expect(toolError(changed).data).toMatchObject({ reason: 'invalid_cursor' });
  expect(http.calls).toHaveLength(1);
});

it('charges attribution against the sent URL before dispatch', async () => {
  const { http } = initServices();
  const result = await runToolContract(searchWorksTool, {
    include,
    text: 'д'.repeat(1300) + 'a'.repeat(68),
  });
  expect(toolError(result).data).toMatchObject({ reason: 'request_too_long', maxUrlBytes: 8201 });
  expect(contentText(result)).toContain('Shorten');
  expect(http.calls).toHaveLength(0);
});
it('counts requested fields in the all-pages place fallback', async () => {
  const { http } = initServices([
    { match: dataCite('/dois'), respond: () => Response.json(doiList([])) },
  ]);
  const base = {
    text: '中'.repeat(790),
    limit: 1000,
    sort: 'most_downloaded',
    include_facets: true,
  };
  await runToolContract(searchWorksTool, base);
  const place = '1'.repeat(
    8201 -
      511 -
      requestUrl(http).href.length -
      '+AND+geoLocations.geoLocationPlace%3A%28**%29'.length,
  );
  await runToolContract(searchWorksTool, { ...base, place });
  expect(requestUrl(http, 1).searchParams.get('query')).toContain(`(*${place}*)`);
  const expanded = await runToolContract(searchWorksTool, { ...base, place, include });
  expect(requestUrl(http, 2).searchParams.get('query')).toContain(`"${place}"`);
  expect(structured(expanded)).toMatchObject({ works: [], totalCount: 0 });
  expect(contentText(expanded)).toContain('place matched whole');
});
