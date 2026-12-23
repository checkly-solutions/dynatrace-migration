/**
 * Step 04b: Emit Checkly MultiStepCheck constructs for Dynatrace multi-request
 * HTTP monitors.
 *
 * Reads:
 *   exports/normalized-entities.json  (filters type === 'MultiStepHttpMonitor')
 *
 * Writes:
 *   __checks__/multistep/{public,private}/<slug>.check.ts  the construct
 *   __checks__/multistep/{public,private}/<slug>.spec.ts   the Playwright-style spec
 *
 * Dynatrace multi-request HTTP monitors carry several `script.requests[]`
 * entries that execute sequentially, often chained via pre/post-processing
 * JavaScript. The generator emits a spec that walks those requests via
 * `@playwright/test`'s `request` fixture (Checkly MultiStepCheck pattern)
 * with assertion scaffolds for status + content. Pre/post-processing scripts
 * come across as TODO comments so the operator ports them by hand.
 *
 * Every scaffold starts `activated: false` with a `manual-review` tag.
 */

import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { getOutputRoot, getExportsDir } from './shared/output-config.ts';
import {
  convertFrequency,
  deriveResponseTimes,
  escapeString,
  sanitizeFilename,
  tsStringArray,
  uniqueLogicalId,
} from './shared/utils.ts';
import type { NormalizedExportFile, NormalizedMultiStepHttpMonitor } from './shared/types.ts';

interface GenerateOptions {
  withAlertChannels?: boolean;
}

function renderHeadersObject(headers: Array<{ key: string; value: string }>): string {
  if (headers.length === 0) return '{}';
  const lines = headers
    .map((h) => `      "${escapeString(h.key)}": "${escapeString(h.value)}"`)
    .join(',\n');
  return `{\n${lines}\n    }`;
}

function renderStep(step: NormalizedMultiStepHttpMonitor['steps'][number], index: number): string {
  const n = index + 1;
  const method = step.method.toLowerCase();
  const url = escapeString(step.url);
  const headers = renderHeadersObject(step.headers);
  const dataLine =
    step.body && step.body.length > 0
      ? `    data: ${JSON.stringify(step.body)},\n`
      : '';
  const expectedStatus = step.expectedStatusCode ?? 200;
  const contentLine = step.contentAssertion
    ? `  expect(await response${n}.text()).toContain("${escapeString(step.contentAssertion)}");\n`
    : '';
  const preTodo = step.preProcessingScript
    ? `  // TODO: port Dynatrace preProcessingScript for step ${n} (it ran before this request):\n${commentBlock(step.preProcessingScript)}\n`
    : '';
  const postTodo = step.postProcessingScript
    ? `  // TODO: port Dynatrace postProcessingScript for step ${n} (it ran after this request):\n${commentBlock(step.postProcessingScript)}\n`
    : '';
  return `  // Step ${n}: ${escapeString(step.description)}
${preTodo}  const response${n} = await request.${method}("${url}", {
    headers: ${headers},
${dataLine}  });
  expect(response${n}.status()).toBe(${expectedStatus});
${contentLine}${postTodo}`;
}

function commentBlock(script: string): string {
  return script
    .split('\n')
    .map((line) => `  //   ${line}`)
    .join('\n');
}

export function generateMultiStepSpec(entity: NormalizedMultiStepHttpMonitor): string {
  const stepLines = entity.steps.map((s, i) => renderStep(s, i)).join('\n');
  return `/**
 * Playwright MultiStep spec generated from Dynatrace multi-step HTTP monitor: ${entity.id}
 *
 * !! MANUAL REVIEW REQUIRED !!
 *   Dynatrace multi-step HTTP monitors chain requests with pre/post
 *   JavaScript. The generator emits each request as a sequential call;
 *   pre/post processing scripts land as TODO comments for you to port.
 */
import { test, expect } from "@playwright/test";

test("${escapeString(entity.name)}", async ({ request }) => {
${stepLines}});
`;
}

