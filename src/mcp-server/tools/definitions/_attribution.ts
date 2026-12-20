/**
 * @fileoverview Shared creator identity and grant attribution fields.
 * @module mcp-server/tools/definitions/_attribution
 */
import { z } from '@cyanheads/mcp-ts-core';
import { flattenInline } from './_text.js';

/** The creator fields returned on request in search rows. */
export const CreatorIdentifierSchema = z
  .object({
    name: z
      .string()
      .describe(
        'Plain-text name, with formatting tags removed, entities decoded once, and DataCite Appendix 3 unknown-value codes expanded; usually "Family, Given" for a person.',
      ),
    orcid: z
      .string()
      .optional()
      .describe('ORCID iD in 0000-0000-0000-0000 form, when deposited and valid.'),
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
  .describe('A creator with any deposited ORCID and affiliations.');

/** Deposited funding reference after normalization. */
export const FundingReferenceSchema = z
  .object({
    funderName: z
      .string()
      .describe('Plain-text funder name, with formatting tags removed and entities decoded once.'),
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
  .describe('One funding reference.');

/** Render each supplied field even when a scheme lacks a corresponding identifier. */
export function fundingLine(f: z.infer<typeof FundingReferenceSchema>): string {
  const parts = [
    f.funderIdentifier
      ? `${f.funderIdentifierType ?? 'id'} ${f.funderIdentifier}`
      : f.funderIdentifierType,
    f.awardNumber && `award ${f.awardNumber}`,
    f.awardTitle && `"${f.awardTitle}"`,
    f.awardUri,
  ].filter(Boolean);
  return `${flattenInline(f.funderName)}${parts.length ? ` — ${flattenInline(parts.join('; '))}` : ''}`;
}
