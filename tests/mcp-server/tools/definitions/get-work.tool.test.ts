/**
 * @fileoverview Tests for `datacite_get_work` through its public contract
 * (`runToolContract` over a fake `fetch`): the found arm from a recorded record,
 * list caps and their enrichment, the four miss reasons from the registration-
 * agency lookup, DOI normalization, the exact upstream request, and the declared
 * error reasons — each on both `structuredContent` and `content[]`.
 * @module tests/mcp-server/tools/definitions/get-work.tool.test
 */

import type { z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { getWorkTool } from '@/mcp-server/tools/definitions/get-work.tool.js';
import { getDataCiteService } from '@/services/datacite/datacite-service.js';
import { RECORD_LIST_CAPS, type RecordList } from '@/services/datacite/mappers.js';
import type { RawDoiAttributes, RawDoiList, RawDoiResource } from '@/services/datacite/types.js';
import {
  doiList,
  emptyDoiList,
  fixtureJson,
  fixtureResponse,
  rateLimitResponse,
} from '../../../helpers/fixtures.js';
import {
  contentText,
  DATACITE,
  dataCite,
  declaredSeverities,
  doiRa,
  initServices,
  json,
  OTHER_LINE_BREAKS,
  requestUrl,
  requestUrls,
  structured,
  type ToolResultLike,
  teardownServices,
  toolError,
} from '../../../helpers/harness.js';
import { commonmark, markdownText } from '../../../helpers/markdown.js';

type Output = z.infer<typeof getWorkTool.output> & {
  notice?: string;
  truncatedLists?: Array<{ field: string; shown: number; total: number; nextOffset: number }>;
};

afterEach(() => {
  teardownServices();
  vi.useRealTimers();
});

const run = (doi: string) => runToolContract(getWorkTool, { doi });
const output = (result: ToolResultLike) => structured<Output>(result);

/** A full-record `/dois` page holding one constructed record for `doi`. */
const recordPage = (doi: string, attributes: RawDoiAttributes) => {
  const record: RawDoiResource = { id: doi, type: 'dois', attributes: { doi, ...attributes } };
  return json(doiList([record]));
};

const DRYAD_234 = {
  match: dataCite('/dois'),
  respond: fixtureResponse('datacite/works/record-dryad-234.json'),
};

describe('supersession assertions', () => {
  const doi = '10.5555/old';
  const relationType = 'IsObsoletedBy';
  const other = { relationType: 'Obsoletes', relatedIdentifier: 'older' };
  const setup = (attributes: RawDoiAttributes) =>
    initServices([{ match: dataCite('/dois'), respond: recordPage(doi, attributes) }]);
  it('keeps inverse and version relations as ordinary relations', async () => {
    setup({ relatedIdentifiers: [other], relatedItems: [{ relationType: 'IsPreviousVersionOf' }] });
    const result = await run(doi);
    expect(output(result)).toMatchObject({
      relatedIdentifierCounts: { Obsoletes: 1 },
      relatedItems: [{ relationType: 'IsPreviousVersionOf' }],
    });
    expect(output(result)).not.toHaveProperty('supersededBy');
    expect(contentText(result)).not.toContain('Superseded by');
  });
  it('retains every assertion beyond both caps and across section, offset and relation selections', async () => {
    const replacement = {
      relationType,
      relatedIdentifier: '10.5555/replacement',
      relatedIdentifierType: 'DOI',
    };
    setup({
      relatedIdentifiers: [
        ...Array.from({ length: 100 }, () => other),
        replacement,
        { relationType, relatedIdentifier: '  ' },
      ],
      relatedItems: [
        ...Array.from({ length: 25 }, () => ({ relationType: 'Cites' })),
        {
          relationType,
          relatedItemIdentifier: {
            relatedItemIdentifier: '1234',
            relatedItemIdentifierType: 'ISBN',
          },
        },
        { relationType, titles: [{ title: 'not an identifier' }] },
      ],
    });
    for (const selection of [
      {},
      { sections: ['creators'] },
      { relation_types: ['Obsoletes'], offset: 101 },
      { list: 'relatedItems', offset: 28 },
    ]) {
      const result = await runToolContract(getWorkTool, { doi, ...selection });
      expect(output(result).supersededBy).toEqual([
        replacement,
        { relationType },
        { relationType, relatedIdentifier: '1234', relatedIdentifierType: 'ISBN' },
        { relationType },
      ]);
      const text = contentText(result);
      expect(text).toContain('Superseded by');
      expect(text).toContain('IsObsoletedBy');
      expect(text).toContain('10.5555/replacement (DOI)');
      expect(text).toContain('1234 (ISBN)');
      expect(text.match(/identifier unavailable/g)).toHaveLength(2);
      if (selection.relation_types)
        expect(output(result)).toMatchObject({
          relatedIdentifiers: [],
          relatedIdentifierCounts: { Obsoletes: 100, IsObsoletedBy: 1 },
          listPage: { total: 100 },
        });
      if (selection.list)
        expect(output(result)).toMatchObject({ relatedItems: [], listPage: { total: 27 } });
    }
  });
});

describe('deposited record metadata', () => {
  const doi = '10.5555/deposited';
  const orcidUrl = 'https://orcid.org/0000-0001-7893-4717';
  const rorUrl = 'https://ror.org/05gzceg21';

  it('keeps explicitly typed identifiers and other identifier entries in their existing places', async () => {
    initServices([
      {
        match: dataCite('/dois'),
        respond: recordPage(doi, {
          creators: [
            {
              name: 'Creator',
              nameIdentifiers: [
                { nameIdentifier: orcidUrl, nameIdentifierScheme: 'ORCID' },
                { nameIdentifier: 'https://example.org/author', nameIdentifierScheme: 'URL' },
              ],
              affiliation: [
                {
                  name: 'Institution',
                  affiliationIdentifier: rorUrl,
                  affiliationIdentifierScheme: 'ROR',
                },
              ],
            },
          ],
        }),
      },
    ]);
    const result = await run(doi);
    expect(output(result).creators).toMatchObject([
      {
        orcid: '0000-0001-7893-4717',
        otherIdentifiers: [{ identifier: 'https://example.org/author', scheme: 'URL' }],
        affiliations: [{ name: 'Institution', rorId: '05gzceg21' }],
      },
    ]);
    expect(contentText(result)).toContain('ORCID 0000-0001-7893-4717');
    expect(contentText(result)).toContain('Institution (ROR 05gzceg21)');
  });

  it('recognizes ambiguous scheme labels on full and nested people and on the publisher', async () => {
    const person = {
      name: 'Creator',
      nameIdentifiers: [{ nameIdentifier: orcidUrl, nameIdentifierScheme: null }],
      affiliation: [
        { name: 'Institution', affiliationIdentifier: rorUrl, affiliationIdentifierScheme: 'URL' },
      ],
    };
    initServices([
      {
        match: dataCite('/dois'),
        respond: recordPage(doi, {
          creators: [person],
          contributors: [person],
          publisher: { name: 'Publisher', publisherIdentifier: rorUrl },
          relatedItems: [
            { relationType: 'IsPartOf' },
            { relationType: 'IsPublishedIn', creators: [person], contributors: [person] },
          ],
        }),
      },
    ]);
    const result = await run(doi);
    const mapped = {
      orcid: '0000-0001-7893-4717',
      otherIdentifiers: [{ identifier: orcidUrl }],
      affiliations: [{ rorId: '05gzceg21' }],
    };
    expect(output(result)).toMatchObject({
      creators: [mapped],
      contributors: [mapped],
      publisher: { name: 'Publisher', rorId: '05gzceg21' },
      relatedItems: [{ relationType: 'IsPartOf' }, { creators: [mapped], contributors: [mapped] }],
    });
    expect(contentText(result).split('ORCID 0000-0001-7893-4717')).toHaveLength(5);
    expect(contentText(result).split('ROR 05gzceg21')).toHaveLength(6);
  });

  it('returns a partial REST container as its own selectable group beside related items', async () => {
    const container = { type: 'Series', identifierType: 'EISSN', firstPage: '0:i', lastPage: 'e5' };
    initServices([
      {
        match: dataCite('/dois'),
        respond: recordPage(doi, {
          container,
          relatedItems: [{ relationType: 'IsPublishedIn', titles: [{ title: 'Related title' }] }],
        }),
      },
    ]);
    const full = await run(doi);
    expect(output(full)).toMatchObject({ container, relatedItems: [{ title: 'Related title' }] });
    expect(contentText(full)).toContain('## Container');
    const selected = await runToolContract(getWorkTool, { doi, sections: [' Container '] });
    expect(output(selected)).toMatchObject({ container, sections: ['container'] });
    expect(output(selected)).not.toHaveProperty('relatedItems');
    expect(markdownText(contentText(selected))).toContain('0:i');
    expect(contentText(selected)).toContain('EISSN');
    const omitted = await runToolContract(getWorkTool, { doi, sections: ['relatedItems'] });
    expect(output(omitted)).not.toHaveProperty('container');
    expect(contentText(omitted)).not.toContain('## Container');
  });

  it('gives explicit person schemes precedence and does not promote ambiguous bare or conflicting IDs', async () => {
    const explicitOrcid = '0000-0002-1825-0097';
    const ambiguous = [
      { nameIdentifier: '0000-0001-7893-4717', nameIdentifierScheme: 'URL' },
      { nameIdentifier: orcidUrl, nameIdentifierScheme: 'ISNI' },
      { nameIdentifier: 'https://orcid.org.evil.example/0000-0001-7893-4717' },
      { nameIdentifier: 'https://orcid.org/0000-0001-7893-4718' },
    ];
    initServices([
      {
        match: dataCite('/dois'),
        respond: recordPage(doi, {
          creators: [
            {
              name: 'Explicit',
              nameIdentifiers: [
                { nameIdentifier: orcidUrl, nameIdentifierScheme: ' url ' },
                { nameIdentifier: explicitOrcid, nameIdentifierScheme: 'ORCID' },
              ],
            },
            {
              name: 'Ambiguous',
              nameIdentifiers: ambiguous,
              affiliation: [
                { name: 'Bare', affiliationIdentifier: '05gzceg21' },
                {
                  name: 'Conflicting',
                  affiliationIdentifier: rorUrl,
                  affiliationIdentifierScheme: 'ISNI',
                },
                {
                  name: 'Lookalike',
                  affiliationIdentifier: 'https://ror.org.evil.example/05gzceg21',
                },
              ],
            },
          ],
          publisher: { name: 'Sparse', publisherIdentifier: '05gzceg21' },
          container: { title: '  ', identifier: null },
        }),
      },
    ]);
    const result = await run(doi);
    expect(output(result).creators).toMatchObject([
      { orcid: explicitOrcid, otherIdentifiers: [{ identifier: orcidUrl, scheme: 'url' }] },
      { affiliations: [{ name: 'Bare' }, { name: 'Conflicting' }, { name: 'Lookalike' }] },
    ]);
    expect(output(result).creators?.[1]).not.toHaveProperty('orcid');
    expect(output(result).creators?.[1]?.affiliations).toEqual([
      { name: 'Bare' },
      { name: 'Conflicting' },
      { name: 'Lookalike' },
    ]);
    expect(
      output(result).creators?.[1]?.otherIdentifiers.map(({ identifier }) => identifier),
    ).toEqual(ambiguous.map(({ nameIdentifier }) => nameIdentifier));
    expect(output(result).publisher).toEqual({ name: 'Sparse' });
    expect(output(result)).not.toHaveProperty('container');
    expect(contentText(result)).not.toContain('## Container');
    expect(contentText(result)).toContain(`ORCID ${explicitOrcid}`);
    expect(contentText(result)).not.toContain('ROR 05gzceg21');
  });

  it('preserves a withdrawal marker outside the dates projection and retains all supplied dates', async () => {
    initServices([
      {
        match: dataCite('/dois'),
        respond: recordPage(doi, {
          dates: [
            { dateType: 'Withdrawn', date: '2026-12-08T13:52:09+0000' },
            { dateType: 'Issued', date: '1930' },
            { dateType: 'Withdrawn', date: '2026-12-08T13:48:22+0000' },
            { dateType: 'Withdrawn', date: '(:unav)' },
          ],
        }),
      },
    ]);
    const selected = await runToolContract(getWorkTool, { doi, sections: ['creators'] });
    expect(output(selected)).not.toHaveProperty('dates');
    expect(output(selected)).toMatchObject({
      withdrawal: { dates: ['2026-12-08T13:52:09+0000', '2026-12-08T13:48:22+0000'] },
    });
    const rendered = markdownText(contentText(selected));
    expect(rendered).toContain('Withdrawn: 2026-12-08T13:52:09+0000; 2026-12-08T13:48:22+0000');
    expect(output(await run(doi)).dates).toHaveLength(4);
  });

  it('keeps withdrawal with an unknown date on capped, continued, and past-end item pages', async () => {
    const relatedItems = Array.from({ length: 26 }, (_, index) => ({
      relationType: 'IsPartOf',
      titles: [{ title: `Item ${index}` }],
    }));
    initServices([
      {
        match: dataCite('/dois'),
        respond: recordPage(doi, {
          dates: [{ dateType: 'Withdrawn', date: '(:unav)' }],
          relatedItems,
        }),
      },
    ]);
    const call = (offset: number) =>
      runToolContract(getWorkTool, { doi, sections: ['container'], list: 'relatedItems', offset });
    const first = await call(0);
    expect(output(first).listPage).toMatchObject({ total: 26, nextOffset: 25 });
    expect(output(first).relatedItems).toHaveLength(25);
    const second = await call(25);
    expect(output(second).relatedItems).toMatchObject([{ title: 'Item 25' }]);
    expect(output(second).listPage).not.toHaveProperty('nextOffset');
    const past = await call(26);
    expect(output(past).relatedItems).toEqual([]);
    expect(contentText(past)).toContain('end of list');
    for (const result of [first, second, past]) {
      expect(output(result).withdrawal).toEqual({ dates: [] });
      expect(output(result)).not.toHaveProperty('dates');
      expect(contentText(result)).toContain('**Withdrawn:** date unavailable');
    }
  });
});

const rawListField = (list: RecordList): keyof RawDoiAttributes =>
  list === 'contentUrls' ? 'contentUrl' : list;

const invalidListEntry = (list: RecordList) =>
  list === 'contentUrls' || list === 'sizes' ? '  ' : {};

const listEntry = (list: RecordList, i: number) => {
  const label = `${list}-${i}`;
  switch (list) {
    case 'contentUrls':
      return `https://example.org/${label}`;
    case 'creators':
    case 'contributors':
      return { name: label, affiliation: [{ name: `Affiliation ${i}` }] };
    case 'relatedIdentifiers':
      return { relationType: 'Cites', relatedIdentifier: label };
    case 'relatedItems':
      return { relationType: 'IsPartOf', titles: [{ title: label }] };
    case 'subjects':
      return { subject: label };
    case 'fundingReferences':
      return { funderName: label, awardNumber: `Award ${i}` };
    case 'geoLocations':
      return { geoLocationPlace: label };
    case 'sizes':
      return label;
  }
};

describe('selected record lists', () => {
  it('returns a canonical list page and section echo for a list alias', async () => {
    initServices([DRYAD_234]);
    const args = { doi: '10.5061/dryad.234', sections: ['rights'], offset: 0 };
    const call = (list: string) => runToolContract(getWorkTool, { ...args, list });
    const result = await call(' Related_IDENTIFIERS ');
    expect(output(result).listPage?.list).toBe('relatedIdentifiers');
    expect(output(result).sections).toEqual(['rights', 'relatedIdentifiers']);
    expect(contentText(result)).toContain('**List page:** relatedIdentifiers');
    expect(result).toEqual(await call('relatedIdentifiers'));
  });

  it('decodes named references in titles and rendered descriptions, preserving deposited descriptions', async () => {
    const description = '<p>&beta;&alpha;&deg;&plusmn;&eacute; &amp;beta; &constructor; &beta</p>';
    initServices([
      {
        match: dataCite('/dois'),
        respond: recordPage('10.5555/entities', {
          titles: [{ title: description }],
          descriptions: [{ description }],
        }),
      },
    ]);
    const result = await run('10.5555/entities');
    expect(output(result).titles).toEqual([{ title: 'βα°±é &beta; &constructor; &beta' }]);
    expect(output(result).descriptions).toEqual([{ description }]);
    expect(markdownText(contentText(result))).toContain('βα°±é &beta; &constructor; &beta');
  });
  it('renders a continuation DOI with literal Markdown punctuation', async () => {
    const doi = '10.5555/list*literal*';
    initServices([
      {
        match: dataCite('/dois'),
        respond: recordPage(doi, {
          creators: Array.from({ length: 201 }, (_, i) => ({ name: `Creator ${i}` })),
        }),
      },
    ]);
    const result = await runToolContract(getWorkTool, { doi, list: 'creators', offset: 0 });
    expect(output(result).listPage).toMatchObject({ nextOffset: 100 });
    expect(markdownText(contentText(result))).toContain(
      'with doi: "10.5555/list*literal*", list: "creators", offset: 100',
    );
  });
  it('keeps the recorded Zenodo streamflow description sections and filename patterns', async () => {
    const description =
      'README — Streamflow Data Files\n\nThere are two types of files in this repository, identified by their naming patterns. All streamflow values are expressed as anomalies relative to the 1961–1990 baseline period.\n\nObserved streamflow filesFilename format: Obs_*StationName*Data format: Year, Streamflow anomaly\n\nObservation-constrained streamflow files for full CMIP6 ensembleFilename format: *StationName*Data format: Year, prior_mean, prior_sd, prior_ci_lower, prior_ci_upper, posterior_mean, posterior_sd, ci_lower, ci_upper';
    initServices([
      {
        match: dataCite('/dois'),
        respond: recordPage('10.5281/zenodo.17865775', {
          descriptions: [{ descriptionType: 'Abstract', description }],
        }),
      },
    ]);
    const result = await run('10.5281/zenodo.17865775');
    expect(output(result).descriptions).toEqual([{ descriptionType: 'Abstract', description }]);
    const text = contentText(result);
    expect(text.match(/^>$/gm)).toHaveLength(3);
    expect(markdownText(text)).toContain(
      'Observed streamflow filesFilename format: Obs_*StationName*Data format: Year, Streamflow anomaly',
    );
    expect(
      commonmark
        .parse(text, {})
        .flatMap((token) => token.children ?? [])
        .filter((token) => token.type === 'em_open'),
    ).toHaveLength(0);
  });
  it('preserves description paragraphs and literal Markdown on both surfaces', async () => {
    const description = 'Obs_*StationName*\n\n# heading\n[id]: https://x.test\n> quote\nclosing ##';
    initServices([
      {
        match: dataCite('/dois'),
        respond: recordPage('10.5555/blocks', { descriptions: [{ description }] }),
      },
    ]);
    const result = await run('10.5555/blocks');
    expect(output(result).descriptions).toEqual([{ description }]);
    const text = contentText(result);
    expect(text).toContain('> Obs\\_\\*StationName\\*\n>\n>');
    expect(markdownText(text)).toContain(
      'Obs_*StationName*\n# heading\n[id]: https://x.test\n> quote\nclosing ##',
    );
    expect(
      commonmark.parse(text, {}).filter((token) => token.type === 'blockquote_open'),
    ).toHaveLength(1);
  });
  it.each(Object.entries(RECORD_LIST_CAPS) as Array<[RecordList, number]>)(
    'walks %s after filtering invalid entries without changing other fields',
    async (list, cap) => {
      const attributes = Object.fromEntries(
        Object.entries(RECORD_LIST_CAPS).map(([field, limit]) => [
          rawListField(field as RecordList),
          [
            invalidListEntry(field as RecordList),
            ...Array.from({ length: limit * 2 + 3 }, (_, i) => listEntry(field as RecordList, i)),
            invalidListEntry(field as RecordList),
          ],
        ]),
      );
      initServices([
        { match: dataCite('/dois'), respond: recordPage('10.5555/pages', attributes) },
      ]);
      const defaultResult = await run('10.5555/pages');
      const baseline = output(defaultResult);
      for (const truncated of baseline.truncatedLists ?? []) {
        expect(contentText(defaultResult)).toContain(
          `list: "${truncated.field}", offset: ${truncated.nextOffset}`,
        );
      }
      const labels: string[] = [];
      for (const offset of [0, cap, cap * 2, cap * 2 + 3, cap * 3]) {
        const result = await runToolContract(getWorkTool, { doi: '10.5555/pages', list, offset });
        expect(result.isError).toBeFalsy();
        const out = output(result);
        const remaining = Math.max(0, cap * 2 + 3 - offset);
        expect(out[list]).toHaveLength(Math.min(cap, remaining));
        expect(out.listPage).toEqual({
          list,
          offset,
          total: cap * 2 + 3,
          ...(remaining > cap && { nextOffset: offset + cap }),
        });
        const markdown = contentText(result);
        expect(markdown).toContain(`${list} · offset ${offset} · total ${cap * 2 + 3}`);
        for (let i = offset; i < Math.min(offset + cap, cap * 2 + 3); i++) {
          const label = `${list}-${i}`;
          expect(JSON.stringify(out[list])).toContain(label);
          expect(markdown).toContain(label);
          labels.push(label);
        }
        for (const [field, value] of Object.entries(baseline)) {
          if (field !== list && field !== 'truncatedLists')
            expect(out[field as keyof Output]).toEqual(value);
        }
        expect(out.truncatedLists).toEqual(
          baseline.truncatedLists?.filter((entry) => entry.field !== list),
        );
        expect(markdown).toContain(
          remaining > cap ? `list: "${list}", offset: ${offset + cap}` : 'end of list',
        );
      }
      expect(labels).toEqual(Array.from({ length: cap * 2 + 3 }, (_, i) => `${list}-${i}`));
      expect(new Set(labels).size).toBe(labels.length);
    },
  );

  it.each(Object.entries(RECORD_LIST_CAPS) as Array<[RecordList, number]>)(
    'handles empty and exact-cap %s, default and blank offsets',
    async (list, cap) => {
      initServices([
        {
          match: dataCite('/dois'),
          respond: recordPage('10.5555/exact', {
            [rawListField(list)]: Array.from({ length: cap }, (_, i) => listEntry(list, i)),
          }),
        },
      ]);
      for (const offset of [undefined, '', 0, cap, cap + 1, Number.MAX_SAFE_INTEGER]) {
        const result = await runToolContract(getWorkTool, { doi: '10.5555/exact', list, offset });
        const out = output(result);
        expect(out.listPage).toEqual({
          list,
          offset: typeof offset === 'number' ? offset : 0,
          total: cap,
        });
        expect(out[list]).toHaveLength(typeof offset === 'number' && offset >= cap ? 0 : cap);
        expect(out).not.toHaveProperty('truncatedLists');
        expect(contentText(result)).toContain('end of list');
      }
      teardownServices();
      initServices([{ match: dataCite('/dois'), respond: recordPage('10.5555/empty', {}) }]);
      const empty = await runToolContract(getWorkTool, { doi: '10.5555/empty', list });
      expect(output(empty)).toMatchObject({ [list]: [], listPage: { list, offset: 0, total: 0 } });
      expect(contentText(empty)).toContain(`${list} · offset 0 · total 0 · end of list`);
    },
  );

  it('treats blank selections as unset and rejects offset without list with actionable recovery', async () => {
    initServices([DRYAD_234]);
    expect(
      output(
        await runToolContract(getWorkTool, { doi: '10.5061/dryad.234', list: ' ', offset: '' }),
      ),
    ).not.toHaveProperty('listPage');
    for (const input of [{ offset: 0 }, { offset: 1, list: '' }]) {
      const result = await runToolContract(getWorkTool, { doi: '10.5061/dryad.234', ...input });
      expect(toolError(result)).toMatchObject({
        code: JsonRpcErrorCode.ValidationError,
        data: {
          reason: 'offset_without_list',
          recovery: { hint: expect.stringContaining('Pass list') },
        },
      });
      expect(contentText(result)).toContain('Pass list');
      expect(contentText(result)).toContain('(reason offset_without_list)');
    }
    for (const input of [
      { list: 'unknown' },
      ...[-1, 0.5, Number.MAX_SAFE_INTEGER + 1, '10'].map((offset) => ({
        list: 'creators',
        offset,
      })),
    ]) {
      const result = await runToolContract(getWorkTool, { doi: '10.5061/dryad.234', ...input });
      expect(toolError(result).code).toBe(JsonRpcErrorCode.InvalidParams);
      expect(contentText(result)).toContain('Input validation error');
    }
  });
});

describe('relation_types', () => {
  /**
   * The shape of 10.15468/dl.zy73hw, a GBIF download: thousands of IsDerivedFrom
   * datasets, two HasMetadata API URLs, and the one citing article deposited last.
   */
  const GBIF = '10.15468/dl.zy73hw';
  const CITING = '10.1002/ecog.08589';
  const derived = (i: number) => `10.15468/ds-${String(i).padStart(4, '0')}`;
  const gbifDownload = () =>
    recordPage(GBIF, {
      titles: [{ title: 'Occurrence Download' }],
      relatedIdentifiers: [
        ...Array.from({ length: 4910 }, (_, i) => ({
          relationType: 'IsDerivedFrom',
          relatedIdentifier: derived(i),
          relatedIdentifierType: 'DOI',
        })),
        ...['dwca', 'eml'].map((kind) => ({
          relationType: 'HasMetadata',
          relatedIdentifier: `https://api.gbif.org/v1/occurrence/download/${kind}`,
          relatedIdentifierType: 'URL',
        })),
        { relationType: 'IsCitedBy', relatedIdentifier: CITING, relatedIdentifierType: 'DOI' },
      ],
    });
  const FULL_COUNTS = { IsDerivedFrom: 4910, HasMetadata: 2, IsCitedBy: 1 };
  const call = (input: Record<string, unknown>) =>
    runToolContract(getWorkTool, { doi: GBIF, ...input } as z.input<typeof getWorkTool.input>);

  /** The list-page continuation content[] prints, parsed back into tool input. */
  const continuation = (text: string) => {
    const match =
      /continue datacite_get_work with doi: "([^"]+)", list: "(\w+)", relation_types: (\[[^\]]*\]), offset: (\d+)/.exec(
        text,
      );
    if (!match) return;
    const [, doi, list, types, offset] = match;
    return { doi, list, relation_types: JSON.parse(types ?? '[]'), offset: Number(offset) };
  };

  it('pages one relation type in a single call and keeps the full counts', async () => {
    const { http } = initServices([{ match: dataCite('/dois'), respond: gbifDownload() }]);
    const result = await call({ relation_types: ['iscitedby'] });
    expect(result.isError).toBeFalsy();
    const out = output(result);
    expect(out.relatedIdentifiers).toEqual([
      { relationType: 'IsCitedBy', relatedIdentifier: CITING, relatedIdentifierType: 'DOI' },
    ]);
    expect(out.listPage).toEqual({
      list: 'relatedIdentifiers',
      relationTypes: ['IsCitedBy'],
      offset: 0,
      total: 1,
    });
    expect(out.relatedIdentifierCounts).toEqual(FULL_COUNTS);
    expect(out).not.toHaveProperty('truncatedLists');
    const text = contentText(result);
    expect(text).toContain(
      '**List page:** relatedIdentifiers · relation_types ["IsCitedBy"] · offset 0 · total 1 · end of list',
    );
    expect(text).toContain(`**IsCitedBy** — 1 of 1\n- ${CITING} (DOI)`);
    expect(text).toContain('**IsDerivedFrom** — 0 of 4,910');
    expect(text).not.toContain('Truncated lists');
    expect(http.calls).toHaveLength(1);
  });

  it('walks a large relation type past 100 through every emitted continuation, without gaps or repeats', async () => {
    initServices([{ match: dataCite('/dois'), respond: gbifDownload() }]);
    const seen: string[] = [];
    let input: Record<string, unknown> | undefined = { relation_types: ['IsDerivedFrom'] };
    let pages = 0;
    while (input) {
      const result = await call(input);
      const out = output(result);
      const page = out.relatedIdentifiers ?? [];
      expect(page.every((r) => r.relationType === 'IsDerivedFrom')).toBe(true);
      seen.push(...page.map((r) => r.relatedIdentifier));
      const { listPage } = out;
      expect(listPage).toMatchObject({ list: 'relatedIdentifiers', total: 4910 });
      const next = continuation(contentText(result));
      if (listPage?.nextOffset === undefined) {
        expect(listPage?.offset).toBe(4900);
        expect(page).toHaveLength(10);
        expect(next).toBeUndefined();
        expect(contentText(result)).toContain('· offset 4900 · total 4910 · end of list');
      } else {
        expect(next).toEqual({
          doi: GBIF,
          list: 'relatedIdentifiers',
          relation_types: ['IsDerivedFrom'],
          offset: listPage.nextOffset,
        });
      }
      input = next;
      pages++;
    }
    expect(pages).toBe(50);
    expect(seen).toEqual(Array.from({ length: 4910 }, (_, i) => derived(i)));
  });

  it('names one exact call per relation type past the default cap, on both surfaces', async () => {
    initServices([{ match: dataCite('/dois'), respond: gbifDownload() }]);
    const result = await runToolContract(getWorkTool, { doi: GBIF });
    const out = output(result);
    expect(out.truncatedLists).toEqual([
      {
        field: 'relatedIdentifiers',
        shown: 100,
        total: 4913,
        nextOffset: 100,
        byRelationType: [
          { relationType: 'IsDerivedFrom', shown: 100, total: 4910, nextOffset: 100 },
          { relationType: 'HasMetadata', shown: 0, total: 2, nextOffset: 0 },
          { relationType: 'IsCitedBy', shown: 0, total: 1, nextOffset: 0 },
        ],
      },
    ]);
    expect(out.relatedIdentifierCounts).toEqual(FULL_COUNTS);
    const text = contentText(result);
    expect(text).toContain(
      '**Truncated lists:** relatedIdentifiers: 100 of 4,913; continue datacite_get_work with the same doi, list: "relatedIdentifiers", offset: 100; or one relation type at a time with the same doi: IsDerivedFrom (100 of 4,910 shown) list: "relatedIdentifiers", relation_types: ["IsDerivedFrom"], offset: 100; HasMetadata (0 of 2 shown) list: "relatedIdentifiers", relation_types: ["HasMetadata"]; IsCitedBy (0 of 1 shown) list: "relatedIdentifiers", relation_types: ["IsCitedBy"]',
    );
    // Each printed per-type call, executed as written, starts at that type's first unshown entry.
    const recipes = [
      ...text.matchAll(
        /(\w+) \([\d,]+ of [\d,]+ shown\) list: "(\w+)", relation_types: (\[[^\]]*\])(?:, offset: (\d+))?/g,
      ),
    ];
    expect(recipes.map(([, type]) => type)).toEqual(['IsDerivedFrom', 'HasMetadata', 'IsCitedBy']);
    const firsts: Record<string, string | undefined> = {};
    for (const [, type, list, types, offset] of recipes) {
      const page = output(
        await call({
          list,
          relation_types: JSON.parse(types ?? '[]'),
          ...(offset !== undefined && { offset: Number(offset) }),
        }),
      );
      firsts[type ?? ''] = page.relatedIdentifiers?.[0]?.relatedIdentifier;
    }
    expect(firsts).toEqual({
      IsDerivedFrom: derived(100),
      HasMetadata: 'https://api.gbif.org/v1/occurrence/download/dwca',
      IsCitedBy: CITING,
    });
  });

  it('matches the deposited type exactly and names no per-type call outside the vocabulary', async () => {
    const entry = (relationType: string, i: number) => ({
      relationType,
      relatedIdentifier: `10.5555/${relationType}-${i}`,
    });
    initServices([
      {
        match: dataCite('/dois'),
        respond: recordPage('10.5555/mixed', {
          relatedIdentifiers: [
            ...Array.from({ length: 101 }, (_, i) => entry('Cites', i)),
            entry('isCitedBy', 0),
            entry('IsCitedBy', 0),
            entry('constructor', 0),
          ],
        }),
      },
    ]);
    const filtered = output(
      await runToolContract(getWorkTool, { doi: '10.5555/mixed', relation_types: ['IsCitedBy'] }),
    );
    expect(filtered.relatedIdentifiers?.map((r) => r.relatedIdentifier)).toEqual([
      '10.5555/IsCitedBy-0',
    ]);
    expect(filtered.listPage).toMatchObject({ total: 1 });

    const result = await runToolContract(getWorkTool, { doi: '10.5555/mixed' });
    expect(output(result).truncatedLists).toEqual([
      {
        field: 'relatedIdentifiers',
        shown: 100,
        total: 104,
        nextOffset: 100,
        byRelationType: [
          { relationType: 'Cites', shown: 100, total: 101, nextOffset: 100 },
          { relationType: 'IsCitedBy', shown: 0, total: 1, nextOffset: 0 },
        ],
      },
    ]);
    const text = contentText(result);
    expect(text).toContain('list: "relatedIdentifiers", offset: 100;');
    expect(text).not.toContain('relation_types: ["isCitedBy"]');
    expect(text).not.toContain('relation_types: ["constructor"]');
  });

  it('keeps the plain continuation alone when every type past the cap is outside the vocabulary', async () => {
    initServices([
      {
        match: dataCite('/dois'),
        respond: recordPage('10.5555/odd', {
          relatedIdentifiers: [
            ...Array.from({ length: 100 }, (_, i) => ({
              relationType: 'Cites',
              relatedIdentifier: `10.5555/c${i}`,
            })),
            { relationType: 'isCitedBy', relatedIdentifier: '10.5555/lower' },
          ],
        }),
      },
    ]);
    const result = await runToolContract(getWorkTool, { doi: '10.5555/odd' });
    expect(output(result).truncatedLists).toEqual([
      { field: 'relatedIdentifiers', shown: 100, total: 101, nextOffset: 100 },
    ]);
    const text = contentText(result);
    expect(text).toContain(
      '**Truncated lists:** relatedIdentifiers: 100 of 101; continue datacite_get_work with the same doi, list: "relatedIdentifiers", offset: 100',
    );
    expect(text).not.toContain('relation_types');
  });

  it('answers an unasserted type and an offset past the end with an empty page, and collapses repeats', async () => {
    initServices([{ match: dataCite('/dois'), respond: gbifDownload() }]);
    const unasserted = await call({ relation_types: ['HasPart'] });
    expect(output(unasserted)).toMatchObject({
      relatedIdentifiers: [],
      listPage: { list: 'relatedIdentifiers', relationTypes: ['HasPart'], offset: 0, total: 0 },
      relatedIdentifierCounts: FULL_COUNTS,
    });
    expect(output(unasserted).listPage).not.toHaveProperty('nextOffset');
    expect(contentText(unasserted)).toContain(
      'relatedIdentifiers · relation_types ["HasPart"] · offset 0 · total 0 · end of list',
    );

    const past = output(await call({ relation_types: ['IsCitedBy'], offset: 5 }));
    expect(past.relatedIdentifiers).toEqual([]);
    expect(past.listPage).toEqual({
      list: 'relatedIdentifiers',
      relationTypes: ['IsCitedBy'],
      offset: 5,
      total: 1,
    });

    const repeated = output(
      await call({ relation_types: ['IsCitedBy', 'is-cited-by', ' ISCITEDBY '] }),
    );
    expect(repeated.listPage?.relationTypes).toEqual(['IsCitedBy']);
    expect(repeated.relatedIdentifiers).toHaveLength(1);

    // A page that fills the cap exactly at the end of the filtered list ends it.
    const exact = await call({ relation_types: ['IsDerivedFrom'], offset: 4810 });
    expect(output(exact).relatedIdentifiers).toHaveLength(100);
    expect(output(exact).listPage).toEqual({
      list: 'relatedIdentifiers',
      relationTypes: ['IsDerivedFrom'],
      offset: 4810,
      total: 4910,
    });
    expect(contentText(exact)).toContain('· offset 4810 · total 4910 · end of list');

    // A value outside the vocabulary fails input validation, naming the field.
    const unknown = await call({ relation_types: ['IsRelatedTo'] });
    expect(toolError(unknown).code).toBe(JsonRpcErrorCode.InvalidParams);
    expect(contentText(unknown)).toContain('relation_types');
  });

  it('keeps deposit order across several types and carries them all in the continuation', async () => {
    initServices([{ match: dataCite('/dois'), respond: gbifDownload() }]);
    const several = await call({
      relation_types: ['IsCitedBy', 'HasMetadata', 'IsDerivedFrom'],
      offset: 4850,
    });
    const out = output(several);
    expect(out.relatedIdentifiers?.map((r) => r.relationType)).toEqual([
      ...Array.from({ length: 60 }, () => 'IsDerivedFrom'),
      'HasMetadata',
      'HasMetadata',
      'IsCitedBy',
    ]);
    expect(out.listPage).toEqual({
      list: 'relatedIdentifiers',
      relationTypes: ['IsCitedBy', 'HasMetadata', 'IsDerivedFrom'],
      offset: 4850,
      total: 4913,
    });
    const first = await call({ relation_types: ['IsCitedBy', 'HasMetadata', 'IsDerivedFrom'] });
    expect(continuation(contentText(first))).toEqual({
      doi: GBIF,
      list: 'relatedIdentifiers',
      relation_types: ['IsCitedBy', 'HasMetadata', 'IsDerivedFrom'],
      offset: 100,
    });
  });

  it('selects relatedIdentifiers without list, rejects another list, and keeps offset_without_list', async () => {
    const { http } = initServices([{ match: dataCite('/dois'), respond: gbifDownload() }]);
    for (const list of [undefined, '', ' ', 'relatedIdentifiers']) {
      const result = await call({ relation_types: ['IsCitedBy'], offset: 0, list });
      expect(output(result).listPage).toEqual({
        list: 'relatedIdentifiers',
        relationTypes: ['IsCitedBy'],
        offset: 0,
        total: 1,
      });
    }
    const requests = http.calls.length;
    const conflict = await call({ relation_types: ['IsCitedBy'], list: 'creators' });
    expect(toolError(conflict)).toMatchObject({
      code: JsonRpcErrorCode.ValidationError,
      data: {
        reason: 'relation_types_other_list',
        recovery: { hint: expect.stringContaining('relatedIdentifiers') },
      },
    });
    const text = contentText(conflict);
    expect(text).toContain('(reason relation_types_other_list');
    expect(text).toContain('relatedIdentifiers');
    expect(http.calls).toHaveLength(requests);

    for (const input of [{ offset: 3 }, { offset: 3, relation_types: [] }]) {
      expect(toolError(await call(input)).data?.reason).toBe('offset_without_list');
    }
    expect(
      output(await call({ relation_types: ['', ' '], list: 'creators' })).listPage,
    ).toMatchObject({ list: 'creators' });
  });
});

