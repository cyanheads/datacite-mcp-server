---
name: datacite-guide
description: Use with datacite_* tools to attribute research outputs, find datasets or software linked to an article, compare concept and version DOIs, or assemble a complete inventory. Guides identity resolution and evidence checks before drawing conclusions from search results or relation graphs.
license: Apache-2.0
metadata:
  author: "cyanheads"
  version: "1.5"
---

## Scope

Use DataCite for deposited metadata about datasets, software, and other research outputs, and for evidence linking those outputs to articles. It exposes public Findable records, not the underlying research files. Another agency's DOI can start a relation trace even when DataCite cannot return its own metadata; obtain that metadata from the registration agency named in the lookup response.

## Identifiers

- Take work DOIs from `datacite_search_works`; take related identifiers from `datacite_get_work` or `datacite_trace_relations`. Check a related node's identifier type before treating it as a DOI.
- Resolve a repository name with `datacite_search_repositories` (or search by `provider_name` to find an organization's `providerId` alongside `providerName`). Its repository ID identifies an account; its provider ID identifies the parent provider. Choose the intended scope before searching works.
- Reuse deposited ORCID iDs, affiliation ROR IDs, and funder identifiers from inspected records only after confirming they identify the intended person or organization. These tools have no general person or organization directory: when only a name is known, use it to discover candidates, then inspect their identity evidence.
- Consult `datacite_list_reference` for identifier forms, relation inverses, and query syntax rather than guessing field paths or codes.

## Gates

- Before attributing a result, verify the person’s ORCID or the funder and award on the same work. Name proximity keeps tokens within a creator or funding reference, but two people or funders can share a name. An affiliation match can come from a contributor. Check `contributors` in `datacite_get_work` when the creators do not account for it.
- Before reporting a work absent, distinguish an empty search from a DOI lookup's miss classification. A nonpublic record, another agency's DOI, and an unanswered agency lookup do not establish nonexistence.
- Before reusing a findable work, check `withdrawal` on the search row or the DOI lookup, including when `sections` excludes `dates`. Its presence means the deposit marks the work as withdrawn. `withdrawal.dates` keeps usable dates in deposit order, including repeats. An empty array means the deposit marks a withdrawal without a usable date.
- Before citing a work as current, check `supersededBy` in `datacite_get_work` even if the search row has no withdrawal. Inspect each replacement DOI. When the deposit names no identifier, report that the work was superseded and the replacement is unknown. A version link alone does not establish supersession.
- Before treating a filtered search count as a complete inventory, account for optional-metadata sparsity: roughly half of DataCite works omit `language`, under 10% carry `fields_of_science` (use `text` or `subject` for the rest), `affiliation` ROR IDs and `affiliation_country` reach mostly identifier-backed affiliations (use `affiliation` by name for the others), and few accounts list `certificates` (an unlisted repository is not necessarily uncertified).
- On search rows, `created` is when DataCite created the DOI record, not the work's publication or issue date (use `publicationYear` and `issued`). For yearly citation counts and monthly repository-reported views/downloads, pass `include_over_time: true` to `datacite_get_work`; empty series arrays mean no series was reported rather than zero use, totals can drift slightly from aggregate `counts`, and a degraded lookup returns the main record with a notice.
- Before calling a relation inventory complete, inspect coverage, hydration state, and notices. Reverse metadata, Event Data, node counts, and edges can each be incomplete; increasing the node allowance does not remove every source limit. Follow-up reads (100-record reverse page 2 and depth-2 own/reverse lookups) preserve already-read records on timeout or outage, setting `coverage.reverseMetadata.secondHopUnread` and naming affected frontier neighbours in notices. When reverse records go unread, the notice names the `datacite_search_works` query that lists matching records, unless that query is over 2,000 characters or its search would pass DataCite's URL limit; run it to read the rest. Under `relation_types`, `reverseMetadata.total` and `secondHop.total` are upstream match-count upper bounds and that suggested `datacite_search_works` query can return non-paired matches because DataCite indexes `relatedIdentifiers` and `relatedItems` flat (edges returned by `datacite_trace_relations` remain pair-verified client-side). Pass `relation_types: ["HasPart", "IsPartOf"]` to also read Event Data part links when a work reports parts without deposited related identifiers.
- Read each edge as an assertion by its `from` node. Metadata and reverse-metadata sources can be two routes to the same assertion, not independent corroboration.
- Before treating a zero-hit syntax query as evidence of absence, check its field paths with `datacite_list_reference`. Unknown fields can return zero without an error; use literal text search when field syntax is unnecessary. Leave `/` bare in `datacite_search_works` `query`, but escape literal `/` as `\/` in `datacite_search_repositories` (which also retries reserved-character or apostrophe queries literally once when no unquoted exclusion operator is present).
- Before claiming an output is reusable, inspect its deposited rights. The metadata's CC0 status does not license the described data or software.
- Before reporting that no works carry a license, remember the `licenses` filter and facet read deposited license ids only. A work that deposits a license only as a URI is missed; its search row lists it in `rightsUris`, and a `query` on `rightsList.rightsUri` reaches such works (case-sensitive). A work that gives only a rights statement appears in `datacite_get_work` rights.
- Before counting a work as inside a `bbox`, check its `inBbox`. False means it matched only by pairing coordinates from different deposited locations or polygon vertices, and `totalCount` includes such works. A `bbox` reaches deposited coordinates only, so works that name a place without coordinates need `place`.
- To read one part of a heavy record, pass `sections` to `datacite_get_work`; the groups it leaves out are left out of the response, not undeposited. `contentUrls` (capped at 100 and pageable alongside `sizes` via `list`/`offset`) and opt-in `overTime` stay outside `sections`, while `formats` returns deduplicated exact-case values with counts in `formatCounts`.

## Core chain

Resolve the intended identity or repository scope, discover candidate works, inspect the relevant deposited fields, follow the relations needed for the task, then cite the selected work DOI. Keep search matches, deposited assertions, and harvested links distinguishable in the answer.

## Workflows

**Repository inventory.** Resolve the account before searching its works. To identify repositories holding works on a topic, start with work-search facets, then inspect the returned repository IDs. Repository registry subjects describe the repository; they do not count matching works. Facets show top values, so do not present them as an exhaustive repository ranking.

**Researcher, institution, or funder inventory.** Start with a verified identifier when possible. Request `include: ["fundingReferences", "creatorIdentifiers"]` in `datacite_search_works` to check awards and creator affiliations across a page. Use smaller pages for large records. When `creatorCount` exceeds 100, pass that row’s DOI to `datacite_get_work` with `list: "creators", offset: 100` and follow `listPage.nextOffset`. Report name-only matches separately from verified identities.

**Data behind an article.** Start `datacite_trace_relations` from the article DOI even if `datacite_get_work` reports another registration agency. Inspect the relation types and asserting sides, then open the DataCite candidates to establish what each output contains. When a record's related identifiers are capped, `datacite_get_work` with `relation_types` pages the identifiers of one relation type, up to 100 per call. Report the links found and their coverage; an empty trace cannot establish that an article has no associated data.

**Software versions and citations.** Inspect concept/version relations before deciding which DOI answers the task; hydrated DataCite nodes in `datacite_trace_relations` carry their deposited `version` string when present (omitted when absent or blank). Trace the concept and relevant version DOIs separately when assessing their citation evidence. Do not add their citation counts and label the sum unique citing works; retain DOI attribution and deduplicate identified citing works when combining evidence. Work-search totals count DOIs too, so a Zenodo software work counts at least twice, once for its concept DOI and once per version DOI; set `version_scope` to `series` to count each version series once or `releases` to count only versions, and note that `series` omits a version whose concept DOI fails the other filters, and Figshare `.vN` pairs count twice under either scope.

**Complete search inventory.** Use ranked search for discovery and a cursor walk for enumeration beyond the ranked window. Follow the returned continuation unchanged with the same search criteria; restart the walk when criteria change. Report continuation or coverage limits before calling an inventory complete. For relation evidence, follow Event Data continuation separately; that mode does not continue metadata edges or second-hop expansion.
