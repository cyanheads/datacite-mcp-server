/**
 * @fileoverview Tests for `datacite_list_reference` through its public contract
 * (`runToolContract`): every topic on both consumption paths with the counts the
 * design fixes, relation-type inverse symmetry, the schema rejection of an
 * unknown topic, and that the tool never reaches the network.
 * @module tests/mcp-server/tools/definitions/list-reference.tool.test
 */

import type { z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { flattenInline, tableCell } from '@/mcp-server/tools/definitions/_text.js';
import { listReferenceTool } from '@/mcp-server/tools/definitions/list-reference.tool.js';
import { REFERENCE_TOPICS, type ReferenceTopic } from '@/services/reference/topics.js';
import {
  contentText,
  structured,
  type ToolResultLike,
  toolError,
} from '../../../helpers/harness.js';
import { markdownText } from '../../../helpers/markdown.js';

type Output = z.infer<typeof listReferenceTool.output>;

afterEach(() => {
  vi.restoreAllMocks();
});

const run = (topic: ReferenceTopic) => runToolContract(listReferenceTool, { topic });
const output = (result: ToolResultLike) => structured<Output>(result);

/** Entry counts the design fixes for the enumerated vocabularies. */
const COUNTS: Partial<Record<ReferenceTopic, number>> = {
  resource_types: 34,
  relation_types: 39,
  fields_of_science: 48,
  citation_locales: 61,
  sort_orders: 7,
  identifier_formats: 9,
};

describe('datacite_list_reference', () => {
  it('lists deposition timestamps and a creation range on both surfaces', async () => {
    const result = await run('query_syntax');
    for (const field of ['created', 'updated', 'registered']) {
      expect(output(result).entries.some((entry) => entry.value === field)).toBe(true);
      expect(contentText(result)).toContain(field);
    }
    expect(markdownText(contentText(result))).toContain('created:[2026-10-16 TO *]');
  });
  it('offers the 18 topics', () => {
    expect(REFERENCE_TOPICS).toHaveLength(18);
  });

  it.each(REFERENCE_TOPICS)('returns %s on both surfaces without any request', async (topic) => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    const result = await run(topic);
    expect(result.isError).toBeFalsy();
    const out = output(result);
    expect(out.topic).toBe(topic);
    expect(out.entries.length).toBeGreaterThan(0);
    expect(out.notes.length).toBeGreaterThan(0);
    const expected = COUNTS[topic];
    if (expected !== undefined) expect(out.entries).toHaveLength(expected);
    expect(new Set(out.entries.map((entry) => entry.value)).size).toBe(out.entries.length);

    const text = contentText(result);
    expect(text).toContain(
      `## ${out.title}\n\n**Topic:** ${topic} · ${out.entries.length} entries`,
    );
    for (const entry of out.entries) {
      const cells = [entry.value, entry.label, entry.group, entry.inverse, entry.description];
      expect(text).toContain(`| ${cells.map((cell) => tableCell(cell ?? '')).join(' | ')} |`);
    }
    for (const note of out.notes) expect(text).toContain(`- ${flattenInline(note)}`);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('pairs every relation type with an inverse that points back within its group', async () => {
    const { entries } = output(await run('relation_types'));
    const byValue = new Map(entries.map((entry) => [entry.value, entry]));
    for (const entry of entries) {
      if (entry.inverse === undefined) continue;
      const inverse = byValue.get(entry.inverse);
      expect(inverse, `${entry.value} → ${entry.inverse}`).toBeDefined();
      expect(inverse?.inverse).toBe(entry.value);
      expect(inverse?.group).toBe(entry.group);
    }
    expect(entries.filter((entry) => entry.inverse === undefined).map((e) => e.value)).toEqual([
      'IsPublishedIn',
      'Other',
    ]);
    expect(byValue.get('IsIdenticalTo')?.inverse).toBe('IsIdenticalTo');
    // Schema 4.7 (2026-03-03) added Other to relationType.
    expect(byValue.get('Other')?.description).toBe(
      'No inverse in the schema; added in schema 4.7 for a relation no other type fits.',
    );
    expect(
      entries.filter((entry) => entry.group === 'citations').map((entry) => entry.value),
    ).toEqual([
      'Cites',
      'IsCitedBy',
      'References',
      'IsReferencedBy',
      'IsSupplementTo',
      'IsSupplementedBy',
    ]);
  });

  it('notes how each relation_types input reads its types, and that neither is case-sensitive', async () => {
    const result = await run('relation_types');
    const { notes } = output(result);
    const text = contentText(result);
    for (const note of [
      "The relation_types input of datacite_get_work pages the record's own relatedIdentifiers asserting those types, in deposit order; a type deposited in another spelling, such as isCitedBy, matches none of these values.",
      'relatedIdentifiers.relationType in query syntax is case-sensitive; the relation_types inputs of datacite_trace_relations and datacite_get_work are not.',
    ]) {
      expect(notes).toContain(note);
      expect(text).toContain(`- ${flattenInline(note)}`);
    }
  });

  it('lists each sort order with the upstream sort parameter it sends', async () => {
    const { entries } = output(await run('sort_orders'));
    expect(entries.map((entry) => [entry.value, entry.label])).toEqual([
      ['relevance', 'sort=relevance'],
      ['newest', 'sort=-created'],
      ['oldest', 'sort=created'],
      ['recently_updated', 'sort=-updated'],
      ['most_cited', 'sort=-citation-count'],
      ['most_viewed', 'sort=-view-count'],
      ['most_downloaded', 'sort=-download-count'],
    ]);
  });

  it('states identifier forms with a real example DOI and the any-case ids the inputs accept', async () => {
    const result = await run('identifier_formats');
    const byValue = new Map(output(result).entries.map((entry) => [entry.value, entry]));
    expect(byValue.get('DOI')?.label).toBe('10.5061/dryad.234');
    const text = contentText(result);
    for (const id of ['ROR ID', 'Repository ID', 'Provider ID']) {
      const entry = byValue.get(id);
      expect(entry?.description, id).toContain('any case');
      expect(entry?.description, id).not.toMatch(/lowercase/i);
    }
    for (const form of [
      'doi:',
      'info:doi/',
      '%2F',
      'dx.doi.org',
      'trailing slash',
      'leading zero',
    ]) {
      expect(byValue.get('Crossref Funder ID')?.description).toContain(form);
    }
    for (const id of ['DOI', 'ROR ID', 'Repository ID', 'Provider ID', 'Crossref Funder ID']) {
      const entry = byValue.get(id);
      const cells = [entry?.value, entry?.label, entry?.group, entry?.inverse, entry?.description];
      expect(text).toContain(`| ${cells.map((cell) => tableCell(cell ?? '')).join(' | ')} |`);
    }
    expect(text).toContain('| DOI | 10.5061/dryad.234 |');
    const igsn = byValue.get('IGSN');
    expect(igsn).toBeDefined();
    expect(igsn?.description).toContain('doi:*/<igsn>');
    expect(igsn?.description).toContain('doi:*/ieuhm0001');
    expect(markdownText(text)).toContain('doi:*/ieuhm0001');
  });

  it('documents the MLA citation style aliases on citation_styles on both surfaces', async () => {
    const result = await run('citation_styles');
    const { entries, notes } = output(result);
    const mla = entries.find((entry) => entry.value === 'modern-language-association');
    expect(mla?.description).toContain('mla');
    expect(mla?.description).toContain('Modern Language Association');
    expect(
      notes.some((note) => note.includes('mla') && note.includes('modern-language-association')),
    ).toBe(true);
    expect(entries.some((entry) => entry.value === 'mla')).toBe(false);
    const text = markdownText(contentText(result));
    expect(text).toContain('modern-language-association');
    expect(text).toContain('Modern Language Association');
  });

  it('describes Event Data parts-group coverage in relation_types and coverage on both surfaces', async () => {
    const relResult = await run('relation_types');
    const relNote =
      'From Event Data, datacite_trace_relations reads the citations group (Cites, IsCitedBy, References, IsReferencedBy, IsSupplementTo, IsSupplementedBy) by default, and also reads the parts group (HasPart, IsPartOf) when explicitly requested in relation_types.';
    expect(output(relResult).notes).toContain(relNote);
    expect(contentText(relResult)).toContain(`- ${flattenInline(relNote)}`);

    const covResult = await run('coverage');
    const byValue = new Map(output(covResult).entries.map((entry) => [entry.value, entry]));
    expect(byValue.get('event_data')?.description).toContain(
      'Event Data (2026 scope) carries citation and reference links — mostly harvested from Crossref — plus parts, versions, and usage; relation tracing reads citation links by default, plus part links (HasPart, IsPartOf) when requested in relation_types.',
    );
    expect(byValue.get('relation_absence')?.description).toBe(
      'Relations exist only where depositors asserted them or an Event Data link was harvested; an absent edge or a zero count is not evidence that none exists.',
    );
    expect(markdownText(contentText(covResult))).toContain(
      'plus part links (HasPart, IsPartOf) when requested in relation_types.',
    );
    expect(markdownText(contentText(covResult))).toContain('or an Event Data link was harvested');
  });

  it('lists identifiers.identifier and the relatedIdentifiers flat-index caveat in query_syntax on both surfaces', async () => {
    const result = await run('query_syntax');
    const byValue = new Map(output(result).entries.map((entry) => [entry.value, entry]));
    const altId = byValue.get('identifiers.identifier');
    expect(altId?.description).toContain('10273/IEUHM0001');
    const relId = byValue.get('relatedIdentifiers.relatedIdentifier');
    const relType = byValue.get('relatedIdentifiers.relationType');
    expect(relId?.description).toContain('relatedIdentifiers');
    expect(relId?.description).toContain('relatedItems');
    expect(relType?.description).toContain('relatedIdentifiers');
    expect(relType?.description).toContain('relatedItems');
    const text = markdownText(contentText(result));
    expect(text).toContain('identifiers.identifier');
    expect(text).toContain('10273/IEUHM0001');
    expect(text).toContain('relatedIdentifiers and relatedItems are indexed as flat lists');
  });

  it('scopes leaving / bare to datacite_search_works and requires \\/ on datacite_search_repositories', async () => {
    const result = await run('query_syntax');
    const reserved = output(result).notes.find((note) => note.startsWith('Reserved characters'));
    expect(reserved).toBeDefined();
    expect(reserved).not.toContain('\\ / must be escaped');
    expect(reserved).toContain('datacite_search_works');
    expect(reserved).toContain('leave / bare');
    expect(reserved).toContain('datacite_search_repositories');
    expect(reserved).toContain('\\/');
    expect(contentText(result)).toContain(`- ${flattenInline(reserved ?? '')}`);
  });

  it('describes the place field as an exact, case-sensitive name with wildcards for substrings', async () => {
    const result = await run('query_syntax');
    const place = output(result).entries.find(
      (entry) => entry.value === 'geoLocations.geoLocationPlace',
    );
    expect(place?.description).toContain('exactly as deposited, case-sensitive');
    expect(place?.description).toContain('geoLocations.geoLocationPlace:*Gulf\\ of\\ Mexico*');
    expect(markdownText(contentText(result))).toContain(place?.description);
  });

  it('leaves out the CSL locales DataCite renders as APA in US English, and says why', async () => {
    const result = await run('citation_locales');
    const { entries, notes } = output(result);
    const values = entries.map((entry) => entry.value);
    expect(values).not.toContain('tl-PH');
    expect(values).not.toContain('hy-AM');
    const selections = notes.find((note) => note.startsWith('A bare language code'));
    expect(selections).not.toMatch(/\b(tl|hy) →/);
    const excluded = notes.find((note) => note.includes('tl-PH'));
    expect(excluded).toBe(
      "CSL's tl-PH (Tagalog) and hy-AM (Armenian) are not listed and are rejected: DataCite renders the whole citation as APA in US English for them.",
    );
    expect(contentText(result)).toContain(`- ${flattenInline(excluded ?? '')}`);
  });

  it('groups the 48 fields of science under the 6 OECD areas', async () => {
    const { entries } = output(await run('fields_of_science'));
    expect(new Set(entries.map((entry) => entry.group)).size).toBe(6);
    expect(entries.find((entry) => entry.value === 'nanotechnology')).toMatchObject({
      label: 'Nanotechnology',
      description: expect.stringContaining('"Nano-technology"'),
    });
  });

  it('names both work and repository search and sparse coverage on certificates on both surfaces', async () => {
    const result = await run('certificates');
    const { notes } = output(result);
    const text = markdownText(contentText(result));
    expect(
      notes.some(
        (note) =>
          note.includes('datacite_search_works') && note.includes('datacite_search_repositories'),
      ),
    ).toBe(true);
    expect(notes.some((note) => /few/i.test(note) && /uncertified/i.test(note))).toBe(true);
    expect(text).toContain('datacite_search_works');
    expect(text).toContain('datacite_search_repositories');
    expect(text).toMatch(/uncertified/i);
  });

  it('documents optional-metadata caveats for Country, Language, and fields_of_science on both surfaces', async () => {
    const idResult = await run('identifier_formats');
    const byValue = new Map(output(idResult).entries.map((entry) => [entry.value, entry]));
    const country = byValue.get('Country')?.description ?? '';
    const language = byValue.get('Language')?.description ?? '';
    expect(country).toMatch(/identifier|ROR/i);
    expect(country).toMatch(/affiliation.*name/i);
    expect(language).toMatch(/half|deposit/i);
    expect(language).toMatch(/omit/i);
    const idText = markdownText(contentText(idResult));
    expect(idText).toContain(country);
    expect(idText).toContain(language);

    const fosResult = await run('fields_of_science');
    const { notes } = output(fosResult);
    expect(
      notes.some((note) => /10%/i.test(note) && note.includes('text') && note.includes('subject')),
    ).toBe(true);
    const fosText = markdownText(contentText(fosResult));
    expect(fosText).toMatch(/10%/);
    expect(fosText).toContain('subject');
  });

  it.each(['Resource Types', 'resource-types', 'RESOURCE_TYPES'])(
    'returns the canonical vocabulary for %j',
    async (topic) => {
      const result = await runToolContract(listReferenceTool, { topic });
      expect(output(result).topic).toBe('resource_types');
      expect(contentText(result)).toContain('**Topic:** resource_types');
      expect(result).toEqual(await run('resource_types'));
    },
  );

  it.each(['glossary', '', 'Resource Lists'])(
    'rejects the unknown topic %j at the schema',
    async (topic) => {
      const fetchSpy = vi.spyOn(globalThis, 'fetch');
      const result = await runToolContract(listReferenceTool, {
        topic: topic as ReferenceTopic,
      });
      const error = toolError(result);
      expect(error.code).toBe(JsonRpcErrorCode.InvalidParams);
      expect(error.data?.reason).toBe('invalid_arguments');
      expect(error.message).toContain('topic');
      expect(contentText(result)).toContain('(reason invalid_arguments)');
      expect(fetchSpy).not.toHaveBeenCalled();
    },
  );
});
