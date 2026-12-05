/**
 * @fileoverview Citation vocabularies: the content-negotiation formats and their
 * media types, the CSL styles verified to render distinctly upstream, style
 * aliases, the known silent fallbacks, and the CSL locales DataCite renders
 * with their primary dialects.
 * @module services/reference/citation
 */

/** Citation formats and the media type each negotiates. */
export const CITATION_FORMATS = {
  text: 'text/x-bibliography',
  csl_json: 'application/vnd.citationstyles.csl+json',
  bibtex: 'application/x-bibtex',
  ris: 'application/x-research-info-systems',
  datacite_json: 'application/vnd.datacite.datacite+json',
  datacite_xml: 'application/vnd.datacite.datacite+xml',
  schema_org: 'application/vnd.schemaorg.ld+json',
  codemeta: 'application/vnd.codemeta.ld+json',
  jats: 'application/vnd.jats+xml',
} as const;
export type CitationFormat = keyof typeof CITATION_FORMATS;
export const CITATION_FORMAT_IDS = Object.keys(CITATION_FORMATS) as [
  CitationFormat,
  ...CitationFormat[],
];

/**
 * Formats another registration agency's content negotiation also serves
 * (Crossref, verified live). The other five are DataCite's alone: Crossref
 * answers them 406.
 */
export const CROSS_AGENCY_FORMATS: ReadonlySet<CitationFormat> = new Set([
  'text',
  'csl_json',
  'bibtex',
  'ris',
]);

export const CITATION_FORMAT_LABELS: Record<CitationFormat, string> = {
  text: 'Formatted citation (CSL style + locale)',
  csl_json: 'CSL JSON',
  bibtex: 'BibTeX',
  ris: 'RIS',
  datacite_json: 'DataCite JSON',
  datacite_xml: 'DataCite XML',
  schema_org: 'Schema.org JSON-LD',
  codemeta: 'Codemeta JSON-LD',
  jats: 'JATS XML',
};

/** CSL style ids verified to render distinctly upstream. */
export const VERIFIED_CITATION_STYLES = [
  'apa',
  'apa-6th-edition',
  'modern-language-association',
  'chicago-author-date',
  'chicago-author-date-17th-edition',
  'chicago-notes-bibliography',
  'ieee',
  'vancouver',
  'vancouver-brackets',
  'vancouver-superscript',
  'elsevier-vancouver',
  'harvard-cite-them-right',
  'elsevier-harvard',
  'nature',
  'science',
  'cell',
  'plos',
  'frontiers',
  'american-medical-association',
  'american-chemical-society',
  'american-sociological-association',
  'american-political-science-association',
  'american-institute-of-physics',
  'royal-society-of-chemistry',
  'council-of-science-editors',
  'springer-basic-author-date',
  'the-lancet',
  'bmj',
  'iso690-author-date-en',
  'din-1505-2',
  'copernicus-publications',
  'bibtex',
] as const;

/** Non-CSL style names resolved to a verified CSL style id before calling DataCite. */
export const CITATION_STYLE_ALIASES: ReadonlyArray<{ alias: string; style: string }> = [
  { alias: 'mla', style: 'modern-language-association' },
  { alias: 'modern language association', style: 'modern-language-association' },
];

const STYLE_ALIASES_BY_KEY = new Map(
  CITATION_STYLE_ALIASES.map(({ alias, style }): [string, string] => [alias, style]),
);

/** Resolved CSL style id, plus the normalized alias key when an alias was expanded. */
export interface ResolvedCitationStyle {
  normalizedFrom?: string;
  style: string;
}

/**
 * Normalizes a caller's style input (trimmed, lowercased, internal whitespace
 * collapsed) and resolves known non-CSL aliases to their CSL style id.
 * Canonical ids return without `normalizedFrom`.
 */
export function resolveCitationStyle(value: string): ResolvedCitationStyle {
  const key = value.trim().toLowerCase().replace(/\s+/g, ' ');
  const resolved = STYLE_ALIASES_BY_KEY.get(key);
  return resolved ? { style: resolved, normalizedFrom: key } : { style: key };
}

/** Style ids known to fall back silently to APA upstream. */
export const FALLBACK_CITATION_STYLES: ReadonlyArray<{ note: string; value: string }> = [
  { value: 'chicago-fullnote-bibliography', note: 'Retired id; use chicago-notes-bibliography.' },
  { value: 'chicago-note-bibliography', note: 'Retired id; use chicago-notes-bibliography.' },
  { value: 'turabian-fullnote-bibliography', note: 'Retired id.' },
  {
    value: 'nature-communications',
    note: 'A dependent journal style; use its independent parent (nature).',
  },
];

/**
 * The 61 CSL locales DataCite renders, with English names. CSL's other two,
 * tl-PH and hy-AM, are left out: DataCite answers them with the whole citation
 * in APA and US English.
 */
