/**
 * Step 04c: Emit Checkly BrowserCheck constructs for Dynatrace Browser
 * (clickpath) monitors.
 *
 * Reads:
 *   exports/normalized-entities.json  (filters type === 'BrowserMonitor')
 *
 * Writes:
 *   __checks__/browser/{public,private}/<slug>.check.ts      the construct
 *   __checks__/browser/{public,private}/<slug>.spec.ts       the Playwright spec scaffold
 *
 * Dynatrace Browser monitors carry a step tree ("events") in their proprietary
 * clickpath DSL (navigate, click, keystrokes, validate, javascript, selector,
 * etc.). Common events translate cleanly to Playwright; the uncommon ones get
 * rendered as TODO comments. Each generated BrowserCheck starts with
 * `activated: false` and a `manual-review` tag until the operator confirms the
 * spec.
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
import type {
  DtBrowserEvent,
  NormalizedBrowserMonitor,
  NormalizedExportFile,
} from './shared/types.ts';

interface GenerateOptions {
  withAlertChannels?: boolean;
}

function pickSelector(event: DtBrowserEvent): string | null {
  const locators = event.target?.locators ?? [];
  if (locators.length === 0) return null;
  // Prefer CSS over XPath; prefer id over everything.
  const priority = ['id', 'css', 'dom', 'xpath'];
  for (const kind of priority) {
    const match = locators.find((l) => (l.type ?? '').toLowerCase() === kind);
    if (match?.value) {
      if (kind === 'id') return `#${match.value}`;
      if (kind === 'xpath') return `xpath=${match.value}`;
      return match.value;
    }
  }
  return locators[0]?.value ?? null;
}

export function renderEvent(event: DtBrowserEvent, index: number): string {
  const n = index + 1;
  const header = `  // Step ${n}${event.description ? ` — ${event.description}` : ''}`;
  const kind = (event.type ?? '').toLowerCase();
  const selector = pickSelector(event);

  switch (kind) {
    case 'navigate':
      return `${header}\n  await page.goto("${escapeString(event.url ?? '')}");\n`;
    case 'click':
    case 'tap':
      return selector
        ? `${header}\n  await page.click("${escapeString(selector)}");\n`
        : `${header}\n  // TODO: click target missing on source step\n`;
    case 'keystrokes':
    case 'type':
      return selector
        ? `${header}\n  await page.fill("${escapeString(selector)}", "${escapeString(event.textValue ?? '')}");\n`
        : `${header}\n  // TODO: keystrokes target missing on source step\n`;
    case 'selectoption':
    case 'select':
      return selector
        ? `${header}\n  await page.selectOption("${escapeString(selector)}", "${escapeString(event.textValue ?? '')}");\n`
        : `${header}\n  // TODO: select target missing on source step\n`;
    case 'validate':
    case 'assertion': {
      const rule = (event.validate ?? [])[0];
      if (!rule) return `${header}\n  // TODO: validate event had no rule set\n`;
      const match = rule.match ?? '';
      if (selector) {
        return `${header}\n  await expect(page.locator("${escapeString(selector)}")).toContainText("${escapeString(match)}");\n`;
      }
      return `${header}\n  await expect(page).toHaveTitle(/${escapeString(match)}/);\n`;
    }
    case 'wait':
      if (event.waitFor?.milliseconds) {
        return `${header}\n  await page.waitForTimeout(${event.waitFor.milliseconds});\n`;
      }
      if (selector) {
        return `${header}\n  await page.waitForSelector("${escapeString(selector)}");\n`;
      }
      return `${header}\n  // TODO: wait event had no selector or timeout\n`;
    case 'javascript':
      return `${header}\n  // TODO: Dynatrace JavaScript step — port the body below:\n  // ${escapeString((event as unknown as { jsCode?: string }).jsCode ?? '').replace(/\\n/g, '\n  // ')}\n`;
    case 'cookie':
      return `${header}\n  // TODO: Dynatrace cookie seed — use page.context().addCookies([...])\n`;
    default:
      return `${header}\n  // TODO: unmapped Dynatrace event "${escapeString(kind || 'unknown')}" (selector: ${escapeString(selector ?? '')})\n`;
  }
}

export function generateBrowserSpec(entity: NormalizedBrowserMonitor): string {
  const eventLines = (entity.events ?? []).map((e, i) => renderEvent(e, i)).join('\n');
  const startLine = entity.startUrl
    ? `  await page.goto("${escapeString(entity.startUrl)}");\n`
    : `  // TODO: no explicit start URL on the Dynatrace clickpath — set one here before the first interaction\n`;

  return `/**
 * Playwright spec generated from Dynatrace Browser monitor: ${entity.id}
 *
 * !! MANUAL REVIEW REQUIRED !!
 *   Dynatrace clickpath events are translated step by step below. Common
 *   events (navigate, click, keystrokes, select, validate, wait) are mapped
 *   to Playwright; unmapped events become TODO comments. Walk the spec once
 *   and tighten selectors / assertions before activating the check.
 */
