/**
 * @fileoverview Deposited withdrawal markers through the search contract and sparse REST request.
 * @module tests/mcp-server/tools/definitions/search-withdrawal.test
 */

import type { z } from '@cyanheads/mcp-ts-core';
import { runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { afterEach, expect, it } from 'vitest';
import { searchWorksTool } from '@/mcp-server/tools/definitions/search-works.tool.js';
import type { RawDate } from '@/services/datacite/types.js';
import { doiList } from '../../../helpers/fixtures.js';
import {
  contentText,
  dataCite,
  initServices,
  json,
  requestUrl,
  structured,
  teardownServices,
} from '../../../helpers/harness.js';
import { markdownText } from '../../../helpers/markdown.js';

afterEach(teardownServices);

it('requests sparse dates and exposes withdrawn rows, including markers with unknown dates', async () => {
  const hit = (suffix: string, dates: RawDate[]) => ({
    id: `10.5555/${suffix}`,
    type: 'dois',
    attributes: { dates },
  });
  const { http } = initServices([
    {
      match: dataCite('/dois'),
      respond: json(
        doiList([
          hit('dated', [
            { dateType: 'Withdrawn', date: '2026-12-04' },
            { dateType: 'Withdrawn', date: '2021/2022' },
            { dateType: 'Withdrawn', date: '20261202' },
            { dateType: 'Withdrawn', date: '2026' },
          ]),
          hit('unknown', [
            { dateType: 'Withdrawn', date: '(:unkn)' },
            { dateType: 'Withdrawn', date: '' },
            { dateType: 'Withdrawn', date: null },
            { dateType: 'Withdrawn' },
          ]),
          hit('issued', [{ dateType: 'Issued', date: '2026-12-04' }]),
        ]),
      ),
    },
  ]);
  const result = await runToolContract(searchWorksTool, { query: 'test' });
  expect(
    structured<z.infer<typeof searchWorksTool.output>>(result).works.map((row) => row.withdrawal),
  ).toEqual([{ dates: ['2026-12-04', '2021/2022', '20261202', '2026'] }, { dates: [] }, undefined]);
  const fields = requestUrl(http).searchParams.get('fields[dois]')?.split(',');
  expect(fields).toContain('dates');
  const rendered = markdownText(contentText(result));
  expect(rendered).toContain('Withdrawn: 2026-12-04; 2021/2022; 20261202; 2026');
  expect(rendered).toContain('Withdrawn: date unavailable');
  expect(rendered.split('Withdrawn:')).toHaveLength(3);
});
