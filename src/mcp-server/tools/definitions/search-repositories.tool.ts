/**
 * @fileoverview `datacite_search_repositories` — find DataCite repository
 * accounts by text and registry facets, or look up known repository ids, and
 * return the repositoryId that work search filters take.
 * @module mcp-server/tools/definitions/search-repositories
 */

import { tool, z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import {
  getDataCiteService,
  MAX_URL_CHARS,
  type RepositorySearchRequest,
  repositoriesSearchUrlLength,
  requestTooLong,
  type UrlShare,
} from '@/services/datacite/datacite-service.js';
import { mapRepository } from '@/services/datacite/mappers.js';
import {
  anyPhrase,
  composeQuery,
  providerNameClause,
  punctuationClause,
  repositoryLiteralFallbackClauses,
  singleLine,
} from '@/services/datacite/query-builder.js';
import { CALL_DEADLINE_MS } from '@/services/http/upstream-client.js';
import {
  FIELD_OF_SCIENCE_IDS,
  fieldOfScienceLabels,
  resolveFieldOfScience,
} from '@/services/reference/fields-of-science.js';
import {
  CERTIFICATE_IDS,
  CLIENT_TYPE_IDS,
  REPOSITORY_TYPE_IDS,
  resolveCertificate,
  resolveClientType,
  resolveRepositoryType,
} from '@/services/reference/vocabularies.js';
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
import { blockquote, flattenInline, num, orNA, urlLink } from './_text.js';

const AppliedFiltersSchema = z
  .object({
    field_of_science: z.string().optional().describe('Subject clause as sent.'),
    repository_types: z.string().optional().describe('repository-type as sent.'),
    certificates: z.string().optional().describe('certificate as sent.'),
    software: z.string().optional().describe('software as sent.'),
    client_type: z.string().optional().describe('client-type as sent.'),
    provider_id: z.string().optional().describe('provider-id as sent.'),
    provider_name: z.string().optional().describe('Provider-name clause as sent.'),
    repository_ids: z.string().optional().describe('ids as sent.'),
  })
  .describe('Every applied filter as sent upstream; {} when none.');

type AppliedFilters = z.infer<typeof AppliedFiltersSchema>;

/** The input, by its appliedFilters key, that sets each `/repositories` parameter. */
const PARAM_INPUTS = {
  certificates: 'certificates',
  clientType: 'client_type',
  ids: 'repository_ids',
  providerId: 'provider_id',
  repositoryTypes: 'repository_types',
  software: 'software',
} as const satisfies Record<
  Exclude<keyof RepositorySearchRequest, 'callerQuery' | 'page' | 'query' | 'size'>,
  keyof AppliedFilters
>;

/**
 * Each input's share of a repository search's request URL: the bytes the URL would
 * lose without it. An input `echoed` as one of the query's `clauses` loses that
 * clause (the whole query parameter with the last one); a parameter input loses its
 * parameter.
 */
function repositoryUrlShares(
  request: RepositorySearchRequest,
  clauses: readonly string[],
  echoed: Readonly<Record<string, string | undefined>>,
): UrlShare[] {
  const urlBytes = repositoriesSearchUrlLength(request);
  const { query: _, ...unqueried } = request;
  const shares: UrlShare[] = [];
  for (const [input, sent] of Object.entries(echoed)) {
    const at = sent === undefined ? -1 : clauses.indexOf(sent);
    if (at < 0) continue;
    const rest = clauses.toSpliced(at, 1);
    const without = rest.length > 0 ? { ...unqueried, query: composeQuery(rest) } : unqueried;
    shares.push({ input, bytes: urlBytes - repositoriesSearchUrlLength(without) });
  }
  for (const [param, input] of Object.entries(PARAM_INPUTS)) {
    if (!(param in request)) continue;
    const without = { ...request };
    delete without[param as keyof typeof PARAM_INPUTS];
    shares.push({ input, bytes: urlBytes - repositoriesSearchUrlLength(without) });
  }
  return shares;
}

/** Disjunction formatter for multi-action recovery hints. */
const OR_LIST = new Intl.ListFormat('en', { type: 'disjunction' });

/** Recovery guidance for a timed-out repository search, naming only inputs active on that call. */
function repositorySearchTimeoutHint(options: {
  activeFilters: readonly string[];
  hasQuery: boolean;
  idCount?: number;
  limit: number;
}): string {
  if (options.idCount !== undefined) {
    return options.idCount > 1
      ? 'Retry the call; if it times out again, split repository_ids into smaller batches.'
      : 'Retry the call shortly; DataCite did not answer this repository_ids lookup in time.';
  }
  const actions: string[] = [];
  if (options.hasQuery) actions.push('narrow query');
  if (options.limit > 20) actions.push('lower limit');
  if (options.activeFilters.length === 0) {
    actions.push('add narrowing filters');
  } else if (actions.length === 0) {
    actions.push(`narrow the search further (active: ${options.activeFilters.join(', ')})`);
  }
  return `Retry the call; if it times out again, ${OR_LIST.format(actions)}.`;
}

export const searchRepositoriesTool = tool('datacite_search_repositories', {
  title: 'Search DataCite repositories',
  description:
    "Find DataCite repository accounts by name or description text, field of science, repository type, certification (e.g. CoreTrustSeal), software platform, client type, or parent provider (provider_name or provider_id), or look up known repository IDs. Returns each repository's repositoryId — the value datacite_search_works takes in repository_ids — with its providerId, providerName, name, type, certificates, software, subjects, homepage, and re3data link. To rank repositories by how many works they hold on a topic, run datacite_search_works with that topic and include_facets: true; its repositories facet lists the top ten with counts.",
  annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: true },

  errors: [
    {
      reason: 'invalid_query',
      code: JsonRpcErrorCode.ValidationError,
      when: 'DataCite rejects the query input: its syntax (unbalanced parentheses or quotes, dangling operator), or a wildcard term too complex for DataCite to run.',
      severity: 'notice',
      thrownBy: 'service',
      recovery:
        'Fix the query syntax or shorten and simplify its wildcard terms, or search a plain repository name; datacite_list_reference topic query_syntax lists operators.',
    },
    {
      reason: 'conflicting_lookup',
      code: JsonRpcErrorCode.ValidationError,
      when: 'repository_ids combined with query or any filter.',
      severity: 'notice',
      recovery:
        'Look up known ids with repository_ids alone, or search with query and filters alone; an id lookup ignores filters.',
    },
    {
      reason: 'request_too_long',
      code: JsonRpcErrorCode.ValidationError,
      when: `The request URL would be longer than the ${num(MAX_URL_CHARS)} bytes DataCite accepts, checked before any request: each non-Latin letter in query, provider_name, or software takes several bytes.`,
      severity: 'notice',
      recovery:
        'Shorten or drop the inputs this error names, largest first; each non-Latin letter takes several bytes of the request URL, so search one or two distinctive words of a repository name or description.',
    },
    {
      reason: 'search_timeout',
      code: JsonRpcErrorCode.Timeout,
      when: `DataCite did not answer the repository search within the ${CALL_DEADLINE_MS / 1000} s call deadline.`,
      retryable: true,
      thrownBy: 'service',
      recovery:
        'Retry the call; if it times out again, narrow query, split repository_ids into smaller batches, add filters, or lower limit.',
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
    query: optionalString(z.string().max(MAX_CHARS.query)).describe(
      'Accent-sensitive text matched against repository names, alternate names, and descriptions. Accepts OpenSearch query-string syntax (escape literal / as \\/); if a query with reserved characters or apostrophes and no exclusion operator returns zero hits or a syntax error, it is retried once literally.',
    ),
    field_of_science: blankAsUnset(
      enumish(FIELD_OF_SCIENCE_IDS, resolveFieldOfScience).optional(),
    ).describe(
      'An OECD Fields of Science id or label the repository lists among its subjects, e.g. earth_and_related_environmental_sciences. List: datacite_list_reference topic fields_of_science.',
    ),
    repository_types: optionalArray(
      enumish(REPOSITORY_TYPE_IDS, resolveRepositoryType),
      6,
    ).describe(
      'Repository types (any match): institutional, disciplinary, multidisciplinary, project-related, governmental, other.',
    ),
    certificates: optionalArray(enumish(CERTIFICATE_IDS, resolveCertificate), 7).describe(
      'Certificates (any match): CoreTrustSeal, WDS, DSA, DINI, RatSWD, CLARIN, DIN 31644; any case. Few DataCite accounts list a certificate, so an unlisted repository is not necessarily uncertified.',
    ),
    software: optionalString(z.string().max(MAX_CHARS.phrase)).describe(
      'Software platform slug, lowercased: dataverse, dspace, invenio, ckan, open_journal_systems_ojs, … (free-form upstream; see datacite_list_reference topic software_platforms).',
    ),
    client_type: blankAsUnset(enumish(CLIENT_TYPE_IDS, resolveClientType).optional()).describe(
      'Account type: repository, periodical, igsnCatalog, or raidRegistry. Omitted: all.',
    ),
    provider_id: optionalString(providerIdString()).describe(
      'Parent provider id, e.g. dryad — the providerId a repository carries; to find one from an organization name, search with provider_name. Any case.',
    ),
    provider_name: optionalString(z.string().max(MAX_CHARS.phrase)).describe(
      'Accent-sensitive parent provider organization name phrase (e.g. "University of Oxford"), matched case-insensitively against provider names. Includes apostrophe variants when they fit. Use this to find a provider\'s providerId before filtering works by provider_ids.',
    ),
    repository_ids: optionalArray(repositoryIdString(), 1000).describe(
      'Known repository ids, shaped provider.repository (e.g. dryad.dryad); any case. Up to 1,000 inputs; queries the first 25 distinct normalized ids and names omitted ids. Use alone — an id lookup ignores query and filters.',
    ),
    limit: countInput(SEARCH_PAGE_CAP, 20).describe(
      'Requested repositories per page, a positive integer (default 20); values above 1,000 apply 1,000 with a notice unless strict limits are configured.',
    ),
    page: blankAsUnset(z.number().int().min(1).default(1)).describe(
      'Page number. Past the last page the list is empty.',
    ),
  }),

  output: z.object({
    repositories: z
      .array(
        z
          .object({
            repositoryId: z
              .string()
              .describe('Repository id — pass to datacite_search_works repository_ids.'),
            name: z.string().describe('Repository name.'),
            alternateName: z.string().optional().describe('Alternate name or acronym.'),
            providerId: z.string().optional().describe('Parent provider id (provider_ids filter).'),
            providerName: z
              .string()
              .optional()
              .describe('Parent provider organization name, when included upstream.'),
            clientType: z
              .string()
              .optional()
              .describe('repository, periodical, igsnCatalog, or raidRegistry.'),
            repositoryTypes: z
              .array(z.string())
              .describe('Repository types, e.g. disciplinary (repository_types filter values).'),
            certificates: z.array(z.string()).describe('Certificates held.'),
            software: z
              .string()
              .optional()
              .describe('Software platform, as the registry displays it.'),
            subjects: z.array(z.string()).describe('Subject labels the repository lists.'),
            language: z.array(z.string()).describe('Language codes.'),
            url: z.string().optional().describe('Homepage.'),
            re3data: z.string().optional().describe('re3data registry DOI URL.'),
            opendoar: z.string().optional().describe('OpenDOAR id.'),
            description: z.string().optional().describe('Description as registered.'),
            year: z.number().optional().describe('Year the account was created.'),
            isActive: z.boolean().optional().describe('Whether the account is active.'),
          })
          .describe('One repository account.'),
      )
      .describe('Repositories on this page, ordered by name.'),
    nextPage: z.number().optional().describe('Next page number, when more repositories match.'),
  }),

  enrichment: {
    totalCount: z.number().describe('Total repositories matching.'),
    effectiveQuery: z
      .string()
      .optional()
      .describe(
        'The composed search query, or * for an unfiltered search; absent for repository_ids lookup.',
      ),
    orderApplied: z
      .literal('name')
      .describe('Result order — always by name, as the registry returns it.'),
    appliedFilters: AppliedFiltersSchema,
    notice: z
      .string()
      .optional()
      .describe(
        'Guidance when nothing matched, the page is past the end, a requested repository id matched no account, a query was retried literally or its literal retry failed, or punctuation variants did not fit.',
      ),
  },
  enrichmentTrailer: {
    notice: { render: (notice) => (notice === undefined ? '' : blockquote(notice)) },
    orderApplied: { label: 'order' },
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
      'datacite_search_repositories',
      ctx,
      notices,
    );
    const applied: AppliedFilters = {};
    const query = input.query ? singleLine(input.query) || undefined : undefined;
    const providerName = input.provider_name
      ? singleLine(input.provider_name) || undefined
      : undefined;
    const software = input.software?.toLowerCase();

    let ids: string[] | undefined;
    if (input.repository_ids) {
      const searching = [
        query,
        providerName,
        input.field_of_science,
        input.repository_types,
        input.certificates,
        software,
        input.client_type,
        input.provider_id,
      ].some((value) => value !== undefined);
      if (searching) {
        throw ctx.fail(
          'conflicting_lookup',
          'repository_ids cannot be combined with query or filters: DataCite answers an id lookup without applying them.',
        );
      }
      const distinct = [...new Set(input.repository_ids.map((id) => id.toLowerCase()))];
      ids = distinct.slice(0, 25);
      if (distinct.length > ids.length)
        notices.push(
          `Queried the first 25 distinct repository ids. Not queried: ${distinct.slice(25).join(', ')}; request those ids separately.`,
        );
      applied.repository_ids = `ids=${ids.join(',')}`;
    }

    const providerId = input.provider_id?.toLowerCase();
    if (providerId) applied.provider_id = `provider-id=${providerId}`;

    const fosClause = input.field_of_science
      ? anyPhrase('subjects.subject', fieldOfScienceLabels(input.field_of_science))
      : undefined;
    if (fosClause) applied.field_of_science = fosClause;

    const repositoryTypes = input.repository_types && [...new Set(input.repository_types)];
    if (repositoryTypes) applied.repository_types = `repository-type=${repositoryTypes.join(',')}`;
    const certificates = input.certificates && [...new Set(input.certificates)];
    if (certificates) applied.certificates = `certificate=${certificates.join(',')}`;
    if (software) applied.software = `software=${software}`;
    if (input.client_type) applied.client_type = `client-type=${input.client_type}`;

    // An id batch returns every requested id on one page, whatever limit says.
    const size = ids ? Math.max(limit, ids.length) : limit;
    const baseRequest: RepositorySearchRequest = {
      callerQuery: query !== undefined,
      page: input.page,
      size,
      ...(ids && { ids }),
      ...(repositoryTypes && { repositoryTypes }),
      ...(certificates && { certificates }),
      ...(software && { software }),
      ...(input.client_type && { clientType: input.client_type }),
      ...(providerId && { providerId }),
    };

    let providerClause: string | undefined;
    if (providerName) {
      const unexpanded = providerNameClause(providerName);
      const expanded = punctuationClause(
        providerName,
        'apostrophe',
        providerNameClause,
        MAX_URL_CHARS,
      );
      const requestWith = (clause: string): RepositorySearchRequest => {
        const candidateClauses = [
          ...(query ? [`(${query})`] : []),
          ...(fosClause ? [fosClause] : []),
          clause,
        ];
        return { ...baseRequest, query: composeQuery(candidateClauses) };
      };
      if (
        typeof expanded === 'string' &&
        repositoriesSearchUrlLength(requestWith(expanded)) <= MAX_URL_CHARS
      ) {
        providerClause = expanded;
      } else {
        providerClause = unexpanded;
        if (expanded !== undefined) {
          notices.push(
            "Matching punctuation variants for provider_name would exceed DataCite's URL budget. This search uses the original spelling. Shorten the search to include variants.",
          );
        }
      }
      applied.provider_name = providerClause;
    }

    const filterClauses = [
      ...(fosClause ? [fosClause] : []),
      ...(providerClause ? [providerClause] : []),
    ];
    const clauses = [...(query ? [`(${query})`] : []), ...filterClauses];
    const effectiveQuery = composeQuery(clauses);

    const request: RepositorySearchRequest = {
      ...baseRequest,
      ...(clauses.length > 0 && { query: effectiveQuery }),
    };
    const urlBytes = repositoriesSearchUrlLength(request);
    if (urlBytes > MAX_URL_CHARS) {
      const echoed = { ...(query !== undefined && { query: `(${query})` }), ...applied };
      const shares = repositoryUrlShares(request, clauses, echoed);
      const { message, data } = requestTooLong('search', urlBytes, shares);
      throw ctx.fail('request_too_long', message, data);
    }

    let fallbackQuery: string | undefined;
    if (query !== undefined) {
      for (const candidateClause of repositoryLiteralFallbackClauses(query, MAX_URL_CHARS)) {
        const candidate = composeQuery([candidateClause, ...filterClauses]);
        if (candidate === effectiveQuery) continue;
        if (repositoriesSearchUrlLength({ ...request, query: candidate }) <= MAX_URL_CHARS) {
          fallbackQuery = candidate;
          break;
        }
      }
    }

    const timeoutHint = repositorySearchTimeoutHint({
      activeFilters: Object.keys(applied),
      hasQuery: query !== undefined,
      ...(ids !== undefined && { idCount: ids.length }),
      limit,
    });
    const { list, fallbackReason, fallbackFailed } =
      await getDataCiteService().searchRepositoriesWithFallback(
        request,
        fallbackQuery,
        ctx,
        timeoutHint,
      );
    const usedQuery = fallbackReason && fallbackQuery ? fallbackQuery : effectiveQuery;
    if (!ids) ctx.enrich.echo(usedQuery);
    ctx.enrich({ orderApplied: 'name', appliedFilters: applied });

    const total = list.meta.total ?? 0;
    ctx.enrich.total(total);

    if (fallbackReason === 'zero_hits') {
      notices.push(
        'No repositories matched query as OpenSearch syntax, so it was retried as literal text.',
      );
    } else if (fallbackReason === 'parse_error') {
      notices.push(
        'query could not be parsed as OpenSearch syntax, so it was retried as literal text.',
      );
    } else if (fallbackFailed) {
      notices.push(
        'A literal-text retry for punctuation in query could not be completed because DataCite did not answer; retry the call or simplify query.',
      );
    }

    const providers = new Map(
      (list.included ?? [])
        .filter((entry) => entry.type === 'providers')
        .map((entry) => [entry.id, entry] as const),
    );
    const repositories = list.data.map((resource) => mapRepository(resource, providers));
    const nextPage = input.page * size < total ? input.page + 1 : undefined;

    if (total === 0) {
      notices.push('No DataCite repositories matched.');
      if (software) {
        notices.push(
          'Software slugs are free-form lowercase ids; see datacite_list_reference topic software_platforms.',
        );
      }
      if (query) {
        notices.push(
          'Repository text search covers names and descriptions only; to find repositories by what they publish, run datacite_search_works with include_facets: true.',
        );
      }
    } else if ((input.page - 1) * size >= total) {
      notices.push(
        `Page ${input.page} is past the end of the results; the last page is ${num(Math.ceil(total / size))}, so request that page or an earlier one.`,
      );
    }
    // DataCite drops an unknown id from the batch without saying so.
    if (ids && input.page === 1) {
      const returned = new Set(repositories.map((r) => r.repositoryId.toLowerCase()));
      const missing = ids.filter((id) => !returned.has(id));
      if (missing.length > 0) {
        notices.push(
          `No DataCite repository has the id${missing.length === 1 ? '' : 's'} ${missing.join(', ')}; check the spelling, or search by name with query.`,
        );
      }
    }
    if (notices.length > 0) ctx.enrich.notice(notices.join(' '));

    ctx.log.info('Repository search completed', { total, returned: repositories.length });
    return { repositories, ...(nextPage !== undefined && { nextPage }) };
  },

  format: (result) => {
    const lines = [
      `**${result.repositories.length} repositories on this page** (ordered by name)`,
      '',
    ];
    const list = (values: string[], empty: string) =>
      values.length > 0 ? values.map(flattenInline).join(', ') : empty;
    for (const r of result.repositories) {
      const provider =
        r.providerName && r.providerId
          ? `${flattenInline(r.providerName)} (${flattenInline(r.providerId)})`
          : r.providerName
            ? flattenInline(r.providerName)
            : orNA(r.providerId);
      lines.push(`### ${flattenInline(r.name)} (${flattenInline(r.repositoryId)})`);
      lines.push(
        `- **Provider:** ${provider} · **Client type:** ${orNA(r.clientType)} · **Types:** ${list(r.repositoryTypes, 'none listed')} · **Certificates:** ${list(r.certificates, 'none')}`,
        `- **Software:** ${orNA(r.software)} · **Languages:** ${list(r.language, 'none listed')} · **Since:** ${orNA(r.year)} · **Active:** ${r.isActive === undefined ? 'Not available' : r.isActive}`,
      );
      if (r.alternateName) lines.push(`- **Also known as:** ${flattenInline(r.alternateName)}`);
      lines.push(
        `- **Homepage:** ${r.url === undefined ? 'Not available' : urlLink(r.url)} · **re3data:** ${orNA(r.re3data)} · **OpenDOAR:** ${orNA(r.opendoar)}`,
      );
      lines.push(
        `- **Subjects:** ${r.subjects.length ? r.subjects.map(flattenInline).join('; ') : 'none listed'}`,
      );
      if (r.description) lines.push('', blockquote(r.description));
      lines.push('');
    }
    lines.push(
      result.nextPage !== undefined ? `**Next page:** page ${result.nextPage}` : '**Last page.**',
    );
    return [{ type: 'text', text: lines.join('\n') }];
  },
});