export function generateMultiStepCheckCode(
  entity: NormalizedMultiStepHttpMonitor,
  specFileName: string,
  opts: GenerateOptions = {},
): string {
  const logicalId = uniqueLogicalId('ms', entity.name, entity.id);
  const { max, degraded } = deriveResponseTimes({ hardMs: entity.loadTimeThresholdMs ?? null });
  const tags = [
    `migration_check_id:${entity.id}`,
    'source:dynatrace',
    'dynatrace:http-multistep',
    'manual-review',
    ...(entity.tags ?? []),
  ];
  const alertChannelsImport = opts.withAlertChannels
    ? '\nimport { alertChannels } from "../../../default_resources/alertChannels";\n'
    : '';
  const alertChannelsProp = opts.withAlertChannels ? '  alertChannels,\n' : '';
  const privateLine =
    entity.privateLocations.length > 0
      ? `\n  privateLocations: ${tsStringArray(entity.privateLocations)},`
      : '';

  return `/**
 * Migrated from Dynatrace multi-step HTTP monitor: ${entity.id}
 *
 * MultiStepCheck scaffold — review the Playwright spec and flip activated: true
 * once each step is validated.
 */
import { MultiStepCheck, Frequency } from "checkly/constructs";${alertChannelsImport}
import * as path from "node:path";

new MultiStepCheck("${logicalId}", {
  name: "${escapeString(entity.name)}",
  tags: ${tsStringArray(tags)},
  frequency: Frequency.${convertFrequency(entity.intervalMinutes)},
  locations: ${tsStringArray(entity.locations)},${privateLine}
  degradedResponseTime: ${degraded},
  maxResponseTime: ${max},
  activated: false, // scaffold — flip to \`${entity.isActive}\` after reviewing the spec
  muted: false,
  code: {
    entrypoint: path.join(__dirname, "${specFileName}"),
  },
${alertChannelsProp}});
`;
}

async function main(): Promise<void> {
  const destRoot = await getOutputRoot();
  const exportsDir = await getExportsDir();
  const inputFile = path.join(exportsDir, 'normalized-entities.json');
  if (!existsSync(inputFile)) {
    console.error(`Missing ${inputFile} — run "npm run convert:api" first.`);
    process.exit(1);
  }
  const data = JSON.parse(await readFile(inputFile, 'utf-8')) as NormalizedExportFile;
  const monitors = data.entities.filter(
    (e) => e.type === 'MultiStepHttpMonitor',
  ) as NormalizedMultiStepHttpMonitor[];

  console.log('='.repeat(60));
  console.log('Checkly Multi-Step HTTP Generator (scaffold)');
  console.log('='.repeat(60));
  console.log(`Multi-step HTTP monitors: ${monitors.length}`);
  if (monitors.length === 0) return;

  for (const lt of ['public', 'private'] as const) {
    await mkdir(path.join(destRoot, '__checks__', 'multistep', lt), { recursive: true });
  }
  const seen = new Set<string>();
  let pub = 0;
  let priv = 0;
  for (const entity of monitors) {
    const lt: 'public' | 'private' = entity.privateLocations.length > 0 ? 'private' : 'public';
    let slug = sanitizeFilename(entity.name, entity.id);
    if (seen.has(slug)) slug = `${slug}-${entity.id.slice(-8)}`;
    seen.add(slug);
    const specFileName = `${slug}.spec.ts`;
    await writeFile(
      path.join(destRoot, '__checks__', 'multistep', lt, specFileName),
      generateMultiStepSpec(entity),
      'utf-8',
    );
    await writeFile(
      path.join(destRoot, '__checks__', 'multistep', lt, `${slug}.check.ts`),
      generateMultiStepCheckCode(entity, specFileName),
      'utf-8',
    );
    if (lt === 'public') pub++;
    else priv++;
  }
  console.log(`MultiStepCheck (scaffolds): ${pub + priv} (public ${pub}, private ${priv})`);
}

const __filename = fileURLToPath(import.meta.url);
if (typeof process.argv[1] === 'string' && path.resolve(__filename) === path.resolve(process.argv[1])) {
  main().catch((err) => {
    console.error('Multi-step generator failed:', err instanceof Error ? err.message : err);
    process.exit(1);
  });
}
