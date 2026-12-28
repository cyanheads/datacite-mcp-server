/**
 * @fileoverview The `datacite_list_reference` topics: each assembles its entries
 * and notes from the static vocabularies. Offline; no upstream request.
 * @module services/reference/topics
 */

import {
  CITATION_FORMAT_IDS,
  CITATION_FORMAT_LABELS,
  CITATION_FORMATS,
  CITATION_STYLE_ALIASES,
  CSL_LOCALES,
  CSL_PRIMARY_DIALECTS,
  FALLBACK_CITATION_STYLES,
  VERIFIED_CITATION_STYLES,
} from './citation.js';
import { FIELDS_OF_SCIENCE } from './fields-of-science.js';
import { VERIFIED_QUERY_FIELDS } from './query-syntax.js';
import {
  CERTIFICATE_IDS,
  CLIENT_TYPE_IDS,
  CLIENT_TYPE_LABELS,
  CONTRIBUTOR_TYPES,
  DATE_TYPES,
  IDENTIFIER_TYPES,
  LICENSES,
  RELATION_TYPES,
  REPOSITORY_TYPE_IDS,
  RESOURCE_TYPE_IDS,
  resourceTypeLabel,
  SOFTWARE_PLATFORMS,
  SORT_ORDER_IDS,
  SORT_ORDERS,
  type SortOrder,
} from './vocabularies.js';

export const REFERENCE_TOPICS = [
  'resource_types',
  'relation_types',
  'identifier_types',
  'date_types',
  'contributor_types',
  'fields_of_science',
  'licenses',
  'repository_types',
  'certificates',
  'software_platforms',
  'client_types',
  'sort_orders',
  'query_syntax',
  'citation_formats',
  'citation_styles',
  'citation_locales',
  'identifier_formats',
  'coverage',
] as const;
export type ReferenceTopic = (typeof REFERENCE_TOPICS)[number];

/** One vocabulary entry. */
export interface ReferenceEntry {
  description?: string;
  group?: string;
  inverse?: string;
  label?: string;
  value: string;
}

/** A topic's full content. */
export interface ReferenceContent {
  entries: ReferenceEntry[];
  notes: string[];
  title: string;
}

const ENUM_INPUT_NOTE =
  'Inputs accept the value in any case and with hyphens, underscores, or spaces (e.g. "JournalArticle", "journal_article", "Journal Article").';

const REPOSITORY_TYPE_DESCRIPTIONS: Record<(typeof REPOSITORY_TYPE_IDS)[number], string> = {
  institutional: 'Run by one institution for its own outputs.',
  disciplinary: 'Serves one discipline or research community.',
  multidisciplinary: 'Accepts outputs from any discipline.',
  'project-related': 'Serves one project or consortium.',
  governmental: 'Run by a government body.',
  other: 'Any other repository type.',
};

const CERTIFICATE_DESCRIPTIONS: Record<(typeof CERTIFICATE_IDS)[number], string> = {
  CoreTrustSeal: 'CoreTrustSeal trustworthy data repository certification.',
  WDS: 'World Data System membership (predecessor of CoreTrustSeal).',
  DSA: 'Data Seal of Approval (predecessor of CoreTrustSeal).',
  DINI: 'DINI certificate for open-access repositories (Germany).',
  RatSWD: 'German Data Forum (RatSWD) accredited research data centre.',
  CLARIN: 'CLARIN B-centre certification (language resources).',
  'DIN 31644': 'DIN 31644 / nestor seal for trustworthy digital archives.',
};

const SORT_DESCRIPTIONS: Record<SortOrder, string> = {
  relevance: 'Best match first. The default when text or query is set.',
  newest: 'Most recently registered first. The default without text or query.',
  oldest: 'Earliest registered first — the order a cursor walk always uses.',
  recently_updated: 'Most recently updated metadata first.',
  most_cited: 'Highest citation count first.',
  most_viewed: 'Highest view count first.',
  most_downloaded: 'Highest download count first.',
};