describe('found arm', () => {
  it('pages polygon-only entries before caps and retains mixed geometry and interior points', async () => {
    initServices([
      {
        match: dataCite('/dois'),
        respond: recordPage('10.5555/polygons', {
          geoLocations: [
            {},
            ...Array.from({ length: 103 }, (_, i) => ({
              ...(i % 2 === 1 && {
                geoLocationPlace: `Place ${i}`,
                geoLocationPoint: { pointLatitude: 1, pointLongitude: 2 },
                geoLocationBox: {
                  westBoundLongitude: 0,
                  eastBoundLongitude: 3,
                  southBoundLatitude: 0,
                  northBoundLatitude: 3,
                },
              }),
              geoLocationPolygon: [
                { polygonPoint: { pointLatitude: `${i}`, pointLongitude: '2' } },
                { polygonPoint: { pointLatitude: 3, pointLongitude: 4 } },
                { inPolygonPoint: { pointLatitude: '1.5', pointLongitude: '2.5' } },
              ],
            })),
          ],
        }),
      },
    ]);
    const baseline = await run('10.5555/polygons');
    expect(output(baseline).truncatedLists).toEqual([
      { field: 'geoLocations', shown: 50, total: 103, nextOffset: 50 },
    ]);
    expect(output(baseline).geoLocations?.[1]).toEqual({
      place: 'Place 1',
      point: { latitude: 1, longitude: 2 },
      box: { west: 0, east: 3, south: 0, north: 3 },
      polygon: {
        points: [
          { latitude: 1, longitude: 2 },
          { latitude: 3, longitude: 4 },
        ],
        inPolygonPoint: { latitude: 1.5, longitude: 2.5 },
      },
    });
    for (const [offset, shown, nextOffset] of [
      [0, 50, 50],
      [50, 50, 100],
      [100, 3, undefined],
      [103, 0, undefined],
    ] as const) {
      const result = await runToolContract(getWorkTool, {
        doi: '10.5555/polygons',
        list: 'geoLocations',
        offset,
      });
      expect(output(result).listPage).toEqual({
        list: 'geoLocations',
        offset,
        total: 103,
        ...(nextOffset !== undefined && { nextOffset }),
      });
      expect(output(result).geoLocations).toHaveLength(shown);
      if (shown) {
        expect(output(result).geoLocations?.[0]).toEqual({
          polygon: {
            points: [
              { latitude: offset, longitude: 2 },
              { latitude: 3, longitude: 4 },
            ],
            inPolygonPoint: { latitude: 1.5, longitude: 2.5 },
          },
        });
        expect(contentText(result)).toContain(
          `polygon ${offset}, 2 → 3, 4; interior point 1.5, 2.5`,
        );
      }
    }
  });
  it('omits malformed whole polygons with disclosure and preserves valid sibling geometry', async () => {
    initServices([
      {
        match: dataCite('/dois'),
        respond: recordPage('10.5555/malformed', {
          geoLocations: [
            {
              geoLocationPoint: { pointLatitude: 1, pointLongitude: 2 },
              geoLocationPolygon: [
                { polygonPoint: { pointLatitude: 1, pointLongitude: 2 } },
                { polygonPoint: { pointLatitude: 'bad', pointLongitude: 3 } },
              ],
            },
            {
              geoLocationPolygon: [
                { polygonPoint: { pointLatitude: 1, pointLongitude: 2 } },
                { inPolygonPoint: { pointLatitude: 1 } },
              ],
            },
            { geoLocationPolygon: [] },
          ],
        }),
      },
    ]);
    const result = await runToolContract(getWorkTool, {
      doi: '10.5555/malformed',
      list: 'geoLocations',
    });
    expect(output(result)).toMatchObject({
      geoLocations: [{ point: { latitude: 1, longitude: 2 } }],
      listPage: { list: 'geoLocations', offset: 0, total: 1 },
      notice:
        '3 malformed geographic polygon(s) omitted because they contain incomplete or invalid coordinates; other valid geographic fields are retained.',
    });
    expect(contentText(result)).toContain('3 malformed geographic polygon(s) omitted');
    expect(contentText(result)).toContain('point 1, 2');
  });
  it('preserves captured polygon order and closure through output parsing and selected-list paging', async () => {
    initServices([
      { match: dataCite('/dois'), respond: fixtureResponse('datacite/works/polygon-1223849.json') },
    ]);
    const result = await runToolContract(getWorkTool, {
      doi: '10.15121/1223849',
      list: 'geoLocations',
    });
    expect(output(result)).toMatchObject({
      geoLocations: [
        {
          polygon: {
            points: [
              { latitude: 37, longitude: -103 },
              { latitude: 31.4, longitude: -103 },
              { latitude: 31.4, longitude: -109.1 },
              { latitude: 37, longitude: -109.1 },
              { latitude: 37, longitude: -103 },
            ],
          },
        },
      ],
      listPage: { list: 'geoLocations', offset: 0, total: 1 },
    });
    expect(contentText(result)).toContain(
      'polygon 37, -103 → 31.4, -103 → 31.4, -109.1 → 37, -109.1 → 37, -103',
    );
    const past = await runToolContract(getWorkTool, {
      doi: '10.15121/1223849',
      list: 'geoLocations',
      offset: 1,
    });
    expect(output(past)).toMatchObject({
      geoLocations: [],
      listPage: { list: 'geoLocations', offset: 1, total: 1 },
    });
    expect(contentText(past)).toContain('offset 1 · total 1 · end of list');
  });
  it('characterizes point and box geometry on both surfaces', async () => {
    initServices([
      {
        match: dataCite('/dois'),
        respond: recordPage('10.5555/geometry', {
          geoLocations: [
            { geoLocationPoint: { pointLatitude: '46.5', pointLongitude: 8 } },
            {
              geoLocationPlace: 'Alps',
              geoLocationBox: {
                westBoundLongitude: -10,
                eastBoundLongitude: '10',
                southBoundLatitude: 40,
                northBoundLatitude: 50,
              },
            },
          ],
        }),
      },
    ]);
    const result = await run('10.5555/geometry');
    expect(output(result).geoLocations).toEqual([
      { point: { latitude: 46.5, longitude: 8 } },
      { place: 'Alps', box: { west: -10, east: 10, south: 40, north: 50 } },
    ]);
    expect(contentText(result)).toContain('point 46.5, 8');
    expect(contentText(result)).toContain('Alps · box W -10 E 10 S 40 N 50');
  });
  it('characterizes unchanged unselected record fields across calls', async () => {
    initServices([DRYAD_234]);
    const first = output(await run('10.5061/dryad.234'));
    expect(output(await run('10.5061/dryad.234'))).toEqual(first);
  });
  it('normalizes titles once and only renders descriptions as plain text', async () => {
    const description = '<p>T < 5 and p > 0</p><div>&amp;lt;i&amp;gt;</div>';
    initServices([
      {
        match: dataCite('/dois'),
        respond: recordPage('10.5555/html', {
          titles: [{ title: '<em>A</em> &amp;lt;i&amp;gt; &lt;b&gt;' }],
          relatedItems: [{ relationType: 'IsPartOf', titles: [{ title: '<b>B</b> &amp;lt;' }] }],
          descriptions: [{ description }],
        }),
      },
    ]);
    const result = await run('10.5555/html');
    expect(output(result)).toMatchObject({
      titles: [{ title: 'A &lt;i&gt; <b>' }],
      relatedItems: [{ title: 'B &lt;' }],
      descriptions: [{ description }],
    });
    expect(markdownText(contentText(result))).toContain('A &lt;i&gt; <b>');
    expect(markdownText(contentText(result))).toContain('T < 5 and p > 0\n&lt;i&gt;');
  });
  it('pages valid mapped creators while preserving other lists and counts', async () => {
    initServices([
      {
        match: dataCite('/dois'),
        respond: recordPage('10.5555/pages', {
          creators: [
            { name: '' },
            ...Array.from({ length: 205 }, (_, i) => ({ name: `Creator ${i}` })),
          ],
          subjects: [{ subject: 'Unchanged' }],
        }),
      },
    ]);
    const result = await runToolContract(getWorkTool, {
      doi: '10.5555/pages',
      list: 'creators',
      offset: 100,
    });
    expect(output(result)).toMatchObject({
      listPage: { list: 'creators', offset: 100, total: 205, nextOffset: 200 },
      subjects: [{ subject: 'Unchanged' }],
    });
    expect(output(result).creators?.[0]?.name).toBe('Creator 100');
    expect(output(result).creators).toHaveLength(100);
    expect(contentText(result)).toContain('creators · offset 100 · total 205 · next offset 200');
  });
  it('returns the recorded dryad.234 record with nested creators and normalized ROR IDs', async () => {
    const { http } = initServices([DRYAD_234]);
    const result = await run('10.5061/dryad.234');
    expect(result.isError).toBeFalsy();
    const out = output(result);
    expect(out).toMatchObject({
      found: true,
      doi: '10.5061/dryad.234',
      doiUrl: 'https://doi.org/10.5061/dryad.234',
      landingUrl: 'https://datadryad.org/dataset/doi:10.5061/dryad.234',
      titles: [{ title: 'Data from: Towards a worldwide wood economics spectrum' }],
      publisher: { name: 'Dryad', rorId: '00x6h5n95' },
      publicationYear: 2009,
      resourceTypeGeneral: 'Dataset',
      metadataLicense: 'CC0-1.0',
      rights: [
        {
          rights: 'Creative Commons Zero v1.0 Universal',
          rightsUri: 'https://creativecommons.org/publicdomain/zero/1.0/legalcode',
          rightsIdentifier: 'cc0-1.0',
        },
      ],
      relatedIdentifierCounts: { IsCitedBy: 1 },
      repository: { repositoryId: 'dryad.dryad', name: 'DRYAD', providerId: 'dryad' },
      counts: { citationCount: 264, viewCount: 56788, downloadCount: 21834 },
    });
    expect(out.creators).toHaveLength(10);
    expect(out.creators?.[0]).toEqual({
      name: 'Zanne, Amy E.',
      nameType: 'Personal',
      givenName: 'Amy E.',
      familyName: 'Zanne',
      otherIdentifiers: [],
      affiliations: [{ name: 'University of Missouri–St. Louis', rorId: '037cnag11' }],
    });
    for (const key of ['missReason', 'registrationAgency', 'guidance', 'truncatedLists']) {
      expect(out).not.toHaveProperty(key);
    }

    const text = contentText(result);
    expect(text).toContain('# Data from: Towards a worldwide wood economics spectrum\n');
    expect(text).toContain('**DOI:** 10.5061/dryad.234 · **Found:** true');
    expect(text).toContain(
      '**Type:** Dataset (dataset) · **Year:** 2009 · **Version:** 5 · **Language:** en',
    );
    expect(text).toContain('**Publisher:** Dryad (ROR 00x6h5n95)');
    expect(text).toContain('**Repository:** DRYAD (dryad.dryad) · **Provider:** dryad');
    expect(text).toContain(
      '**Counts:** 264 citations · 1 references · 0 versions · version of 0 · 1 parts · part of 0 · 56,788 views · 21,834 downloads',
    );
    expect(text).toContain(
      '## Creators\n- Zanne, Amy E. — Personal; given Amy E.; family Zanne; University of Missouri–St. Louis (ROR 037cnag11)',
    );
    expect(text).toContain(
      '## Rights\n- Work rights: Creative Commons Zero v1.0 Universal (cc0-1.0) https://creativecommons.org/publicdomain/zero/1.0/legalcode\n- Metadata: CC0-1.0',
    );
    expect(text).toContain(
      '## Related identifiers\n**IsCitedBy** — 1 of 1\n- 10.1111/j.1461-0248.2009.01285.x (DOI)',
    );
    expect(text).not.toContain('Truncated lists');
    expect(http.calls).toHaveLength(1);
  });

  it('asks for the one exact DOI with its client, newest first, and no field restriction', async () => {
    const { http } = initServices([DRYAD_234]);
    await run('10.5061/dryad.234');
    const url = requestUrl(http);
    expect(`${url.origin}${url.pathname}`).toBe(`${DATACITE}/dois`);
    expect(Object.fromEntries(url.searchParams)).toEqual({
      query: 'doi:"10.5061/dryad.234"',
      sort: '-created',
      include: 'client',
      affiliation: 'true',
      publisher: 'true',
      'page[size]': '1',
    });
  });

  it('escapes quotes and backslashes of the DOI inside the query phrase', async () => {
    const doi = '10.5555/a"b\\c';
    const { http } = initServices([
      { match: dataCite('/dois'), respond: json(emptyDoiList()) },
      { match: doiRa(doi), respond: fixtureResponse('doi-ra/does-not-exist.json') },
    ]);
    const result = await run(doi);
    expect(requestUrl(http).searchParams.get('query')).toBe('doi:"10.5555/a\\"b\\\\c"');
    expect(output(result)).toMatchObject({ found: false, doi, missReason: 'does_not_exist' });
  });

  it('caps long lists and reports each full count in truncatedLists on both surfaces', async () => {
    const many = <T>(n: number, make: (i: number) => T): T[] =>
      Array.from({ length: n }, (_, i) => make(i));
    initServices([
      {
        match: dataCite('/dois'),
        respond: recordPage('10.5555/big', {
          titles: [{ title: 'Big record' }],
          creators: many(120, (i) => ({ name: `Creator ${i}` })),
          contributors: many(100, (i) => ({ name: `Contributor ${i}` })),
          relatedIdentifiers: many(130, (i) => ({
            relationType: i % 2 ? 'Cites' : 'IsPartOf',
            relatedIdentifier: `10.5555/r${i}`,
          })),
          relatedItems: many(30, (i) => ({
            relationType: 'IsPublishedIn',
            titles: [{ title: `Item ${i}` }],
          })),
          geoLocations: many(60, (i) => ({ geoLocationPlace: `Place ${i}` })),
        }),
      },
    ]);
    const result = await run('10.5555/big');
    const out = output(result);
    expect(out.truncatedLists).toEqual([
      { field: 'creators', shown: 100, total: 120, nextOffset: 100 },
      { field: 'geoLocations', shown: 50, total: 60, nextOffset: 50 },
      {
        field: 'relatedIdentifiers',
        shown: 100,
        total: 130,
        nextOffset: 100,
        byRelationType: [
          { relationType: 'IsPartOf', shown: 50, total: 65, nextOffset: 50 },
          { relationType: 'Cites', shown: 50, total: 65, nextOffset: 50 },
        ],
      },
      { field: 'relatedItems', shown: 25, total: 30, nextOffset: 25 },
    ]);
    expect(out.creators).toHaveLength(100);
    expect(out.contributors).toHaveLength(100);
    expect(out.relatedIdentifiers).toHaveLength(100);
    expect(out.relatedIdentifierCounts).toEqual({ IsPartOf: 65, Cites: 65 });
    expect(out.relatedItems).toHaveLength(25);
    expect(out.geoLocations).toHaveLength(50);
    const text = contentText(result);
    for (const list of out.truncatedLists ?? []) {
      expect(text).toContain(
        `${list.field}: ${list.shown} of ${list.total}; continue datacite_get_work with the same doi, list: "${list.field}", offset: ${list.nextOffset}`,
      );
    }
    expect(text).toContain(
      'or one relation type at a time with the same doi: IsPartOf (50 of 65 shown) list: "relatedIdentifiers", relation_types: ["IsPartOf"], offset: 50; Cites (50 of 65 shown) list: "relatedIdentifiers", relation_types: ["Cites"], offset: 50; relatedItems: 25 of 30;',
    );
    expect(text).toContain('**IsPartOf** — 50 of 65');
    expect(text).toContain('**Cites** — 50 of 65');
  });

  it('drops entries missing their identifying field and counts only the kept relations', async () => {
    initServices([
      {
        match: dataCite('/dois'),
        respond: recordPage('10.5555/partial', {
          relatedIdentifiers: [
            {
              relationType: 'Cites',
              relatedIdentifier: '10.5555/kept',
              relatedIdentifierType: 'DOI',
            },
            { relationType: 'Cites', relatedIdentifier: '  ' },
            { relatedIdentifier: '10.5555/no-type' },
            { relationType: 'IsCitedBy' },
          ],
          fundingReferences: [{ awardNumber: 'A-1' }, { funderName: 'NSF', awardNumber: 'A-2' }],
          dates: [{ date: '2020' }, { date: '2021', dateType: 'Issued' }],
        }),
      },
    ]);
    const result = await run('10.5555/partial');
    const out = output(result);
    expect(out.relatedIdentifiers).toEqual([
      { relationType: 'Cites', relatedIdentifier: '10.5555/kept', relatedIdentifierType: 'DOI' },
    ]);
    expect(out.relatedIdentifierCounts).toEqual({ Cites: 1 });
    expect(out.fundingReferences).toEqual([{ funderName: 'NSF', awardNumber: 'A-2' }]);
    expect(out.dates).toEqual([{ date: '2021', dateType: 'Issued' }]);
    const text = contentText(result);
    expect(text).toContain('**Cites** — 1 of 1\n- 10.5555/kept (DOI)');
    expect(text).not.toContain('IsCitedBy');
    expect(text).not.toContain('no-type');
    expect(text).toContain('## Funding\n- NSF — award A-2');
    expect(text).not.toContain('A-1');
    expect(text).toContain('## Dates\n- Issued: 2021');
  });

  it('counts and renders relation types named like Object.prototype members on both surfaces', async () => {
    const types = ['constructor', 'toString', 'valueOf', '__proto__', 'IsCitedBy'];
    initServices([
      {
        match: dataCite('/dois'),
        respond: recordPage('10.5555/proto', {
          relatedIdentifiers: types.map((relationType, i) => ({
            relationType,
            relatedIdentifier: `10.5555/r${i}`,
            relatedIdentifierType: 'DOI',
          })),
        }),
      },
    ]);
    const result = await run('10.5555/proto');
    expect(result.isError).toBeFalsy();
    const out = output(result);
    expect(out.relatedIdentifiers?.map((r) => r.relationType)).toEqual(types);
    expect(Object.entries(out.relatedIdentifierCounts ?? {})).toEqual(
      expect.arrayContaining([
        ['constructor', 1],
        ['toString', 1],
        ['valueOf', 1],
        ['IsCitedBy', 1],
      ]),
    );
    const text = contentText(result);
    types.forEach((type, i) => {
      expect(markdownText(text)).toContain(`${type} — 1 of 1\n10.5555/r${i} (DOI)`);
    });
  });

  it('renders a sparse record with explicit markers, zero counts, and no empty sections', async () => {
    initServices([{ match: dataCite('/dois'), respond: recordPage('10.5555/sparse', {}) }]);
    const result = await run('10.5555/sparse');
    expect(result.isError).toBeFalsy();
    expect(output(result)).toEqual({
      found: true,
      doi: '10.5555/sparse',
      doiUrl: 'https://doi.org/10.5555/sparse',
      titles: [],
      creators: [],
      contributors: [],
      dates: [],
      subjects: [],
      descriptions: [],
      fundingReferences: [],
      geoLocations: [],
      rights: [],
      metadataLicense: 'CC0-1.0',
      sizes: [],
      formats: [],
      formatCounts: {},
      alternateIdentifiers: [],
      relatedIdentifiers: [],
      relatedIdentifierCounts: {},
      relatedItems: [],
      counts: {
        citationCount: 0,
        referenceCount: 0,
        versionCount: 0,
        versionOfCount: 0,
        partCount: 0,
        partOfCount: 0,
        viewCount: 0,
        downloadCount: 0,
      },
    });
    const text = contentText(result);
    expect(text).toContain('# 10.5555/sparse\n');
    expect(text).toContain(
      '**Type:** Not available · **Year:** Not available · **Version:** Not available · **Language:** Not available',
    );
    expect(text).toContain('**Counts:** 0 citations · 0 references');
    expect(text).toContain('## Rights\n- Work rights: none declared\n- Metadata: CC0-1.0');
    for (const absent of [
      '**Publisher:**',
      '**Repository:**',
      '**Landing page:**',
      '**Record:**',
      '## Titles',
      '## Creators',
      '## Related identifiers',
      '## Related items',
      '## Sizes and formats',
    ]) {
      expect(text).not.toContain(absent);
    }
  });

  it('characterizes <=100 contentUrls, small sizes, and unique formats across full and sections calls (10.57761/n5v8-0v21 shape)', async () => {
    const doi = '10.57761/n5v8-0v21';
    const contentUrl = [
      'https://stanfordphs.redivis.com/datasets/96hs-egqe74693/tables/n4a9-6pnyb6m8x?v=3.1',
      'https://stanfordphs.redivis.com/datasets/96hs-egqe74693/tables/rscp-96kmeddcq?v=3.1',
      'https://stanfordphs.redivis.com/datasets/96hs-egqe74693/tables/gnen-64xyjk2m5?v=3.1',
      'https://stanfordphs.redivis.com/datasets/96hs-egqe74693/tables/xxp7-es896a0kj?v=3.1',
      'https://stanfordphs.redivis.com/datasets/96hs-egqe74693/tables/9ww5-bgye76gjy?v=3.1',
      'https://stanfordphs.redivis.com/datasets/96hs-egqe74693/tables/3fz0-b283m8529?v=3.1',
      'https://stanfordphs.redivis.com/datasets/96hs-egqe74693/tables/ghvk-c3drx4tjy?v=3.1',
      'https://stanfordphs.redivis.com/datasets/96hs-egqe74693/tables/hrm0-5x09gqy2y?v=3.1',
      'https://stanfordphs.redivis.com/datasets/96hs-egqe74693/tables/syat-2wssam0hq?v=3.1',
    ];
    const sizes = [
      '10780461864274 bytes',
      '9 tables',
      '240 variables',
      '32183633541 records',
      '0 files',
    ];
    const formats = [
      'text/csv',
      'application/jsonl',
      'application/x-avro',
      'application/x-parquet',
      'application/x-sas-data',
      'application/x-stata-dta',
      'application/x-spss-sav',
      'application/vnd.apache.arrow.stream',
    ];
    const landingUrl = 'https://stanfordphs.redivis.com/datasets/96hs-egqe74693?v=3.1';
    const { http } = initServices([
      {
        match: dataCite('/dois'),
        respond: recordPage(doi, {
          titles: [{ title: 'MarketScan Commercial Database (2025 Version)' }],
          url: landingUrl,
          contentUrl,
          creators: [{ name: 'Stanford Center for Population Health Sciences' }],
          sizes,
          formats,
        }),
      },
    ]);
    const full = await run(doi);
    const fullOut = output(full);
    expect(fullOut).toMatchObject({
      found: true,
      doi,
      doiUrl: `https://doi.org/${doi}`,
      landingUrl,
      contentUrls: contentUrl,
      sizes,
      formats,
    });
    expect(fullOut).not.toHaveProperty('truncatedLists');
    const fullText = contentText(full);
    expect(fullText).toContain(`**Resolver:** [https://doi.org/${doi}](<https://doi.org/${doi}>)`);
    expect(fullText).toContain(`**Landing page:** [${landingUrl}](<${landingUrl}>)`);
    expect(fullText).toContain(
      `**Content URLs:** ${contentUrl.map((u) => `[${u}](<${u}>)`).join(', ')}`,
    );
    expect(fullText).toContain(`**Sizes:** ${sizes.join(', ')}`);
    for (const format of formats) expect(fullText).toContain(format);

    const creatorsOnly = await runToolContract(getWorkTool, { doi, sections: ['creators'] });
    const secOut = output(creatorsOnly);
    expect(secOut).toMatchObject({
      found: true,
      doi,
      doiUrl: `https://doi.org/${doi}`,
      landingUrl,
      contentUrls: contentUrl,
      sections: ['creators'],
    });
    expect(secOut).not.toHaveProperty('sizes');
    expect(secOut).not.toHaveProperty('formats');
    expect(secOut).not.toHaveProperty('truncatedLists');
    expect(contentText(creatorsOnly)).toContain('**Content URLs:**');
    expect(http.calls).toHaveLength(1);
  });

  it('flattens depositor text in every inline slot, blockquotes descriptions, and keeps structuredContent verbatim', async () => {
    const evil = (label: string) => `${label}\n# INJECTED ${label}\r\n- INJECTED ${label}`;
    initServices([
      {
        match: dataCite('/dois'),
        respond: recordPage('10.5555/hostile', {
          titles: [{ title: evil('title') }, { title: evil('alt'), titleType: 'Other' }],
          creators: [{ name: evil('creator'), affiliation: [{ name: evil('affiliation') }] }],
          contributors: [{ name: evil('contributor'), contributorType: 'DataCurator' }],
          publisher: { name: evil('publisher') },
          types: { resourceTypeGeneral: 'Dataset', resourceType: evil('type') },
          version: evil('version'),
          language: evil('language'),
          url: evil('https://landing'),
          dates: [{ date: evil('date'), dateType: 'Issued' }],
          subjects: [{ subject: evil('subject') }],
          descriptions: [{ description: evil('description'), descriptionType: 'Abstract' }],
          fundingReferences: [{ funderName: evil('funder'), awardTitle: evil('award') }],
          geoLocations: [{ geoLocationPlace: evil('place') }],
          rightsList: [{ rights: evil('rights') }],
          identifiers: [{ identifier: evil('alternate'), identifierType: 'Local' }],
          relatedIdentifiers: [{ relationType: 'Cites', relatedIdentifier: evil('related') }],
          relatedItems: [{ relationType: 'IsPublishedIn', titles: [{ title: evil('item') }] }],
          sizes: [evil('size')],
          formats: [evil('format')],
          registered: evil('registered'),
          created: evil('created'),
          updated: evil('updated'),
          schemaVersion: evil('schema'),
        }),
      },
    ]);
    const result = await run('10.5555/hostile');
    const out = output(result);
    expect(out.titles?.[0]?.title).toBe('title # INJECTED title - INJECTED title');
    expect(out.created).toBe(evil('created'));
    expect(out.descriptions?.[0]?.description).toBe(evil('description'));
    const text = contentText(result);
    expect(text).toContain('# title # INJECTED title - INJECTED title\n');
    expect(text).toContain(
      '**Record:** registered registered # INJECTED registered - INJECTED registered · created created',
    );
    expect(markdownText(text)).toContain(
      'description\n# INJECTED description\n- INJECTED description',
    );
    expect(text).not.toMatch(/^(#|-) INJECTED/m);
  });

  it.each(OTHER_LINE_BREAKS)(
    'keeps depositor text in its slot across %s, flattening the subject like the title and keeping the description verbatim',
    async (_name, sep) => {
      const evil = (label: string) => `${label}${sep}# INJECTED ${label}${sep}- INJECTED ${label}`;
      initServices([
        {
          match: dataCite('/dois'),
          respond: recordPage('10.5555/hostile', {
            titles: [{ title: evil('title') }],
            subjects: [{ subject: evil('subject') }],
            descriptions: [{ description: evil('description'), descriptionType: 'Abstract' }],
          }),
        },
      ]);
      const result = await run('10.5555/hostile');
      const out = output(result);
      expect(out.titles?.[0]?.title).toBe('title # INJECTED title - INJECTED title');
      expect(out.subjects?.[0]?.subject).toBe('subject # INJECTED subject - INJECTED subject');
      expect(out.descriptions?.[0]?.description).toBe(evil('description'));
      const text = contentText(result);
      expect(text).toContain('# title # INJECTED title - INJECTED title\n');
      expect(text).toContain('- subject # INJECTED subject - INJECTED subject\n');
      expect(markdownText(text)).toContain(
        'description\n# INJECTED description\n- INJECTED description',
      );
      expect(text).not.toContain(sep);
    },
  );
});

describe('relatedItems', () => {
  const RECORDED = fixtureJson<RawDoiList>('datacite/works/related-items.json');
  /** Answers each one-DOI record query from the recorded page, as `/dois` would. */
  const recordedRecord = (request: Request) => {
    const query = new URL(request.url).searchParams.get('query');
    const record = RECORDED.data.find((r) => query === `doi:"${r.id}"`);
    if (!record) return json(emptyDoiList());
    const client = RECORDED.included?.find((c) => c.id === record.relationships?.client?.data?.id);
    return json({ ...doiList([record]), included: client ? [client] : [] });
  };
  /** The rendered HTML of `content[]`, for asserting nesting under CommonMark. */
  const html = (result: ToolResultLike) => commonmark.render(contentText(result));

  it('returns each recorded item with its citation details, publisher, year, and people on both surfaces', async () => {
    initServices([{ match: dataCite('/dois'), respond: recordedRecord }]);

    const article = await run('10.15162/rde.v2i2.2688');
    const [journal] = output(article).relatedItems ?? [];
    expect(journal).toEqual({
      relationType: 'IsPublishedIn',
      relatedItemType: 'Journal',
      identifier: '3103-845X',
      identifierType: 'ISSN',
      title: 'Rassegna di Diritto dell’Economia',
      volume: '2',
      issue: '2',
      firstPage: '133',
      lastPage: '161',
    });
    expect(journal).not.toHaveProperty('creators');
    expect(journal).not.toHaveProperty('contributors');
    expect(contentText(article)).toContain(
      '## Related items\n- IsPublishedIn: Journal; ISSN 3103-845X; "Rassegna di Diritto dell’Economia"; volume 2; issue 2; pages 133–161',
    );

    const numbered = await run('10.3205/000367');
    expect(output(numbered).relatedItems).toEqual([
      expect.objectContaining({
        volume: '24',
        number: 'Doc14',
        numberType: 'Article',
        publicationYear: 2026,
      }),
    ]);
    expect(contentText(numbered)).toContain(
      '- IsPublishedIn: Journal; ISSN 1612-3174; "GMS German Medical Science"; volume 24; number Doc14 (Article); year 2026',
    );

    const chapter = await run('10.83394/978-3-913202-00-6_011');
    expect(output(chapter).relatedItems).toEqual([
      expect.objectContaining({
        publisher: 'Freiburg University Publishing',
        publicationYear: 2026,
        creators: [
          {
            name: 'Korte, Barbara',
            givenName: 'Barbara',
            familyName: 'Korte',
            otherIdentifiers: [],
            affiliations: [],
          },
          {
            name: 'Valverde, Beatriz',
            givenName: 'Beatriz',
            familyName: 'Valverde',
            otherIdentifiers: [],
            affiliations: [],
          },
        ],
      }),
    ]);
    // The people are a list nested inside the item's own list entry.
    expect(html(chapter)).toContain(
      '<li>IsPublishedIn: Book; DOI 10.83394/978-3-913202-00-6; &quot;Journalists in Fiction&quot;; publisher Freiburg University Publishing; year 2026\n<ul>\n<li>Creator: Korte, Barbara — given Barbara; family Korte</li>\n<li>Creator: Valverde, Beatriz — given Beatriz; family Valverde</li>\n</ul>\n</li>',
    );

    const letter = await run('10.11588/edition.klee.klee_korr_fk_340106');
    expect(output(letter).relatedItems?.[0]?.contributors).toEqual([
      expect.objectContaining({ name: 'Klee, Lily', contributorType: 'RelatedPerson' }),
      expect.objectContaining({ name: 'Klee, Paul', contributorType: 'RelatedPerson' }),
    ]);
    expect(contentText(letter)).toContain(
      [
        '- IsVariantFormOf: Text; "Familienkorrespondenz Klee: Brief von Felix Klee an Lily Klee und Paul Klee"; year 1934',
        '  - Creator: Klee, Felix — Personal; given Felix; family Klee',
        '  - Contributor: Klee, Lily — role RelatedPerson; Personal; given Lily; family Klee',
        '  - Contributor: Klee, Paul — role RelatedPerson; Personal; given Paul; family Klee',
        '- IsPartOf: Text; URN urn:nbn:de:bsz:16-diglit-527578; "Familienkorrespondenz Klee"',
        '  - Creator: Unknown value (:none — never had a value, never will)',
      ].join('\n'),
    );
    expect(html(letter)).toContain(
      '<li>Contributor: Klee, Paul — role RelatedPerson; Personal; given Paul; family Klee</li>\n</ul>\n</li>\n<li>IsPartOf:',
    );
  });

  it('renders every deposited field alone, and a person in the form of the Creators section', async () => {
    initServices([
      {
        match: dataCite('/dois'),
        respond: recordPage('10.5555/items', {
          relatedItems: [
            { relationType: 'IsPartOf' },
            {
              relationType: 'IsPublishedIn',
              numberType: 'Article',
              firstPage: 'e123',
              edition: '2nd',
              creators: [
                {
                  name: 'Carberry, Josiah',
                  nameIdentifiers: [
                    { nameIdentifier: '0000-0002-1825-0097', nameIdentifierScheme: 'ORCID' },
                    { nameIdentifier: '0000 0001 2281 955X', nameIdentifierScheme: 'ISNI' },
                  ],
                  affiliation: [
                    {
                      name: 'Brown University',
                      affiliationIdentifier: 'https://ror.org/05gq02987',
                      affiliationIdentifierScheme: 'ROR',
                    },
                  ],
                },
              ],
            },
            { relationType: 'Cites', lastPage: '9', number: '7' },
          ],
        }),
      },
    ]);
    const result = await run('10.5555/items');
    expect(output(result).relatedItems).toEqual([
      { relationType: 'IsPartOf' },
      {
        relationType: 'IsPublishedIn',
        numberType: 'Article',
        firstPage: 'e123',
        edition: '2nd',
        creators: [
          {
            name: 'Carberry, Josiah',
            orcid: '0000-0002-1825-0097',
            otherIdentifiers: [{ identifier: '0000 0001 2281 955X', scheme: 'ISNI' }],
            affiliations: [{ name: 'Brown University', rorId: '05gq02987' }],
          },
        ],
      },
      { relationType: 'Cites', number: '7', lastPage: '9' },
    ]);
    const text = contentText(result);
    expect(text).toContain(
      [
        '## Related items',
        '- IsPartOf: no identifier',
        '- IsPublishedIn: number type Article; first page e123; edition 2nd',
        '  - Creator: Carberry, Josiah — ORCID 0000-0002-1825-0097; ISNI 0000 0001 2281 955X; Brown University (ROR 05gq02987)',
        '- Cites: number 7; last page 9',
      ].join('\n'),
    );
  });

  it('pages the fuller entries under the unchanged cap of 25', async () => {
    initServices([
      {
        match: dataCite('/dois'),
        respond: recordPage('10.5555/series', {
          relatedItems: Array.from({ length: 30 }, (_, i) => ({
            relationType: 'IsPublishedIn',
            titles: [{ title: `Volume ${i}` }],
            volume: `${i}`,
            publisher: `Press ${i}`,
            creators: [{ name: `Editor ${i}` }],
          })),
        }),
      },
    ]);
    const first = output(await run('10.5555/series'));
    expect(first.relatedItems).toHaveLength(25);
    expect(first.truncatedLists).toEqual([
      { field: 'relatedItems', shown: 25, total: 30, nextOffset: 25 },
    ]);
    const page = await runToolContract(getWorkTool, {
      doi: '10.5555/series',
      list: 'relatedItems',
      offset: 25,
    });
    expect(output(page).listPage).toEqual({ list: 'relatedItems', offset: 25, total: 30 });
    expect(output(page).relatedItems).toEqual(
      Array.from({ length: 5 }, (_, j) => ({
        relationType: 'IsPublishedIn',
        title: `Volume ${25 + j}`,
        volume: `${25 + j}`,
        publisher: `Press ${25 + j}`,
        creators: [{ name: `Editor ${25 + j}`, otherIdentifiers: [], affiliations: [] }],
      })),
    );
    expect(contentText(page)).toContain(
      '- IsPublishedIn: "Volume 29"; volume 29; publisher Press 29\n  - Creator: Editor 29',
    );
  });

  it('keeps depositor text in the item and person slots, nothing promoted to a block', async () => {
    const evil = (label: string) => `${label}\n# INJECTED ${label}\r\n- INJECTED ${label}`;
    initServices([
      {
        match: dataCite('/dois'),
        respond: recordPage('10.5555/hostile-items', {
          relatedItems: [
            {
              relationType: 'IsPublishedIn',
              publisher: evil('publisher'),
              volume: evil('volume'),
              creators: [{ name: evil('creator'), affiliation: [{ name: evil('affiliation') }] }],
              contributors: [{ name: evil('contributor'), contributorType: 'Editor' }],
            },
          ],
        }),
      },
    ]);
    const result = await run('10.5555/hostile-items');
    const [item] = output(result).relatedItems ?? [];
    expect(item?.publisher).toContain('# INJECTED publisher');
    expect(item?.creators?.[0]?.name).toContain('# INJECTED creator');
    expect(item?.contributors?.[0]?.name).toContain('# INJECTED contributor');
    const text = contentText(result);
    expect(text).toContain(
      'volume volume # INJECTED volume - INJECTED volume; publisher publisher # INJECTED publisher - INJECTED publisher',
    );
    expect(text).toContain(
      '  - Creator: creator # INJECTED creator - INJECTED creator — affiliation # INJECTED affiliation - INJECTED affiliation',
    );
    expect(text).toContain(
      '  - Contributor: contributor # INJECTED contributor - INJECTED contributor — role Editor',
    );
    expect(text).not.toMatch(/^\s*(#|-) INJECTED/m);
    const tokens = commonmark.parse(text, {});
    const headings = tokens.flatMap((token, i) =>
      token.type === 'heading_open' ? [tokens[i + 1]?.content] : [],
    );
    expect(headings).toEqual(['10.5555/hostile-items', 'Rights', 'Related items']);
  });
});

describe('sections', () => {
  /** The record groups `sections` names, in the order it echoes them. */
  const SECTIONS = [
    'creators',
    'contributors',
    'container',
    'dates',
    'subjects',
    'descriptions',
    'fundingReferences',
    'geoLocations',
    'rights',
    'sizes',
    'formats',
    'alternateIdentifiers',
    'relatedIdentifiers',
    'relatedItems',
  ] as const;
  const fieldsOf = (section: string) =>
    section === 'relatedIdentifiers'
      ? [section, 'relatedIdentifierCounts']
      : section === 'formats'
        ? [section, 'formatCounts']
        : [section];
  /** `out` without the output fields of every group not in `kept`. */
  const withGroups = (out: Output, kept: readonly string[]) => {
    const hidden = new Set(SECTIONS.filter((s) => !kept.includes(s)).flatMap(fieldsOf));
    return Object.fromEntries(Object.entries(out).filter(([field]) => !hidden.has(field)));
  };
  const call = (input: Record<string, unknown>) =>
    runToolContract(getWorkTool, input as z.input<typeof getWorkTool.input>);

  it.each(SECTIONS)(
    'returns %s beside every always-returned field, read from the cached record',
    async (section) => {
      const { http } = initServices([DRYAD_234]);
      const full = output(await run('10.5061/dryad.234'));
      const result = await call({ doi: '10.5061/dryad.234', sections: [section] });
      expect(output(result)).toEqual({ ...withGroups(full, [section]), sections: [section] });
      expect(contentText(result)).toContain(`**Sections:** ${section}\n`);
      expect(http.calls).toHaveLength(1);
    },
  );

  it('returns creators alone with the identity fields, on both surfaces, and one upstream request', async () => {
    const { http } = initServices([DRYAD_234]);
    const result = await call({ doi: '10.5061/dryad.234', sections: ['creators'] });
    const out = output(result);
    expect(out.sections).toEqual(['creators']);
    expect(out.creators).toHaveLength(10);
    expect(out).toMatchObject({
      found: true,
      titles: [{ title: 'Data from: Towards a worldwide wood economics spectrum' }],
      publisher: { name: 'Dryad', rorId: '00x6h5n95' },
      publicationYear: 2009,
      metadataLicense: 'CC0-1.0',
      repository: { repositoryId: 'dryad.dryad' },
      counts: { citationCount: 264 },
    });
    for (const absent of [
      'descriptions',
      'rights',
      'relatedIdentifiers',
      'relatedIdentifierCounts',
    ]) {
      expect(out).not.toHaveProperty(absent);
    }
    const text = contentText(result);
    expect(text).toContain(
      '**DOI:** 10.5061/dryad.234 · **Found:** true\n**Sections:** creators\n',
    );
    expect(text).toContain('## Creators\n- Zanne, Amy E.');
    // The metadata license always returns; the work's own rights are marked as left out, not undeclared.
    expect(text).toContain('## Rights\n- Work rights: left out by sections\n- Metadata: CC0-1.0');
    for (const absent of [
      '## Descriptions',
      '## Related identifiers',
      'none declared',
      '## Dates',
    ]) {
      expect(text).not.toContain(absent);
    }
    // The full record afterwards is served from the same cached response.
    const full = await run('10.5061/dryad.234');
    expect(output(full)).not.toHaveProperty('sections');
    expect(output(full).descriptions).toHaveLength(2);
    expect(http.calls).toHaveLength(1);
  });

  it('answers an omitted, empty, or blank sections with the full record and no echo', async () => {
    initServices([DRYAD_234]);
    const full = await run('10.5061/dryad.234');
    for (const sections of [undefined, [], [' '], ['', '  ']]) {
      const result = await call({ doi: '10.5061/dryad.234', sections });
      expect(result.structuredContent).toEqual(full.structuredContent);
      expect(contentText(result)).toBe(contentText(full));
    }
    expect(output(full)).not.toHaveProperty('sections');
    expect(contentText(full)).not.toContain('**Sections:**');
  });

  it('adds the list and relation_types groups, resolves any spelling once, in canonical order', async () => {
    initServices([DRYAD_234]);
    const listed = await call({ doi: '10.5061/dryad.234', sections: ['rights'], list: 'creators' });
    expect(output(listed)).toMatchObject({
      sections: ['creators', 'rights'],
      listPage: { list: 'creators', offset: 0, total: 10 },
      rights: [expect.objectContaining({ rightsIdentifier: 'cc0-1.0' })],
    });
    expect(output(listed).creators).toHaveLength(10);
    expect(output(listed)).not.toHaveProperty('subjects');
    expect(contentText(listed)).toContain('**Sections:** creators, rights\n');

    const past = await call({
      doi: '10.5061/dryad.234',
      sections: ['rights'],
      list: 'creators',
      offset: 10,
    });
    expect(output(past)).toMatchObject({
      sections: ['creators', 'rights'],
      creators: [],
      listPage: { list: 'creators', offset: 10, total: 10 },
    });
    expect(contentText(past)).toContain('creators · offset 10 · total 10 · end of list');

    const typed = output(
      await call({
        doi: '10.5061/dryad.234',
        sections: ['subjects'],
        relation_types: ['IsCitedBy'],
      }),
    );
    expect(typed.sections).toEqual(['subjects', 'relatedIdentifiers']);
    expect(typed.relatedIdentifierCounts).toEqual({ IsCitedBy: 1 });
    expect(typed.listPage).toMatchObject({ list: 'relatedIdentifiers', total: 1 });

    const spelled = output(
      await call({
        doi: '10.5061/dryad.234',
        sections: ['related_items', 'CREATORS', 'creators', 'Funding References', ' '],
      }),
    );
    expect(spelled.sections).toEqual(['creators', 'fundingReferences', 'relatedItems']);
  });

  it('discloses only the capped lists and omitted polygons of the returned groups', async () => {
    initServices([
      {
        match: dataCite('/dois'),
        respond: recordPage('10.5555/capped', {
          creators: Array.from({ length: 101 }, (_, i) => ({ name: `Creator ${i}` })),
          subjects: Array.from({ length: 101 }, (_, i) => ({ subject: `Subject ${i}` })),
          geoLocations: [
            { geoLocationPolygon: [{ polygonPoint: { pointLatitude: 'bad', pointLongitude: 1 } }] },
            { geoLocationPlace: 'Alps' },
          ],
        }),
      },
    ]);
    const capped = (field: string) => ({ field, shown: 100, total: 101, nextOffset: 100 });
    const notice =
      '1 malformed geographic polygon(s) omitted because they contain incomplete or invalid coordinates; other valid geographic fields are retained.';

    const full = output(await run('10.5555/capped'));
    expect(full.truncatedLists).toEqual([capped('creators'), capped('subjects')]);
    expect(full).toHaveProperty('notice', notice);

    const subjects = await call({ doi: '10.5555/capped', sections: ['subjects'] });
    expect(output(subjects).truncatedLists).toEqual([capped('subjects')]);
    expect(output(subjects)).not.toHaveProperty('notice');
    expect(contentText(subjects)).toContain('subjects: 100 of 101');
    expect(contentText(subjects)).not.toContain('creators: 100 of 101');
    expect(contentText(subjects)).not.toContain('malformed');

    const places = await call({ doi: '10.5555/capped', sections: ['geoLocations'] });
    expect(output(places)).not.toHaveProperty('truncatedLists');
    expect(output(places)).toHaveProperty('notice', notice);
    expect(contentText(places)).toContain('1 malformed geographic polygon(s) omitted');

    const both = await call({ doi: '10.5555/capped', sections: ['geoLocations', 'creators'] });
    expect(output(both).truncatedLists).toEqual([capped('creators')]);
    expect(output(both)).toHaveProperty('notice', notice);
    expect(contentText(both)).toContain('creators: 100 of 101');
    expect(contentText(both)).toContain('1 malformed geographic polygon(s) omitted');
  });

  it('rejects a name outside the groups before any request', async () => {
    const { http } = initServices([DRYAD_234]);
    for (const sections of [['titles'], ['creators', 'bogus'], 'creators']) {
      const result = await call({ doi: '10.5061/dryad.234', sections });
      expect(toolError(result).code).toBe(JsonRpcErrorCode.InvalidParams);
      expect(contentText(result)).toContain('sections');
    }
    expect(http.calls).toHaveLength(0);
  });

  it('leaves the miss arm unchanged', async () => {
    const doi = '10.1038/nature12373';
    initServices([
      { match: dataCite('/dois'), respond: json(emptyDoiList()) },
      { match: doiRa(doi), respond: fixtureResponse('doi-ra/crossref.json') },
    ]);
    const plain = await run(doi);
    const selected = await call({ doi, sections: ['creators'] });
    expect(selected.structuredContent).toEqual(plain.structuredContent);
    expect(contentText(selected)).toBe(contentText(plain));
    expect(output(selected)).toMatchObject({ found: false, missReason: 'other_agency' });
  });
});

describe('sizes, formats, and contentUrls caps and paging (#77, #80)', () => {
  const call = (input: Record<string, unknown>) =>
    runToolContract(getWorkTool, input as z.input<typeof getWorkTool.input>);

  it('deduplicates formats with counts, caps sizes at 100, and gates both under sections (10.25625/pvfzce, 10.7910/dvn/2rt5jc, 10.7910/dvn/zhqz1r)', async () => {
    const pvfzceSizes = Array.from({ length: 632 }, (_, i) => `${1_000_000 + i}`);
    const pvfzceFormats = Array.from({ length: 632 }, () => 'text/csv');
    const { http } = initServices([
      {
        match: dataCite('/dois'),
        respond: recordPage('10.25625/pvfzce', {
          titles: [{ title: 'GEOROC Compilation: Convergent Margins' }],
          creators: [{ name: 'DIGIS Team' }],
          sizes: pvfzceSizes,
          formats: pvfzceFormats,
        }),
      },
    ]);

    const sf = await call({ doi: '10.25625/pvfzce', sections: ['sizes', 'formats'] });
    const sfOut = output(sf);
    expect(sfOut.sizes).toEqual(pvfzceSizes.slice(0, 100));
    expect(sfOut.formats).toEqual(['text/csv']);
    expect(sfOut.formatCounts).toEqual({ 'text/csv': 632 });
    expect(sfOut.truncatedLists).toEqual([
      { field: 'sizes', shown: 100, total: 632, nextOffset: 100 },
    ]);
    expect(contentText(sf)).toContain('**Formats:** text/csv (632)');
    expect(contentText(sf)).toContain(
      'sizes: 100 of 632; continue datacite_get_work with the same doi, list: "sizes", offset: 100',
    );

    const creatorsOnly = await call({ doi: '10.25625/pvfzce', sections: ['creators'] });
    const creatorsOut = output(creatorsOnly);
    expect(creatorsOut).not.toHaveProperty('sizes');
    expect(creatorsOut).not.toHaveProperty('formats');
    expect(creatorsOut).not.toHaveProperty('formatCounts');
    expect(creatorsOut).not.toHaveProperty('truncatedLists');
    expect(contentText(creatorsOnly)).not.toContain('Truncated lists');
    expect(contentText(creatorsOnly)).not.toContain('## Sizes and formats');

    const formatsOnly = await call({ doi: '10.25625/pvfzce', sections: ['formats'] });
    const formatsOut = output(formatsOnly);
    expect(formatsOut.formats).toEqual(['text/csv']);
    expect(formatsOut.formatCounts).toEqual({ 'text/csv': 632 });
    expect(formatsOut).not.toHaveProperty('sizes');
    expect(formatsOut).not.toHaveProperty('truncatedLists');

    const sizesOnly = await call({ doi: '10.25625/pvfzce', sections: ['sizes'] });
    const sizesOut = output(sizesOnly);
    expect(sizesOut.sizes).toHaveLength(100);
    expect(sizesOut.truncatedLists).toEqual([
      { field: 'sizes', shown: 100, total: 632, nextOffset: 100 },
    ]);
    expect(sizesOut).not.toHaveProperty('formats');
    expect(sizesOut).not.toHaveProperty('formatCounts');
    expect(http.calls).toHaveLength(1);

    teardownServices();
    initServices([
      {
        match: dataCite('/dois'),
        respond: recordPage('10.7910/dvn/2rt5jc', {
          sizes: Array.from({ length: 854 }, (_, i) => `${i}`),
          formats: [
            ...Array.from({ length: 323 }, () => 'application/octet-stream'),
            ...Array.from({ length: 530 }, () => 'image/bmp'),
            'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
          ],
        }),
      },
    ]);
    const dvn2 = await run('10.7910/dvn/2rt5jc');
    expect(output(dvn2).formats).toEqual([
      'application/octet-stream',
      'image/bmp',
      'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    ]);
    expect(output(dvn2).formatCounts).toEqual({
      'application/octet-stream': 323,
      'image/bmp': 530,
      'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': 1,
    });
    expect(contentText(dvn2)).toContain(
      '**Formats:** application/octet-stream (323), image/bmp (530), application/vnd.openxmlformats-officedocument.spreadsheetml.sheet (1)',
    );

    teardownServices();
    initServices([
      {
        match: dataCite('/dois'),
        respond: recordPage('10.7910/dvn/zhqz1r', {
          sizes: Array.from({ length: 770 }, (_, i) => `${i}`),
          formats: [
            'application/zip',
            'application/json',
            'application/zip',
            'application/octet-stream',
            'application/geopackage+sqlite3',
            ...Array.from({ length: 69 }, () => 'application/zip'),
            ...Array.from({ length: 302 }, () => 'application/json'),
            ...Array.from({ length: 302 }, () => 'application/octet-stream'),
            ...Array.from({ length: 86 }, () => 'application/geopackage+sqlite3'),
            'text/comma-separated-values',
            'text/comma-separated-values',
            'text/markdown',
            'text/markdown',
            'text/markdown',
            'text/plain',
          ],
        }),
      },
    ]);
    const dvn7 = await run('10.7910/dvn/zhqz1r');
    expect(output(dvn7).formats).toEqual([
      'application/zip',
      'application/json',
      'application/octet-stream',
      'application/geopackage+sqlite3',
      'text/comma-separated-values',
      'text/markdown',
      'text/plain',
    ]);
    expect(output(dvn7).formatCounts).toEqual({
      'application/zip': 71,
      'application/json': 303,
      'application/octet-stream': 303,
      'application/geopackage+sqlite3': 87,
      'text/comma-separated-values': 2,
      'text/markdown': 3,
      'text/plain': 1,
    });
    expect(contentText(dvn7)).toContain(
      '**Formats:** application/zip (71), application/json (303), application/octet-stream (303), application/geopackage+sqlite3 (87), text/comma-separated-values (2), text/markdown (3), text/plain (1)',
    );
  });

  it('pages sizes with alias resolution, adds sizes to sections echo, and rejects relation_types', async () => {
    const sizes = Array.from({ length: 632 }, (_, i) => `${1_000_000 + i}`);
    const { http } = initServices([
      {
        match: dataCite('/dois'),
        respond: recordPage('10.25625/pvfzce', {
          creators: [{ name: 'DIGIS Team' }],
          sizes: ['  ', ...sizes, ''],
        }),
      },
    ]);

    const seen: string[] = [];
    for (let offset = 0; offset <= 700; offset += 100) {
      const page = await call({
        doi: '10.25625/pvfzce',
        list: offset === 0 ? 'SIZES' : ' sizes ',
        offset,
      });
      expect(page.isError).toBeFalsy();
      const out = output(page);
      const expectedSlice = sizes.slice(offset, offset + 100);
      expect(out.sizes).toEqual(expectedSlice);
      expect(out.listPage).toEqual({
        list: 'sizes',
        offset,
        total: 632,
        ...(offset + 100 < 632 && { nextOffset: offset + 100 }),
      });
      seen.push(...(out.sizes ?? []));
    }
    expect(seen).toEqual(sizes);
    expect(http.calls).toHaveLength(1);

    const combined = await call({
      doi: '10.25625/pvfzce',
      sections: ['creators'],
      list: 'SIZES',
      offset: 100,
    });
    expect(output(combined).sections).toEqual(['creators', 'sizes']);
    expect(output(combined).sizes).toEqual(sizes.slice(100, 200));
    expect(output(combined)).not.toHaveProperty('formats');
    expect(output(combined)).not.toHaveProperty('formatCounts');
    expect(output(combined)).not.toHaveProperty('truncatedLists');
    expect(contentText(combined)).toContain('**Sections:** creators, sizes');

    const conflict = await call({
      doi: '10.25625/pvfzce',
      list: 'sizes',
      relation_types: ['IsCitedBy'],
    });
    expect(toolError(conflict)).toMatchObject({
      code: JsonRpcErrorCode.ValidationError,
      data: { reason: 'relation_types_other_list' },
    });

    const badFormatsList = await call({ doi: '10.25625/pvfzce', list: 'formats' });
    expect(toolError(badFormatsList).code).toBe(JsonRpcErrorCode.InvalidParams);
    expect(http.calls).toHaveLength(1);
  });

  it('keeps prototype-key formats and exact casing safe on both surfaces', async () => {
    initServices([
      {
        match: dataCite('/dois'),
        respond: recordPage('10.5555/proto-formats', {
          formats: [
            '  text/csv  ',
            '',
            '   ',
            'TEXT/CSV',
            'text/csv',
            'constructor',
            '__proto__',
            'toString',
            'constructor',
          ],
        }),
      },
    ]);
    const result = await run('10.5555/proto-formats');
    expect(result.isError).toBeFalsy();
    const out = output(result);
    expect(out.formats).toEqual(['text/csv', 'TEXT/CSV', 'constructor', '__proto__', 'toString']);
    expect(Object.entries(out.formatCounts ?? {})).toEqual(
      expect.arrayContaining([
        ['text/csv', 2],
        ['TEXT/CSV', 1],
        ['constructor', 2],
        ['toString', 1],
      ]),
    );
    const rendered = markdownText(contentText(result));
    expect(rendered).toContain('text/csv (2)');
    expect(rendered).toContain('TEXT/CSV (1)');
    expect(rendered).toContain('constructor (2)');
    expect(rendered).toContain('toString (1)');
    expect(rendered).toContain('__proto__');

    // Direct format() call with own __proto__ property from Object.fromEntries(Map)
    const formatted = getWorkTool.format?.({
      found: true,
      doi: '10.5555/proto-formats',
      formats: ['constructor', '__proto__'],
      formatCounts: Object.fromEntries(
        new Map([
          ['constructor', 2],
          ['__proto__', 1],
        ]),
      ),
    } as z.infer<typeof getWorkTool.output>);
    const directText = formatted?.[0]?.type === 'text' ? formatted[0].text : '';
    expect(markdownText(directText)).toContain('constructor (2), __proto__ (1)');
  });

  it('caps contentUrls at 100, keeps it outside sections, and filters truncatedLists via SECTION_OF_FIELD (10.57761/8dea-wf98)', async () => {
    const urls = Array.from(
      { length: 995 },
      (_, i) => `https://stanford.redivis.com/datasets/8b1m-bqcb0345g/tables/t-${i}?v=3.7`,
    );
    const { http } = initServices([
      {
        match: dataCite('/dois'),
        respond: recordPage('10.57761/8dea-wf98', {
          titles: [{ title: 'Item Response Warehouse 8' }],
          url: 'https://stanford.redivis.com/datasets/8b1m-bqcb0345g?v=3.7',
          contentUrl: urls,
          creators: Array.from({ length: 105 }, (_, i) => ({ name: `Creator ${i}` })),
          subjects: Array.from({ length: 105 }, (_, i) => ({ subject: `Subject ${i}` })),
          sizes: Array.from({ length: 105 }, (_, i) => `${i} bytes`),
        }),
      },
    ]);

    const full = await run('10.57761/8dea-wf98');
    expect(output(full).contentUrls).toEqual(urls.slice(0, 100));
    expect(output(full).truncatedLists).toEqual([
      { field: 'contentUrls', shown: 100, total: 995, nextOffset: 100 },
      { field: 'creators', shown: 100, total: 105, nextOffset: 100 },
      { field: 'subjects', shown: 100, total: 105, nextOffset: 100 },
      { field: 'sizes', shown: 100, total: 105, nextOffset: 100 },
    ]);
    expect(contentText(full)).toContain(
      'contentUrls: 100 of 995; continue datacite_get_work with the same doi, list: "contentUrls", offset: 100',
    );

    const creatorsOnly = await call({ doi: '10.57761/8dea-wf98', sections: ['creators'] });
    expect(output(creatorsOnly).sections).toEqual(['creators']);
    expect(output(creatorsOnly).contentUrls).toEqual(urls.slice(0, 100));
    expect(output(creatorsOnly).truncatedLists).toEqual([
      { field: 'contentUrls', shown: 100, total: 995, nextOffset: 100 },
      { field: 'creators', shown: 100, total: 105, nextOffset: 100 },
    ]);
    expect(contentText(creatorsOnly)).toContain('contentUrls: 100 of 995');
    expect(contentText(creatorsOnly)).toContain('creators: 100 of 105');
    expect(contentText(creatorsOnly)).not.toContain('subjects: 100 of 105');
    expect(contentText(creatorsOnly)).not.toContain('sizes: 100 of 105');

    const rightsOnly = await call({ doi: '10.57761/8dea-wf98', sections: ['rights'] });
    expect(output(rightsOnly).sections).toEqual(['rights']);
    expect(output(rightsOnly).contentUrls).toEqual(urls.slice(0, 100));
    expect(output(rightsOnly).truncatedLists).toEqual([
      { field: 'contentUrls', shown: 100, total: 995, nextOffset: 100 },
    ]);
    expect(contentText(rightsOnly)).toContain('contentUrls: 100 of 995');
    expect(contentText(rightsOnly)).not.toContain('creators: 100 of 105');
    expect(http.calls).toHaveLength(1);
  });

  it('pages all 995 contentUrls via canonical name and aliases, handles empty/past-end, and rejects relation_types', async () => {
    const urls = Array.from(
      { length: 995 },
      (_, i) => `https://stanford.redivis.com/datasets/8b1m-bqcb0345g/tables/t-${i}?v=3.7`,
    );
    const { http } = initServices([
      {
        match: dataCite('/dois'),
        respond: recordPage('10.57761/8dea-wf98', {
          contentUrl: [' ', ...urls, ''],
          creators: [{ name: 'Ben Domingue' }],
        }),
      },
    ]);

    const aliases = [
      'contentUrls',
      'content_urls',
      'content-urls',
      'contenturls',
      ' Content URLs ',
    ];
    const seen: string[] = [];
    for (let pageIndex = 0; pageIndex < 10; pageIndex++) {
      const offset = pageIndex * 100;
      const list = aliases[pageIndex % aliases.length];
      const page = await call({
        doi: '10.57761/8dea-wf98',
        sections: ['creators'],
        list,
        offset,
      });
      expect(page.isError).toBeFalsy();
      const out = output(page);
      expect(out.sections).toEqual(['creators']);
      expect(out.contentUrls).toEqual(urls.slice(offset, offset + 100));
      expect(out.listPage).toEqual({
        list: 'contentUrls',
        offset,
        total: 995,
        ...(offset + 100 < 995 && { nextOffset: offset + 100 }),
      });
      expect(out).not.toHaveProperty('truncatedLists');
      seen.push(...(out.contentUrls ?? []));
    }
    expect(seen).toEqual(urls);
    expect(http.calls).toHaveLength(1);

    const past = await call({ doi: '10.57761/8dea-wf98', list: 'content_urls', offset: 995 });
    expect(output(past).contentUrls).toEqual([]);
    expect(output(past).listPage).toEqual({ list: 'contentUrls', offset: 995, total: 995 });
    expect(contentText(past)).toContain('contentUrls · offset 995 · total 995 · end of list');

    const conflict = await call({
      doi: '10.57761/8dea-wf98',
      list: 'content_urls',
      relation_types: ['IsCitedBy'],
    });
    expect(toolError(conflict)).toMatchObject({
      code: JsonRpcErrorCode.ValidationError,
      data: { reason: 'relation_types_other_list' },
    });
    expect(http.calls).toHaveLength(1);

    // Record with no contentUrl: omitted when unselected, [] with listPage when selected
    teardownServices();
    initServices([{ match: dataCite('/dois'), respond: recordPage('10.5555/no-urls', {}) }]);
    const unselected = await run('10.5555/no-urls');
    expect(output(unselected)).not.toHaveProperty('contentUrls');

    const selectedEmpty = await call({ doi: '10.5555/no-urls', list: 'contentUrls' });
    expect(output(selectedEmpty).contentUrls).toEqual([]);
    expect(output(selectedEmpty).listPage).toEqual({ list: 'contentUrls', offset: 0, total: 0 });
    expect(contentText(selectedEmpty)).toContain('contentUrls · offset 0 · total 0 · end of list');
  });
});

describe('miss arm', () => {
  it('keeps missing-DOI classification intact when a list page was requested', async () => {
    const doi = '10.1038/nature12373';
    initServices([
      { match: dataCite('/dois'), respond: json(emptyDoiList()) },
      { match: doiRa(doi), respond: fixtureResponse('doi-ra/crossref.json') },
    ]);
    const result = await runToolContract(getWorkTool, {
      doi,
      list: 'relatedIdentifiers',
      offset: 100,
    });
    expect(output(result)).toMatchObject({
      found: false,
      missReason: 'other_agency',
      registrationAgency: 'Crossref',
    });
    expect(output(result)).not.toHaveProperty('listPage');
    expect(contentText(result)).toContain('**Miss reason:** other_agency');
    expect(contentText(result)).not.toContain('List page');
  });
  it.each([
    {
      name: 'another agency’s DOI',
      doi: '10.1038/nature12373',
      ra: 'doi-ra/crossref.json',
      expected: {
        missReason: 'other_agency',
        registrationAgency: 'Crossref',
        guidance:
          '10.1038/nature12373 is registered with Crossref, not DataCite, so DataCite holds no deposited metadata for it. To find DataCite datasets or software linked to it, call datacite_trace_relations with this DOI.',
      },
    },
    {
      name: 'a DOI no agency registered',
      doi: '10.9999/doesnotexist',
      ra: 'doi-ra/does-not-exist.json',
      expected: {
        missReason: 'does_not_exist',
        guidance:
          'No agency has registered 10.9999/doesnotexist. Check it for typos or truncation, or find the work by title with datacite_search_works (text).',
      },
    },
    {
      name: 'a DataCite DOI without public metadata',
      doi: '10.5061/dryad.8515',
      ra: 'doi-ra/datacite.json',
      expected: {
        missReason: 'not_public',
        registrationAgency: 'DataCite',
        guidance:
          '10.5061/dryad.8515 is a DataCite DOI without public (Findable) metadata — it may be in Registered or Draft state, or registered minutes ago. Retry later, or search by title with datacite_search_works.',
      },
    },
  ])(
    'answers $name with found: false, the reason, and the next step',
    async ({ doi, ra, expected }) => {
      const { http } = initServices([
        { match: dataCite('/dois'), respond: json(emptyDoiList()) },
        { match: doiRa(doi), respond: fixtureResponse(ra) },
      ]);
      const result = await run(doi);
      expect(result.isError).toBeFalsy();
      expect(output(result)).toEqual({ found: false, doi, ...expected });
      expect(contentText(result)).not.toContain('Superseded by');
      const text = contentText(result);
      expect(text).toContain(`**Not found in DataCite** — ${doi}`);
      expect(text).toContain(`**DOI:** ${doi} · **Found:** false`);
      expect(text).toContain(`**Miss reason:** ${expected.missReason}`);
      if (expected.registrationAgency) {
        expect(text).toContain(`**Registration agency:** ${expected.registrationAgency}`);
      } else {
        expect(text).not.toContain('**Registration agency:**');
      }
      expect(text).toContain(expected.guidance);
      expect(http.calls).toHaveLength(2);
      expect(requestUrl(http, 1).href).toBe(`https://doi.org/ra/${encodeURIComponent(doi)}`);
    },
  );

  const unclassified = (doi: string) => ({
    found: false,
    doi,
    missReason: 'unclassified',
    guidance: `DataCite holds no public record for ${doi}, and the registration-agency lookup did not answer. Check the DOI, or search by title with datacite_search_works.`,
  });

  it('answers unclassified when the agency lookup is rate limited', async () => {
    const doi = '10.1038/nature12373';
    const { http } = initServices([
      { match: dataCite('/dois'), respond: json(emptyDoiList()) },
      { match: doiRa(doi), respond: rateLimitResponse() },
    ]);
    const result = await run(doi);
    expect(output(result)).toEqual(unclassified(doi));
    expect(contentText(result)).toContain('**Miss reason:** unclassified');
    expect(http.calls).toHaveLength(2);
  });

  it('answers unclassified when doi.org redirects the agency lookup, without following it', async () => {
    // doi.org answers the /ra/ lookup for a DOI with `..` segments with a 301 to www.doi.org.
    const doi = '10.1234/../../10.5061/dryad.234';
    const { http } = initServices([
      { match: dataCite('/dois'), respond: json(emptyDoiList()) },
      {
        match: doiRa(doi),
        respond: () =>
          new Response(null, {
            status: 301,
            headers: { location: `https://www.doi.org/ra/${encodeURIComponent(doi)}` },
          }),
      },
    ]);
    const result = await run(doi);
    expect(result.isError).toBeFalsy();
    expect(output(result)).toEqual(unclassified(doi));
    expect(contentText(result)).toContain('**Miss reason:** unclassified');
    expect(http.calls).toHaveLength(2);
    expect(http.calls.map((call) => call.request.redirect)).toEqual(['manual', 'manual']);
  });

  it('answers unclassified when the agency lookup keeps failing with 5xx', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    const doi = '10.1038/nature12373';
    const { http } = initServices([
      { match: dataCite('/dois'), respond: json(emptyDoiList()) },
      { match: doiRa(doi), respond: json({ errors: [] }, { status: 503 }) },
    ]);
    const pending = run(doi);
    await vi.advanceTimersByTimeAsync(10_000);
    const result = await pending;
    expect(output(result)).toEqual(unclassified(doi));
    expect(http.calls.length).toBeGreaterThanOrEqual(3);
  });

  it('flattens the registration agency inside the guidance and keeps it verbatim in structuredContent', async () => {
    const doi = '10.1038/nature12373';
    const agency = 'Crossref\n# INJECTED heading\r\n- INJECTED bullet';
    initServices([
      { match: dataCite('/dois'), respond: json(emptyDoiList()) },
      { match: doiRa(doi), respond: json([{ DOI: doi, RA: agency }]) },
    ]);
    const result = await run(doi);
    const out = output(result);
    expect(out).toMatchObject({
      found: false,
      missReason: 'other_agency',
      registrationAgency: agency,
    });
    expect(out.guidance).toContain(`registered with ${agency}, not DataCite`);
    const text = contentText(result);
    expect(text).toContain(
      '**Registration agency:** Crossref # INJECTED heading - INJECTED bullet',
    );
    expect(text).toContain(
      'registered with Crossref # INJECTED heading - INJECTED bullet, not DataCite',
    );
    expect(text).not.toMatch(/^(#|-) INJECTED/m);
  });

  it('propagates a non-transient agency failure instead of calling it unclassified', async () => {
    const doi = '10.1038/nature12373';
    initServices([
      { match: dataCite('/dois'), respond: json(emptyDoiList()) },
      { match: doiRa(doi), respond: json({ errors: [] }, { status: 404 }) },
    ]);
    const result = await run(doi);
    const error = toolError(result);
    expect(error.code).toBe(JsonRpcErrorCode.NotFound);
    expect(error.message).toBe('doi.org returned HTTP 404.');
    expect(contentText(result)).toContain('doi.org returned HTTP 404.');
  });
});

describe('DOI input', () => {
  it.each([
    '10.5061/dryad.234',
    '10.5061/DRYAD.234',
    '  10.5061/dryad.234  ',
    'doi:10.5061/dryad.234',
    'DOI: 10.5061/dryad.234',
    'info:doi/10.5061/dryad.234',
    'INFO:DOI/10.5061/dryad.234',
    'https://doi.org/10.5061/dryad.234',
    'http://dx.doi.org/10.5061/DRYAD.234',
    '  HTTPS://DX.DOI.ORG/10.5061/DRYAD.234  ',
    '10.5061%2Fdryad.234',
    '10.5061%2FDRYAD.234',
  ])('normalizes %j to the one canonical request', async (input) => {
    const { http } = initServices([DRYAD_234]);
    const result = await run(input);
    expect(output(result)).toMatchObject({ found: true, doi: '10.5061/dryad.234' });
    expect(requestUrl(http).searchParams.get('query')).toBe('doi:"10.5061/dryad.234"');
    expect(http.calls).toHaveLength(1);
  });

  it('looks up a DOI holding a literal percent-escape as written, and links it with the % encoded', async () => {
    const doi = '10.18716/nmrshiftdb2/60004113/mrc_methanol-d4%20%28cd3od%29';
    const url = 'https://doi.org/10.18716/nmrshiftdb2/60004113/mrc_methanol-d4%2520%2528cd3od%2529';
    const { http } = initServices([{ match: dataCite('/dois'), respond: recordPage(doi, {}) }]);
    const result = await run(doi);
    expect(result.isError).toBeFalsy();
    expect(output(result)).toMatchObject({ found: true, doi, doiUrl: url });
    expect(markdownText(contentText(result))).toContain(`Resolver: ${url}`);
    expect(requestUrl(http).searchParams.get('query')).toBe(`doi:"${doi}"`);

    expect(output(await run(url))).toMatchObject({ found: true, doi, doiUrl: url });
    expect(http.calls).toHaveLength(1);
  });

  it('percent-encodes # in doiUrl, and the URL reads back as the same DOI', async () => {
    const doi = '10.15475/dhz/kfn/1914/1/2#page-8';
    const url = 'https://doi.org/10.15475/dhz/kfn/1914/1/2%23page-8';
    const { http } = initServices([{ match: dataCite('/dois'), respond: recordPage(doi, {}) }]);
    const result = await run(doi);
    expect(output(result)).toMatchObject({ found: true, doi, doiUrl: url });
    expect(markdownText(contentText(result))).toContain(`Resolver: ${url}`);
    expect(requestUrl(http).searchParams.get('query')).toBe(`doi:"${doi}"`);

    expect(output(await run(url))).toMatchObject({ found: true, doi, doiUrl: url });
    expect(http.calls).toHaveLength(1);
  });

  it.each([
    ['10.12/x', 'a registrant under 4 digits'],
    ['10.1234567890/x', 'a registrant over 9 digits'],
    ['10.5061/', 'no suffix'],
    ['https://doi.org/10.5061/', 'a URL with no suffix'],
  ])('rejects %j (%s) as invalid_doi before any request', async (input) => {
    const { http } = initServices([DRYAD_234]);
    const result = await run(input);
    const error = toolError(result);
    expect(error.code).toBe(JsonRpcErrorCode.ValidationError);
    expect(error.data?.reason).toBe('invalid_doi');
    expect(contentText(result)).toContain('Recovery: Pass a DOI such as 10.5061/dryad.234');
    expect(contentText(result)).toContain('(reason invalid_doi)');
    expect(http.calls).toHaveLength(0);
  });

  it.each(['', '   ', 'dryad.234', 'urn:doi:10.5061/x'])(
    'rejects %j at the schema, naming the accepted forms',
    async (input) => {
      const { http } = initServices([DRYAD_234]);
      const result = await run(input);
      const error = toolError(result);
      expect(error.code).toBe(JsonRpcErrorCode.InvalidParams);
      expect(error.data?.reason).toBe('invalid_arguments');
      expect(error.message).toContain('Expected a DOI such as 10.5061/dryad.234');
      expect(http.calls).toHaveLength(0);
    },
  );
});

describe('rate limiting', () => {
  it('surfaces an exhausted DataCite budget as rate_limited without an agency lookup', async () => {
    const { http } = initServices([{ match: dataCite('/dois'), respond: rateLimitResponse() }]);
    const result = await run('10.5061/dryad.234');
    const error = toolError(result);
    expect(error.code).toBe(JsonRpcErrorCode.RateLimited);
    expect(error.data).toMatchObject({ reason: 'rate_limited', retryAfter: 30, retryable: true });
    expect(contentText(result)).toContain('(reason rate_limited · retryable · retry after 30 s)');
    expect(http.calls).toHaveLength(1);
  });

  it('logs invalid_doi at notice and a spent budget at error', () => {
    expect(declaredSeverities(getWorkTool.errors)).toEqual({
      offset_without_list: 'notice',
      relation_types_other_list: 'notice',
      invalid_doi: 'notice',
      rate_limited: 'error',
    });
  });
});

describe('names, publishers, funders, and subject terms as plain text', () => {
  it('decodes references in subjects, the publisher, people, affiliations, funders, and related items on both surfaces', async () => {
    initServices([
      {
        match: dataCite('/dois'),
        respond: recordPage('10.58151/nhb005um5', {
          subjects: [{ subject: 'Individual Sample' }, { subject: 'Igneous&gt;Rock' }],
          publisher: { name: 'Taylor &amp; Francis' },
          creators: [
            {
              name: 'Str&ouml;m, <i>&Aring;sa</i>',
              givenName: '&Aring;sa',
              familyName: 'Str&ouml;m',
              affiliation: [{ name: 'Texas A&amp;M University' }],
            },
          ],
          fundingReferences: [{ funderName: 'Bill &amp; Melinda Gates Foundation' }],
          relatedItems: [
            {
              relationType: 'IsPublishedIn',
              relatedItemType: 'Book',
              publisher: 'Kipp &amp; Zonen',
              creators: [{ name: 'Editor &amp; Co' }],
            },
          ],
        }),
      },
    ]);
    const result = await run('10.58151/nhb005um5');
    const out = output(result);
    expect(out.subjects).toEqual([{ subject: 'Individual Sample' }, { subject: 'Igneous>Rock' }]);
    expect(out.publisher).toEqual({ name: 'Taylor & Francis' });
    expect(out.creators).toEqual([
      {
        name: 'Ström, Åsa',
        givenName: 'Åsa',
        familyName: 'Ström',
        otherIdentifiers: [],
        affiliations: [{ name: 'Texas A&M University' }],
      },
    ]);
    expect(out.fundingReferences).toEqual([{ funderName: 'Bill & Melinda Gates Foundation' }]);
    expect(out.relatedItems?.[0]).toMatchObject({
      publisher: 'Kipp & Zonen',
      creators: [expect.objectContaining({ name: 'Editor & Co' })],
    });
    const text = contentText(result);
    expect(text).toContain('## Subjects\n- Individual Sample\n- Igneous>Rock\n');
    expect(text).toContain('**Publisher:** Taylor & Francis\n');
    expect(text).toContain(
      '## Creators\n- Ström, Åsa — given Åsa; family Ström; Texas A&M University\n',
    );
    expect(text).toContain('## Funding\n- Bill & Melinda Gates Foundation\n');
    expect(text).toContain(
      '- IsPublishedIn: Book; publisher Kipp & Zonen\n  - Creator: Editor & Co',
    );
    expect(markdownText(text)).toContain('Igneous>Rock');
    expect(text).not.toMatch(/&(amp|gt|ouml|Aring);/);
  });
});

describe('DataCite Schema 4.6 unknown-value codes', () => {
  it('expands unknown-value codes across titles, publishers, people, and related items on both surfaces without escapes', async () => {
    const unav = 'Unknown value (:unav — value unavailable, possibly unknown)';
    const unkn = 'Unknown value (:unkn — known to be unknown (e.g., Anonymous, Inconnue))';
    const none = 'Unknown value (:none — never had a value, never will)';
    const tba = 'Unknown value (:tba — to be assigned or announced later)';
    initServices([
      {
        match: dataCite('/dois'),
        respond: recordPage('10.12921/cmst.2010.16.02', {
          titles: [{ title: ':unav' }, { title: '(:TBA)', titleType: 'AlternativeTitle' }],
          publisher: { name: '(:Unav)' },
          creators: [
            {
              nameType: 'Personal',
              givenName: '(:unav)',
              familyName: '(:unav)',
              name: '(:unav), (:unav)',
              nameIdentifiers: [{ nameIdentifierScheme: 'Other', nameIdentifier: '(:unav)' }],
              affiliation: [],
            },
            {
              nameType: 'Personal',
              givenName: '',
              familyName: '',
              name: ':unkn',
              affiliation: [{ name: 'Archeologický ústav AV ČR, Praha, v. v. i.' }],
            },
          ],
          contributors: [
            {
              nameType: 'Personal',
              name: ':unkn',
              givenName: ':unkn',
              familyName: ':unkn',
              contributorType: 'ProjectLeader',
              affiliation: [],
            },
          ],
          relatedItems: [
            {
              relationType: 'IsPublishedIn',
              relatedItemType: 'Journal',
              titles: [{ title: ':none' }],
              publisher: ':unav',
              creators: [{ name: '(:unav), Jane', givenName: 'Jane', familyName: '(:unav)' }],
              contributors: [{ name: ':unkn', contributorType: 'Editor' }],
            },
          ],
        }),
      },
    ]);
    const result = await run('10.12921/cmst.2010.16.02');
    const out = output(result);
    expect(out.titles).toEqual([{ title: unav }, { title: tba, titleType: 'AlternativeTitle' }]);
    expect(out.publisher).toEqual({ name: unav });
    expect(out.creators).toEqual([
      {
        name: unav,
        nameType: 'Personal',
        otherIdentifiers: [{ identifier: '(:unav)', scheme: 'Other' }],
        affiliations: [],
      },
      {
        name: unkn,
        nameType: 'Personal',
        otherIdentifiers: [],
        affiliations: [{ name: 'Archeologický ústav AV ČR, Praha, v. v. i.' }],
      },
    ]);
    expect(out.contributors).toEqual([
      {
        name: unkn,
        nameType: 'Personal',
        contributorType: 'ProjectLeader',
        otherIdentifiers: [],
        affiliations: [],
      },
    ]);
    expect(out.relatedItems).toEqual([
      {
        relationType: 'IsPublishedIn',
        relatedItemType: 'Journal',
        title: none,
        publisher: unav,
        creators: [
          {
            name: 'Jane',
            givenName: 'Jane',
            otherIdentifiers: [],
            affiliations: [],
          },
        ],
        contributors: [
          {
            name: unkn,
            contributorType: 'Editor',
            otherIdentifiers: [],
            affiliations: [],
          },
        ],
      },
    ]);
    const text = contentText(result);
    expect(text).toContain(`# ${unav}\n`);
    expect(text).toContain(`**Publisher:** ${unav}\n`);
    expect(text).toContain(`## Titles\n- ${unav}\n- ${tba} (AlternativeTitle)\n`);
    expect(text).toContain(
      `## Creators\n- ${unav} — Personal; Other (:unav)\n- ${unkn} — Personal; Archeologický ústav AV ČR, Praha, v. v. i.\n`,
    );
    expect(text).toContain(`## Contributors\n- ${unkn} — role ProjectLeader; Personal\n`);
    expect(text).toContain(
      `- IsPublishedIn: Journal; "${none}"; publisher ${unav}\n  - Creator: Jane — given Jane\n  - Contributor: ${unkn} — role Editor`,
    );
    expect(text).not.toContain('given (:unav)');
    expect(text).not.toContain('family (:unav)');
    expect(text).not.toContain('\\');
    expect(markdownText(text)).toContain(unav);
    expect(markdownText(text)).toContain(unkn);
  });

  it('leaves prose, unprefixed words, inline codes, and trailing-text codes untouched on both surfaces', async () => {
    initServices([
      {
        match: dataCite('/dois'),
        respond: recordPage('10.5555/non-codes', {
          titles: [{ title: 'None — TBA for uNAS with :none inline' }],
          publisher: { name: 'TBA Press' },
          creators: [{ name: '(:unkn) unknown' }, { name: 'None' }],
        }),
      },
    ]);
    const result = await run('10.5555/non-codes');
    const out = output(result);
    expect(out.titles?.[0]?.title).toBe('None — TBA for uNAS with :none inline');
    expect(out.publisher?.name).toBe('TBA Press');
    expect(out.creators?.map((c) => c.name)).toEqual(['(:unkn) unknown', 'None']);
    const text = contentText(result);
    expect(text).toContain('# None — TBA for uNAS with :none inline\n');
    expect(text).toContain('**Publisher:** TBA Press\n');
    expect(text).toContain('## Creators\n- (:unkn) unknown\n- None\n');
  });
});

describe('include_over_time', () => {
  const singleDoiResponse = (doi: string, attributes: Record<string, unknown>) =>
    json({ data: { id: doi, type: 'dois', attributes: { doi, ...attributes } } });

  const ERA5_DOI = '10.24381/cds.adbb2d47';
  const ERA5_CITATIONS = [
    { year: '2021', total: 1 },
    { year: '2022', total: 45 },
    { year: '2024', total: 239 },
    { year: '2025', total: 753 },
    { year: '2026', total: 957 },
  ];

  // Verbatim captured live from /dois/10.5061%2Fdryad.234 (2026-12-28).
  const DRYAD_234_CITATIONS = [
    { year: '0000', total: 1 },
    { year: '2015', total: 1 },
    { year: '2016', total: 12 },
    { year: '2017', total: 11 },
    { year: '2018', total: 11 },
    { year: '2019', total: 1 },
    { year: '2020', total: 4 },
    { year: '2022', total: 55 },
    { year: '2023', total: 31 },
    { year: '2024', total: 42 },
    { year: '2025', total: 57 },
    { year: '2026', total: 54 },
  ];
  const parseMonthly = (encoded: string) =>
    encoded.split(',').map((pair) => {
      const [yearMonth, total] = pair.split(':');
      return { yearMonth: yearMonth!, total: Number(total) };
    });
  const DRYAD_234_VIEWS = parseMonthly(
    '2010-11:95,2010-12:75,2011-01:126,2011-02:79,2011-04:93,2011-05:127,2011-06:123,2011-07:120,2011-08:119,2011-09:114,2011-10:98,2011-11:134,2011-12:86,2012-01:207,2012-02:134,2012-03:192,2012-04:56,2013-04:4,2014-01:262,2014-03:360,2014-04:374,2014-08:229,2014-10:232,2014-11:230,2014-12:312,2015-01:211,2015-02:303,2015-03:311,2015-04:280,2015-05:280,2015-06:269,2015-07:262,2015-08:226,2015-09:335,2015-10:312,2015-11:242,2015-12:222,2016-01:276,2016-02:295,2016-03:279,2016-04:184,2016-05:262,2016-06:219,2016-07:196,2016-08:223,2016-09:280,2016-10:199,2016-11:373,2016-12:263,2017-01:327,2017-02:355,2017-03:412,2017-04:368,2017-05:358,2017-06:259,2017-07:268,2017-08:358,2017-09:369,2017-10:310,2017-12:264,2018-01:330,2018-02:364,2018-03:293,2018-04:338,2018-05:333,2018-06:31,2018-09:217,2018-10:341,2018-11:343,2018-12:287,2019-01:299,2019-02:305,2019-03:377,2019-04:389,2019-05:356,2019-06:285,2019-07:327,2019-08:388,2019-09:77,2019-10:362,2019-12:354,2020-01:364,2020-02:414,2020-03:477,2020-04:616,2020-05:515,2020-06:537,2020-07:456,2020-08:177,2020-09:412,2020-10:378,2020-11:418,2020-12:332,2021-01:346,2021-02:292,2021-03:520,2021-04:517,2021-05:427,2021-06:488,2021-07:362,2021-08:433,2021-09:477,2021-10:461,2021-11:800,2021-12:347,2022-01:535,2022-02:569,2022-03:483,2022-04:505,2022-05:556,2022-06:443,2022-07:460,2022-08:690,2022-09:550,2022-10:536,2022-11:644,2022-12:471,2023-01:605,2023-02:517,2023-03:771,2023-04:528,2023-05:414,2023-06:589,2023-07:528,2023-08:634,2023-09:879,2023-10:977,2023-11:1716,2023-12:164,2024-01:431,2024-02:496,2024-03:527,2024-04:429,2024-05:575,2024-06:413,2024-07:420,2024-08:367,2024-09:384,2024-10:518,2024-12:305,2025-01:390,2025-02:556,2025-03:560,2025-04:527,2025-05:694,2025-06:733,2025-08:519,2025-09:685,2025-10:705,2025-11:578,2025-12:547,2026-01:568,2026-02:575,2026-03:687,2026-04:786,2026-05:699,2026-06:617,2026-07:626,2026-08:602,2026-09:653,2026-10:672,2026-11:608',
  );
  const DRYAD_234_DOWNLOADS = parseMonthly(
    '2010-11:88,2010-12:64,2011-01:107,2011-02:67,2011-03:83,2011-04:74,2011-05:112,2011-06:101,2011-07:104,2011-08:107,2011-09:96,2011-10:78,2011-11:107,2011-12:59,2012-01:104,2012-02:102,2012-03:108,2012-04:32,2014-01:177,2014-02:221,2014-04:226,2014-05:244,2014-08:191,2014-10:186,2014-11:187,2014-12:134,2015-01:160,2015-02:254,2015-03:202,2015-04:201,2015-05:187,2015-06:172,2015-07:199,2015-08:147,2015-09:279,2015-10:226,2015-11:172,2015-12:161,2016-01:186,2016-02:208,2016-03:206,2016-04:127,2016-05:181,2016-06:147,2016-07:137,2016-08:150,2016-09:182,2016-10:143,2016-11:251,2016-12:174,2017-01:229,2017-02:255,2017-03:313,2017-04:273,2017-05:260,2017-06:169,2017-07:171,2017-08:236,2017-09:246,2017-10:216,2017-12:166,2018-01:174,2018-02:219,2018-03:196,2018-04:202,2018-05:155,2018-06:3,2018-09:136,2018-10:206,2018-11:208,2018-12:174,2019-01:190,2019-02:205,2019-03:239,2019-04:233,2019-05:225,2019-06:177,2019-07:204,2019-08:245,2019-10:101,2019-11:113,2019-12:76,2020-01:74,2020-02:86,2020-03:121,2020-04:156,2020-05:120,2020-06:138,2020-07:95,2020-08:36,2020-09:85,2020-10:92,2020-11:102,2020-12:75,2021-01:61,2021-02:58,2021-03:133,2021-04:130,2021-05:83,2021-06:90,2021-07:74,2021-08:100,2021-09:97,2021-10:97,2021-11:120,2021-12:90,2022-01:121,2022-02:104,2022-03:103,2022-04:108,2022-05:108,2022-06:107,2022-07:112,2022-08:141,2022-09:112,2022-10:134,2022-11:120,2022-12:92,2023-01:124,2023-02:105,2023-03:164,2023-04:104,2023-05:84,2023-06:109,2023-07:92,2023-08:115,2023-09:129,2023-10:97,2023-11:128,2023-12:30,2024-01:164,2024-02:187,2024-03:203,2024-04:169,2024-05:177,2024-06:182,2024-07:178,2024-08:160,2024-09:173,2024-10:257,2024-12:130,2025-01:174,2025-02:221,2025-03:212,2025-04:257,2025-05:302,2025-06:285,2025-08:187,2025-09:279,2025-10:296,2025-11:230,2025-12:189,2026-01:201,2026-02:243,2026-03:278,2026-04:288,2026-05:279,2026-06:261,2026-07:235,2026-08:175,2026-09:261,2026-10:219,2026-11:207',
  );

  it('omits overTime and issues only the /dois list query by default (characterization)', async () => {
    const { http } = initServices([DRYAD_234]);
    const result = await run('10.5061/dryad.234');
    expect(result.isError).not.toBe(true);
    expect(http.calls).toHaveLength(1);
    expect(requestUrl(http, 0).pathname).toBe('/dois');
    expect(output(result)).not.toHaveProperty('overTime');
    expect(contentText(result)).not.toContain('## Over time');
  });

  it('treats false, empty string, null, and "false" as unset (1 request), and rejects non-boolean values', async () => {
    const callRaw = (input: Record<string, unknown>) =>
      runToolContract(getWorkTool, input as z.input<typeof getWorkTool.input>);
    for (const value of [false, '', null, 'false']) {
      const { http } = initServices([DRYAD_234]);
      const result = await callRaw({
        doi: '10.5061/dryad.234',
        include_over_time: value,
      });
      expect(result.isError).not.toBe(true);
      expect(http.calls).toHaveLength(1);
      expect(output(result)).not.toHaveProperty('overTime');
      expect(contentText(result)).not.toContain('## Over time');
      teardownServices();
    }
    const { http } = initServices([DRYAD_234]);
    for (const invalid of ['yes', 1]) {
      const result = await callRaw({
        doi: '10.5061/dryad.234',
        include_over_time: invalid,
      });
      expect(toolError(result).code).toBe(JsonRpcErrorCode.InvalidParams);
    }
    expect(http.calls).toHaveLength(0);
  });

  it('returns ERA5 overTime on both surfaces and discloses empty monthly series without claiming zero use', async () => {
    const { http } = initServices([
      {
        match: dataCite('/dois'),
        respond: recordPage(ERA5_DOI, {
          titles: [{ title: 'ERA5 hourly data on single levels from 1940 to present' }],
          citationCount: 1991,
        }),
      },
      {
        match: dataCite(`/dois/${encodeURIComponent(ERA5_DOI)}`),
        respond: singleDoiResponse(ERA5_DOI, {
          citationsOverTime: ERA5_CITATIONS,
          viewsOverTime: [],
          downloadsOverTime: [],
        }),
      },
    ]);
    const result = await runToolContract(getWorkTool, {
      doi: ERA5_DOI,
      include_over_time: true,
    });
    expect(result.isError).not.toBe(true);
    expect(requestUrls(http).map((u) => u.pathname)).toEqual([
      '/dois',
      '/dois/10.24381%2Fcds.adbb2d47',
    ]);
    expect(output(result).overTime).toStrictEqual({
      citations: [
        { year: 2021, total: 1 },
        { year: 2022, total: 45 },
        { year: 2024, total: 239 },
        { year: 2025, total: 753 },
        { year: 2026, total: 957 },
      ],
      views: [],
      downloads: [],
    });
    const text = contentText(result);
    expect(text).toContain('## Over time');
    expect(text).toContain('2021: 1 · 2022: 45 · 2024: 239 · 2025: 753 · 2026: 957');
    expect(text).toContain('**Views by month:** no monthly series reported');
    expect(text).toContain('**Downloads by month:** no monthly series reported');
    expect(text).not.toContain('Citations without year');
    expect(markdownText(text)).toContain('Over time');
    expect(markdownText(text)).toContain('2021: 1 · 2022: 45 · 2024: 239 · 2025: 753 · 2026: 957');
  });

  it('returns dryad.234 overTime ("0000" -> citationsWithoutYear: 1, 162 view months, 163 download months) on both surfaces', async () => {
    initServices([
      DRYAD_234,
      {
        match: dataCite(`/dois/${encodeURIComponent('10.5061/dryad.234')}`),
        respond: singleDoiResponse('10.5061/dryad.234', {
          citationsOverTime: DRYAD_234_CITATIONS,
          viewsOverTime: DRYAD_234_VIEWS,
          downloadsOverTime: DRYAD_234_DOWNLOADS,
        }),
      },
    ]);
    const result = await runToolContract(getWorkTool, {
      doi: '10.5061/dryad.234',
      include_over_time: 'true',
    } as unknown as z.input<typeof getWorkTool.input>);
    const out = output(result);
    expect(out.overTime?.citationsWithoutYear).toBe(1);
    expect(out.overTime?.citations).toHaveLength(11);
    expect(out.overTime?.views).toHaveLength(162);
    expect(out.overTime?.downloads).toHaveLength(163);

    const text = contentText(result);
    expect(text).toContain('## Over time');
    expect(text).toContain('**Citations without year:** 1');
    expect(text).toContain('2015: 1');
    expect(text).toContain('2026: 54');
    expect(text).toContain('2010-11: 95');
    expect(text).toContain('2023-11: 1,716');
    expect(text).toContain('2026-11: 608');
    expect(text).toContain('2010-11: 88');
    expect(text).toContain('2026-11: 207');
  });

  it('returns empty arrays without citationsWithoutYear for a sparse record and discloses all three series cleanly', async () => {
    const doi = '10.57967/hf/12846';
    initServices([
      {
        match: dataCite('/dois'),
        respond: recordPage(doi, { titles: [{ title: 'Sparse dataset' }] }),
      },
      {
        match: dataCite(`/dois/${encodeURIComponent(doi)}`),
        respond: singleDoiResponse(doi, {
          citationsOverTime: [],
          viewsOverTime: [],
          downloadsOverTime: [],
        }),
      },
    ]);
    const result = await runToolContract(getWorkTool, { doi, include_over_time: true });
    expect(output(result).overTime).toStrictEqual({ citations: [], views: [], downloads: [] });
    const text = contentText(result);
    expect(text).toContain('## Over time');
    expect(text).toContain('**Citations by year:** no yearly series reported');
    expect(text).toContain('**Views by month:** no monthly series reported');
    expect(text).toContain('**Downloads by month:** no monthly series reported');
    expect(text).not.toContain('Citations without year');
  });

  it('encodes # and literal % DOIs for /dois/{doi} and never calls /dois/{doi} on found: false', async () => {
    for (const doi of [
      '10.15475/dhz/kfn/1914/1/2#page-8',
      '10.18716/nmrshiftdb2/60004113/mrc_methanol-d4%20%28cd3od%29',
    ]) {
      const { http } = initServices([
        {
          match: dataCite('/dois'),
          respond: recordPage(doi, { titles: [{ title: 'Special DOI' }] }),
        },
        {
          match: dataCite(`/dois/${encodeURIComponent(doi)}`),
          respond: singleDoiResponse(doi, {
            citationsOverTime: [{ year: '2025', total: 2 }],
            viewsOverTime: [],
            downloadsOverTime: [],
          }),
        },
      ]);
      const result = await runToolContract(getWorkTool, { doi, include_over_time: true });
      expect(output(result).overTime?.citations).toEqual([{ year: 2025, total: 2 }]);
      expect(requestUrls(http).map((u) => u.pathname)).toEqual([
        '/dois',
        `/dois/${encodeURIComponent(doi)}`,
      ]);
      teardownServices();
    }

    // found: false never calls /dois/{doi}
    const crossref = '10.1038/nature12373';
    const { http } = initServices([
      { match: dataCite('/dois'), respond: json(emptyDoiList()) },
      { match: doiRa(crossref), respond: fixtureResponse('doi-ra/crossref.json') },
    ]);
    const miss = await runToolContract(getWorkTool, { doi: crossref, include_over_time: true });
    expect(output(miss)).toMatchObject({ found: false, missReason: 'other_agency' });
    expect(output(miss)).not.toHaveProperty('overTime');
    expect(http.calls).toHaveLength(2);
    expect(
      requestUrls(http).every((u) => u.pathname !== `/dois/${encodeURIComponent(crossref)}`),
    ).toBe(true);
  });

  it('works with sections and list/offset without adding overTime to sections, and serves repeat/paged calls from cache with 0 extra requests', async () => {
    const doi = '10.5555/paged-ot';
    const { http, cache } = initServices([
      {
        match: dataCite('/dois'),
        respond: recordPage(doi, {
          titles: [{ title: 'Paged work' }],
          creators: Array.from({ length: 105 }, (_, i) => ({ name: `Author ${i}` })),
        }),
      },
      {
        match: dataCite(`/dois/${encodeURIComponent(doi)}`),
        respond: singleDoiResponse(doi, {
          citationsOverTime: [{ year: '2026', total: 9 }],
          viewsOverTime: [{ yearMonth: '2026-01', total: 12 }],
          downloadsOverTime: [],
        }),
      },
    ]);

    // 1. With sections: ['creators'] — overTime returns without appearing in sections echo
    const first = await runToolContract(getWorkTool, {
      doi,
      sections: ['creators'],
      include_over_time: true,
    });
    expect(output(first).sections).toEqual(['creators']);
    expect(output(first).overTime).toStrictEqual({
      citations: [{ year: 2026, total: 9 }],
      views: [{ yearMonth: '2026-01', total: 12 }],
      downloads: [],
    });
    expect(contentText(first)).toContain('## Over time');
    expect(http.calls).toHaveLength(2);
    // Raw single-DOI response must NOT enter shared HTTP cache.
    expect(cache.get(`${DATACITE}/dois/${encodeURIComponent(doi)}`)).toBeUndefined();

    // 2. Paging creators at offset 100 with include_over_time: true makes 0 additional HTTP requests!
    const paged = await runToolContract(getWorkTool, {
      doi,
      list: 'creators',
      offset: 100,
      include_over_time: true,
    });
    expect(output(paged).listPage).toEqual({ list: 'creators', offset: 100, total: 105 });
    expect(output(paged).creators).toHaveLength(5);
    expect(output(paged).overTime).toStrictEqual({
      citations: [{ year: 2026, total: 9 }],
      views: [{ yearMonth: '2026-01', total: 12 }],
      downloads: [],
    });
    expect(http.calls).toHaveLength(2);

    // 3. Rejects 'overTime' as a section name
    const bad = await runToolContract(getWorkTool, { doi, sections: ['overTime'] });
    expect(toolError(bad).code).toBe(JsonRpcErrorCode.InvalidParams);
  });

  it('degrades to record + composed notice (coexisting with polygon notices) on failure or saturation, without caching', async () => {
    const doi = '10.5555/degrade-both';
    let fail = true;
    const { http } = initServices([
      {
        match: dataCite('/dois'),
        respond: recordPage(doi, {
          titles: [{ title: 'Malformed geo work' }],
          geoLocations: [
            { geoLocationPolygon: [{ polygonPoint: { pointLatitude: 'bad', pointLongitude: 1 } }] },
            { geoLocationPlace: 'Alps' },
          ],
        }),
      },
      {
        match: dataCite(`/dois/${encodeURIComponent(doi)}`),
        respond: () =>
          fail
            ? json({ errors: [{ status: '503' }] }, { status: 503 })
            : singleDoiResponse(doi, {
                citationsOverTime: [{ year: '2026', total: 3 }],
                viewsOverTime: [],
                downloadsOverTime: [],
              }),
      },
    ]);

    // Both malformed-polygon and over-time degradation notices coexist!
    const degraded = await runToolContract(getWorkTool, { doi, include_over_time: true });
    expect(degraded.isError).not.toBe(true);
    expect(output(degraded)).not.toHaveProperty('overTime');
    expect(output(degraded)).toMatchObject({
      found: true,
      notice: expect.stringContaining('1 malformed geographic polygon(s) omitted'),
    });
    expect(output(degraded).notice).toContain('Over-time series omitted');
    expect(contentText(degraded)).toContain('1 malformed geographic polygon(s) omitted');
    expect(contentText(degraded)).toContain('Over-time series omitted');
    expect(contentText(degraded)).not.toContain('## Over time');
    expect(getDataCiteService().overTimeCache.get(doi)).toBeUndefined();

    // When sections omits geoLocations, only the over-time notice appears.
    const noGeo = await runToolContract(getWorkTool, {
      doi,
      sections: ['creators'],
      include_over_time: true,
    });
    expect(output(noGeo).notice).not.toContain('malformed');
    expect(output(noGeo).notice).toContain('Over-time series omitted');

    // Failure was not cached: next call recovers once upstream answers 200.
    fail = false;
    const recovered = await runToolContract(getWorkTool, { doi, include_over_time: true });
    expect(output(recovered).overTime?.citations).toEqual([{ year: 2026, total: 3 }]);
    expect(output(recovered).notice).toBe(
      '1 malformed geographic polygon(s) omitted because they contain incomplete or invalid coordinates; other valid geographic fields are retained.',
    );
    expect(
      http.calls.filter((c) => new URL(c.request.url).pathname.startsWith('/dois/')),
    ).toHaveLength(3);
  });

  it('discloses concurrency saturation through notice when 2 optional over-time fetches are already in flight', async () => {
    const releases: Array<() => void> = [];
    let notifyBothStarted: (() => void) | undefined;
    const bothStarted = new Promise<void>((resolve) => {
      notifyBothStarted = resolve;
    });
    initServices([
      {
        match: dataCite('/dois'),
        respond: (req) => {
          const q = new URL(req.url).searchParams.get('query') ?? '';
          const doi = /doi:"([^"]+)"/.exec(q)?.[1] ?? '10.5555/sat';
          return recordPage(doi, { titles: [{ title: `Work ${doi}` }] });
        },
      },
      {
        match: (req) => new URL(req.url).pathname.startsWith('/dois/10.5555%2Fsat-'),
        respond: () =>
          new Promise<Response>((resolve) => {
            releases.push(() =>
              resolve(
                singleDoiResponse('10.5555/sat', {
                  citationsOverTime: [{ year: '2026', total: 1 }],
                  viewsOverTime: [],
                  downloadsOverTime: [],
                }),
              ),
            );
            if (releases.length === 2) notifyBothStarted?.();
          }),
      },
    ]);
    const p1 = runToolContract(getWorkTool, { doi: '10.5555/sat-1', include_over_time: true });
    const p2 = runToolContract(getWorkTool, { doi: '10.5555/sat-2', include_over_time: true });
    await bothStarted;
    const p3 = await runToolContract(getWorkTool, {
      doi: '10.5555/sat-3',
      include_over_time: true,
    });
    expect(p3.isError).not.toBe(true);
    expect(output(p3)).not.toHaveProperty('overTime');
    expect(output(p3).notice).toContain('concurrency capacity');
    expect(contentText(p3)).toContain('concurrency capacity');
    for (const release of releases) release();
    await Promise.all([p1, p2]);
  });

  it('propagates caller cancellation and rate_limited from /dois/{doi} as tool errors instead of degrading', async () => {
    const doi = '10.5555/err-ot';
    // 1. Rate limited
    {
      initServices([
        { match: dataCite('/dois'), respond: recordPage(doi, { titles: [{ title: 'Work' }] }) },
        { match: dataCite(`/dois/${encodeURIComponent(doi)}`), respond: rateLimitResponse() },
      ]);
      const result = await runToolContract(getWorkTool, { doi, include_over_time: true });
      const error = toolError(result);
      expect(error.code).toBe(JsonRpcErrorCode.RateLimited);
      expect(error.data).toMatchObject({ reason: 'rate_limited', retryable: true });
      teardownServices();
    }

    // 2. Caller cancellation during /dois/{doi}
    {
      const controller = new AbortController();
      initServices([
        { match: dataCite('/dois'), respond: recordPage(doi, { titles: [{ title: 'Work' }] }) },
        {
          match: dataCite(`/dois/${encodeURIComponent(doi)}`),
          respond: () => {
            controller.abort(new DOMException('Over-time cancelled.', 'AbortError'));
            return Promise.reject(controller.signal.reason);
          },
        },
      ]);
      const result = await runToolContract(
        getWorkTool,
        { doi, include_over_time: true },
        { context: { signal: controller.signal } },
      );
      expect(toolError(result).code).toBe(JsonRpcErrorCode.RequestCancelled);
      expect(contentText(result)).toContain('Over-time cancelled.');
    }
  });
});