import { test, expect } from "@playwright/test";

test("${escapeString(entity.name)}", async ({ page }) => {
${startLine}${eventLines}});
`;
}

export function generateBrowserCheckCode(
  entity: NormalizedBrowserMonitor,
  specFileName: string,
  opts: GenerateOptions = {},
): string {
  const logicalId = uniqueLogicalId('br', entity.name, entity.id);
  const { max, degraded } = deriveResponseTimes({ hardMs: entity.loadTimeThresholdMs ?? null });
  const alertChannelsImport = opts.withAlertChannels
    ? '\nimport { alertChannels } from "../../../default_resources/alertChannels";\n'
    : '';
  const alertChannelsProp = opts.withAlertChannels ? '  alertChannels,\n' : '';
  const tags = [
    `migration_check_id:${entity.id}`,
    'source:dynatrace',
    'dynatrace:browser',
    'manual-review',
    ...(entity.tags ?? []),
  ];
  const privateLine =
    entity.privateLocations.length > 0
      ? `\n  privateLocations: ${tsStringArray(entity.privateLocations)},`
      : '';
  return `/**
 * Migrated from Dynatrace Browser monitor: ${entity.id}
 *
 * BrowserCheck scaffold — review the Playwright spec and flip activated: true
 * once each step is validated.
 */
import { BrowserCheck, Frequency } from "checkly/constructs";${alertChannelsImport}
import * as path from "node:path";

new BrowserCheck("${logicalId}", {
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
    (e) => e.type === 'BrowserMonitor',
  ) as NormalizedBrowserMonitor[];

  console.log('='.repeat(60));
  console.log('Checkly Browser Monitor Generator (scaffold)');
  console.log('='.repeat(60));
  console.log(`Browser monitors: ${monitors.length}`);
  if (monitors.length === 0) return;

  for (const lt of ['public', 'private'] as const) {
    await mkdir(path.join(destRoot, '__checks__', 'browser', lt), { recursive: true });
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
      path.join(destRoot, '__checks__', 'browser', lt, specFileName),
      generateBrowserSpec(entity),
      'utf-8',
    );
    await writeFile(
      path.join(destRoot, '__checks__', 'browser', lt, `${slug}.check.ts`),
      generateBrowserCheckCode(entity, specFileName),
      'utf-8',
    );
    if (lt === 'public') pub++;
    else priv++;
  }
  console.log(`BrowserCheck (scaffolds): ${pub + priv} (public ${pub}, private ${priv})`);
}

const __filename = fileURLToPath(import.meta.url);
if (typeof process.argv[1] === 'string' && path.resolve(__filename) === path.resolve(process.argv[1])) {
  main().catch((err) => {
    console.error('Browser monitor generator failed:', err instanceof Error ? err.message : err);
    process.exit(1);
  });
}