export const CSL_LOCALES: ReadonlyArray<[locale: string, name: string]> = [
  ['af-ZA', 'Afrikaans'],
  ['ar', 'Arabic'],
  ['bal-PK', 'Balochi (Pakistan)'],
  ['bg-BG', 'Bulgarian'],
  ['brh-PK', 'Brahui'],
  ['ca-AD', 'Catalan'],
  ['cs-CZ', 'Czech'],
  ['cy-GB', 'Welsh'],
  ['da-DK', 'Danish'],
  ['de-AT', 'German (Austria)'],
  ['de-CH', 'German (Switzerland)'],
  ['de-DE', 'German (Germany)'],
  ['el-GR', 'Greek'],
  ['en-GB', 'English (UK)'],
  ['en-US', 'English (US)'],
  ['es-CL', 'Spanish (Chile)'],
  ['es-ES', 'Spanish (Spain)'],
  ['es-MX', 'Spanish (Mexico)'],
  ['et-EE', 'Estonian'],
  ['eu', 'Basque'],
  ['fa-IR', 'Persian'],
  ['fi-FI', 'Finnish'],
  ['fr-CA', 'French (Canada)'],
  ['fr-FR', 'French (France)'],
  ['gl-ES', 'Galician (Spain)'],
  ['he-IL', 'Hebrew'],
  ['hi-IN', 'Hindi'],
  ['hr-HR', 'Croatian'],
  ['hu-HU', 'Hungarian'],
  ['id-ID', 'Indonesian'],
  ['is-IS', 'Icelandic'],
  ['it-IT', 'Italian'],
  ['ja-JP', 'Japanese'],
  ['km-KH', 'Khmer'],
  ['ko-KR', 'Korean'],
  ['la', 'Latin'],
  ['lij-IT', 'Ligurian'],
  ['lt-LT', 'Lithuanian'],
  ['lv-LV', 'Latvian'],
  ['mn-MN', 'Mongolian'],
  ['ms-MY', 'Malay'],
  ['nb-NO', 'Norwegian (Bokmål)'],
  ['nl-NL', 'Dutch'],
  ['nn-NO', 'Norwegian (Nynorsk)'],
  ['pa-PK', 'Punjabi (Shahmukhi)'],
  ['pl-PL', 'Polish'],
  ['pt-BR', 'Portuguese (Brazil)'],
  ['pt-PT', 'Portuguese (Portugal)'],
  ['ro-RO', 'Romanian'],
  ['ru-RU', 'Russian'],
  ['sk-SK', 'Slovak'],
  ['sl-SI', 'Slovenian'],
  ['sr-Cyrl-RS', 'Serbian (Cyrillic)'],
  ['sr-Latn-RS', 'Serbian (Latin)'],
  ['sv-SE', 'Swedish'],
  ['th-TH', 'Thai'],
  ['tr-TR', 'Turkish'],
  ['uk-UA', 'Ukrainian'],
  ['vi-VN', 'Vietnamese'],
  ['zh-CN', 'Chinese (PRC)'],
  ['zh-TW', 'Chinese (Taiwan)'],
];

/** CSL primary dialects: the full locale a bare language code selects. */
export const CSL_PRIMARY_DIALECTS: Readonly<Record<string, string>> = {
  af: 'af-ZA',
  ar: 'ar',
  bal: 'bal-PK',
  bg: 'bg-BG',
  brh: 'brh-PK',
  ca: 'ca-AD',
  cs: 'cs-CZ',
  cy: 'cy-GB',
  da: 'da-DK',
  de: 'de-DE',
  el: 'el-GR',
  en: 'en-US',
  es: 'es-ES',
  et: 'et-EE',
  eu: 'eu',
  fa: 'fa-IR',
  fi: 'fi-FI',
  fr: 'fr-FR',
  gl: 'gl-ES',
  he: 'he-IL',
  hi: 'hi-IN',
  hr: 'hr-HR',
  hu: 'hu-HU',
  id: 'id-ID',
  is: 'is-IS',
  it: 'it-IT',
  ja: 'ja-JP',
  km: 'km-KH',
  ko: 'ko-KR',
  la: 'la',
  lij: 'lij-IT',
  lt: 'lt-LT',
  lv: 'lv-LV',
  mn: 'mn-MN',
  ms: 'ms-MY',
  nb: 'nb-NO',
  nl: 'nl-NL',
  nn: 'nn-NO',
  pa: 'pa-PK',
  pl: 'pl-PL',
  pt: 'pt-PT',
  ro: 'ro-RO',
  ru: 'ru-RU',
  sk: 'sk-SK',
  sl: 'sl-SI',
  sr: 'sr-Latn-RS',
  sv: 'sv-SE',
  th: 'th-TH',
  tr: 'tr-TR',
  uk: 'uk-UA',
  vi: 'vi-VN',
  zh: 'zh-CN',
};

const LOCALES_BY_KEY = new Map([
  ...Object.entries(CSL_PRIMARY_DIALECTS),
  ...CSL_LOCALES.map(([locale]): [string, string] => [locale.toLowerCase(), locale]),
]);

/**
 * Resolves a caller's locale to a CSL locale: a full locale in any case
 * (`de-de` → `de-DE`, `_` accepted for `-`), or a bare language code expanded to
 * its CSL primary dialect (`de` → `de-DE`). `undefined` when CSL has no match.
 */
export function resolveCslLocale(value: string): string | undefined {
  const key = value.trim().replace(/_/g, '-').toLowerCase();
  return LOCALES_BY_KEY.get(key);
}

/** A pinned multi-creator, versioned DataCite dataset whose rendering differs across independent styles. */
export const STYLE_CANARY_DOI = '10.5061/dryad.234';
