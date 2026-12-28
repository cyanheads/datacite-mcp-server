<div align="center">
  <h1>@cyanheads/datacite-mcp-server</h1>
  <p><b>Search DataCite datasets and software, fetch DOI metadata, trace relations, format citations via MCP. STDIO or Streamable HTTP.</b>
  <div>6 Tools</div>
  </p>
</div>

<div align="center">

[![Version](https://img.shields.io/badge/Version-0.2.6-blue.svg?style=flat-square)](./CHANGELOG.md) [![License](https://img.shields.io/badge/License-Apache%202.0-orange.svg?style=flat-square)](./LICENSE) [![Docker](https://img.shields.io/badge/Docker-ghcr.io-2496ED?style=flat-square&logo=docker&logoColor=white)](https://github.com/users/cyanheads/packages/container/package/datacite-mcp-server) [![MCP SDK](https://img.shields.io/badge/MCP%20SDK-^2.6.0-green.svg?style=flat-square)](https://modelcontextprotocol.io/) [![npm](https://img.shields.io/npm/v/@cyanheads/datacite-mcp-server?style=flat-square&logo=npm&logoColor=white)](https://www.npmjs.com/package/@cyanheads/datacite-mcp-server) [![TypeScript](https://img.shields.io/badge/TypeScript-^7.1.2-3178C6.svg?style=flat-square)](https://www.typescriptlang.org/) [![Bun](https://img.shields.io/badge/Bun-v1.5.0-blueviolet.svg?style=flat-square)](https://bun.sh/)

</div>

<div align="center">

[![Install in Claude Desktop](https://img.shields.io/badge/Install_in-Claude_Desktop-D97757?style=for-the-badge&logo=anthropic&logoColor=white)](https://github.com/cyanheads/datacite-mcp-server/releases/latest/download/datacite-mcp-server.mcpb) [![Install in Codex](https://img.shields.io/badge/Install_in-Codex-000000?style=for-the-badge&logo=data%3Aimage%2Fsvg%2Bxml%3Bbase64%2CPHN2ZyByb2xlPSJpbWciIHZpZXdCb3g9IjAgMCAyNCAyNCIgeG1sbnM9Imh0dHA6Ly93d3cudzMub3JnLzIwMDAvc3ZnIj48dGl0bGU%2BT3BlbkFJPC90aXRsZT48cGF0aCBmaWxsPSJ3aGl0ZSIgZD0iTTIyLjI4MTkgOS44MjExYTUuOTg0NyA1Ljk4NDcgMCAwIDAtLjUxNTctNC45MTA4IDYuMDQ2MiA2LjA0NjIgMCAwIDAtNi41MDk4LTIuOUE2LjA2NTEgNi4wNjUxIDAgMCAwIDQuOTgwNyA0LjE4MThhNS45ODQ3IDUuOTg0NyAwIDAgMC0zLjk5NzcgMi45IDYuMDQ2MiA2LjA0NjIgMCAwIDAgLjc0MjcgNy4wOTY2IDUuOTggNS45OCAwIDAgMCAuNTExIDQuOTEwNyA2LjA1MSA2LjA1MSAwIDAgMCA2LjUxNDYgMi45MDAxQTUuOTg0NyA1Ljk4NDcgMCAwIDAgMTMuMjU5OSAyNGE2LjA1NTcgNi4wNTU3IDAgMCAwIDUuNzcxOC00LjIwNTggNS45ODk0IDUuOTg5NCAwIDAgMCAzLjk5NzctMi45MDAxIDYuMDU1NyA2LjA1NTcgMCAwIDAtLjc0NzUtNy4wNzI5em0tOS4wMjIgMTIuNjA4MWE0LjQ3NTUgNC40NzU1IDAgMCAxLTIuODc2NC0xLjA0MDhsLjE0MTktLjA4MDQgNC43NzgzLTIuNzU4MmEuNzk0OC43OTQ4IDAgMCAwIC4zOTI3LS42ODEzdi02LjczNjlsMi4wMiAxLjE2ODZhLjA3MS4wNzEgMCAwIDEgLjAzOC4wNTJ2NS41ODI2YTQuNTA0IDQuNTA0IDAgMCAxLTQuNDk0NSA0LjQ5NDR6bS05LjY2MDctNC4xMjU0YTQuNDcwOCA0LjQ3MDggMCAwIDEtLjUzNDYtMy4wMTM3bC4xNDIuMDg1MiA0Ljc4MyAyLjc1ODJhLjc3MTIuNzcxMiAwIDAgMCAuNzgwNiAwbDUuODQyOC0zLjM2ODV2Mi4zMzI0YS4wODA0LjA4MDQgMCAwIDEtLjAzMzIuMDYxNUw5Ljc0IDE5Ljk1MDJhNC40OTkyIDQuNDk5MiAwIDAgMS02LjE0MDgtMS42NDY0ek0yLjM0MDggNy44OTU2YTQuNDg1IDQuNDg1IDAgMCAxIDIuMzY1NS0xLjk3MjhWMTEuNmEuNzY2NC43NjY0IDAgMCAwIC4zODc5LjY3NjVsNS44MTQ0IDMuMzU0My0yLjAyMDEgMS4xNjg1YS4wNzU3LjA3NTcgMCAwIDEtLjA3MSAwbC00LjgzMDMtMi43ODY1QTQuNTA0IDQuNTA0IDAgMCAxIDIuMzQwOCA3Ljg3MnptMTYuNTk2MyAzLjg1NThMMTMuMTAzOCA4LjM2NCAxNS4xMTkyIDcuMmEuMDc1Ny4wNzU3IDAgMCAxIC4wNzEgMGw0LjgzMDMgMi43OTEzYTQuNDk0NCA0LjQ5NDQgMCAwIDEtLjY3NjUgOC4xMDQydi01LjY3NzJhLjc5Ljc5IDAgMCAwLS40MDctLjY2N3ptMi4wMTA3LTMuMDIzMWwtLjE0Mi0uMDg1Mi00Ljc3MzUtMi43ODE4YS43NzU5Ljc3NTkgMCAwIDAtLjc4NTQgMEw5LjQwOSA5LjIyOTdWNi44OTc0YS4wNjYyLjA2NjIgMCAwIDEgLjAyODQtLjA2MTVsNC44MzAzLTIuNzg2NmE0LjQ5OTIgNC40OTkyIDAgMCAxIDYuNjgwMiA0LjY2ek04LjMwNjUgMTIuODYzbC0yLjAyLTEuMTYzOGEuMDgwNC4wODA0IDAgMCAxLS4wMzgtLjA1NjdWNi4wNzQyYTQuNDk5MiA0LjQ5OTIgMCAwIDEgNy4zNzU3LTMuNDUzN2wtLjE0Mi4wODA1TDguNzA0IDUuNDU5YS43OTQ4Ljc5NDggMCAwIDAtLjM5MjcuNjgxM3ptMS4wOTc2LTIuMzY1NGwyLjYwMi0xLjQ5OTggMi42MDY5IDEuNDk5OHYyLjk5OTRsLTIuNTk3NCAxLjQ5OTctMi42MDY3LTEuNDk5N1oiLz48L3N2Zz4%3D)](https://developers.openai.com/codex/mcp) [![Install in GitHub Copilot](https://img.shields.io/badge/Install_in-GitHub_Copilot-000000?style=for-the-badge&logo=githubcopilot&logoColor=white)](https://vscode.dev/redirect?url=vscode:mcp/install?%7B%22name%22%3A%22datacite-mcp-server%22%2C%22command%22%3A%22npx%22%2C%22args%22%3A%5B%22-y%22%2C%22%40cyanheads%2Fdatacite-mcp-server%22%5D%7D)

[![Framework](https://img.shields.io/badge/Built%20on-@cyanheads/mcp--ts--core-67E8F9?style=flat-square)](https://www.npmjs.com/package/@cyanheads/mcp-ts-core)

</div>

<div align="center">

**Public Hosted Server:** [https://datacite.caseyjhand.com/mcp](https://datacite.caseyjhand.com/mcp)

</div>

---

## Overview

DOI metadata from DataCite for datasets, software, samples, workflows, and other research outputs that repositories deposit worldwide. Search it, open a record in full, trace a DOI's relations (versions, parts, supplements, citations), find the repositories that publish in a field, and format citations. No API key required.

### Tools

| Tool | Description |
|:---|:---|
| `datacite_search_works` | Search works by plain text or query syntax plus structured filters, in ranked pages or a full cursor walk, with optional facet counts |
| `datacite_get_work` | Fetch the full deposited metadata for one DOI, or learn which registration agency holds a DOI DataCite doesn't |
| `datacite_trace_relations` | Map the relation graph around any DOI — versions, parts, supplements, derivations, citations — with each edge's source |
| `datacite_search_repositories` | Find repository accounts by text, field of science, type, certificate, software, or provider, and get the `repositoryId` work search filters on |
| `datacite_get_citation` | Render a DOI as a formatted citation in a CSL style and locale, or as BibTeX, RIS, CSL JSON, and other machine formats |
| `datacite_list_reference` | Look up the vocabularies, identifier forms, and coverage rules the other tools accept, offline |

## Capability reference

### `datacite_search_works` <sub>tool</sub>

- `text` (literal words, with angle brackets removed; a single DOI in any accepted form normalizes to its bare lowercase DOI before escaping without treating multi-word text as a DOI; nonblank text that leaves no searchable clause fails as `invalid_text`; a zero-hit single ASCII alphanumeric token of at least 5 characters with both a letter and a digit suggests `query` `doi:*/<lowercased-token>` for bare IGSNs) or `query` (OpenSearch query syntax), ANDed with filters: `resource_types`, `creator` (ORCID iD or name), `affiliation` (ROR ID or name), `affiliation_country`, `funder` (ROR ID, Crossref Funder ID, or name; `include_child_funders` with a ROR ID or a Crossref Funder ID that resolves to one ROR ID), `subject`, `fields_of_science`, `repository_ids`, `provider_ids`, `certificates`, `licenses`, `language`, `place`, `bbox`, `published_from` / `published_to`, `version_scope`, and `min_citations`; list filters take up to 10 values except `certificates` (up to 7, canonical exact-case spellings), any of which match. Optional-metadata coverage is sparse: roughly half of works omit `language`, under 10% carry `fields_of_science` (`text`/`subject` reach the others), `affiliation` ROR IDs and `affiliation_country` reach mostly identifier-backed affiliations (`affiliation` by name reaches the others), and few accounts list `certificates`
- Positive integer `limit` (default 20), applied at most 1,000 with a requested/applied notice; ranked `page`s reach the first 10,000 matches under `sort` (`relevance`, `newest`, `oldest`, `recently_updated`, `most_cited`, `most_viewed`, `most_downloaded`; default `relevance` with `text` or `query`, else `newest`), while `cursor: "*"` walks the whole result set in registration order through `nextCursor` and takes neither `page` nor `sort`. A ranked ceiling stop is distinguished from the last page. Slow searches get a single attempt up to the 45 s call deadline (fast transient failures still retry up to 3×), surfacing as retryable `search_timeout` with recovery hints naming active inputs
- `affiliation_country` accepts current and formerly assigned ISO alpha-2 codes plus `XK`, in any case. `UK` maps to `GB` with a notice; unassigned codes fail as `invalid_filter` before searching
- `funder` accepts Crossref Funder IDs as digits without a leading zero, a DOI such as `10.13039/100000001`, a `doi:` or `info:doi/` form, or an HTTP(S) `doi.org` or `dx.doi.org` URL. The DOI separator can be `%2F` or `%2f`. Trailing slashes are accepted on resolver URLs only
- Crossref Funder IDs resolve through one exact ROR FundRef mapping before searching `funded-by`; an unavailable, incomplete, or ambiguous mapping keeps literal identifier matching and discloses reduced coverage. The cached, paced lookup takes at most five seconds without retry. A cursor walk keeps its initial resolved or literal filter on every continuation without another ROR lookup, including across server restarts. `include_child_funders` with a Crossref Funder ID searches `funded-by` on its resolved ROR ID and needs that mapping: a Funder ID that ROR maps to no organization or to several fails as `invalid_filter`, and so does `include_child_funders` with a funder name or no funder; a ROR outage, rate limit, or timeout fails as the retryable `ror_unavailable`, and the next call looks the ID up again
- Accents matter in `text`, `creator`, `affiliation`, `funder`, `subject` and `place`. Plain text, names and subject phrases match all combinations of `'`, `’`, `‘` and `ʼ`. Place substrings match both `-` and `–`. This expansion leaves raw `query` and identifiers alone. If the variants would exceed the URL limit, the search keeps the original spelling and reports reduced coverage
- A `creator` or `funder` name matches as a proximity phrase inside one creator or one funding reference, so its words cannot come from two co-authors; a different person or funder with the same name still matches. `place` matches anywhere inside deposited place names (`India` also matches Indiana), tried in six case forms — as typed, lowercase, uppercase, with every word capitalized, with every word capitalized except non-initial connectors (`of`, `the`, `and`, `de`, `la`, `del`, `da`, `von`, `van`; initial word always capitalized), and with the first word capitalized — so give a name with other mixed capitalization as deposited; for one exact, case-sensitive name use `query` with `geoLocations.geoLocationPlace:"Svalbard"`. A `place` with a case form over 250 characters, or whose case forms would make the request longer than the 8,201 bytes DataCite accepts, matches whole deposited names exactly, with a notice; keep the same filters and `include` selection throughout a walk
- `bbox` (`west`, `south`, `east`, `north` in decimal degrees; `west` greater than `east` crosses the antimeridian) matches works that deposit a point inside the box, a box overlapping it, or a polygon vertex inside it; all four sides are required, with `south` no greater than `north`. DataCite pools a work's locations, so a latitude and a longitude from two different deposited locations can match together: each row carries `inBbox`, false for a work that matched only that way, and a notice counts those rows. `totalCount` includes them. `bbox` reaches deposited coordinates only; `place` reaches works that name a place without them
- If the request URL would exceed DataCite’s 8,201-byte limit, `request_too_long` names the inputs to shorten or drop, largest first. Non-Latin letters and escaped punctuation can take several bytes each. The server checks the URL after any ROR lookup and before sending the search to DataCite. The same limit applies to `datacite_search_repositories` and the root lookup of `datacite_trace_relations`
- `totalCount` counts DOIs, so a versioned work counts once per DOI: its concept DOI and each version DOI, as Zenodo registers them. `version_scope` `series` counts each version series once, through its concept DOI; `releases` counts only the versions; `all` (default) counts every DOI. Figshare's `.vN` DOIs, which point at their base DOI with `IsIdenticalTo`, count twice under any scope
- License ids are trimmed and lowercased, preserving internal spaces (`cc0 1.0` differs from `cc0-1.0`); reuse the licenses facet ids exactly. The `licenses` filter and facet read the deposited `rightsIdentifier` only, so a work that deposits its license only as a URI is missed: its row carries `rightsUris`, and `query` with `rightsList.rightsUri:*creativecommons.org/licenses/by/4.0*` (case-sensitive) reaches such works; zero-hit searches also suggest canonical license ids for common alternate spellings without changing the exact filter, and explain `min_citations` exclusions. `query` also supports deposition timestamps, e.g. `created:[2026-10-16 TO *]`, `updated`, and `registered`
- Each row surfaces `issued` when the deposit carries an informative `Issued` date (such as `YYYY-MM-DD`, `YYYY-MM`, an ISO 8601 timestamp, a range, or a year differing from `publicationYear`), while `created` records when DataCite created the DOI record rather than publication or issue date
- Choose either field with `include` or request both with `include: ["fundingReferences", "creatorIdentifiers"]`. Funding includes every mapped reference and its deposited award details. Creator details cover the first 100 mapped creators in deposit order, with ORCID iDs and affiliation ROR IDs where available. A requested field with no entries is `[]`. Large pages can grow substantially. When `creatorCount` exceeds 100, call `datacite_get_work` with the row’s DOI, `list: "creators"` and `offset: 100`
- `include_facets` adds top counts for resource types, years, repositories, providers, affiliations, fields of science, and licenses. Computing facets can add tens of seconds on broad searches. Every successful search reports `totalCount`, `effectiveQuery`, `sortApplied`, and `appliedFilters`
- Exact identifier filters cover deposited ORCID forms including legacy URLs, bare and HTTP(S) ROR affiliation IDs, and bare and doi.org / dx.doi.org URLs for literal Crossref Funder ID matching
- Bounding-box searches can find deposited boxes whose reversed longitude bounds straddle zero. DataCite's scalar index cannot compare two deposited bounds, so reversed bounds with the same sign can still be missed
- When only the earlier identifier or bounding-box query fits DataCite's URL limit, the search uses it with a reduced-coverage notice. A cursor walk keeps the query it started with, including cursors issued before the coverage expanded
- A work with a deposited `Withdrawn` date entry carries `withdrawal.dates` in deposit order, including repeats. An empty array means the deposit marks a withdrawal with no usable date. Blank, missing, null, and DataCite unknown-value codes supply no date. Findable withdrawn works still match searches

---

### `datacite_get_work` <sub>tool</sub>

- One `doi`, in any case: bare, with a `doi:` or `info:doi/` prefix, as a doi.org URL, or `%2F`-encoded
- `sections` selects from 14 record groups (`creators`, `contributors`, `container`, `dates`, `subjects`, `descriptions`, `fundingReferences`, `geoLocations`, `rights`, `sizes`, `formats` including `formatCounts`, `alternateIdentifiers`, `relatedIdentifiers` including `relatedIdentifierCounts`, `relatedItems`) beside the identity fields, titles, `contentUrls`, counts, and timestamps. The `sections` echo uses canonical names and includes any group added by `list` or `relation_types`. Omit `sections` for the full record. A deposited `withdrawal.dates` marker, `supersededBy` assertions, `contentUrls` (and any `contentUrls` entry in `truncatedLists`), and opt-in `overTime` return even when `sections` filters other groups
- `supersededBy` lists every deposited `IsObsoletedBy` assertion, even outside the selected sections, page or relation types. Check the identifier type before following a replacement. An assertion without an identifier still marks supersession. `Obsoletes` and `IsPreviousVersionOf` alone do not
- Titles, creators and contributors with ORCID iDs and ROR affiliations, dates, subjects, descriptions, funding, geolocations, rights, sizes, deduplicated exact-case `formats` with occurrence counts in `formatCounts`, related identifiers and items, repository and provider, and `counts` (citations, references, versions, parts, views, downloads); long lists are capped and their full sizes reported in `truncatedLists` and `relatedIdentifierCounts`
- Page one capped `list` with a zero-based `offset` (default 0): `contentUrls`, `creators`, `contributors`, `relatedIdentifiers`, `subjects`, `fundingReferences`, and `sizes` return up to 100 entries, `relatedItems` 25, and `geoLocations` 50 (`contentUrls` is omitted when empty unless selected with `list`, in which case it returns `[]` with `listPage`). Offsets index valid mapped entries in deposit order. `listPage` reports `list`, `offset`, `total`, and `nextOffset` while entries remain; other metadata keeps its normal caps. Default truncation notices give exact continuation inputs. An offset requires `list` or `relation_types`; past-end pages are empty
- Set `include_over_time: true` (default `false`) to also run a best-effort second lookup for `overTime` — citations by calendar year (`citations`, `citationsWithoutYear?`) and repository-reported views and downloads by month (`views`, `downloads`). Empty arrays mean no series was reported rather than zero use, and totals can drift slightly from aggregate `counts`. Cached separately (15 min) and works alongside `sections` and `list`/`offset` paging; concurrency limits or upstream failures degrade to a notice while leaving the main record intact (caller cancellation and `rate_limited` still fail)
- `relation_types` (any case, the `datacite_trace_relations` vocabulary) pages only the `relatedIdentifiers` entries asserting those types, in deposit order, and selects that list on its own; any other `list` is rejected as `relation_types_other_list`. `offset`, `listPage.total`, and `listPage.nextOffset` count the filtered entries and `listPage.relationTypes` echoes the filter, while `relatedIdentifierCounts` stays the whole record's. When `relatedIdentifiers` is capped, `truncatedLists[].byRelationType` and the default notice give one continuation per relation type with entries past the cap
- Related items carry their own volume, issue, number, pages, edition, publisher, year, creators, and contributors when deposited
- Creators and contributors, including those on related items, can carry an ORCID iD inferred from a valid HTTP(S) ORCID URL when the scheme label is blank, absent, or `URL`. Affiliations and the work's publisher use the same rule for ROR. Bare IDs require the matching label. Explicitly labeled ORCIDs take precedence, and inferred ORCID source entries stay in `otherIdentifiers`
- `container` carries DataCite REST venue metadata separately from `relatedItems`. It keeps any populated `type`, `title`, `identifier`, `identifierType`, `volume`, `issue`, `firstPage`, or `lastPage` as text, even when the venue has no title. The title uses the same plain-text and unknown-value handling as work titles. An empty container is omitted
- `sections` and `list` accept case and punctuation variants, such as `related_identifiers` for `relatedIdentifiers`. `list` still requires a pageable group and reports the canonical name in `listPage.list`
- Titles, search snippets, and the names of people, publishers, funders, and subjects are plain text, with recognized formatting tags (including `jats:` forms such as `<jats:p>`) removed and entities decoded once before snippet truncation, including all semicolon-terminated WHATWG named references such as `&alpha;` and `&beta;`; facet ids and `place` stay as deposited. Across `datacite_get_work`, `datacite_search_works`, and `datacite_trace_relations`, the ten DataCite Schema 4.6 Appendix 3 unknown-value codes (`:unac`, `:unal`, `:unap`, `:unas`, `:unav`, `:unkn`, `:none`, `:null`, `:tba`, `:etal` — case-insensitive, trimmed, with an optional single matched pair of parentheses, plus `"Family, Given"` person-name pairs) expand in titles, publishers, and person names to `Unknown value (<code> — <definition>)`, while code-only `givenName`/`familyName` fields are omitted, real affiliations, roles, and identifiers stay intact, and search rows share the `[givenName, familyName]` fallback when `name` is absent. Structured descriptions keep their deposited text; rendered descriptions preserve paragraph and line boundaries
- Geolocations preserve points, boxes, ordered polygon vertices, and optional polygon interior points. Incomplete polygons are omitted with a notice; valid sibling geometry remains
- A DOI DataCite holds no public record for returns `found: false` with `missReason` (`other_agency`, `does_not_exist`, `not_public`, `unclassified`), the `registrationAgency` when known, and `guidance`

---

### `datacite_trace_relations` <sub>tool</sub>

- Any agency's `doi`: a DataCite dataset or software DOI, or a journal article's DOI to find the DataCite data and software it cites or that cite, supplement, or derive from it
- `depth` 1 (default) or 2 — the second hop expands at most 10 DataCite neighbours, fewer when one reverse-lookup URL for them would pass DataCite's 8,201-byte limit, and runs only when the first hop leaves `max_nodes` room; positive integer `max_nodes` (default 50, root included), applied at most 100 with a notice, fills with own-metadata targets, then records pointing at the root, then Event Data endpoints, then the second hop; `relation_types` keeps only the listed relation types, read from the traced DOI's side (omitted: all); `include_event_data` (default `true`) adds Event Data citation links by default, plus `HasPart`/`IsPartOf` links when explicitly requested in `relation_types` (both sides for DataCite roots, outgoing links to confirmed DataCite works for non-DataCite roots)
- Hydrated DataCite nodes carry deposited `version` when present (omitted when absent or blank; rendered in the node table with `Not available` fallback). Edges keep `relationType` exactly as asserted and list their `sources` (`metadata`, `reverse_metadata`, `event_data`); `coverage` states how much of each source was read (up to 100 reverse records per hop, or the first 10 when those are large or the 100-record follow-up page does not answer, and up to 100 events per call), and `rootCounts` carries DataCite's own counts for comparison. Follow-up reads (100-record reverse page 2 at either hop, and depth-2 own-metadata and reverse lookups) use a single attempt and preserve already-read records on timeout or outage, setting `coverage.reverseMetadata.secondHopUnread` and emitting notices naming affected neighbours (root lookup, root reverse page 1, rate limits, and cancellation still fail). Under `relation_types`, `reverseMetadata.total` and `secondHop.total` are upstream match-count upper bounds because DataCite indexes `relatedIdentifiers` and `relatedItems` flat (returned edges remain pair-verified client-side). When reverse records go unread, a notice gives the counts and, unless it is over 2,000 characters or a page of that search would pass DataCite's URL limit, the `datacite_search_works` `query` that lists matching records (which can include non-paired matches under `relation_types`). An absent edge is not evidence that no relationship exists
- Reverse lookups inspect both `relatedIdentifiers` and identified `relatedItems`, verify each assertion's target and type, and merge identical edges
- `event_offset` (0–9,999, absolute and zero-based) selects Event-Data-only tracing, including when set to 0: metadata edges and depth-2 expansion are skipped. Continue with `coverage.eventData.nextEventOffset` and the same DOI and filters. Each call reads one upstream page and stops before an eligible endpoint that cannot fit `max_nodes`; root-only calls explain how to raise the cap. Coverage distinguishes exhaustion, a blocked classification lookup, unavailable/skipped reads, and the upstream 10,000-result ceiling. Upstream ordering can change between calls; continuations are not snapshots

---

### `datacite_search_repositories` <sub>tool</sub>

- Accent-sensitive `query` text over names and descriptions (accepts OpenSearch syntax with literal `/` escaped as `\/`; a query with reserved characters or apostrophes and no unquoted exclusion operator that returns zero hits or a syntax/lexical error is retried once literally with a notice), plus `field_of_science`, `repository_types`, `certificates` (few accounts list one), `software`, `client_type`, `provider_id`, and `provider_name` (accent-sensitive parent provider organization name phrase, apostrophe-expanded when it fits; use to find a `providerId`); or `repository_ids` alone (up to 1,000 inputs) to look up the first 25 distinct normalized ids in input order. A notice names unqueried ids; missing-id notices cover queried ids only
- Positive integer `limit` (default 20), applied at most 1,000 with a requested/applied notice, with `page`; name-ordered rows carry the `repositoryId` that `datacite_search_works` takes in `repository_ids`, plus `providerId`, `providerName`, types, certificates, software, subjects, homepage, and re3data link. Slow searches get a single attempt up to the 45 s deadline (fast failures still retry), surfacing as retryable `search_timeout` with active-input hints
- Search responses echo the winning `effectiveQuery` (`*` without query clauses, or the literal fallback query when fallback matched), including empty pages; ID lookups report `appliedFilters.repository_ids` without a query echo

---

### `datacite_get_citation` <sub>tool</sub>

- `format`: `text` (default), `csl_json`, `bibtex`, `ris`, `datacite_json`, `datacite_xml`, `schema_org`, `codemeta`, or `jats`
- For `text` only: `style` takes a CSL style id (default `apa`; verified ids under `datacite_list_reference` topic `citation_styles`), or the aliases `mla` / `Modern Language Association` (case-insensitive, internal whitespace collapsed), which normalize to `modern-language-association` with a notice; other spaced strings reject at schema. A style DataCite would silently render as APA fails as `unsupported_style`, with bare `chicago` and `harvard` hinting verified ids (`chicago-author-date`, `chicago-notes-bibliography`; `harvard-cite-them-right`, `elsevier-harvard`); `locale` takes one of the 61 CSL locales DataCite renders (`en-GB`, `de-DE`, `fr-FR`, …) or a bare language code that expands to its primary dialect (`de` → `de-DE`), default `en-US` (list: topic `citation_locales`)
- `text` returns the citation as plain text in `citation` and the upstream markup in `citationHtml`. A document longer than `limit` comes back one slice at a time: `limit` (default 100,000 UTF-16 code units, at most 1,000,000, with a requested/applied notice above that) sizes a slice, `offset` (default 0) starts it, and `nextOffset` continues it until the last slice, with the slice notice naming the exact next call. A slice never splits a surrogate pair or, for `text`, a tag or character reference: it ends early rather than split one, runs past `limit` only when one such unit alone is longer, and starts at a unit's start when `offset` falls inside it. Slices joined in order reproduce the document (for `text`, join `citationHtml`: each slice's plain `citation` is converted on its own); an `offset` at or past the end returns an empty slice. A slice short of the whole document carries `downloadUrl` for the full document and `totalCharacters`, with `truncated: true`, `shown` (units in the slice), and `cap` (the `limit` applied); a document that fits the first slice returns whole without them. A DOI DataCite doesn't hold returns `found: false` as in `datacite_get_work`; a format DataCite can't render for that DOI fails as `format_unavailable`
- JATS stays verbatim. A notice reports empty name elements or a year that disagrees with its ISO date, on every slice; use `csl_json`, `bibtex`, `ris`, or `datacite_json` for another representation

---

### `datacite_list_reference` <sub>tool</sub>

- `topic`: `resource_types`, `relation_types`, `identifier_types`, `date_types`, `contributor_types`, `fields_of_science`, `licenses`, `repository_types`, `certificates`, `software_platforms`, `client_types`, `sort_orders`, `query_syntax`, `citation_formats`, `citation_styles`, `citation_locales`, `identifier_formats`, or `coverage`
- `topic` accepts case and punctuation variants such as `relation-types` and `Relation Types`. The response reports the canonical topic
- Returns `entries` (`value`, `label`, `group`, `inverse`) and usage `notes`; makes no upstream request. `identifier_formats` covers 9 identifier kinds including `IGSN` (`doi:*/ieuhm0001`), `certificates` covers both search tools with the sparse-coverage note, and `query_syntax` lists `identifiers.identifier`, contrasts bare `/` on `datacite_search_works` with `\/` on `datacite_search_repositories`, and notes DataCite's flat indexing of `relatedIdentifiers` and `relatedItems`

## Features

Built on [`@cyanheads/mcp-ts-core`](https://github.com/cyanheads/mcp-ts-core): stdio and Streamable HTTP transports, pluggable auth (`none` / `jwt` / `oauth`), swappable storage (`in-memory`, `filesystem`, `Supabase`, `Cloudflare KV/R2/D1`), structured logging with optional OpenTelemetry tracing.

The published [`datacite-guide`](./skills/datacite-guide/SKILL.md) skill covers attribution, identifier resolution, relation evidence, and complete inventories. It ships with the package and plugins and is available through the MCP Skills extension.

DataCite-specific:

- Keyless and read-only: the [DataCite REST API](https://support.datacite.org/docs/api) (`/dois`, `/repositories`, [Event Data](https://support.datacite.org/docs/eventdata-guide) at `/events`, and [DOI content negotiation](https://support.datacite.org/docs/datacite-content-resolver) for citations), plus the doi.org [registration-agency lookup](https://www.doi.org/the-identifier/resources/factsheets/doi-resolution-documentation) for DOIs DataCite doesn't hold
- Shared request budget: one paced request queue, an in-process response cache, and a 45 s deadline per tool call; a spent budget fails as `rate_limited` with the wait in seconds. `DATACITE_CONTACT_EMAIL` moves requests to DataCite's identified tier, 1,000 requests per 5 minutes per IP instead of 500
- Forgiving identifiers: DOIs in any case, bare or prefixed or as doi.org URLs; ORCID iDs with their checksum verified; ROR IDs and Crossref Funder IDs bare or as URLs; vocabulary values in any case, with hyphens, underscores, or spaces
- DataCite DOI metadata is waived under [CC0 1.0](https://support.datacite.org/docs/datacite-data-file-use-policy); the waiver covers the deposited metadata only, not the datasets, software, or papers it describes. `datacite_get_work` reports `metadataLicense` separately from the work's own `rights`

Agent-friendly output:

- Provenance on every search: `effectiveQuery`, `appliedFilters` as sent upstream, the sort or order applied, and `totalCount`; trace edges name their `sources`, and `coverage` says how much of each source was read
- Typed misses instead of errors: a DOI DataCite doesn't hold comes back `found: false` with a `missReason`, the agency that holds it when known, and the next step
- Disclosed limits: capped lists report their full counts, and notices explain zero hits, the 10,000-match paging ceiling, an unexpanded second hop, and citations the returned edges don't account for
- In the text output, depositor-supplied text (titles, descriptions, names) is blockquoted or flattened and machine payloads are fenced, so deposited content can't pose as structure. Titles, snippets, and the names of people, publishers, funders, and subjects are normalized on both surfaces; structured descriptions and other deposited fields retain their original text

## Getting started

Connect to the hosted instance, no install:

```sh
claude mcp add --transport http datacite-mcp-server https://datacite.caseyjhand.com/mcp
```

Every caller of the hosted instance shares one DataCite request budget of 800 requests per 5 minutes. For sustained use, run your own instance.

Or run it locally:

```sh
claude mcp add datacite-mcp-server -- npx -y @cyanheads/datacite-mcp-server
```

For other clients, add this to the MCP config file:

```json
{
  "mcpServers": {
    "datacite-mcp-server": {
      "command": "npx",
      "args": ["-y", "@cyanheads/datacite-mcp-server"]
    }
  }
}
```

No API key is needed. Set the optional `DATACITE_CONTACT_EMAIL` to double DataCite's per-IP request allowance. For Docker or a source build, see [Running the server](#running-the-server).

## Configuration

| Variable | Description | Default |
|:---|:---|:---|
| `DATACITE_CONTACT_EMAIL` | Contact email sent in the `User-Agent` as `mailto:`, never in a URL. Moves requests to DataCite's identified tier: 1,000 requests per 5 minutes per IP instead of 500. Validated as an email at startup. | none |
| `DATACITE_MAX_REQUESTS_PER_5MIN` | Request budget per 5-minute window, an integer from 50 to 1000. Divide it across replicas that share one egress IP. | `800` with a contact email, `400` without |
| `DATACITE_CLAMP_LIMITS` | Clamp search limits to 1,000, graph node limits to 100, and `datacite_get_citation` `limit` to 1,000,000, with a notice, log, and counter. Set `false` to advertise and enforce those caps as strict input maxima. | `true` |
| `MCP_TRANSPORT_TYPE` | Transport: `stdio` or `http`. | `stdio` |
| `MCP_HTTP_PORT` | HTTP server port. | `3010` |
| `MCP_SESSION_MODE` | HTTP session mode: `stateless`, `stateful`, or `auto`. | `stateless` |
| `MCP_AUTH_MODE` | Authentication: `none`, `jwt`, or `oauth`. | `none` |
| `MCP_LOG_LEVEL` | Log level (`debug`, `info`, `warning`, `error`, etc.). | `info` |
| `LOGS_DIR` | Directory for log files (Node.js only). | `<app-root>/logs` |
| `STORAGE_PROVIDER_TYPE` | Storage backend: `in-memory`, `filesystem`, `supabase`, `cloudflare-kv/r2/d1`. | `in-memory` |
| `OTEL_ENABLED` | Enable [OpenTelemetry](https://github.com/cyanheads/mcp-ts-core/tree/main/docs/telemetry). | `false` |
| `MCP_USAGE_REPORTING` | **Off unless set to `true`.** Opt in to a daily summary of tool-call counts, failure types, and latency, sent to the server's author. Never includes argument values, results, or error messages. Respects `DO_NOT_TRACK`. See [Usage reports](#usage-reports). | unset (off) |

See [`.env.example`](./.env.example) for the full list of optional overrides.

### Usage reports

Usage reports (telemetry) are **off by default**. Nothing is sent unless you set `MCP_USAGE_REPORTING=true`, and `DO_NOT_TRACK` is respected: any value other than `0`, `false`, `no`, or `off` keeps reports off.

When on, the server sends a summary to `https://telemetry.cyanheads.com/v1/reports` once a day and at shutdown: tool-call counts, failure types, latency, the server and runtime versions, OS, and CPU architecture. It identifies the install only by a keyed hash of a random ID and never includes argument values, results, error messages, environment values, or hostnames. Set `MCP_USAGE_REPORTING_ENDPOINT` to use your own receiver. [Full report format](https://github.com/cyanheads/mcp-ts-core/blob/main/framework-skills/api-telemetry/SKILL.md#usage-reports).

## Running the server

Requires [Bun v1.5.0](https://bun.sh/) or higher, or Node.js v24+. To build from source:

```sh
git clone https://github.com/cyanheads/datacite-mcp-server.git
cd datacite-mcp-server
bun install
cp .env.example .env
```

Set `DATACITE_CONTACT_EMAIL` in `.env` to use DataCite's identified tier.

### Local development

- **Build and run the production version**:

  ```sh
  # One-time build
  bun run rebuild

  # Run the built server
  bun run start:http
  # or
  bun run start:stdio
  ```

- **Run checks and tests**:
  ```sh
  bun run devcheck  # Lints, formats, type-checks, and more
  bun run test      # Runs the test suite
  ```

### Docker

Run over stdio:

```sh
docker run -i --rm -e MCP_TRANSPORT_TYPE=stdio ghcr.io/cyanheads/datacite-mcp-server:latest
```

Or expose Streamable HTTP at `http://localhost:3010/mcp`:

```sh
docker run --rm -p 127.0.0.1:3010:3010 ghcr.io/cyanheads/datacite-mcp-server:latest
```

## Project structure

| Directory | Purpose |
|:---|:---|
| `src/index.ts` | `createApp()` entry point — registers the six tools and sets the server instructions. |
| `skills/` | Published guidance for agents using the DataCite tools. |
| `src/mcp-server/tools` | Tool definitions (`*.tool.ts`) and the input-schema, miss-guidance, and text-rendering helpers they share. |
| `src/services/datacite` | DataCite REST client (`/dois`, `/repositories`, `/events`, content negotiation), query builder, identifier normalizers, record mappers, relation-graph builder, and citation style check. |
| `src/services/doi-ra` | doi.org registration-agency lookup for DOIs DataCite holds no public record for. |
| `src/services/ror` | Exact Crossref Funder ID to ROR lookup with literal-search fallback. |
| `src/services/http` | Shared upstream pipeline — response cache, request pacer, retry, per-call deadline, rate-limit handling. |
| `src/services/reference` | Static vocabularies behind `datacite_list_reference` and the input validators. |
| `src/config` | Server-specific environment variable parsing and validation with Zod. |
| `tests/` | Vitest tests mirroring `src/`, with recorded DataCite and doi.org fixtures. |

## Development guide

See [`CLAUDE.md`](./CLAUDE.md) for development guidelines and architectural rules. The short version:

- Handlers throw, framework catches — no `try/catch` in tool logic
- Use `ctx.log` for logging, `ctx.state` for storage
- Register new tools in the `createApp()` arrays in `src/index.ts`
- Wrap external API calls: validate raw → normalize to domain type → return output schema; never fabricate missing fields

## Contributing

Issues are welcome. Run checks and tests before submitting:

```sh
bun run devcheck
bun run test
```

## License

This project is licensed under the Apache 2.0 License. See the [LICENSE](./LICENSE) file for details.
