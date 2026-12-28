/**
 * @fileoverview Tests for the raw DataCite → output mappers: recorded search
 * rows, the full dryad.234 record, repository accounts, list caps, dropped
 * incomplete entries, and sparse records whose absent values must stay absent.
 * @module tests/services/datacite/mappers.test
 */

import { escapeMarkdownInline } from '@cyanheads/mcp-ts-core/utils';
import { describe, expect, it } from 'vitest';
import { flattenInline, tableCell } from '@/mcp-server/tools/definitions/_text.js';
import {
  firstTitle,
  mapOverTime,
  mapRepository,
  mapWork,
  mapWorkRow,
  publicationYear,
  RECORD_LIST_CAPS,
} from '@/services/datacite/mappers.js';
import type {
  RawClientResource,
  RawDoiAttributes,
  RawDoiList,
  RawDoiResource,
  RawProviderResource,
  RawRepositoryList,
} from '@/services/datacite/types.js';
import { fixtureJson } from '../../helpers/fixtures.js';

const record = (attributes: RawDoiAttributes, client?: string): RawDoiResource => ({
  id: attributes.doi ?? '10.5555/constructed',
  type: 'dois',
  attributes,
  ...(client && { relationships: { client: { data: { id: client, type: 'clients' } } } }),
});

const clientsOf = (list: RawDoiList) =>
  new Map((list.included ?? []).map((client) => [client.id, client]));

describe('mapWorkRow', () => {
  it('normalizes title and snippet before the surrogate-safe snippet cap', () => {
    const row = mapWorkRow(
      record({
        titles: [{ title: '<em>A</em> &amp; B' }],
        descriptions: [{ description: `<p>${'a'.repeat(299)}&#x1f600;tail</p>` }],
      }),
      new Map(),
    );
    expect(row.title).toBe('A & B');
    expect(row.descriptionSnippet).toBe(`${'a'.repeat(299)}…`);
  });
  const page = fixtureJson<RawDoiList>('datacite/works/search-glacier.json');

  it('maps a recorded search hit, with repository and provider from the included client', () => {
    expect(mapWorkRow(page.data[0] as RawDoiResource, clientsOf(page))).toEqual({
      doi: '10.48580/dgwv7',
      title: 'Cryptocalciella – a new Mortierellaceae genus from Alpine glacier forefields',
      creators: [
        'Mandolini, Edoardo',
        'Szedlacsek, Sophie',
        'Abramczyk, Beniamin',
        'Szucs, Attila',
        'Staykova, Anastasiya',
      ],
      creatorCount: 10,
      publicationYear: 2026,
      resourceTypeGeneral: 'Dataset',
      resourceType: 'Dataset',
      publisher: 'Plazi',
      repositoryId: 'gbif.col',
      repositoryName: 'The Catalogue of Life',
      providerId: 'gbif',
      licenses: [],
      citationCount: 0,
      viewCount: 0,
      downloadCount: 0,
      versionCount: 1,
      landingUrl: 'https://www.checklistbank.org/dataset/314394',
    });
  });

  it('never derives the provider from the repository id prefix', () => {
    const row = mapWorkRow(page.data[0] as RawDoiResource, new Map());
    expect(row.repositoryId).toBe('gbif.col');
    expect(row).not.toHaveProperty('providerId');
    expect(row).not.toHaveProperty('repositoryName');
  });

  it('keeps every absent value absent on a sparse record, counts included', () => {
    expect(mapWorkRow({ id: '10.5555/SPARSE', type: 'dois', attributes: {} }, new Map())).toEqual({
      doi: '10.5555/sparse',
      creators: [],
      creatorCount: 0,
      licenses: [],
    });
  });

  it('keeps a reported zero count and omits a count DataCite did not report', () => {
    const row = mapWorkRow(
      record({ citationCount: 0, viewCount: null, downloadCount: 3 }),
      new Map(),
    );
    expect(row).toMatchObject({ citationCount: 0, downloadCount: 3 });
    expect(row).not.toHaveProperty('viewCount');
    expect(row).not.toHaveProperty('versionCount');
  });

  it('reads created, and leaves a blank or missing one absent', () => {
    expect(mapWorkRow(record({ created: '2011-08-26T08:33:28Z' }), new Map()).created).toBe(
      '2011-08-26T08:33:28Z',
    );
    expect(mapWorkRow(record({ created: '  ' }), new Map())).not.toHaveProperty('created');
    expect(mapWorkRow(record({ created: null }), new Map())).not.toHaveProperty('created');
  });

  it('skips blank titles, names, and license ids and reads the publisher object form', () => {
    const row = mapWorkRow(
      record({
        doi: '10.5555/X',
        titles: [{ title: '  ' }, { title: ' Second title ' }],
        creators: [{ name: '' }, { name: 'Carberry, Josiah' }],
        publisher: { name: 'Dryad', publisherIdentifier: 'https://ror.org/00x6h5n95' },
        rightsList: [{ rightsIdentifier: '' }, { rightsIdentifier: 'cc-by-4.0' }, { rights: 'x' }],
        publicationYear: '2019',
        version: '2',
        citationCount: 7,
      }),
      new Map(),
    );
    expect(row).toMatchObject({
      doi: '10.5555/x',
      title: 'Second title',
      creators: ['Carberry, Josiah'],
      creatorCount: 1,
      publisher: 'Dryad',
      licenses: ['cc-by-4.0'],
      publicationYear: 2019,
      version: '2',
      citationCount: 7,
    });
  });

  it('snips the first abstract, else the first description, to 300 characters', () => {
    const long = `${'word '.repeat(70)}tail`;
    const withAbstract = mapWorkRow(
      record({
        descriptions: [
          { description: 'Series note', descriptionType: 'SeriesInformation' },
          { description: '   ', descriptionType: 'Abstract' },
          { description: long, descriptionType: 'Abstract' },
        ],
      }),
      new Map(),
    );
    expect(withAbstract.descriptionSnippet).toBe(`${long.slice(0, 300).trimEnd()}…`);
    const fallback = mapWorkRow(
      record({ descriptions: [{ description: '' }, { description: 'Methods only.' }] }),
      new Map(),
    );
    expect(fallback.descriptionSnippet).toBe('Methods only.');
    const exact = mapWorkRow(
      record({ descriptions: [{ description: 'x'.repeat(300) }] }),
      new Map(),
    );
    expect(exact.descriptionSnippet).toBe('x'.repeat(300));
  });

  it('never splits a surrogate pair at the snippet boundary', () => {
    const row = mapWorkRow(
      record({ descriptions: [{ description: `${'a'.repeat(299)}\u{1F600}${'b'.repeat(10)}` }] }),
      new Map(),
    );
    expect(row.descriptionSnippet).toBe(`${'a'.repeat(299)}…`);
  });
});

describe('publicationYear', () => {
  it('reads numbers and numeric strings, and leaves non-years absent', () => {
    expect(publicationYear({ publicationYear: 2009 })).toBe(2009);
    expect(publicationYear({ publicationYear: '2009' })).toBe(2009);
    expect(publicationYear({ publicationYear: ' 2009 ' })).toBe(2009);
    expect(publicationYear({ publicationYear: null })).toBeUndefined();
    expect(publicationYear({})).toBeUndefined();
    expect(publicationYear({ publicationYear: 'n.d.' })).toBeUndefined();
    expect(publicationYear({ publicationYear: '2009.5' })).toBeUndefined();
    expect(publicationYear({ publicationYear: 2009.5 })).toBeUndefined();
  });

  it.each(['', '  ', '1e3', '0x7D9'])(
    'leaves the non-digit year string %j absent instead of converting it',
    (value) => {
      expect(publicationYear({ publicationYear: value })).toBeUndefined();
    },
  );
});

