/**
 * @fileoverview `datacite_get_work` — the full deposited DataCite metadata for
 * one DOI, with repository/provider and relation counts. A DOI DataCite does not
 * hold is a `found: false` answer naming the agency that does.
 * @module mcp-server/tools/definitions/get-work
 */

import { tool, z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { getDataCiteService } from '@/services/datacite/datacite-service.js';
import { mapWork } from '@/services/datacite/mappers.js';
import { normalizeDoi } from '@/services/datacite/normalize.js';
import { getRegistrationAgencyService } from '@/services/doi-ra/doi-ra-service.js';
import { buildResolver } from '@/services/reference/lookup.js';
import { RELATION_TYPE_IDS, resolveRelationType } from '@/services/reference/vocabularies.js';
import { missFields, missGuidance } from './_miss.js';
import { blankAsUnset, doiString, enumish, optionalArray } from './_schemas.js';
import { descriptionQuote, flattenInline, num, orNA, urlLink } from './_text.js';
import { withdrawalLine, withdrawalSchema } from './_withdrawal.js';

const PersonSchema = z
  .object({
    name: z
      .string()
      .describe(
        'Plain-text name, with formatting tags removed, entities decoded once, and DataCite Appendix 3 unknown-value codes expanded; usually "Family, Given" for a person.',
      ),
    nameType: z.string().optional().describe('Personal or Organizational, when deposited.'),
    givenName: z
      .string()
      .optional()
      .describe('Plain-text given name, when deposited (omitted when code-only).'),
    familyName: z
      .string()
      .optional()
      .describe('Plain-text family name, when deposited (omitted when code-only).'),
    contributorType: z
      .string()
      .optional()
      .describe(
        'Contributor role (contributors only), e.g. DataCurator; see datacite_list_reference topic contributor_types.',
      ),
    orcid: z
      .string()
      .optional()
      .describe('ORCID iD in 0000-0000-0000-0000 form, when deposited and valid.'),
    otherIdentifiers: z
      .array(
        z
          .object({
            identifier: z.string().describe('The identifier as deposited.'),
            scheme: z.string().optional().describe('Identifier scheme, e.g. ISNI or ROR.'),
          })
          .describe(
            'A deposited name identifier retained outside the explicitly typed ORCID slot.',
          ),
      )
      .describe('Other name identifiers, including any URL used to infer the ORCID iD.'),
    affiliations: z
      .array(
        z
          .object({
            name: z.string().describe('Plain-text affiliation name.'),
            rorId: z.string().optional().describe('ROR ID (bare), when deposited.'),
          })
          .describe('One affiliation.'),
      )
      .describe('Affiliations.'),
  })
  .describe('A creator or contributor.');

/** A person as the Creators section prints one: name, then role, type, names, identifiers, and affiliations. */
function personLine(p: z.infer<typeof PersonSchema>): string {
  const parts = [
    p.contributorType && `role ${p.contributorType}`,
    p.nameType,
    p.givenName && `given ${p.givenName}`,
    p.familyName && `family ${p.familyName}`,
    p.orcid && `ORCID ${p.orcid}`,
    ...p.otherIdentifiers.map((i) => `${i.scheme ?? 'id'} ${i.identifier}`),
    ...p.affiliations.map((a) => `${a.name}${a.rorId ? ` (ROR ${a.rorId})` : ''}`),
  ].filter(Boolean);
  return `${flattenInline(p.name)}${parts.length ? ` — ${flattenInline(parts.join('; '))}` : ''}`;
}

/** A related item's page span, or whichever end was deposited. */
function pageSpan(first: string | undefined, last: string | undefined): string | undefined {
  if (first && last) return `pages ${first}–${last}`;
  return first ? `first page ${first}` : last && `last page ${last}`;
}

const found = (description: string) => `${description} Found arm only.`;
/** A relation_types value as the input takes it back: vocabulary ids only, so nothing to escape. */
const typesArg = (types: readonly string[]) => `[${types.map((t) => `"${t}"`).join(', ')}]`;
const recordLists = [
  'creators',
  'contributors',
  'relatedIdentifiers',
  'subjects',
  'fundingReferences',
  'relatedItems',
  'geoLocations',
] as const;
const resolveList = buildResolver(recordLists.map((id) => ({ id })));

/** The record groups `sections` selects, each named for the output field it gates, in echo order. */
const recordSections = [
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
type RecordSection = (typeof recordSections)[number];
const resolveSection = buildResolver(recordSections.map((id) => ({ id })));

/** The group each gated output field belongs to; a field outside the map always returns. */
const SECTION_OF_FIELD = new Map<string, RecordSection>([
  ...recordSections.map((section) => [section, section] as const),
  ['relatedIdentifierCounts', 'relatedIdentifiers'],
]);

/** The mapped record without the fields of the groups `kept` leaves out. Filtering is local: the upstream request and its cache entry are the full record's. */
function withSections<T extends object>(work: T, kept: ReadonlySet<string>): Partial<T> {
  return Object.fromEntries(
    Object.entries(work).filter(([field]) => {
      const section = SECTION_OF_FIELD.get(field);
      return section === undefined || kept.has(section);
    }),
  ) as Partial<T>;
}

export const getWorkTool = tool('datacite_get_work', {
  title: 'Get DataCite work',
  description:
    'Fetch the full deposited DataCite metadata for one DOI: titles, creators and contributors with ORCID iDs and ROR affiliations, publisher, dates, version, subjects, descriptions, funding, geolocations, rights, sizes and formats, the REST container (published venue), related identifiers with their relation types, related items (e.g. a journal or book, with volume, issue, pages, and its own creators), repository and provider, and citation, reference, version, part, view, and download counts. Long lists are capped with exact list/offset continuation recipes; select a list to retrieve later entries without losing the other metadata, or relation_types to page only the related identifiers of chosen relation types. sections returns only the named record groups, such as creators or fundingReferences, beside the identity fields, skipping long descriptions. A deposited withdrawal marker is always returned when present, even without the dates group. datacite_trace_relations maps a bounded graph (at most 100 nodes and 1,000 edges). A DOI DataCite does not hold returns found: false naming the registration agency that does, or saying the DOI does not exist.',
  annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: true },

  errors: [
    {
      reason: 'offset_without_list',
      code: JsonRpcErrorCode.ValidationError,
      when: 'An offset is supplied without list or relation_types.',
      severity: 'notice',
      recovery:
        'Pass list naming the capped record list to page (relation_types pages relatedIdentifiers by relation type), or omit offset to fetch the default record.',
    },
    {
      reason: 'relation_types_other_list',
      code: JsonRpcErrorCode.ValidationError,
      when: 'relation_types is supplied with list set to a list other than relatedIdentifiers.',
      severity: 'notice',
      recovery:
        'Omit list or set it to relatedIdentifiers, the only list relation_types filters; page the other list in a separate call without relation_types.',
    },
    {
      reason: 'invalid_doi',
      code: JsonRpcErrorCode.ValidationError,
      when: 'The doi input is not a DOI after normalization.',
      severity: 'notice',
      recovery:
        'Pass a DOI such as 10.5061/dryad.234 (bare, doi:, or a doi.org URL); to find one by title, call datacite_search_works with text.',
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
    list: blankAsUnset(enumish(recordLists, resolveList).optional()).describe(
      'One capped list to page in deposit order; other record fields keep their default caps. relation_types selects relatedIdentifiers.',
    ),
    relation_types: optionalArray(
      enumish(RELATION_TYPE_IDS, resolveRelationType),
      RELATION_TYPE_IDS.length,
    ).describe(
      "Page only the relatedIdentifiers entries asserting these relation types (IsCitedBy, IsDerivedFrom, HasPart, IsSupplementTo, …), any case, matched exactly against the record's own deposited types, in deposit order; offset and listPage then index the filtered entries. Selects list relatedIdentifiers; another list is rejected. relatedIdentifierCounts stays the whole record's. Values: datacite_list_reference topic relation_types.",
    ),
    offset: blankAsUnset(z.number().int().min(0).max(Number.MAX_SAFE_INTEGER).optional()).describe(
      'Zero-based offset into valid mapped entries of list, after relation_types. Defaults to zero with list or relation_types; requires one of them.',
    ),
    doi: doiString().describe(
      'The DOI, e.g. 10.5061/dryad.234: 10., a 4–9 digit registrant, a slash, and a suffix. Accepted bare, with doi: or info:doi/ prefixes, as a doi.org / dx.doi.org URL, or %2F-encoded; case-insensitive.',
    ),
    sections: optionalArray(
      enumish(recordSections, resolveSection),
      recordSections.length,
    ).describe(
      'Return only these record groups, any case: creators, contributors, container, dates, subjects, descriptions, fundingReferences, geoLocations, rights, sizes, formats, alternateIdentifiers, relatedIdentifiers (with relatedIdentifierCounts), relatedItems. Titles, publisher, year, types, version, language, URLs, repository, counts, metadataLicense, record timestamps, and any withdrawal marker always return; list and relation_types add their own group. Omit for the full record.',
    ),
  }),

  output: z.object({
    listPage: z
      .object({
        list: z.enum(recordLists).describe('The selected record list.'),
        relationTypes: z
          .array(z.string())
          .optional()
          .describe(
            'The relation_types applied, deduplicated; offset, total, and nextOffset count only the entries asserting them.',
          ),
        offset: z.number().describe('Requested zero-based offset into valid mapped entries.'),
        total: z.number().describe('Total valid mapped entries before capping.'),
        nextOffset: z
          .number()
          .optional()
          .describe('Next offset for this same list, relation_types, and DOI; absent at the end.'),
      })
      .optional()
      .describe(
        found('Paging metadata for the selected list, including empty and past-end pages.'),
      ),
    sections: z
      .array(z.enum(recordSections))
      .optional()
      .describe(
        found(
          'The record groups returned when sections is set, including any list or relation_types added; a group not listed is left out of this response, not undeposited.',
        ),
      ),
    found: z.boolean().describe('True when DataCite holds a public record for the DOI.'),
    doi: z.string().describe('The DOI, normalized to lowercase bare form.'),
    doiUrl: z
      .string()
      .optional()
      .describe(found('Resolver URL, https://doi.org/<doi>, with #, ?, and % percent-encoded.')),
    landingUrl: z.string().optional().describe(found("The repository's landing page.")),
    contentUrls: z
      .array(z.string())
      .optional()
      .describe(found('Direct content URLs, when deposited.')),
    titles: z
      .array(
        z
          .object({
            title: z
              .string()
              .describe(
                'Plain-text title, with formatting tags removed, entities decoded once, and DataCite Appendix 3 unknown-value codes expanded.',
              ),
            titleType: z
              .string()
              .optional()
              .describe(
                'AlternativeTitle, Subtitle, TranslatedTitle, or Other; absent for the main title.',
              ),
            lang: z.string().optional().describe('Language of the title.'),
          })
          .describe('One title.'),
      )
      .optional()
      .describe(found('Every title, main title first.')),
    creators: z
      .array(PersonSchema)
      .optional()
      .describe(
        found(
          'Creators, up to 100; full count in truncatedLists by default or listPage when selected.',
        ),
      ),
    contributors: z
      .array(PersonSchema)
      .optional()
      .describe(
        found(
          'Contributors, up to 100; full count in truncatedLists by default or listPage when selected.',
        ),
      ),
    publisher: z
      .object({
        name: z
          .string()
          .describe(
            'Plain-text publisher name, with formatting tags removed, entities decoded once, and DataCite Appendix 3 unknown-value codes expanded.',
          ),
        rorId: z.string().optional().describe('Publisher ROR ID, when deposited.'),
      })
      .optional()
      .describe(found('Publisher.')),
    publicationYear: z.number().optional().describe(found('Publication year.')),
    resourceTypeGeneral: z
      .string()
      .optional()
      .describe(found('resourceTypeGeneral, e.g. Dataset or Software.')),
    resourceType: z
      .string()
      .optional()
      .describe(found('Free-text resource type the depositor gave.')),
    version: z.string().optional().describe(found('Version string.')),
    language: z
      .string()
      .optional()
      .describe(found('Language as deposited, usually an ISO 639-1 code such as en.')),
    container: z
      .object({
        type: z.string().optional().describe('Container type, e.g. Series.'),
        title: z.string().optional().describe('Container title as plain text.'),
        identifier: z.string().optional().describe('Container identifier as supplied.'),
        identifierType: z.string().optional().describe('Identifier type, e.g. ISSN.'),
        volume: z.string().optional().describe('Volume as supplied.'),
        issue: z.string().optional().describe('Issue as supplied.'),
        firstPage: z.string().optional().describe('First page as supplied.'),
        lastPage: z.string().optional().describe('Last page as supplied.'),
      })
      .optional()
      .describe(found('Venue from the REST container, independent of related items.')),
    withdrawal: withdrawalSchema,
    dates: z
      .array(
        z
          .object({
            date: z.string().describe('Date or date range as deposited.'),
            dateType: z
              .string()
              .describe(
                'Issued, Created, Available, Collected, and so on; see datacite_list_reference topic date_types.',
              ),
            dateInformation: z.string().optional().describe('Free-text note on the date.'),
          })
          .describe('One date.'),
      )
      .optional()
      .describe(found('Dates.')),
    subjects: z
      .array(
        z
          .object({
            subject: z
              .string()
              .describe(
                'Plain-text subject term, with formatting tags removed and entities decoded once.',
              ),
            scheme: z
              .string()
              .optional()
              .describe('Subject scheme, e.g. Fields of Science and Technology (FOS).'),
            classificationCode: z.string().optional().describe('Code within the scheme.'),
          })
          .describe('One subject.'),
      )
      .optional()
      .describe(
        found(
          'Subjects, up to 100; full count in truncatedLists by default or listPage when selected.',
        ),
      ),
    descriptions: z
      .array(
        z
          .object({
            description: z.string().describe('Description text as deposited.'),
            descriptionType: z
              .string()
              .optional()
              .describe('Abstract, Methods, TechnicalInfo, and so on.'),
            lang: z.string().optional().describe('Language of the description.'),
          })
          .describe('One description.'),
      )
      .optional()
      .describe(found('Descriptions.')),
    fundingReferences: z
      .array(
        z
          .object({
            funderName: z
              .string()
              .describe(
                'Plain-text funder name, with formatting tags removed and entities decoded once.',
              ),
            funderIdentifier: z
              .string()
              .optional()
              .describe('Funder identifier (ROR, Crossref Funder ID, …).'),
            funderIdentifierType: z
              .string()
              .optional()
              .describe('Scheme of funderIdentifier, e.g. ROR or Crossref Funder ID.'),
            awardNumber: z.string().optional().describe('Award or grant number.'),
            awardTitle: z.string().optional().describe('Award title.'),
            awardUri: z.string().optional().describe('Award URI.'),
          })
          .describe('One funding reference.'),
      )
      .optional()
      .describe(
        found(
          'Funding, up to 100; full count in truncatedLists by default or listPage when selected.',
        ),
      ),
    geoLocations: z
      .array(
        z
          .object({
            place: z.string().optional().describe('Free-text place.'),
            point: z
              .object({
                latitude: z.number().describe('Latitude, decimal degrees.'),
                longitude: z.number().describe('Longitude, decimal degrees.'),
              })
              .optional()
              .describe('Point location.'),
            box: z
              .object({
                west: z.number().describe('West bound longitude, decimal degrees.'),
                east: z.number().describe('East bound longitude, decimal degrees.'),
                south: z.number().describe('South bound latitude, decimal degrees.'),
                north: z.number().describe('North bound latitude, decimal degrees.'),
              })
              .optional()
              .describe('Bounding box.'),
            polygon: z
              .object({
                points: z
                  .array(
                    z
                      .object({
                        latitude: z.number().describe('Latitude, decimal degrees.'),
                        longitude: z.number().describe('Longitude, decimal degrees.'),
                      })
                      .describe('One deposited polygon vertex.'),
                  )
                  .describe(
                    'Polygon vertices in deposit order, including a repeated closing vertex when deposited.',
                  ),
                inPolygonPoint: z
                  .object({
                    latitude: z.number().describe('Latitude, decimal degrees.'),
                    longitude: z.number().describe('Longitude, decimal degrees.'),
                  })
                  .optional()
                  .describe('Deposited interior point.'),
              })
              .optional()
              .describe('Deposited polygon boundary and optional interior point.'),
          })
          .describe('One geolocation.'),
      )
      .optional()
      .describe(
        found(
          'Geolocations, up to 50; full count in truncatedLists by default or listPage when selected.',
        ),
      ),
    rights: z
      .array(
        z
          .object({
            rights: z.string().optional().describe('Rights statement.'),
            rightsUri: z.string().optional().describe('Rights URI.'),
            rightsIdentifier: z.string().optional().describe('Lowercase SPDX-style license id.'),
          })
          .describe('One rights statement.'),
      )
      .optional()
      .describe(found("The work's own rights and licenses — distinct from metadataLicense.")),
    metadataLicense: z
      .literal('CC0-1.0')
      .optional()
      .describe(
        found('License of the DataCite metadata itself (CC0 1.0), not of the work it describes.'),
      ),
    sizes: z
      .array(z.string())
      .optional()
      .describe(found('Sizes as deposited, e.g. "2123413 bytes".')),
    formats: z.array(z.string()).optional().describe(found('Formats as deposited.')),
    alternateIdentifiers: z
      .array(
        z
          .object({
            identifier: z.string().describe('The identifier.'),
            identifierType: z.string().describe('Its type, e.g. URL or Local accession number.'),
          })
          .describe('One alternate identifier.'),
      )
      .optional()
      .describe(found('Alternate identifiers.')),
    relatedIdentifiers: z
      .array(
        z
          .object({
            relationType: z.string().describe('Relation type as asserted, e.g. IsSupplementTo.'),
            relatedIdentifier: z.string().describe('The related identifier as deposited.'),
            relatedIdentifierType: z
              .string()
              .optional()
              .describe('DOI, URL, arXiv, …; see datacite_list_reference topic identifier_types.'),
            resourceTypeGeneral: z
              .string()
              .optional()
              .describe("The related resource's type, when deposited."),
          })
          .describe('One related identifier.'),
      )
      .optional()
      .describe(
        found(
          'Related identifiers, capped at 100 (full counts in relatedIdentifierCounts); with relation_types, only the entries asserting those types.',
        ),
      ),
    relatedIdentifierCounts: z
      .record(z.string(), z.number())
      .optional()
      .describe(
        found(
          "relationType → full count of the record's related identifiers, before the cap and any relation_types filter.",
        ),
      ),
    relatedItems: z
      .array(
        z
          .object({
            relationType: z.string().describe('Relation type as asserted.'),
            relatedItemType: z
              .string()
              .optional()
              .describe('resourceTypeGeneral of the related item.'),
            identifier: z
              .string()
              .optional()
              .describe('The related item identifier, when deposited.'),
            identifierType: z.string().optional().describe('Its type.'),
            title: z
              .string()
              .optional()
              .describe(
                'Plain-text related item title, normalized once, with DataCite Appendix 3 unknown-value codes expanded.',
              ),
            volume: z.string().optional().describe('Volume, as deposited.'),
            issue: z.string().optional().describe('Issue, as deposited.'),
            number: z
              .string()
              .optional()
              .describe('Number within the related item, e.g. an article number such as Doc14.'),
            numberType: z
              .string()
              .optional()
              .describe('What number counts: Article, Chapter, Report, or Other.'),
            firstPage: z
              .string()
              .optional()
              .describe('First page, as deposited free text (e.g. 133 or 0:i).'),
            lastPage: z.string().optional().describe('Last page, as deposited free text.'),
            edition: z.string().optional().describe('Edition, as deposited.'),
            publisher: z
              .string()
              .optional()
              .describe(
                "The related item's plain-text publisher name, with DataCite Appendix 3 unknown-value codes expanded.",
              ),
            publicationYear: z.number().optional().describe("The related item's publication year."),
            creators: z
              .array(PersonSchema)
              .optional()
              .describe("The related item's own creators, such as a book's editors."),
            contributors: z
              .array(PersonSchema)
              .optional()
              .describe("The related item's own contributors, with their roles."),
          })
          .describe('One related item; every field but relationType is absent when not deposited.'),
      )
      .optional()
      .describe(
        found(
          'Related items described inline in this record — typically the journal, book, or series it appears in — up to 25; full count in truncatedLists by default or listPage when selected.',
        ),
      ),
    counts: z
      .object({
        citationCount: z.number().describe('Citations DataCite records for this DOI.'),
        referenceCount: z.number().describe('References this DOI makes.'),
        versionCount: z.number().describe('Versions of this DOI.'),
        versionOfCount: z.number().describe('DOIs this is a version of.'),
        partCount: z.number().describe('Parts of this DOI.'),
        partOfCount: z.number().describe('DOIs this is part of.'),
        viewCount: z.number().describe('Views reported by the repository.'),
        downloadCount: z.number().describe('Downloads reported by the repository.'),
      })
      .optional()
      .describe(found("DataCite's own counts; they can trail the live record by a few events.")),
    repository: z
      .object({
        repositoryId: z
          .string()
          .describe('Repository id (repository_ids filter of datacite_search_works).'),
        name: z.string().optional().describe('Repository name.'),
        providerId: z.string().optional().describe('Parent provider id.'),
      })
      .optional()
      .describe(found('The DataCite repository that registered the DOI.')),
    registered: z.string().optional().describe(found('When the DOI was registered.')),
    created: z.string().optional().describe(found('When the record was created.')),
    updated: z.string().optional().describe(found('When the record was last updated.')),
    schemaVersion: z.string().optional().describe(found('DataCite metadata schema version URI.')),
    ...missFields,
  }),

  enrichment: {
    notice: z
      .string()
      .optional()
      .describe(
        'Discloses omitted malformed polygon geometry; other valid geographic fields remain available.',
      ),
    truncatedLists: z
      .array(
        z
          .object({
            field: z.string().describe('The capped list.'),
            shown: z.number().describe('Entries returned.'),
            total: z.number().describe('Entries in the record.'),
            nextOffset: z
              .number()
              .describe('First unread offset; call again with list set to field and this offset.'),
            byRelationType: z
              .array(
                z
                  .object({
                    relationType: z.string().describe('A relation type with entries past the cap.'),
                    shown: z.number().describe('Entries of this type returned.'),
                    total: z.number().describe('Entries of this type in the record.'),
                    nextOffset: z
                      .number()
                      .describe(
                        'First unread offset among entries of this type; call again with list relatedIdentifiers, relation_types [relationType], and this offset.',
                      ),
                  })
                  .describe('Where one relation type continues.'),
              )
              .optional()
              .describe(
                'relatedIdentifiers only: each relation type with entries past the cap, in relatedIdentifierCounts order. A deposited type outside the relation_types vocabulary has none.',
              ),
          })
          .describe('One capped list.'),
      )
      .optional()
      .describe('Lists the caps bound, with their full counts. Present only when a cap bound.'),
  },
  enrichmentTrailer: {
    truncatedLists: {
      render: (lists) =>
        `**Truncated lists:** ${(lists ?? [])
          .map((l) => {
            const continuation = `${l.field}: ${num(l.shown)} of ${num(l.total)}; continue datacite_get_work with the same doi, list: "${l.field}", offset: ${l.nextOffset}`;
            if (!l.byRelationType?.length) return continuation;
            const perType = l.byRelationType.map(
              (t) =>
                `${t.relationType} (${num(t.shown)} of ${num(t.total)} shown) list: "${l.field}", relation_types: ${typesArg([t.relationType])}${t.nextOffset > 0 ? `, offset: ${t.nextOffset}` : ''}`,
            );
            return `${continuation}; or one relation type at a time with the same doi: ${perType.join('; ')}`;
          })
          .join('; ')}`,
    },
  },

  async handler(input, ctx) {
    const relationTypes = input.relation_types && [...new Set(input.relation_types)];
    const list = input.list ?? (relationTypes && 'relatedIdentifiers');
    if (relationTypes && list !== 'relatedIdentifiers') {
      throw ctx.fail(
        'relation_types_other_list',
        `relation_types filters relatedIdentifiers only, but list is ${list}.`,
      );
    }
    if (input.offset !== undefined && !list) throw ctx.fail('offset_without_list');
    const doi = normalizeDoi(input.doi);
    if (!doi) {
      throw ctx.fail(
        'invalid_doi',
        'The doi input is not a DOI after normalization; expected 10.<registrant>/<suffix>, bare or as a doi.org URL.',
      );
    }
    const hit = await getDataCiteService().getWork(doi, ctx);
    if (!hit) {
      const miss = await getRegistrationAgencyService().classifyMiss(doi, ctx);
      ctx.log.info('DOI not held by DataCite', { missReason: miss.missReason });
      return { found: false, doi, ...miss, guidance: missGuidance(doi, miss, 'record') };
    }
    const { work, truncatedLists, listPage, omittedGeoLocationPolygons } = mapWork(
      hit.record,
      hit.client,
      list
        ? { list, offset: input.offset ?? 0, ...(relationTypes && { relationTypes }) }
        : undefined,
    );
    // A selected list (relation_types selects relatedIdentifiers) adds its group to the requested ones.
    const requested = input.sections;
    const sections = requested && recordSections.filter((s) => s === list || requested.includes(s));
    const kept = sections && new Set<string>(sections);
    const shownLists = kept ? truncatedLists.filter((t) => kept.has(t.field)) : truncatedLists;
    if (shownLists.length > 0) ctx.enrich({ truncatedLists: shownLists });
    if (omittedGeoLocationPolygons > 0 && (!kept || kept.has('geoLocations')))
      ctx.enrich.notice(
        `${omittedGeoLocationPolygons} malformed geographic polygon(s) omitted because they contain incomplete or invalid coordinates; other valid geographic fields are retained.`,
      );
    return {
      found: true,
      doi,
      ...(kept ? withSections(work, kept) : work),
      ...(listPage && { listPage }),
      ...(sections && { sections }),
    };
  },

  format: (result) => {
    const lines: string[] = [
      result.found
        ? `# ${flattenInline(result.titles?.[0]?.title ?? result.doi)}`
        : `**Not found in DataCite** — ${flattenInline(result.doi)}`,
      '',
      `**DOI:** ${flattenInline(result.doi)} · **Found:** ${result.found}`,
    ];
    if (result.missReason) lines.push(`**Miss reason:** ${result.missReason}`);
    if (result.sections) lines.push(`**Sections:** ${result.sections.join(', ')}`);
    if (result.listPage) {
      const p = result.listPage;
      const types = p.relationTypes && typesArg(p.relationTypes);
      lines.push(
        `**List page:** ${p.list}${types ? ` · relation_types ${types}` : ''} · offset ${p.offset} · total ${p.total}${p.nextOffset === undefined ? ' · end of list' : ` · next offset ${p.nextOffset}; continue datacite_get_work with doi: "${flattenInline(result.doi)}", list: "${p.list}"${types ? `, relation_types: ${types}` : ''}, offset: ${p.nextOffset}`}`,
      );
    }
    if (result.registrationAgency)
      lines.push(`**Registration agency:** ${flattenInline(result.registrationAgency)}`);
    if (result.guidance) lines.push('', flattenInline(result.guidance));
    if (result.doiUrl) lines.push(`**Resolver:** ${urlLink(result.doiUrl)}`);
    if (result.landingUrl) lines.push(`**Landing page:** ${urlLink(result.landingUrl)}`);
    if (result.withdrawal) lines.push(withdrawalLine(result.withdrawal));
    if (result.contentUrls?.length)
      lines.push(`**Content URLs:** ${result.contentUrls.map(urlLink).join(', ')}`);
    if (result.found) {
      lines.push(
        `**Type:** ${orNA(result.resourceTypeGeneral)}${result.resourceType ? ` (${flattenInline(result.resourceType)})` : ''} · **Year:** ${orNA(result.publicationYear)} · **Version:** ${orNA(result.version)} · **Language:** ${orNA(result.language)}`,
      );
    }
    if (result.publisher) {
      lines.push(
        `**Publisher:** ${flattenInline(result.publisher.name)}${result.publisher.rorId ? ` (ROR ${result.publisher.rorId})` : ''}`,
      );
    }
    if (result.repository) {
      const r = result.repository;
      lines.push(
        `**Repository:** ${r.name ? `${flattenInline(r.name)} ` : ''}(${flattenInline(r.repositoryId)}) · **Provider:** ${orNA(r.providerId)}`,
      );
    }
    if (result.counts) {
      const c = result.counts;
      lines.push(
        `**Counts:** ${num(c.citationCount)} citations · ${num(c.referenceCount)} references · ${num(c.versionCount)} versions · version of ${num(c.versionOfCount)} · ${num(c.partCount)} parts · part of ${num(c.partOfCount)} · ${num(c.viewCount)} views · ${num(c.downloadCount)} downloads`,
      );
    }
    const dates = [
      result.registered && `registered ${result.registered}`,
      result.created && `created ${result.created}`,
      result.updated && `updated ${result.updated}`,
    ].filter(Boolean);
    if (dates.length > 0) lines.push(`**Record:** ${flattenInline(dates.join(' · '))}`);
    if (result.schemaVersion) lines.push(`**Schema:** ${flattenInline(result.schemaVersion)}`);

    if (result.titles && result.titles.length > 0) {
      lines.push('', '## Titles');
      for (const t of result.titles) {
        const tags = [t.titleType, t.lang].filter(Boolean).join(', ');
        lines.push(`- ${flattenInline(t.title)}${tags ? ` (${flattenInline(tags)})` : ''}`);
      }
    }
    const people = (heading: string, list: typeof result.creators) => {
      if (!list?.length) return;
      lines.push('', `## ${heading}`);
      for (const p of list) lines.push(`- ${personLine(p)}`);
    };
    people('Creators', result.creators);
    people('Contributors', result.contributors);

    if (result.container) {
      const { type, title, identifier, identifierType, volume, issue, firstPage, lastPage } =
        result.container;
      lines.push('', '## Container');
      for (const [label, value] of [
        ['Type', type],
        ['Title', title],
        ['Identifier', identifier],
        ['Identifier type', identifierType],
        ['Volume', volume],
        ['Issue', issue],
        ['First page', firstPage],
        ['Last page', lastPage],
      ]) {
        if (value !== undefined) lines.push(`- **${label}:** ${flattenInline(value)}`);
      }
    }

    if (result.dates?.length) {
      lines.push('', '## Dates');
      for (const d of result.dates) {
        lines.push(
          `- ${flattenInline(d.dateType)}: ${flattenInline(d.date)}${d.dateInformation ? ` (${flattenInline(d.dateInformation)})` : ''}`,
        );
      }
    }
    if (result.subjects?.length) {
      lines.push('', '## Subjects');
      for (const s of result.subjects) {
        const tags = [s.scheme, s.classificationCode].filter(Boolean).join(' ');
        lines.push(`- ${flattenInline(s.subject)}${tags ? ` (${flattenInline(tags)})` : ''}`);
      }
    }
    if (result.descriptions?.length) {
      lines.push('', '## Descriptions');
      for (const d of result.descriptions) {
        const tags = [d.descriptionType, d.lang].filter(Boolean).join(', ');
        if (tags) lines.push(`**${flattenInline(tags)}**`);
        lines.push(descriptionQuote(d.description), '');
      }
    }
    if (result.fundingReferences?.length) {
      lines.push('', '## Funding');
      for (const f of result.fundingReferences) {
        const parts = [
          f.funderIdentifier && `${f.funderIdentifierType ?? 'id'} ${f.funderIdentifier}`,
          f.awardNumber && `award ${f.awardNumber}`,
          f.awardTitle && `"${f.awardTitle}"`,
          f.awardUri,
        ].filter(Boolean);
        lines.push(
          `- ${flattenInline(f.funderName)}${parts.length ? ` — ${flattenInline(parts.join('; '))}` : ''}`,
        );
      }
    }
    if (result.geoLocations?.length) {
      lines.push('', '## Geolocation');
      for (const g of result.geoLocations) {
        const parts = [
          g.place && flattenInline(g.place),
          g.point && `point ${g.point.latitude}, ${g.point.longitude}`,
          g.box && `box W ${g.box.west} E ${g.box.east} S ${g.box.south} N ${g.box.north}`,
          g.polygon &&
            `polygon ${g.polygon.points.map((p) => `${p.latitude}, ${p.longitude}`).join(' → ')}${g.polygon.inPolygonPoint ? `; interior point ${g.polygon.inPolygonPoint.latitude}, ${g.polygon.inPolygonPoint.longitude}` : ''}`,
        ].filter(Boolean);
        lines.push(`- ${parts.join(' · ')}`);
      }
    }
    if (result.rights || result.metadataLicense) {
      lines.push('', '## Rights');
      if (result.rights?.length) {
        for (const r of result.rights) {
          const parts = [
            r.rights,
            r.rightsIdentifier && `(${r.rightsIdentifier})`,
            r.rightsUri,
          ].filter(Boolean);
          lines.push(`- Work rights: ${flattenInline(parts.join(' '))}`);
        }
      } else if (result.rights) {
        lines.push('- Work rights: none declared');
      } else if (result.sections) {
        lines.push('- Work rights: left out by sections');
      }
      if (result.metadataLicense) lines.push(`- Metadata: ${urlLink(result.metadataLicense)}`);
    }
    const counts = new Map(Object.entries(result.relatedIdentifierCounts ?? {}));
    const related = Map.groupBy(result.relatedIdentifiers ?? [], (r) => r.relationType);
    const relationTypes = new Set([...counts.keys(), ...related.keys()]);
    if (relationTypes.size > 0) {
      lines.push('', '## Related identifiers');
      for (const relationType of relationTypes) {
        const shown = related.get(relationType) ?? [];
        const total = counts.get(relationType) ?? shown.length;
        lines.push(`**${flattenInline(relationType)}** — ${num(shown.length)} of ${num(total)}`);
        for (const r of shown) {
          const tags = [r.relatedIdentifierType, r.resourceTypeGeneral].filter(Boolean).join(', ');
          lines.push(
            `- ${flattenInline(r.relatedIdentifier)}${tags ? ` (${flattenInline(tags)})` : ''}`,
          );
        }
      }
    }
    if (result.relatedItems?.length) {
      lines.push('', '## Related items');
      for (const item of result.relatedItems) {
        const parts = [
          item.relatedItemType,
          item.identifier && `${item.identifierType ?? 'id'} ${item.identifier}`,
          item.title && `"${item.title}"`,
          item.volume && `volume ${item.volume}`,
          item.issue && `issue ${item.issue}`,
          item.number && `number ${item.number}${item.numberType ? ` (${item.numberType})` : ''}`,
          !item.number && item.numberType && `number type ${item.numberType}`,
          pageSpan(item.firstPage, item.lastPage),
          item.edition && `edition ${item.edition}`,
          item.publisher && `publisher ${item.publisher}`,
          item.publicationYear !== undefined && `year ${item.publicationYear}`,
        ].filter(Boolean);
        lines.push(
          `- ${flattenInline(item.relationType)}: ${flattenInline(parts.join('; ') || 'no identifier')}`,
        );
        for (const p of item.creators ?? []) lines.push(`  - Creator: ${personLine(p)}`);
        for (const p of item.contributors ?? []) lines.push(`  - Contributor: ${personLine(p)}`);
      }
    }
    if (result.alternateIdentifiers?.length) {
      lines.push('', '## Alternate identifiers');
      for (const a of result.alternateIdentifiers) {
        lines.push(`- ${flattenInline(a.identifierType)}: ${flattenInline(a.identifier)}`);
      }
    }
    if (result.sizes?.length || result.formats?.length) {
      lines.push('', '## Sizes and formats');
      if (result.sizes?.length)
        lines.push(`**Sizes:** ${result.sizes.map(flattenInline).join(', ')}`);
      if (result.formats?.length)
        lines.push(`**Formats:** ${result.formats.map(flattenInline).join(', ')}`);
    }
    return [{ type: 'text', text: lines.join('\n') }];
  },
});