const STYLE_ALIAS_LABELS: Readonly<Record<string, string>> = {
  'modern language association': 'Modern Language Association',
};

const ALIASES_BY_STYLE = Map.groupBy(CITATION_STYLE_ALIASES, ({ style }) => style);

/** The content for one reference topic. */
export function getReferenceTopic(topic: ReferenceTopic): ReferenceContent {
  switch (topic) {
    case 'resource_types':
      return {
        title: 'Resource types (resourceTypeGeneral)',
        entries: RESOURCE_TYPE_IDS.map((value) => ({ value, label: resourceTypeLabel(value) })),
        notes: [
          'The 34 values present in the DataCite index, as the resource_types filter of datacite_search_works takes them.',
          ENUM_INPUT_NOTE,
        ],
      };
    case 'relation_types':
      return {
        title: 'Relation types',
        entries: RELATION_TYPES.map((entry) => ({
          value: entry.id,
          group: entry.group,
          ...(entry.inverse && { inverse: entry.inverse }),
          ...(entry.note && { description: entry.note }),
        })),
        notes: [
          'Edges returned by datacite_trace_relations keep the direction and relationType the asserting record gave; an edge is never inverted into its inverse type.',
          "The relation_types input of datacite_trace_relations reads each type from the traced DOI's side: HasPart keeps the DOI's own HasPart assertions and the records asserting IsPartOf it. IsPublishedIn and Other have no inverse and match on either side.",
          "The relation_types input of datacite_get_work pages the record's own relatedIdentifiers asserting those types, in deposit order; a type deposited in another spelling, such as isCitedBy, matches none of these values.",
          'Citation counts count IsCitedBy, IsReferencedBy, and IsSupplementTo on the cited DOI, or Cites, References, and IsSupplementedBy on the citing one.',
          'From Event Data, datacite_trace_relations reads the citations group (Cites, IsCitedBy, References, IsReferencedBy, IsSupplementTo, IsSupplementedBy) by default, and also reads the parts group (HasPart, IsPartOf) when explicitly requested in relation_types.',
          'relatedIdentifiers.relationType in query syntax is case-sensitive; the relation_types inputs of datacite_trace_relations and datacite_get_work are not.',
        ],
      };
    case 'identifier_types':
      return {
        title: 'Related-identifier types',
        entries: IDENTIFIER_TYPES.map((value) => ({ value })),
        notes: [
          'The relatedIdentifierType values of the current DataCite schema. datacite_trace_relations reports them as node idType; a doi.org URL stored as a URL is normalized to its bare DOI.',
        ],
      };
    case 'date_types':
      return {
        title: 'Date types',
        entries: DATE_TYPES.map((value) => ({ value })),
        notes: ["The dateType values a record's dates carry in datacite_get_work."],
      };
    case 'contributor_types':
      return {
        title: 'Contributor types',
        entries: CONTRIBUTOR_TYPES.map((value) => ({ value })),
        notes: ["The contributorType values a record's contributors carry in datacite_get_work."],
      };
    case 'fields_of_science':
      return {
        title: 'Fields of Science and Technology (OECD FOS 2007)',
        entries: [...FIELDS_OF_SCIENCE.values()].map((field) => ({
          value: field.id,
          label: field.label,
          group: field.area,
          description: [
            `OECD ${field.code}`,
            ...(field.variants?.length
              ? [
                  `also matches the stored spelling ${field.variants.map((v) => `"${v}"`).join(', ')}`,
                ]
              : []),
          ].join('; '),
        })),
        notes: [
          'Pass the id or the label (a "FOS:" prefix is accepted) as fields_of_science on datacite_search_works or field_of_science on datacite_search_repositories.',
          'Work search matches the "FOS: <label>" subjects DataCite derives, as analyzed phrases, so one field covers its label with or without an Oxford comma and each listed spelling variant.',
          'An area id (natural_sciences, humanities, …) matches records tagged with the area itself; it does not expand to the fields under it.',
          'Under 10% of DataCite works carry a Fields of Science subject; text or subject on datacite_search_works reaches the others.',
        ],
      };
    case 'licenses':
      return {
        title: 'License ids',
        entries: LICENSES.map(({ value, label }) => ({ value, label })),
        notes: [
          "DataCite stores a work's license id as a lowercase rightsIdentifier; the licenses filter and the licenses facet of datacite_search_works read that id only, and the filter matches it exactly, including internal spaces (cc0 1.0 and cc0-1.0 are distinct).",
          'Many works deposit a license only as a URI, with no id: their search rows carry it in rightsUris, and query rightsList.rightsUri:*creativecommons.org/licenses/by/4.0* reaches them (case-sensitive; the wildcard covers http and https, deed and legalcode forms).',
          'This list holds common ids and is not exhaustive; reuse returned licenses facet ids verbatim. Inputs are trimmed and lowercased, and commas and control characters are not allowed within one id.',
          'notspecified and pdm are DataCite values, not SPDX ids.',
        ],
      };
    case 'repository_types':
      return {
        title: 'Repository types',
        entries: REPOSITORY_TYPE_IDS.map((value) => ({
          value,
          description: REPOSITORY_TYPE_DESCRIPTIONS[value],
        })),
        notes: ['The repository_types filter of datacite_search_repositories.', ENUM_INPUT_NOTE],
      };
    case 'certificates':
      return {
        title: 'Repository certificates',
        entries: CERTIFICATE_IDS.map((value) => ({
          value,
          description: CERTIFICATE_DESCRIPTIONS[value],
        })),
        notes: [
          'The certificates filter of datacite_search_works and datacite_search_repositories.',
          'Few DataCite accounts list a certificate, so an unlisted repository is not necessarily uncertified.',
          ENUM_INPUT_NOTE,
        ],
      };
    case 'software_platforms':
      return {
        title: 'Repository software platforms',
        entries: SOFTWARE_PLATFORMS.map(({ value, label }) => ({ value, label })),
        notes: [
          'The software filter of datacite_search_repositories takes the lowercase slug.',
          'The vocabulary is free-form upstream; these are the observed slugs, and a zero-hit search says so.',
        ],
      };
    case 'client_types':
      return {
        title: 'Client (account) types',
        entries: CLIENT_TYPE_IDS.map((value) => ({ value, label: CLIENT_TYPE_LABELS[value] })),
        notes: [
          'The client_type filter of datacite_search_repositories; omitted, every type is listed.',
        ],
      };
    case 'sort_orders':
      return {
        title: 'Work search sort orders',
        entries: SORT_ORDER_IDS.map((value) => ({
          value,
          label: `sort=${SORT_ORDERS[value]}`,
          description: SORT_DESCRIPTIONS[value],
        })),
        notes: [
          'The sort input of datacite_search_works. The order is always sent explicitly and echoed as sortApplied, because the upstream default is not relevance and it ignores unknown values.',
          'A cursor walk (cursor "*") runs in registration order and rejects sort.',
        ],
      };
    case 'query_syntax':
      return {
        title: 'Query syntax (datacite_search_works query)',
        entries: VERIFIED_QUERY_FIELDS.map(({ value, description }) => ({ value, description })),
        notes: [
          'query takes OpenSearch query-string syntax: field:value, field:"exact phrase", AND / OR / NOT (uppercase), parentheses, ranges field:[a TO b], and wildcards (* ?).',
          'Reserved characters + - = && || > < ! ( ) { } [ ] ^ " ~ * ? : \\ must be escaped with a backslash to be searched literally. In datacite_search_works (/dois), leave / bare (10.5061/dryad.234): DataCite escapes it itself, and a pre-escaped \\/ fails as a syntax error. In datacite_search_repositories (/repositories), / is regex syntax (/.../) and a literal slash must be escaped as \\/.',
          'The colon trap: "Climate change: impacts" reads change as a field name and silently returns zero. Put plain words in text instead — it escapes every reserved character and cannot produce a syntax error.',
          'A field that does not exist matches nothing rather than failing, so a misspelled field returns zero hits.',
        ],
      };
    case 'citation_formats':
      return {
        title: 'Citation formats',
        entries: CITATION_FORMAT_IDS.map((value) => ({
          value,
          label: CITATION_FORMAT_LABELS[value],
          description: CITATION_FORMATS[value],
        })),
        notes: [
          'The format input of datacite_get_citation. style and locale apply to text only.',
          'RDF/Turtle is documented upstream but answers 404, so it is not offered.',
        ],
      };
    case 'citation_styles':
      return {
        title: 'Citation styles (CSL)',
        entries: [
          ...VERIFIED_CITATION_STYLES.map((value) => {
            const aliases = ALIASES_BY_STYLE.get(value)?.map(
              ({ alias }) => STYLE_ALIAS_LABELS[alias] ?? alias,
            );
            const description =
              value === 'apa'
                ? 'The default.'
                : aliases?.length
                  ? `Aliases: ${aliases.join(', ')} (normalized with a notice).`
                  : undefined;
            return {
              value,
              group: 'verified',
              ...(description && { description }),
            };
          }),
          ...FALLBACK_CITATION_STYLES.map(({ value, note }) => ({
            value,
            group: 'falls back to APA',
            description: note,
          })),
        ],
        notes: [
          'Styles in the verified group render distinctly upstream; any other current independent CSL style id is accepted and checked on first use.',
          'The upstream renders an unknown, retired, dependent, or wrong-case style id as APA without saying so; datacite_get_citation detects that and rejects the style instead.',
          'Style ids are lowercase (IEEE is sent as ieee). Aliases mla and Modern Language Association (any case) resolve to modern-language-association with a notice. A journal-specific dependent style needs its independent parent style id.',
        ],
      };
    case 'citation_locales':
      return {
        title: 'Citation locales (CSL)',
        entries: CSL_LOCALES.map(([value, label]) => ({ value, label })),
        notes: [
          `A bare language code selects its CSL primary dialect: ${Object.entries(
            CSL_PRIMARY_DIALECTS,
          )
            .filter(([language, locale]) => language !== locale)
            .map(([language, locale]) => `${language} → ${locale}`)
            .join(', ')}.`,
          'Omitted, the rendering is US English (en-US). A locale outside this list is rejected, because the upstream silently renders the whole citation as APA en-US for it.',
          "CSL's tl-PH (Tagalog) and hy-AM (Armenian) are not listed and are rejected: DataCite renders the whole citation as APA in US English for them.",
        ],
      };
    case 'identifier_formats':
      return {
        title: 'Accepted identifier forms',
        entries: [
          {
            value: 'DOI',
            label: '10.5061/dryad.234',
            description:
              'Also doi:…, info:doi/…, https://doi.org/…, http://dx.doi.org/…, or a %2F-encoded DOI. Trimmed, prefix stripped, lowercased; must match 10.<4–9 digits>/<suffix>. A doi.org URL is percent-decoded; other forms only when not already DOI-shaped, so a DOI containing a literal % is passed as written.',
          },
          {
            value: 'IGSN',
            label: 'doi:*/ieuhm0001',
            description:
              'DataCite stores IGSNs (physical sample identifiers) as DOI suffixes under catalog prefixes (e.g. 10.58052, 10.60516); find a bare IGSN with datacite_search_works query "doi:*/<igsn>" (e.g. doi:*/ieuhm0001).',
          },
          {
            value: 'ORCID iD',
            label: '0000-0002-1825-0097',
            description:
              'Also 16 digits without hyphens, https://orcid.org/…, orcid.org/…, or a lowercase x check digit. The ISO 7064 mod 11-2 checksum is verified.',
          },
          {
            value: 'ROR ID',
            label: '021nxhr62',
            description:
              'Also ror.org/… or https://ror.org/…, any case; 0 + 6 letters or digits + 2 digits.',
          },
          {
            value: 'Crossref Funder ID',
            label: '10.13039/100000001',
            description:
              'Use digits without a leading zero, bare or after 10.13039/. The DOI accepts doi: or info:doi/ prefixes, %2F for the separator, and HTTP(S) doi.org or dx.doi.org URLs with an optional trailing slash.',
          },
          {
            value: 'Country',
            label: 'DE',
            description:
              'Current or formerly assigned ISO 3166 alpha-2, plus XK; any case. UK aliases to GB with a notice. Unassigned codes, alpha-3 codes and names are rejected. affiliation_country matches mostly works whose affiliation carries an identifier such as a ROR ID; affiliation by name reaches the others.',
          },
          {
            value: 'Language',
            label: 'en',
            description:
              'ISO 639-1, any case. Matches only works that deposit a language (roughly half do not); omit language unless language itself is the question.',
          },
          {
            value: 'Repository ID',
            label: 'dryad.dryad',
            description:
              'provider.repository: letters, digits, and hyphens, any case. Find one with datacite_search_repositories.',
          },
          {
            value: 'Provider ID',
            label: 'dryad',
            description: 'Letters, digits, and hyphens, any case.',
          },
        ],
        notes: [
          'Every identifier input normalizes what is certain (case, prefixes, URL forms) and rejects what is not, naming the field and the expected form.',
          'creator, affiliation, and funder in datacite_search_works also take a plain name; an input shaped like an identifier is matched as one.',
        ],
      };
    case 'coverage':
      return {
        title: 'Coverage and limits',
        entries: [
          {
            value: 'findable_only',
            description:
              'Only Findable DOIs are public. Registered and Draft records are invisible, and a DOI in either state reads as not public.',
          },
          {
            value: 'other_agencies',
            description:
              "Other registration agencies' DOIs (Crossref, mEDRA, …) carry no DataCite metadata; they appear as relation-graph leaves and as found: false answers naming the agency.",
          },
          {
            value: 'page_ceiling',
            description:
              'Ranked page numbers reach the first 10,000 matches. cursor "*" walks any result set in full, in registration order only.',
          },
          {
            value: 'facets',
            description: 'Facets list the top 10 values per group (resource types can list more).',
          },
          {
            value: 'citation_accrual',
            description:
              'Citations accrue per DOI: a software concept DOI and each version DOI carry separate counts, and counts can trail the live record by a few events.',
          },
          {
            value: 'event_data',
            description:
              'Event Data (2026 scope) carries citation and reference links — mostly harvested from Crossref — plus parts, versions, and usage; relation tracing reads citation links by default, plus part links (HasPart, IsPartOf) when requested in relation_types. Set event_offset: 0 for Event-Data-only tracing, then use coverage.eventData.nextEventOffset with the same DOI and filters. One upstream page is read per call; the 10,000-result ceiling is not exhaustion. Ordering may change between calls; this is not a snapshot.',
          },
          {
            value: 'relation_absence',
            description:
              'Relations exist only where depositors asserted them or an Event Data link was harvested; an absent edge or a zero count is not evidence that none exists.',
          },
          {
            value: 'rate_limits',
            description:
              'DataCite allows 500 requests per 5 minutes per server IP unidentified and 1,000 identified (contact email in the User-Agent). A deployment paces at 80% of its tier; when the budget is spent a call fails with RateLimited and states the seconds to wait.',
          },
        ],
        notes: [
          'DataCite metadata is CC0 1.0. The waiver covers the metadata only — the datasets, software, and papers it describes keep their own licenses, which datacite_get_work reports as work rights.',
        ],
      };
  }
}
