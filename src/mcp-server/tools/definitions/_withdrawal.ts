/**
 * @fileoverview Deposited withdrawal summary shared by search rows and full records.
 * @module mcp-server/tools/definitions/_withdrawal
 */

import { z } from '@cyanheads/mcp-ts-core';
import { flattenInline } from './_text.js';

export const withdrawalSchema = z
  .object({
    dates: z
      .array(z.string())
      .describe('Withdrawal dates in deposit order. Empty when none of the dates is available.'),
  })
  .optional()
  .describe('Present when the metadata includes a Withdrawn date entry.');

/** Renders every available withdrawal date, including their original precision and order. */
export function withdrawalLine({ dates }: NonNullable<z.infer<typeof withdrawalSchema>>): string {
  return `**Withdrawn:** ${dates.length ? dates.map(flattenInline).join('; ') : 'date unavailable'}`;
}
