/**
 * @fileoverview JATS rendering and the raw deposited fields on MCP responses.
 * @module tests/mcp-server/tools/definitions/jats-text.test
 */

import { runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { afterEach, expect, it } from 'vitest';
import { getCitationTool } from '@/mcp-server/tools/definitions/get-citation.tool.js';
import { getWorkTool } from '@/mcp-server/tools/definitions/get-work.tool.js';
import { searchWorksTool } from '@/mcp-server/tools/definitions/search-works.tool.js';
import { doiList } from '../../../helpers/fixtures.js';
import {
  contentText,
  dataCite,
  initServices,
  json,
  structured,
  teardownServices,
  text,
} from '../../../helpers/harness.js';
import { markdownText } from '../../../helpers/markdown.js';

afterEach(teardownServices);

const doi = '10.3929/ethz-b-000709576';
const description = '<jats:p>Abstract. A &amp; B</jats:p><jats:p>Methods. C\n    </jats:p>';

it('retains JATS inside a machine-readable citation', async () => {
  const payload = JSON.stringify({ abstract: description });
  initServices([
    {
      match: dataCite(`/dois/application/vnd.citationstyles.csl+json/${encodeURIComponent(doi)}`),
      respond: json({ abstract: description }),
    },
  ]);
  const result = await runToolContract(getCitationTool, { doi, format: 'csl_json' });
  expect(structured(result)).toMatchObject({ citation: payload });
  expect(contentText(result)).toContain(payload);
});

it('renders JATS paragraphs in snippets and descriptions and keeps the raw deposit', async () => {
  const descriptions = [{ descriptionType: 'Abstract', description }];
  initServices([
    {
      match: dataCite('/dois'),
      respond: json(doiList([{ id: doi, type: 'dois', attributes: { doi, descriptions } }])),
    },
  ]);
  const search = await runToolContract(searchWorksTool, { text: doi, limit: 1 });
  expect.soft(structured(search)).toMatchObject({
    works: [{ descriptionSnippet: 'Abstract. A & B Methods. C' }],
  });
  expect.soft(markdownText(contentText(search))).toContain('Abstract. A & B Methods. C');
  const work = await runToolContract(getWorkTool, { doi, sections: ['descriptions'] });
  expect(structured(work)).toMatchObject({ found: true, descriptions });
  expect(contentText(work)).toContain('> Abstract. A & B\n>\n> Methods. C');
});

it('renders plain citation text alongside verbatim JATS markup', async () => {
  initServices([
    {
      match: dataCite(`/dois/text/x-bibliography/${encodeURIComponent(doi)}`),
      respond: text(description, { headers: { 'content-type': 'text/html' } }),
    },
  ]);
  const result = await runToolContract(getCitationTool, { doi });
  expect(structured(result)).toMatchObject({
    citation: 'Abstract. A & B Methods. C',
    citationHtml: description,
  });
  expect(markdownText(contentText(result))).toContain('Abstract. A & B Methods. C');
  expect(contentText(result)).toContain(description);
});