describe('mapWork', () => {
  it('maps the captured polygon-only geometry before selected-list counting', () => {
    const captured = fixtureJson<RawDoiList>('datacite/works/polygon-1223849.json');
    const mapped = mapWork(captured.data[0]!, undefined, { list: 'geoLocations', offset: 0 });
    expect(mapped.work.geoLocations).toEqual([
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
    ]);
    expect(mapped.listPage).toEqual({ list: 'geoLocations', offset: 0, total: 1 });
    expect(mapped.omittedGeoLocationPolygons).toBe(0);
  });
  const list = fixtureJson<RawDoiList>('datacite/works/record-dryad-234.json');
  const raw = list.data[0] as RawDoiResource;
  const client = list.included?.[0] as RawClientResource;

  it('maps the recorded dryad.234 record, normalizing affiliation and publisher ROR IDs', () => {
    const { doi, work, truncatedLists } = mapWork(raw, client);
    expect(doi).toBe('10.5061/dryad.234');
    expect(truncatedLists).toEqual([]);
    expect(work).toMatchObject({
      doiUrl: 'https://doi.org/10.5061/dryad.234',
      landingUrl: 'https://datadryad.org/dataset/doi:10.5061/dryad.234',
      titles: [{ title: 'Data from: Towards a worldwide wood economics spectrum' }],
      publisher: { name: 'Dryad', rorId: '00x6h5n95' },
      publicationYear: 2009,
      resourceTypeGeneral: 'Dataset',
      resourceType: 'dataset',
      version: '5',
      language: 'en',
      rights: [
        {
          rights: 'Creative Commons Zero v1.0 Universal',
          rightsUri: 'https://creativecommons.org/publicdomain/zero/1.0/legalcode',
          rightsIdentifier: 'cc0-1.0',
        },
      ],
      metadataLicense: 'CC0-1.0',
      sizes: ['2123413 bytes'],
      formats: [],
      formatCounts: {},
      alternateIdentifiers: [],
      relatedIdentifiers: [
        {
          relationType: 'IsCitedBy',
          relatedIdentifier: '10.1111/j.1461-0248.2009.01285.x',
          relatedIdentifierType: 'DOI',
        },
      ],
      relatedIdentifierCounts: { IsCitedBy: 1 },
      relatedItems: [],
      counts: {
        citationCount: 264,
        referenceCount: 1,
        versionCount: 0,
        versionOfCount: 0,
        partCount: 1,
        partOfCount: 0,
        viewCount: 56788,
        downloadCount: 21834,
      },
      repository: { repositoryId: 'dryad.dryad', name: 'DRYAD', providerId: 'dryad' },
      registered: '2010-06-08T02:26:02Z',
      created: '2011-11-22T17:26:55Z',
      updated: '2026-01-27T16:21:55Z',
      schemaVersion: 'http://datacite.org/schema/kernel-4',
    });
    expect(work.creators).toHaveLength(10);
    expect(work.creators[0]).toEqual({
      name: 'Zanne, Amy E.',
      nameType: 'Personal',
      givenName: 'Amy E.',
      familyName: 'Zanne',
      otherIdentifiers: [],
      affiliations: [{ name: 'University of Missouri–St. Louis', rorId: '037cnag11' }],
    });
    expect(work.contributors).toEqual([]);
    expect(work.dates).toHaveLength(3);
    expect(work.subjects).toHaveLength(4);
    expect(work.descriptions.map((d) => d.descriptionType)).toEqual(['Abstract', 'Other']);
    expect(work).not.toHaveProperty('contentUrls');
  });

  it('keeps the repository id without a name or provider when no client was included', () => {
    expect(mapWork(raw, undefined).work.repository).toEqual({ repositoryId: 'dryad.dryad' });
  });

  it('normalizes one checksum-valid ORCID iD per person and keeps every other identifier', () => {
    const { work } = mapWork(
      record({
        creators: [
          {
            givenName: 'Josiah',
            familyName: 'Carberry',
            nameIdentifiers: [
              { nameIdentifier: '0000-0002-1825-0098', nameIdentifierScheme: 'ORCID' },
              {
                nameIdentifier: 'https://orcid.org/0000-0002-1825-0097',
                nameIdentifierScheme: 'orcid',
              },
              { nameIdentifier: '0000-0002-1694-233X', nameIdentifierScheme: 'ORCID' },
              { nameIdentifier: '0000 0001 2281 955X', nameIdentifierScheme: 'ISNI' },
              { nameIdentifier: '  ' },
            ],
            affiliation: [
              {
                name: 'Brown University',
                affiliationIdentifier: 'https://ror.org/05gq02987',
                affiliationIdentifierScheme: 'ror',
              },
              {
                name: 'Elsewhere',
                affiliationIdentifier: 'https://ror.org/05gq02987',
                affiliationIdentifierScheme: 'GRID',
              },
              {
                name: '',
                affiliationIdentifier: 'https://ror.org/05gq02987',
                affiliationIdentifierScheme: 'ROR',
              },
            ],
          },
          { name: '  ' },
        ],
        contributors: [{ name: 'Data Manager', contributorType: 'DataManager' }],
      }),
      undefined,
    );
    expect(work.creators).toEqual([
      {
        name: 'Josiah Carberry',
        givenName: 'Josiah',
        familyName: 'Carberry',
        orcid: '0000-0002-1825-0097',
        otherIdentifiers: [
          { identifier: '0000-0002-1825-0098', scheme: 'ORCID' },
          { identifier: '0000-0002-1694-233X', scheme: 'ORCID' },
          { identifier: '0000 0001 2281 955X', scheme: 'ISNI' },
        ],
        affiliations: [{ name: 'Brown University', rorId: '05gq02987' }, { name: 'Elsewhere' }],
      },
    ]);
    expect(work.contributors).toEqual([
      {
        name: 'Data Manager',
        contributorType: 'DataManager',
        otherIdentifiers: [],
        affiliations: [],
      },
    ]);
  });

  it('caps long lists, reporting each full count, and leaves a list at its cap untruncated', () => {
    const many = <T>(n: number, make: (i: number) => T): T[] =>
      Array.from({ length: n }, (_, i) => make(i));
    const { work, truncatedLists } = mapWork(
      record({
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
        subjects: many(101, (i) => ({ subject: `Subject ${i}` })),
        fundingReferences: many(100, (i) => ({ funderName: `Funder ${i}` })),
        geoLocations: many(60, (i) => ({ geoLocationPlace: `Place ${i}` })),
      }),
      undefined,
    );
    expect(truncatedLists).toEqual([
      { field: 'creators', shown: 100, total: 120, nextOffset: 100 },
      { field: 'subjects', shown: 100, total: 101, nextOffset: 100 },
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
    expect(work.creators).toHaveLength(RECORD_LIST_CAPS.creators);
    expect(work.contributors).toHaveLength(100);
    expect(work.fundingReferences).toHaveLength(100);
    expect(work.relatedIdentifiers).toHaveLength(100);
    expect(work.relatedIdentifierCounts).toEqual({ IsPartOf: 65, Cites: 65 });
    expect(work.relatedItems).toHaveLength(25);
    expect(work.geoLocations).toHaveLength(50);
  });

  describe('relatedIdentifiers by relation type', () => {
    /** An irregular interleave, with depositor spellings outside the vocabulary mixed in. */
    const typeAt = (i: number) =>
      i % 7 === 0 ? 'IsCitedBy' : i % 5 === 0 ? 'isPartOf' : i % 3 === 0 ? 'HasPart' : 'Cites';
    /** `count` entries typed by `typeAt`, then one Other and one blank-identifier Reviews. */
    const deposit = (count: number) =>
      record({
        relatedIdentifiers: [
          ...Array.from({ length: count }, (_, i) => ({
            relationType: typeAt(i),
            relatedIdentifier: `10.5555/r${i}`,
          })),
          { relationType: 'Other', relatedIdentifier: '10.5555/other' },
          { relationType: 'Reviews', relatedIdentifier: '  ' },
        ],
      });
    const mixed = deposit(250);
    const ids = (entries: Array<{ relatedIdentifier: string }> | undefined) =>
      (entries ?? []).map((r) => r.relatedIdentifier);

    it('continues each vocabulary type past the capped prefix from exactly its shown count', () => {
      const { work, truncatedLists } = mapWork(mixed, undefined);
      const entry = truncatedLists.find((t) => t.field === 'relatedIdentifiers');
      const prefix = work.relatedIdentifiers;
      // Every valid entry in deposit order: the blank-identifier Reviews entry is not one.
      const deposited = (mixed.attributes.relatedIdentifiers ?? []).filter((r) =>
        r.relatedIdentifier?.trim(),
      );
      expect(entry).toMatchObject({ shown: 100, total: 251, nextOffset: 100 });
      // Every type with entries past the cap, in relatedIdentifierCounts order; isPartOf is depositor
      // spelling no relation_types value matches, so it gets no per-type continuation.
      expect(Object.keys(work.relatedIdentifierCounts)).toEqual([
        'IsCitedBy',
        'Cites',
        'HasPart',
        'isPartOf',
        'Other',
      ]);
      expect(work.relatedIdentifierCounts).toEqual({
        IsCitedBy: 36,
        Cites: 114,
        HasPart: 58,
        isPartOf: 42,
        Other: 1,
      });
      // The first 100 deposits hold 15 IsCitedBy, 45 Cites, 23 HasPart, and no Other.
      expect(entry?.byRelationType).toEqual([
        { relationType: 'IsCitedBy', shown: 15, total: 36, nextOffset: 15 },
        { relationType: 'Cites', shown: 45, total: 114, nextOffset: 45 },
        { relationType: 'HasPart', shown: 23, total: 58, nextOffset: 23 },
        { relationType: 'Other', shown: 0, total: 1, nextOffset: 0 },
      ]);
      for (const typed of entry?.byRelationType ?? []) {
        const inPrefix = ids(prefix.filter((r) => r.relationType === typed.relationType));
        const ofType = deposited
          .filter((r) => r.relationType === typed.relationType)
          .map((r) => r.relatedIdentifier);
        expect(inPrefix).toHaveLength(typed.shown);
        const page = mapWork(mixed, undefined, {
          list: 'relatedIdentifiers',
          offset: typed.nextOffset,
          relationTypes: [typed.relationType],
        });
        const filteredAll = mapWork(mixed, undefined, {
          list: 'relatedIdentifiers',
          offset: 0,
          relationTypes: [typed.relationType],
        });
        // The shown prefix is exactly the first `shown` entries of the filtered list, so the
        // continuation neither repeats nor skips one.
        expect(ids(filteredAll.work.relatedIdentifiers).slice(0, typed.shown)).toEqual(inPrefix);
        expect(ids(page.work.relatedIdentifiers)[0]).toBe(ofType[typed.shown]);
        expect(page.listPage).toMatchObject({
          list: 'relatedIdentifiers',
          relationTypes: [typed.relationType],
          offset: typed.nextOffset,
          total: typed.total,
        });
      }
    });

    it('filters before paging, in deposit order, and leaves the counts and other lists whole', () => {
      // 400 deposits hold 149 HasPart or IsCitedBy entries: more than one page from offset 30.
      const long = deposit(400);
      const all = mapWork(long, undefined);
      const selection = {
        list: 'relatedIdentifiers',
        relationTypes: ['HasPart', 'IsCitedBy'],
      } as const;
      const page = mapWork(long, undefined, { ...selection, offset: 30 });
      const expected = Array.from({ length: 400 }, (_, i) => i)
        .filter((i) => typeAt(i) === 'HasPart' || typeAt(i) === 'IsCitedBy')
        .map((i) => `10.5555/r${i}`);
      expect(expected).toHaveLength(149);
      expect(ids(page.work.relatedIdentifiers)).toEqual(expected.slice(30, 130));
      expect(page.listPage).toEqual({ ...selection, offset: 30, total: 149, nextOffset: 130 });
      expect(page.work.relatedIdentifierCounts).toEqual(all.work.relatedIdentifierCounts);
      expect(page.truncatedLists).toEqual([]);
      // The second page continues the filtered list from nextOffset to its end.
      const second = mapWork(long, undefined, { ...selection, offset: 130 });
      expect(ids(second.work.relatedIdentifiers)).toEqual(expected.slice(130));
      expect(second.listPage).toEqual({ ...selection, offset: 130, total: 149 });
      const none = mapWork(mixed, undefined, {
        list: 'relatedIdentifiers',
        offset: 0,
        relationTypes: ['IsDerivedFrom'],
      });
      expect(none.work.relatedIdentifiers).toEqual([]);
      expect(none.listPage).toEqual({
        list: 'relatedIdentifiers',
        relationTypes: ['IsDerivedFrom'],
        offset: 0,
        total: 0,
      });
    });
  });

  it('drops list entries missing their identifying field and counts only the kept relations', () => {
    const { work } = mapWork(
      record({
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
        fundingReferences: [
          { funderName: '', awardNumber: '1' },
          { funderName: 'NSF', awardNumber: '2' },
        ],
        dates: [
          { date: '2020', dateType: '' },
          { date: '2021', dateType: 'Issued' },
        ],
        relatedItems: [{ relatedItemType: 'Book' }, { relationType: 'IsPublishedIn' }],
        identifiers: [
          { identifier: 'abc', identifierType: '' },
          { identifier: 'ark:/1/2', identifierType: 'ARK' },
        ],
        rightsList: [{ rights: ' ', rightsUri: null }, { rightsUri: 'https://example.org/l' }],
        titles: [{ title: '' }, { title: 'Kept', lang: 'en' }],
        subjects: [{ subject: '' }, { subject: 'Glaciology', subjectScheme: 'Keywords' }],
        descriptions: [{ description: ' ' }],
        sizes: ['', '1 MB'],
        formats: [' ', 'text/csv'],
      }),
      undefined,
    );
    expect(work.relatedIdentifiers).toEqual([
      { relationType: 'Cites', relatedIdentifier: '10.5555/kept', relatedIdentifierType: 'DOI' },
    ]);
    expect(work.relatedIdentifierCounts).toEqual({ Cites: 1 });
    expect(work.fundingReferences).toEqual([{ funderName: 'NSF', awardNumber: '2' }]);
    expect(work.dates).toEqual([{ date: '2021', dateType: 'Issued' }]);
    expect(work.relatedItems).toEqual([{ relationType: 'IsPublishedIn' }]);
    expect(work.alternateIdentifiers).toEqual([{ identifier: 'ark:/1/2', identifierType: 'ARK' }]);
    expect(work.rights).toEqual([{ rightsUri: 'https://example.org/l' }]);
    expect(work.titles).toEqual([{ title: 'Kept', lang: 'en' }]);
    expect(work.subjects).toEqual([{ subject: 'Glaciology', scheme: 'Keywords' }]);
    expect(work.descriptions).toEqual([]);
    expect(work.sizes).toEqual(['1 MB']);
    expect(work.formats).toEqual(['text/csv']);
  });

  describe('relatedItems', () => {
    const recorded = fixtureJson<RawDoiList>('datacite/works/related-items.json');
    const itemsOf = (doi: string) => {
      const raw = recorded.data.find((r) => r.id === doi);
      if (!raw) throw new Error(`No recorded record for ${doi}.`);
      return mapWork(raw, undefined).work.relatedItems;
    };
    /** A recorded related person: given and family names, no identifiers or affiliations. */
    const person = (familyName: string, givenName: string, extra: Record<string, string> = {}) => ({
      name: `${familyName}, ${givenName}`,
      ...extra,
      givenName,
      familyName,
      otherIdentifiers: [],
      affiliations: [],
    });

    it('carries the recorded volume, issue, number, pages, publisher, year, and people', () => {
      expect(itemsOf('10.15162/rde.v2i2.2688')).toStrictEqual([
        {
          relationType: 'IsPublishedIn',
          relatedItemType: 'Journal',
          identifier: '3103-845X',
          identifierType: 'ISSN',
          title: 'Rassegna di Diritto dell’Economia',
          volume: '2',
          issue: '2',
          firstPage: '133',
          lastPage: '161',
        },
      ]);
      expect(itemsOf('10.3205/000367')).toStrictEqual([
        {
          relationType: 'IsPublishedIn',
          relatedItemType: 'Journal',
          identifier: '1612-3174',
          identifierType: 'ISSN',
          title: 'GMS German Medical Science',
          volume: '24',
          number: 'Doc14',
          numberType: 'Article',
          publicationYear: 2026,
        },
      ]);
      expect(itemsOf('10.83394/978-3-913202-00-6_011')).toStrictEqual([
        {
          relationType: 'IsPublishedIn',
          relatedItemType: 'Book',
          identifier: '10.83394/978-3-913202-00-6',
          identifierType: 'DOI',
          title: 'Journalists in Fiction',
          publisher: 'Freiburg University Publishing',
          publicationYear: 2026,
          creators: [person('Korte', 'Barbara'), person('Valverde', 'Beatriz')],
        },
      ]);
      expect(itemsOf('10.11588/edition.klee.klee_korr_fk_340106')).toStrictEqual([
        {
          relationType: 'IsVariantFormOf',
          relatedItemType: 'Text',
          title: 'Familienkorrespondenz Klee: Brief von Felix Klee an Lily Klee und Paul Klee',
          publicationYear: 1934,
          creators: [person('Klee', 'Felix', { nameType: 'Personal' })],
          contributors: [
            person('Klee', 'Lily', { nameType: 'Personal', contributorType: 'RelatedPerson' }),
            person('Klee', 'Paul', { nameType: 'Personal', contributorType: 'RelatedPerson' }),
          ],
        },
        {
          relationType: 'IsPartOf',
          relatedItemType: 'Text',
          identifier: 'urn:nbn:de:bsz:16-diglit-527578',
          identifierType: 'URN',
          title: 'Familienkorrespondenz Klee',
          creators: [
            {
              name: 'Unknown value (:none — never had a value, never will)',
              otherIdentifiers: [],
              affiliations: [],
            },
          ],
        },
      ]);
    });

    it.each([
      [2026, 2026],
      ['2026', 2026],
      [' 1934 ', 1934],
      [2026.5, undefined],
      ['2026a', undefined],
      ['n.d.', undefined],
      ['1e3', undefined],
      ['', undefined],
      [null, undefined],
      [Number.NaN, undefined],
      [Number.POSITIVE_INFINITY, undefined],
    ])('reads a related item publicationYear of %j as %j', (value, expected) => {
      const { work } = mapWork(
        record({ relatedItems: [{ relationType: 'IsPartOf', publicationYear: value }] }),
        undefined,
      );
      expect(work.relatedItems).toStrictEqual([
        { relationType: 'IsPartOf', ...(expected !== undefined && { publicationYear: expected }) },
      ]);
    });

    it('maps related people as record people and leaves undeposited fields absent', () => {
      const { work } = mapWork(
        record({
          relatedItems: [
            {
              relationType: 'IsPublishedIn',
              creators: [],
              contributors: [{ name: ' ' }],
              publisher: ' ',
              volume: '',
              titles: [],
            },
            {
              relationType: 'IsPartOf',
              volume: ' 12 ',
              number: '0',
              firstPage: '0:i',
              lastPage: '0:xviii',
              edition: '2nd',
              creators: [
                {
                  name: 'Carberry, Josiah',
                  nameType: 'Personal',
                  contributorType: 'Editor',
                  nameIdentifiers: [
                    {
                      nameIdentifier: 'https://orcid.org/0000-0002-1825-0097',
                      nameIdentifierScheme: 'ORCID',
                    },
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
                { name: '' },
              ],
              contributors: [
                { givenName: 'Lily', familyName: 'Klee', contributorType: 'RelatedPerson' },
                { name: 'Anon' },
              ],
            },
          ],
        }),
        undefined,
      );
      expect(work.relatedItems).toStrictEqual([
        { relationType: 'IsPublishedIn' },
        {
          relationType: 'IsPartOf',
          volume: '12',
          number: '0',
          firstPage: '0:i',
          lastPage: '0:xviii',
          edition: '2nd',
          creators: [
            {
              name: 'Carberry, Josiah',
              nameType: 'Personal',
              orcid: '0000-0002-1825-0097',
              otherIdentifiers: [{ identifier: '0000 0001 2281 955X', scheme: 'ISNI' }],
              affiliations: [{ name: 'Brown University', rorId: '05gq02987' }],
            },
          ],
          contributors: [
            {
              name: 'Lily Klee',
              givenName: 'Lily',
              familyName: 'Klee',
              contributorType: 'RelatedPerson',
              otherIdentifiers: [],
              affiliations: [],
            },
            { name: 'Anon', otherIdentifiers: [], affiliations: [] },
          ],
        },
      ]);
    });
  });

  it('counts a relation type named like an Object.prototype member as its own key', () => {
    const types = ['constructor', '__proto__', 'toString', 'constructor'];
    const { work } = mapWork(
      record({
        relatedIdentifiers: types.map((relationType, i) => ({
          relationType,
          relatedIdentifier: `10.5555/r${i}`,
          relatedIdentifierType: 'DOI',
        })),
      }),
      undefined,
    );
    expect(Object.entries(work.relatedIdentifierCounts)).toEqual([
      ['constructor', 2],
      ['__proto__', 1],
      ['toString', 1],
    ]);
    expect(Object.getPrototypeOf(work.relatedIdentifierCounts)).toBe(Object.prototype);
  });

  it('reads geolocations from numbers or numeric strings and drops ones with nothing usable', () => {
    const { work } = mapWork(
      record({
        geoLocations: [
          { geoLocationPoint: { pointLatitude: '46.5', pointLongitude: 8 } },
          {
            geoLocationBox: {
              westBoundLongitude: -10,
              eastBoundLongitude: '10',
              southBoundLatitude: 40,
              northBoundLatitude: 50,
            },
            geoLocationPlace: 'Alps',
          },
          {
            geoLocationBox: {
              westBoundLongitude: 1,
              eastBoundLongitude: 2,
              southBoundLatitude: '',
            },
          },
          { geoLocationPoint: { pointLatitude: 'north', pointLongitude: 8 } },
          { geoLocationPlace: '  ' },
        ],
      }),
      undefined,
    );
    expect(work.geoLocations).toEqual([
      { point: { latitude: 46.5, longitude: 8 } },
      { place: 'Alps', box: { west: -10, east: 10, south: 40, north: 50 } },
    ]);
  });

  it('accepts contentUrl as a string or a list, and a publisher as a plain string', () => {
    const single = mapWork(
      record({ contentUrl: 'https://x.org/a.csv', publisher: 'Dryad' }),
      undefined,
    );
    expect(single.work.contentUrls).toEqual(['https://x.org/a.csv']);
    expect(single.work.publisher).toEqual({ name: 'Dryad' });
    const listed = mapWork(
      record({ contentUrl: ['https://x.org/a', ' ', 'https://x.org/b'] }),
      undefined,
    );
    expect(listed.work.contentUrls).toEqual(['https://x.org/a', 'https://x.org/b']);
  });

  it('deduplicates trimmed non-blank formats in first-deposited order with prototype-safe formatCounts', () => {
    const { work } = mapWork(
      record({
        formats: [
          '  text/csv  ',
          '',
          '   ',
          'TEXT/CSV',
          'text/csv',
          'application/json',
          'TEXT/CSV',
        ],
      }),
      undefined,
    );
    expect(work.formats).toEqual(['text/csv', 'TEXT/CSV', 'application/json']);
    expect(work.formatCounts).toEqual({
      'text/csv': 2,
      'TEXT/CSV': 2,
      'application/json': 1,
    });

    const empty = mapWork(record({ formats: ['', '   '] }), undefined);
    expect(empty.work.formats).toEqual([]);
    expect(empty.work.formatCounts).toEqual({});

    const proto = mapWork(
      record({ formats: ['constructor', '__proto__', 'toString', 'constructor'] }),
      undefined,
    );
    expect(proto.work.formats).toEqual(['constructor', '__proto__', 'toString']);
    expect(Object.entries(proto.work.formatCounts)).toEqual([
      ['constructor', 2],
      ['__proto__', 1],
      ['toString', 1],
    ]);
    expect(Object.getPrototypeOf(proto.work.formatCounts)).toBe(Object.prototype);
  });

  it('caps and pages sizes at 100 and deduplicates Dataverse multi-file formats', () => {
    expect(RECORD_LIST_CAPS.sizes).toBe(100);

    // 10.25625/pvfzce shape: 632 sizes and 632 identical text/csv formats
    const pvfzce = mapWork(
      record({
        doi: '10.25625/pvfzce',
        sizes: Array.from({ length: 632 }, (_, i) => `${1000 + i}`),
        formats: Array.from({ length: 632 }, () => 'text/csv'),
      }),
      undefined,
    );
    expect(pvfzce.work.sizes).toHaveLength(100);
    expect(pvfzce.work.formats).toEqual(['text/csv']);
    expect(pvfzce.work.formatCounts).toEqual({ 'text/csv': 632 });
    expect(pvfzce.truncatedLists).toEqual([
      { field: 'sizes', shown: 100, total: 632, nextOffset: 100 },
    ]);

    // 10.7910/dvn/2rt5jc shape: 854 sizes, 3 distinct formats in first-deposited order
    const dvn2 = mapWork(
      record({
        doi: '10.7910/dvn/2rt5jc',
        sizes: Array.from({ length: 854 }, (_, i) => `${i + 1}`),
        formats: [
          ...Array.from({ length: 323 }, () => 'application/octet-stream'),
          ...Array.from({ length: 530 }, () => 'image/bmp'),
          'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
        ],
      }),
      undefined,
    );
    expect(dvn2.work.sizes).toHaveLength(100);
    expect(dvn2.work.formats).toEqual([
      'application/octet-stream',
      'image/bmp',
      'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    ]);
    expect(dvn2.work.formatCounts).toEqual({
      'application/octet-stream': 323,
      'image/bmp': 530,
      'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': 1,
    });
    expect(dvn2.truncatedLists).toEqual([
      { field: 'sizes', shown: 100, total: 854, nextOffset: 100 },
    ]);

    // Exact cap (100) stays untruncated; 101 valid entries with blanks page cleanly
    const exact = mapWork(
      record({ sizes: Array.from({ length: 100 }, (_, i) => `${i} B`) }),
      undefined,
    );
    expect(exact.work.sizes).toHaveLength(100);
    expect(exact.truncatedLists).toEqual([]);

    const withBlanks = record({
      sizes: [' ', ...Array.from({ length: 101 }, (_, i) => ` ${i} B `), ''],
    });
    const page2 = mapWork(withBlanks, undefined, { list: 'sizes', offset: 100 });
    expect(page2.work.sizes).toEqual(['100 B']);
    expect(page2.listPage).toEqual({ list: 'sizes', offset: 100, total: 101 });
    expect(page2.truncatedLists).toEqual([]);

    const past = mapWork(withBlanks, undefined, { list: 'sizes', offset: 101 });
    expect(past.work.sizes).toEqual([]);
    expect(past.listPage).toEqual({ list: 'sizes', offset: 101, total: 101 });
  });

  it('caps and pages contentUrls at 100, omitting when unselected and empty but returning [] when selected', () => {
    expect(RECORD_LIST_CAPS.contentUrls).toBe(100);

    // 10.57761/8dea-wf98 shape: 995 URLs
    const urls = Array.from({ length: 995 }, (_, i) => `https://redivis.test/t/${i}`);
    const many = record({ contentUrl: ['  ', ...urls, ''] });
    const capped = mapWork(many, undefined);
    expect(capped.work.contentUrls).toEqual(urls.slice(0, 100));
    expect(capped.truncatedLists).toEqual([
      { field: 'contentUrls', shown: 100, total: 995, nextOffset: 100 },
    ]);

    const page2 = mapWork(many, undefined, { list: 'contentUrls', offset: 100 });
    expect(page2.work.contentUrls).toEqual(urls.slice(100, 200));
    expect(page2.listPage).toEqual({
      list: 'contentUrls',
      offset: 100,
      total: 995,
      nextOffset: 200,
    });
    expect(page2.truncatedLists).toEqual([]);

    const past = mapWork(many, undefined, { list: 'contentUrls', offset: 995 });
    expect(past.work.contentUrls).toEqual([]);
    expect(past.listPage).toEqual({ list: 'contentUrls', offset: 995, total: 995 });

    // Exact cap (100) stays untruncated
    const exact = mapWork(record({ contentUrl: urls.slice(0, 100) }), undefined);
    expect(exact.work.contentUrls).toHaveLength(100);
    expect(exact.truncatedLists).toEqual([]);

    // Single string contentUrl selected at offset 0 and past end
    const single = record({ contentUrl: ' https://x.org/only.csv ' });
    expect(mapWork(single, undefined, { list: 'contentUrls', offset: 0 })).toMatchObject({
      work: { contentUrls: ['https://x.org/only.csv'] },
      listPage: { list: 'contentUrls', offset: 0, total: 1 },
    });
    expect(mapWork(single, undefined, { list: 'contentUrls', offset: 1 })).toMatchObject({
      work: { contentUrls: [] },
      listPage: { list: 'contentUrls', offset: 1, total: 1 },
    });

    // Absent / blank contentUrl: omitted when unselected, [] with listPage when selected
    const empty = record({ contentUrl: [' ', ''] });
    expect(mapWork(empty, undefined).work).not.toHaveProperty('contentUrls');
    const emptySelected = mapWork(empty, undefined, { list: 'contentUrls', offset: 0 });
    expect(emptySelected.work.contentUrls).toEqual([]);
    expect(emptySelected.listPage).toEqual({ list: 'contentUrls', offset: 0, total: 0 });
  });

  it('keeps a non-ROR publisher identifier out of rorId', () => {
    const { work } = mapWork(
      record({
        publisher: {
          name: 'Zenodo',
          publisherIdentifier: 'https://ror.org/01ggx4157',
          publisherIdentifierScheme: 'Wikidata',
        },
      }),
      undefined,
    );
    expect(work.publisher).toEqual({ name: 'Zenodo' });
  });
});

describe('mapRepository', () => {
  const accounts = fixtureJson<RawRepositoryList>('datacite/repositories/ids-ethz-wgms-dryad.json');

  it('maps a recorded account, omitting what it does not declare', () => {
    const dryad = accounts.data.find((a) => a.id === 'dryad.dryad') as RawClientResource;
    expect(mapRepository(dryad)).toEqual({
      repositoryId: 'dryad.dryad',
      name: 'DRYAD',
      providerId: 'dryad',
      clientType: 'repository',
      repositoryTypes: [],
      certificates: [],
      subjects: [],
      language: [],
      url: 'https://datadryad.org',
      re3data: 'https://doi.org/10.17616/R34S33',
      description: dryad.attributes.description?.trim(),
      year: 2018,
      isActive: true,
    });
  });

  it('reads the provider from the relationship, not the id prefix', () => {
    const wgms = accounts.data.find((a) => a.id === 'ethz.wgms') as RawClientResource;
    expect(mapRepository(wgms).providerId).toBe('kadq');
  });

  it('degrades a sparse account to its id with empty lists', () => {
    expect(mapRepository({ id: 'x.y', type: 'clients', attributes: {} })).toEqual({
      repositoryId: 'x.y',
      name: 'x.y',
      repositoryTypes: [],
      certificates: [],
      subjects: [],
      language: [],
    });
  });

  it('maps providerName from included provider attributes.name, never displayName, and omits when absent or blank', () => {
    const oxford: RawClientResource = {
      id: 'figshare.oxford',
      type: 'repositories',
      attributes: { name: 'University of Oxford', clientType: 'repository', isActive: true },
      relationships: { provider: { data: { id: 'qdjk', type: 'providers' } } },
    };
    const azad: RawClientResource = {
      id: 'rhtq.nvhbcr',
      type: 'repositories',
      attributes: { name: 'Azad Repo' },
      relationships: { provider: { data: { id: 'rhtq', type: 'providers' } } },
    };
    const blankProviderName: RawClientResource = {
      id: 'blank.repo',
      type: 'repositories',
      attributes: { name: 'Blank Provider Repo' },
      relationships: { provider: { data: { id: 'blankp', type: 'providers' } } },
    };
    const missingProvider: RawClientResource = {
      id: 'missing.repo',
      type: 'repositories',
      attributes: { name: 'Missing Provider Repo' },
      relationships: { provider: { data: { id: 'nope', type: 'providers' } } },
    };
    const providers = new Map<string, RawProviderResource>([
      [
        'qdjk',
        {
          id: 'qdjk',
          type: 'providers',
          attributes: { name: ' University of Oxford ', displayName: 'University of Oxford' },
        },
      ],
      [
        'rhtq',
        {
          id: 'rhtq',
          type: 'providers',
          attributes: {
            name: 'Central Library, Islamic Azad University',
            displayName: 'Azad Central Library',
          },
        },
      ],
      [
        'blankp',
        {
          id: 'blankp',
          type: 'providers',
          attributes: { name: '   ', displayName: 'Should Never Be Used' },
        },
      ],
    ]);

    expect(mapRepository(oxford, providers)).toMatchObject({
      repositoryId: 'figshare.oxford',
      providerId: 'qdjk',
      providerName: 'University of Oxford',
    });
    expect(mapRepository(azad, providers)).toMatchObject({
      repositoryId: 'rhtq.nvhbcr',
      providerId: 'rhtq',
      providerName: 'Central Library, Islamic Azad University',
    });
    expect(mapRepository(blankProviderName, providers)).not.toHaveProperty('providerName');
    expect(mapRepository(missingProvider, providers)).not.toHaveProperty('providerName');
    expect(
      mapRepository(
        { id: 'no.prov', type: 'repositories', attributes: { name: 'No Prov' } },
        providers,
      ),
    ).not.toHaveProperty('providerName');
  });
});

describe('names, publishers, funders, and subject terms as plain text', () => {
  /** A recognized tag, named and numeric references, a reference encoded twice, and a line break: what the title conversion strips, decodes once, and collapses. */
  const RAW = ' <i>Kipp</i> &amp;\nZonen &#8211; &beta;-ray &amp;gt;1 ';
  const PLAIN = 'Kipp & Zonen – β-ray &gt;1';

  it('converts every name, publisher, funder, and subject field of a full record the way titles are converted', () => {
    const { work } = mapWork(
      record({
        subjects: [{ subject: RAW }, { subject: '<br/>' }],
        publisher: { name: RAW },
        creators: [
          { name: RAW, givenName: RAW, familyName: RAW, affiliation: [{ name: RAW }] },
          { name: '<span></span>' },
          { name: '<span></span>', givenName: 'Josiah', familyName: 'Carberry' },
        ],
        contributors: [{ name: RAW, contributorType: 'Editor', affiliation: [{ name: RAW }] }],
        fundingReferences: [{ funderName: RAW }],
        relatedItems: [
          {
            relationType: 'IsPublishedIn',
            publisher: RAW,
            creators: [{ name: RAW, affiliation: [{ name: RAW }] }],
            contributors: [{ givenName: RAW, familyName: 'Str&ouml;m', contributorType: 'Editor' }],
          },
        ],
      }),
      undefined,
    );
    const [creator, composed] = work.creators;
    const [item] = work.relatedItems;
    expect({
      subjects: work.subjects,
      publisher: work.publisher,
      creatorCount: work.creators.length,
      creatorName: creator?.name,
      composedCreatorName: composed?.name,
      creatorGivenName: creator?.givenName,
      creatorFamilyName: creator?.familyName,
      creatorAffiliations: creator?.affiliations,
      contributorName: work.contributors[0]?.name,
      contributorAffiliations: work.contributors[0]?.affiliations,
      funderName: work.fundingReferences[0]?.funderName,
      itemPublisher: item?.publisher,
      itemCreatorName: item?.creators?.[0]?.name,
      itemCreatorAffiliations: item?.creators?.[0]?.affiliations,
      itemContributor: item?.contributors?.[0],
    }).toStrictEqual({
      subjects: [{ subject: PLAIN }],
      publisher: { name: PLAIN },
      // A name that converts to nothing is dropped, or composed from given and family names.
      creatorCount: 2,
      creatorName: PLAIN,
      composedCreatorName: 'Josiah Carberry',
      creatorGivenName: PLAIN,
      creatorFamilyName: PLAIN,
      creatorAffiliations: [{ name: PLAIN }],
      contributorName: PLAIN,
      contributorAffiliations: [{ name: PLAIN }],
      funderName: PLAIN,
      itemPublisher: PLAIN,
      itemCreatorName: PLAIN,
      itemCreatorAffiliations: [{ name: PLAIN }],
      itemContributor: {
        name: `${PLAIN} Ström`,
        givenName: PLAIN,
        familyName: 'Ström',
        contributorType: 'Editor',
        otherIdentifiers: [],
        affiliations: [],
      },
    });
  });

  it('converts search-row creator names and the plain-string publisher, dropping a name that converts to nothing', () => {
    const row = mapWorkRow(
      record({
        creators: [{ name: RAW }, { name: '<br>' }, { name: 'Smith, J&ouml;rg' }],
        publisher: 'Taylor &amp; Francis',
      }),
      new Map(),
    );
    expect(row).toMatchObject({
      creators: [PLAIN, 'Smith, Jörg'],
      creatorCount: 2,
      publisher: 'Taylor & Francis',
    });
  });

  it.each([
    ['Igneous&gt;Rock', 'Igneous>Rock'],
    ['Taylor &amp; Francis', 'Taylor & Francis'],
    ['Igneous&amp;gt;Rock', 'Igneous&gt;Rock'],
    ['&bogus; and &beta without a semicolon', '&bogus; and &beta without a semicolon'],
    ['pH < 7 and <Unknown> markup', 'pH < 7 and <Unknown> markup'],
  ])(
    'reads the deposited subject %j as %j: one decoding pass, unknown references and tags kept',
    (deposited, expected) => {
      const { work } = mapWork(record({ subjects: [{ subject: deposited }] }), undefined);
      expect(work.subjects).toEqual([{ subject: expected }]);
    },
  );

  it('leaves identifiers, URIs, schemes, codes, places, award fields, rights, and descriptions as deposited', () => {
    const ENC = 'A &amp; B&gt;C';
    const { work } = mapWork(
      record({
        subjects: [{ subject: 'Geology', subjectScheme: ENC, classificationCode: ENC }],
        creators: [
          {
            name: 'Carberry, Josiah',
            nameIdentifiers: [{ nameIdentifier: ENC, nameIdentifierScheme: 'ISNI' }],
          },
        ],
        fundingReferences: [
          {
            funderName: 'NSF',
            funderIdentifier: ENC,
            awardNumber: ENC,
            awardTitle: ENC,
            awardUri: ENC,
          },
        ],
        geoLocations: [{ geoLocationPlace: ENC }],
        rightsList: [{ rights: ENC, rightsUri: ENC, rightsIdentifier: ENC }],
        descriptions: [{ description: ENC }],
        relatedItems: [
          {
            relationType: 'IsPartOf',
            relatedItemIdentifier: { relatedItemIdentifier: ENC, relatedItemIdentifierType: 'DOI' },
          },
        ],
      }),
      undefined,
    );
    expect(work.subjects).toEqual([{ subject: 'Geology', scheme: ENC, classificationCode: ENC }]);
    expect(work.creators[0]?.otherIdentifiers).toEqual([{ identifier: ENC, scheme: 'ISNI' }]);
    expect(work.fundingReferences).toEqual([
      {
        funderName: 'NSF',
        funderIdentifier: ENC,
        awardNumber: ENC,
        awardTitle: ENC,
        awardUri: ENC,
      },
    ]);
    expect(work.geoLocations).toEqual([{ place: ENC }]);
    expect(work.rights).toEqual([{ rights: ENC, rightsUri: ENC, rightsIdentifier: ENC }]);
    expect(work.descriptions).toEqual([{ description: ENC }]);
    expect(work.relatedItems).toEqual([
      { relationType: 'IsPartOf', identifier: ENC, identifierType: 'DOI' },
    ]);
  });
});

describe('mapWorkRow rightsUris', () => {
  it('carries a license deposited only as a rightsUri, deriving no id from it', () => {
    const row = mapWorkRow(
      record({
        rightsList: [
          {
            rights: 'Creative Commons Attribution-NonCommercial 4.0 International (CC BY-NC 4.0)',
            rightsUri: 'https://creativecommons.org/licenses/by-nc/4.0/',
          },
        ],
      }),
      new Map(),
    );
    expect(row.licenses).toEqual([]);
    expect(row.rightsUris).toEqual(['https://creativecommons.org/licenses/by-nc/4.0/']);
  });

  it('keeps every deposited rightsUri in deposit order beside the ids, trimmed, blanks dropped, none decoded', () => {
    const row = mapWorkRow(
      record({
        rightsList: [
          {
            rightsIdentifier: 'cc-by-4.0',
            rightsUri: ' https://creativecommons.org/licenses/by/4.0/legalcode ',
          },
          { rightsUri: '  ' },
          { rights: 'Statement only' },
          { rightsUri: 'https://example.org/terms?a=1&amp;b=2' },
          { rightsIdentifier: 'cc-by-4.0', rightsUri: 'info:eu-repo/semantics/openAccess' },
        ],
      }),
      new Map(),
    );
    expect(row.licenses).toEqual(['cc-by-4.0', 'cc-by-4.0']);
    expect(row.rightsUris).toEqual([
      'https://creativecommons.org/licenses/by/4.0/legalcode',
      'https://example.org/terms?a=1&amp;b=2',
      'info:eu-repo/semantics/openAccess',
    ]);
  });

  it.each([
    ['no rightsList', {}],
    ['a null rightsList', { rightsList: null }],
    ['an empty rightsList', { rightsList: [] }],
    [
      'statements and ids without a URI',
      {
        rightsList: [
          { rights: 'All rights reserved' },
          { rightsIdentifier: 'mit', rightsUri: null },
        ],
      },
    ],
  ] satisfies Array<[string, RawDoiAttributes]>)(
    'leaves rightsUris absent, never [], with %s',
    (_name, attributes) => {
      expect(mapWorkRow(record(attributes), new Map())).not.toHaveProperty('rightsUris');
    },
  );
});

describe('DataCite Schema 4.6 unknown-value codes', () => {
  it.each([
    'None',
    'TBA',
    'uNAS',
    'Title with :none inside',
    '(:unkn) unknown',
    '((:unav))',
    '(:unav',
    ':unav)',
    ':unknown',
    ': unav',
    'Smith, John',
    'Doe, Jr., John',
  ])('leaves non-code text %j untouched across titles, publishers, and people', (literal) => {
    const raw = record({
      titles: [{ title: literal }],
      publisher: { name: literal },
      creators: [{ name: literal }],
      contributors: [{ name: literal, contributorType: 'Editor' }],
      relatedItems: [
        {
          relationType: 'IsPartOf',
          titles: [{ title: literal }],
          publisher: literal,
          creators: [{ name: literal }],
        },
      ],
    });
    expect(firstTitle(raw.attributes)).toBe(literal);
    const row = mapWorkRow(raw, new Map());
    expect(row.title).toBe(literal);
    expect(row.publisher).toBe(literal);
    expect(row.creators).toEqual([literal]);
    const { work } = mapWork(raw, undefined);
    expect(work.titles[0]?.title).toBe(literal);
    expect(work.publisher?.name).toBe(literal);
    expect(work.creators[0]?.name).toBe(literal);
    expect(work.contributors[0]?.name).toBe(literal);
    expect(work.relatedItems[0]?.title).toBe(literal);
    expect(work.relatedItems[0]?.publisher).toBe(literal);
    expect(work.relatedItems[0]?.creators?.[0]?.name).toBe(literal);
  });

  it('leaves codes untouched in non-target fields (descriptions, subjects, identifiers, affiliations)', () => {
    const { work } = mapWork(
      record({
        creators: [
          {
            name: 'Carberry, Josiah',
            nameIdentifiers: [{ nameIdentifier: '(:unav)', nameIdentifierScheme: 'Other' }],
            affiliation: [{ name: ':none' }],
          },
        ],
        subjects: [{ subject: ':unav' }],
        descriptions: [{ description: ':none', descriptionType: 'Abstract' }],
        fundingReferences: [{ funderName: ':unkn' }],
      }),
      undefined,
    );
    expect(work.creators[0]?.otherIdentifiers).toEqual([
      { identifier: '(:unav)', scheme: 'Other' },
    ]);
    expect(work.creators[0]?.affiliations).toEqual([{ name: ':none' }]);
    expect(work.subjects).toEqual([{ subject: ':unav' }]);
    expect(work.descriptions).toEqual([{ description: ':none', descriptionType: 'Abstract' }]);
    expect(work.fundingReferences).toEqual([{ funderName: ':unkn' }]);
  });

  const ALL_CODES = [
    [':unac', 'Unknown value (:unac — temporarily inaccessible)'],
    [':unal', 'Unknown value (:unal — unallowed, suppressed intentionally)'],
    [':unap', 'Unknown value (:unap — not applicable, makes no sense)'],
    [':unas', 'Unknown value (:unas — value unassigned (e.g., Untitled))'],
    [':unav', 'Unknown value (:unav — value unavailable, possibly unknown)'],
    [':unkn', 'Unknown value (:unkn — known to be unknown (e.g., Anonymous, Inconnue))'],
    [':none', 'Unknown value (:none — never had a value, never will)'],
    [':null', 'Unknown value (:null — explicitly and meaningfully empty)'],
    [':tba', 'Unknown value (:tba — to be assigned or announced later)'],
    [':etal', 'Unknown value (:etal — too numerous to list (et alia))'],
  ] as const;

  it.each(ALL_CODES)(
    'expands %s across titles, publishers, and people with zero Markdown backslash escapes',
    (code, expected) => {
      const raw = record({
        titles: [{ title: code }],
        publisher: { name: code },
        creators: [{ name: code }],
        contributors: [{ name: code, contributorType: 'DataCurator' }],
        relatedItems: [
          {
            relationType: 'IsPublishedIn',
            titles: [{ title: code }],
            publisher: code,
            creators: [{ name: code }],
            contributors: [{ name: code, contributorType: 'Editor' }],
          },
        ],
      });
      expect(firstTitle(raw.attributes)).toBe(expected);
      const row = mapWorkRow(raw, new Map());
      expect(row.title).toBe(expected);
      expect(row.publisher).toBe(expected);
      expect(row.creators).toEqual([expected]);
      const { work } = mapWork(raw, undefined);
      expect(work.titles[0]?.title).toBe(expected);
      expect(work.publisher?.name).toBe(expected);
      expect(work.creators[0]?.name).toBe(expected);
      expect(work.contributors[0]?.name).toBe(expected);
      expect(work.relatedItems[0]?.title).toBe(expected);
      expect(work.relatedItems[0]?.publisher).toBe(expected);
      expect(work.relatedItems[0]?.creators?.[0]?.name).toBe(expected);
      expect(work.relatedItems[0]?.contributors?.[0]?.name).toBe(expected);
      // Every marker passes through inline and table encoders byte-identically without backslashes.
      expect(escapeMarkdownInline(expected)).toBe(expected);
      expect(flattenInline(expected)).toBe(expected);
      expect(tableCell(expected)).toBe(expected);
      expect(expected).not.toContain('\\');
    },
  );

  it.each([
    ':Unav',
    ':UNAV',
    '  :unav  ',
    '(:unav)',
    '(:Unav)',
    ' ( :UNAV ) ',
    '<i>:unav</i>',
    '&#58;unav',
  ])(
    'recognizes variant %j regardless of case, whitespace, single matched parens, or HTML',
    (rawVal) => {
      const expected = 'Unknown value (:unav — value unavailable, possibly unknown)';
      const raw = record({
        titles: [{ title: rawVal }],
        publisher: rawVal,
        creators: [{ name: rawVal }],
      });
      expect(firstTitle(raw.attributes)).toBe(expected);
      const row = mapWorkRow(raw, new Map());
      expect(row.title).toBe(expected);
      expect(row.publisher).toBe(expected);
      expect(row.creators).toEqual([expected]);
      const { work } = mapWork(raw, undefined);
      expect(work.titles[0]?.title).toBe(expected);
      expect(work.publisher?.name).toBe(expected);
      expect(work.creators[0]?.name).toBe(expected);
    },
  );

  it('handles "Family, Given" pairs: collapses identical codes, lists distinct, drops code beside real name', () => {
    const unav = 'Unknown value (:unav — value unavailable, possibly unknown)';
    const unkn = 'Unknown value (:unkn — known to be unknown (e.g., Anonymous, Inconnue))';
    const raw = record({
      creators: [
        // Live 10.12921/cmst.2010.16.02 shape: identical code pair + code-only givenName/familyName
        {
          nameType: 'Personal',
          givenName: '(:unav)',
          familyName: '(:unav)',
          name: '(:unav), (:unav)',
          nameIdentifiers: [{ nameIdentifierScheme: 'Other', nameIdentifier: '(:unav)' }],
          affiliation: [],
        },
        // Distinct code pair
        {
          givenName: '(:unkn)',
          familyName: '(:unav)',
          name: '(:unav), (:unkn)',
        },
        // Real family + code given
        {
          givenName: '(:unav)',
          familyName: 'Smith',
          name: 'Smith, (:unav)',
        },
        // Code family + real given
        {
          givenName: 'Jane',
          familyName: ':unkn',
          name: ':unkn, Jane',
        },
        // Code paired with empty side
        { name: '(:unav), ' },
        { name: ', (:unkn)' },
      ],
    });
    const { work } = mapWork(raw, undefined);
    expect(work.creators).toStrictEqual([
      {
        name: unav,
        nameType: 'Personal',
        otherIdentifiers: [{ identifier: '(:unav)', scheme: 'Other' }],
        affiliations: [],
      },
      {
        name: `${unav}, ${unkn}`,
        otherIdentifiers: [],
        affiliations: [],
      },
      {
        name: 'Smith',
        familyName: 'Smith',
        otherIdentifiers: [],
        affiliations: [],
      },
      {
        name: 'Jane',
        givenName: 'Jane',
        otherIdentifiers: [],
        affiliations: [],
      },
      {
        name: unav,
        otherIdentifiers: [],
        affiliations: [],
      },
      {
        name: unkn,
        otherIdentifiers: [],
        affiliations: [],
      },
    ]);
    const row = mapWorkRow(raw, new Map());
    expect(row.creators).toEqual([unav, `${unav}, ${unkn}`, 'Smith', 'Jane', unav]);
    expect(row.creatorCount).toBe(6);
    expect(flattenInline(`${unav}, ${unkn}`)).toBe(`${unav}, ${unkn}`);
  });

  it('preserves real affiliations, ORCID, roles, nameType, and publisher ROR alongside expanded codes', () => {
    const unkn = 'Unknown value (:unkn — known to be unknown (e.g., Anonymous, Inconnue))';
    const unav = 'Unknown value (:unav — value unavailable, possibly unknown)';
    const { work } = mapWork(
      record({
        publisher: {
          name: '(:unav)',
          publisherIdentifier: 'https://ror.org/00x6h5n95',
          publisherIdentifierScheme: 'ROR',
        },
        creators: [
          {
            nameType: 'Personal',
            name: ':unkn',
            givenName: '',
            familyName: '',
            nameIdentifiers: [
              { nameIdentifier: '0000-0002-1825-0097', nameIdentifierScheme: 'ORCID' },
            ],
            affiliation: [
              {
                name: 'Archeologický ústav AV ČR, Praha, v. v. i.',
                affiliationIdentifier: 'https://ror.org/01a7rqj69',
                affiliationIdentifierScheme: 'ROR',
              },
            ],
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
      }),
      undefined,
    );
    expect(work.publisher).toStrictEqual({ name: unav, rorId: '00x6h5n95' });
    expect(work.creators).toStrictEqual([
      {
        name: unkn,
        nameType: 'Personal',
        orcid: '0000-0002-1825-0097',
        otherIdentifiers: [],
        affiliations: [{ name: 'Archeologický ústav AV ČR, Praha, v. v. i.', rorId: '01a7rqj69' }],
      },
    ]);
    expect(work.contributors).toStrictEqual([
      {
        name: unkn,
        nameType: 'Personal',
        contributorType: 'ProjectLeader',
        otherIdentifiers: [],
        affiliations: [],
      },
    ]);
  });

  it('unifies mapWorkRow creator fallback with mapPerson when name is absent or blank', () => {
    const unav = 'Unknown value (:unav — value unavailable, possibly unknown)';
    const unkn = 'Unknown value (:unkn — known to be unknown (e.g., Anonymous, Inconnue))';
    const raw = record({
      creators: [
        { givenName: 'Josiah', familyName: 'Carberry' },
        { name: '<span></span>', givenName: 'Ada', familyName: 'Lovelace' },
        { givenName: 'Jane', familyName: '(:unav)' },
        { givenName: '(:unav)', familyName: '(:unav)' },
        { givenName: '(:unav)', familyName: '(:unkn)' },
        { givenName: '  ', familyName: '  ' },
      ],
    });
    const row = mapWorkRow(raw, new Map());
    const { work } = mapWork(raw, undefined);
    const expectedNames = ['Josiah Carberry', 'Ada Lovelace', 'Jane', unav, `${unav}, ${unkn}`];
    expect(row.creators).toEqual(expectedNames);
    expect(row.creatorCount).toBe(5);
    expect(work.creators.map((c) => c.name)).toEqual(expectedNames);
    expect(work.creators[2]).toStrictEqual({
      name: 'Jane',
      givenName: 'Jane',
      otherIdentifiers: [],
      affiliations: [],
    });
    expect(work.creators[3]).toStrictEqual({
      name: unav,
      otherIdentifiers: [],
      affiliations: [],
    });
    expect(work.creators[4]).toStrictEqual({
      name: `${unav}, ${unkn}`,
      otherIdentifiers: [],
      affiliations: [],
    });
  });

  it('parses worst-case 80k-char inputs in linear time without backtracking', () => {
    const openParens = '('.repeat(80_000);
    const paddedUnclosed = `(${' '.repeat(80_000)}:unav`;
    const paddedValid = `(${' '.repeat(40_000)}:unav${' '.repeat(40_000)})`;
    const nestedParens = `${'('.repeat(40_000)}:unav${')'.repeat(40_000)}`;
    const manyCommas = `${', '.repeat(40_000)}:unav`;
    const commaParens = `Smith, ${openParens}`;

    const raw = record({
      titles: [{ title: openParens }, { title: paddedUnclosed }, { title: paddedValid }],
      creators: [
        { name: nestedParens },
        { name: manyCommas },
        { name: commaParens },
        { name: paddedValid },
      ],
    });
    const { work } = mapWork(raw, undefined);
    expect(work.titles[0]?.title).toBe(openParens);
    expect(work.titles[1]?.title).toBe(`( :unav`);
    expect(work.titles[2]?.title).toBe(
      'Unknown value (:unav — value unavailable, possibly unknown)',
    );
    expect(work.creators[0]?.name).toBe(nestedParens);
    expect(work.creators[1]?.name).toBe(manyCommas);
    expect(work.creators[2]?.name).toBe(commaParens);
    expect(work.creators[3]?.name).toBe(
      'Unknown value (:unav — value unavailable, possibly unknown)',
    );
  });
});

describe('mapWorkRow issued', () => {
  it('leaves issued absent when dates contain no Issued entry or are absent', () => {
    expect(mapWorkRow(record({}), new Map())).not.toHaveProperty('issued');
    expect(
      mapWorkRow(
        record({
          publicationYear: 2026,
          dates: [
            { date: '2026-04-24', dateType: 'Available' },
            { date: '2026-04-23', dateType: 'Created' },
            { date: '2026-05-01', dateType: 'Updated' },
            { date: '2026-06-01', dateType: 'Withdrawn' },
          ],
        }),
        new Map(),
      ),
    ).not.toHaveProperty('issued');
  });

  it.each([
    {
      name: 'full ISO date differing from created day',
      attributes: {
        publicationYear: 2026,
        created: '2026-04-23T23:02:04Z',
        dates: [{ date: '2026-04-24', dateType: 'Issued' }],
      },
      expected: '2026-04-24',
    },
    {
      name: 'year-month',
      attributes: {
        publicationYear: 2026,
        dates: [{ date: '2026-04', dateType: 'Issued' }],
      },
      expected: '2026-04',
    },
    {
      name: 'ISO timestamp',
      attributes: {
        publicationYear: 2026,
        dates: [{ date: '2026-10-12T14:28:33Z', dateType: 'Issued' }],
      },
      expected: '2026-10-12T14:28:33Z',
    },
    {
      name: 'date range',
      attributes: {
        publicationYear: 2020,
        dates: [{ date: '2020/2021', dateType: 'Issued' }],
      },
      expected: '2020/2021',
    },
    {
      name: 'year-only differing from publicationYear',
      attributes: {
        publicationYear: 2020,
        dates: [{ date: '2019', dateType: 'Issued' }],
      },
      expected: '2019',
    },
    {
      name: 'year-only without publicationYear',
      attributes: {
        dates: [{ date: '2019', dateType: 'Issued' }],
      },
      expected: '2019',
    },
    {
      name: 'trimmed date and padded dateType',
      attributes: {
        publicationYear: 2026,
        dates: [{ date: '  2026-04-24  ', dateType: ' Issued ' }],
      },
      expected: '2026-04-24',
    },
    {
      name: 'literal None without Appendix 3 colon is kept verbatim',
      attributes: {
        publicationYear: 2026,
        dates: [{ date: 'None', dateType: 'Issued' }],
      },
      expected: 'None',
    },
  ])('maps $name verbatim onto row.issued', ({ attributes, expected }) => {
    expect(mapWorkRow(record(attributes), new Map()).issued).toBe(expected);
  });

  it('picks the first informative Issued entry on multi-Issued records and skips unusable entries', () => {
    // Recorded shape of 10.20381/ruor-20754.
    const multiFirst = mapWorkRow(
      record({
        publicationYear: 2017,
        dates: [
          { date: '2017-08-03', dateType: 'Issued' },
          { date: '2017-08-03', dateType: 'Available' },
          { date: '2017', dateType: 'Issued' },
        ],
      }),
      new Map(),
    );
    expect(multiFirst.issued).toBe('2017-08-03');

    // Year duplicate first, then informative date.
    const multiSecond = mapWorkRow(
      record({
        publicationYear: 2017,
        dates: [
          { date: '2017', dateType: 'Issued' },
          { date: '2017-08-03', dateType: 'Issued' },
        ],
      }),
      new Map(),
    );
    expect(multiSecond.issued).toBe('2017-08-03');

    // Blank, null, missing, Appendix 3 unknown-value codes, and publicationYear duplicate before a usable entry.
    const skipped = mapWorkRow(
      record({
        publicationYear: 2026,
        dates: [
          { date: '', dateType: 'Issued' },
          { date: '   ', dateType: 'Issued' },
          { date: null, dateType: 'Issued' },
          { dateType: 'Issued' },
          { date: ':unav', dateType: 'Issued' },
          { date: '(:unkn)', dateType: 'Issued' },
          { date: ' :NONE ', dateType: 'Issued' },
          { date: '(:tba)', dateType: 'Issued' },
          { date: '2026', dateType: 'Issued' },
          { date: ' 2026-04-24 ', dateType: 'Issued' },
        ],
      }),
      new Map(),
    );
    expect(skipped.issued).toBe('2026-04-24');
  });

  it('omits issued when every Issued entry is blank, unknown-value, or equal to publicationYear', () => {
    for (const attributes of [
      { publicationYear: 2026, dates: [{ date: '2026', dateType: 'Issued' }] },
      { publicationYear: '2026', dates: [{ date: ' 2026 ', dateType: 'Issued' }] },
      {
        publicationYear: 2026,
        dates: [
          { date: '', dateType: 'Issued' },
          { date: null, dateType: 'Issued' },
          { date: ':unav', dateType: 'Issued' },
          { date: '(:unkn)', dateType: 'Issued' },
        ],
      },
    ] satisfies RawDoiAttributes[]) {
      expect(mapWorkRow(record(attributes), new Map())).not.toHaveProperty('issued');
    }
  });
});

describe('mapOverTime', () => {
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

  it('maps ERA5 captured citation series and keeps empty monthly arrays without citationsWithoutYear', () => {
    const mapped = mapOverTime({
      citationsOverTime: [
        { year: '2021', total: 1 },
        { year: '2022', total: 45 },
        { year: '2024', total: 239 },
        { year: '2025', total: 753 },
        { year: '2026', total: 957 },
      ],
      viewsOverTime: [],
      downloadsOverTime: [],
    });
    expect(mapped).toStrictEqual({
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
    expect(mapped).not.toHaveProperty('citationsWithoutYear');
  });

  it('maps dryad.234 captured series, folding "0000" into citationsWithoutYear and preserving all 162/163 months', () => {
    const mapped = mapOverTime({
      citationsOverTime: DRYAD_234_CITATIONS,
      viewsOverTime: DRYAD_234_VIEWS,
      downloadsOverTime: DRYAD_234_DOWNLOADS,
    });
    expect(mapped.citationsWithoutYear).toBe(1);
    expect(mapped.citations).toHaveLength(11);
    expect(mapped.citations[0]).toEqual({ year: 2015, total: 1 });
    expect(mapped.citations[10]).toEqual({ year: 2026, total: 54 });
    expect(
      mapped.citations.reduce((s, e) => s + e.total, 0) + (mapped.citationsWithoutYear ?? 0),
    ).toBe(280);
    expect(mapped.views).toHaveLength(162);
    expect(mapped.views[0]).toEqual({ yearMonth: '2010-11', total: 95 });
    expect(mapped.views[161]).toEqual({ yearMonth: '2026-11', total: 608 });
    expect(mapped.views.reduce((s, e) => s + e.total, 0)).toBe(64_109);
    expect(mapped.downloads).toHaveLength(163);
    expect(mapped.downloads[0]).toEqual({ yearMonth: '2010-11', total: 88 });
    expect(mapped.downloads[162]).toEqual({ yearMonth: '2026-11', total: 207 });
    expect(mapped.downloads.reduce((s, e) => s + e.total, 0)).toBe(26_041);
  });

  it('returns empty arrays without citationsWithoutYear for sparse, empty, or null upstream attributes', () => {
    expect(mapOverTime({})).toStrictEqual({ citations: [], views: [], downloads: [] });
    expect(
      mapOverTime({ citationsOverTime: null, viewsOverTime: null, downloadsOverTime: null }),
    ).toStrictEqual({ citations: [], views: [], downloads: [] });
    expect(
      mapOverTime({ citationsOverTime: [], viewsOverTime: [], downloadsOverTime: [] }),
    ).toStrictEqual({ citations: [], views: [], downloads: [] });
  });

  it('merges duplicates by summing, sorts ascending, and folds 0000/0/blank/invalid years into citationsWithoutYear', () => {
    const mapped = mapOverTime({
      citationsOverTime: [
        { year: '2025', total: 10 },
        { year: '2023', total: 4 },
        { year: 2025, total: 7 },
        { year: ' 2023 ', total: 1 },
        { year: '0000', total: 2 },
        { year: 0, total: 3 },
        { year: '', total: 4 },
        { year: '   ', total: 5 },
        { year: null, total: 6 },
        { total: 7 },
        { year: 'unknown', total: 8 },
        { year: '-2020', total: 9 },
        { year: '0001', total: 1 },
        { year: '2024-01', total: 1 },
        { year: 10_000, total: 1 },
      ],
      viewsOverTime: [
        { yearMonth: '2025-03', total: 5 },
        { yearMonth: '2024-12', total: 2 },
        { yearMonth: ' 2025-03 ', total: 8 },
        { yearMonth: '2025-01', total: 0 },
      ],
      downloadsOverTime: [
        { yearMonth: '2026-02', total: 0 },
        { yearMonth: '2025-12', total: -0 },
        { yearMonth: '2026-01', total: 2 },
        { yearMonth: '2026-01', total: 3 },
      ],
    });
    expect(mapped).toStrictEqual({
      citations: [
        { year: 2023, total: 5 },
        { year: 2025, total: 17 },
      ],
      citationsWithoutYear: 47,
      views: [
        { yearMonth: '2024-12', total: 2 },
        { yearMonth: '2025-01', total: 0 },
        { yearMonth: '2025-03', total: 13 },
      ],
      downloads: [
        { yearMonth: '2025-12', total: 0 },
        { yearMonth: '2026-01', total: 5 },
        { yearMonth: '2026-02', total: 0 },
      ],
    });
    expect(Object.is(mapped.downloads[0]?.total, 0)).toBe(true);
  });

  it('drops invalid yearMonth values and non-integer, negative, or non-finite totals, and omits zero citationsWithoutYear', () => {
    const mapped = mapOverTime({
      citationsOverTime: [
        { year: '0000', total: 0 },
        { year: '0000', total: -3 },
        { year: '2024', total: -1 },
        { year: '2024', total: 1.5 },
        { year: '2024', total: Number.NaN },
        { year: '2024', total: Number.POSITIVE_INFINITY },
        { year: '2024', total: null },
        { year: '2024', total: '10' as unknown as number },
        null as unknown as { year: string; total: number },
        { year: '2024', total: 0 },
      ],
      viewsOverTime: [
        { yearMonth: '2025-00', total: 5 },
        { yearMonth: '2025-13', total: 5 },
        { yearMonth: '0000-01', total: 5 },
        { yearMonth: '2025-1', total: 5 },
        { yearMonth: '2025', total: 5 },
        { yearMonth: '', total: 5 },
        { yearMonth: null, total: 5 },
        { yearMonth: '2025-06', total: -1 },
        { yearMonth: '2025-06', total: 2.5 },
        { yearMonth: '2025-06', total: Number.NaN },
        { yearMonth: '2025-06', total: Number.POSITIVE_INFINITY },
        null as unknown as { yearMonth: string; total: number },
        { yearMonth: '2025-06', total: 4 },
      ],
      downloadsOverTime: [{ yearMonth: '2025-12', total: 0 }],
    });
    expect(mapped).toStrictEqual({
      citations: [{ year: 2024, total: 0 }],
      views: [{ yearMonth: '2025-06', total: 4 }],
      downloads: [{ yearMonth: '2025-12', total: 0 }],
    });
    expect(mapped).not.toHaveProperty('citationsWithoutYear');
  });
});
