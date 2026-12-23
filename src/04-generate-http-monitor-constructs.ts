/**
 * Step 04: Emit Checkly constructs for Dynatrace single-request HTTP monitors.
 *
 * Reads:
 *   exports/normalized-entities.json  (filters type === 'HttpMonitor')
 *
 * Writes:
 *   __checks__/url/{public,private}/<slug>.check.ts  bare-GET HTTP monitors
 *   __checks__/api/{public,private}/<slug>.check.ts  HTTP monitors with headers / body / auth / content assertion
 *
 * Routing: shared/http-routing.ts shouldBeUrlMonitor.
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
import { shouldBeUrlMonitor } from './shared/http-routing.ts';
import type { NormalizedExportFile, NormalizedHttpMonitor } from './shared/types.ts';

interface GenerateOptions {
  withAlertChannels?: boolean;
}

function commonTags(entity: NormalizedHttpMonitor): string[] {
  return [
    `migration_check_id:${entity.id}`,
    'source:dynatrace',
    `dynatrace:${entity.rawType.toLowerCase()}`,
    ...(entity.tags ?? []),
  ];
}

function privateLocationsLine(entity: NormalizedHttpMonitor): string {
  if (entity.privateLocations.length === 0) return '';
  return `\n  privateLocations: ${tsStringArray(entity.privateLocations)},`;
}

export function generateUrlMonitorCode(
  entity: NormalizedHttpMonitor,
  opts: GenerateOptions = {},
): string {
  if (!entity.request.url) throw new Error(`HttpMonitor ${entity.id} has no url`);
  const logicalId = uniqueLogicalId('url', entity.name, entity.id);
  const status = entity.expectedStatusCode ?? 200;
  const { max, degraded } = deriveResponseTimes({ hardMs: entity.loadTimeThresholdMs ?? null });
  const alertChannelsImport = opts.withAlertChannels
    ? '\nimport { alertChannels } from "../../../default_resources/alertChannels";\n'
    : '';
  const alertChannelsProp = opts.withAlertChannels ? '  alertChannels,\n' : '';

  return `/**
 * Migrated from Dynatrace ${entity.rawType} monitor: ${entity.id}
 */
import {
  UrlMonitor,
  UrlAssertionBuilder,
  Frequency,
} from "checkly/constructs";${alertChannelsImport}

new UrlMonitor("${logicalId}", {
  name: "${escapeString(entity.name)}",
  tags: ${tsStringArray(commonTags(entity))},
  request: {
    url: "${escapeString(entity.request.url)}",
    followRedirects: true,
    assertions: [
      UrlAssertionBuilder.statusCode().equals(${status}),
    ],
  },
  frequency: Frequency.${convertFrequency(entity.intervalMinutes)},
  locations: ${tsStringArray(entity.locations)},${privateLocationsLine(entity)}
  degradedResponseTime: ${degraded},
  maxResponseTime: ${max},
  activated: ${entity.isActive},
  muted: false,
${alertChannelsProp}});
`;
}

function detectBodyType(headers: Array<{ key: string; value: string }>): string {
  const ct = headers.find((h) => h.key.toLowerCase() === 'content-type');
  if (!ct) return 'RAW';
  const v = ct.value.toLowerCase();
  if (v.includes('application/json')) return 'JSON';
  if (v.includes('application/x-www-form-urlencoded')) return 'FORM';
  return 'RAW';
}

export function generateApiCheckCode(
  entity: NormalizedHttpMonitor,
  opts: GenerateOptions = {},
): string {
  if (!entity.request.url) throw new Error(`HttpMonitor ${entity.id} has no url`);
  const logicalId = uniqueLogicalId('api', entity.name, entity.id);
  const status = entity.expectedStatusCode ?? 200;
  const { max, degraded } = deriveResponseTimes({ hardMs: entity.loadTimeThresholdMs ?? null });
  const req = entity.request;
  const headers = req.headers;
  const bodyType = detectBodyType(headers);

  const assertions: string[] = [`      AssertionBuilder.statusCode().equals(${status}),`];
  if (entity.contentAssertion) {
    assertions.push(
      `      AssertionBuilder.textBody().contains("${escapeString(entity.contentAssertion)}"),`,
    );
  }

  const requestExtras: string[] = [];
  if (headers.length > 0) {
    const headerLines = headers
      .map((h) => `      { key: "${escapeString(h.key)}", value: "${escapeString(h.value)}" }`)
      .join(',\n');
    requestExtras.push(`    headers: [\n${headerLines}\n    ],`);
  }
  if (req.basicAuth) {
    requestExtras.push(
      `    basicAuth: { username: "${escapeString(req.basicAuth.username)}", password: "${escapeString(req.basicAuth.password)}" },`,
    );
  }
  if (req.bearerToken) {
    const existingAuth = headers.find((h) => h.key.toLowerCase() === 'authorization');
    if (!existingAuth) {
      const already = requestExtras.find((x) => x.startsWith('    headers:'));
      if (already) {
        requestExtras[requestExtras.indexOf(already)] = already.replace(
          '    headers: [\n',
          `    headers: [\n      { key: "Authorization", value: "Bearer ${escapeString(req.bearerToken)}" },\n`,
        );
      } else {
        requestExtras.push(
          `    headers: [\n      { key: "Authorization", value: "Bearer ${escapeString(req.bearerToken)}" }\n    ],`,
        );
      }
    }
  }
  if (req.body && req.body.length > 0) {
    const body = req.body.replace(/`/g, '\\`').replace(/\$/g, '\\$');
    requestExtras.push(`    body: \`${body}\`,`);
    requestExtras.push(`    bodyType: "${bodyType}",`);
  }

  const alertChannelsImport = opts.withAlertChannels
    ? '\nimport { alertChannels } from "../../../default_resources/alertChannels";\n'
    : '';
  const alertChannelsProp = opts.withAlertChannels ? '  alertChannels,\n' : '';

  return `/**
 * Migrated from Dynatrace ${entity.rawType} monitor: ${entity.id}
 */
import {
  ApiCheck,
  AssertionBuilder,
  Frequency,
} from "checkly/constructs";${alertChannelsImport}

new ApiCheck("${logicalId}", {
  name: "${escapeString(entity.name)}",
  tags: ${tsStringArray(commonTags(entity))},
  request: {
    url: "${escapeString(req.url)}",
    method: "${req.method}",
    assertions: [
${assertions.join('\n')}
    ],
${requestExtras.join('\n')}${requestExtras.length > 0 ? '\n' : ''}  },
  frequency: Frequency.${convertFrequency(entity.intervalMinutes)},
  locations: ${tsStringArray(entity.locations)},${privateLocationsLine(entity)}
  degradedResponseTime: ${degraded},
  maxResponseTime: ${max},
  activated: ${entity.isActive},
  muted: false,
${alertChannelsProp}});
`;
}

async function main(): Promise<void> {
  const sourceRoot = await getOutputRoot();
  const exportsDir = await getExportsDir();
  const inputFile = path.join(exportsDir, 'normalized-entities.json');
  if (!existsSync(inputFile)) {
    console.error(`Missing ${inputFile} — run "npm run convert:api" first.`);
    process.exit(1);
  }

  const standaloneApi = (process.env.CHECKLY_API_PROJECT_NAME ?? '').trim();
  const standaloneUrl = (process.env.CHECKLY_URL_PROJECT_NAME ?? '').trim();
  const standalone = Boolean(standaloneApi || standaloneUrl);
  const destRoot = standalone
    ? path.join('./checkly-migrated', standaloneApi || standaloneUrl)
    : sourceRoot;

  const data = JSON.parse(await readFile(inputFile, 'utf-8')) as NormalizedExportFile;
  const entities = data.entities.filter((e) => e.type === 'HttpMonitor') as NormalizedHttpMonitor[];

  console.log('='.repeat(60));
  console.log('Checkly HTTP Monitor Generator (UrlMonitor + ApiCheck)');
  console.log('='.repeat(60));
  console.log(`HTTP monitors: ${entities.length}`);
  if (entities.length === 0) return;

  for (const target of ['url', 'api'] as const) {
    for (const lt of ['public', 'private'] as const) {
      await mkdir(path.join(destRoot, '__checks__', target, lt), { recursive: true });
    }
  }

  const counts: Record<'url' | 'api', Record<'public' | 'private', number>> = {
    url: { public: 0, private: 0 },
    api: { public: 0, private: 0 },
  };
  const seen = new Set<string>();

  for (const entity of entities) {
    const target: 'url' | 'api' = shouldBeUrlMonitor(entity) ? 'url' : 'api';
    const lt: 'public' | 'private' = entity.privateLocations.length > 0 ? 'private' : 'public';
    let slug = sanitizeFilename(entity.name, entity.id);
    if (seen.has(`${target}/${slug}`)) slug = `${slug}-${entity.id.slice(-8)}`;
    seen.add(`${target}/${slug}`);
    const code =
      target === 'url'
        ? generateUrlMonitorCode(entity, { withAlertChannels: standalone })
        : generateApiCheckCode(entity, { withAlertChannels: standalone });
    await writeFile(path.join(destRoot, '__checks__', target, lt, `${slug}.check.ts`), code, 'utf-8');
    counts[target][lt]++;
  }

  console.log(`UrlMonitor: ${counts.url.public + counts.url.private} (public ${counts.url.public}, private ${counts.url.private})`);
  console.log(`ApiCheck:   ${counts.api.public + counts.api.private} (public ${counts.api.public}, private ${counts.api.private})`);
}

const __filename = fileURLToPath(import.meta.url);
if (typeof process.argv[1] === 'string' && path.resolve(__filename) === path.resolve(process.argv[1])) {
  main().catch((err) => {
    console.error('HTTP generator failed:', err instanceof Error ? err.message : err);
    process.exit(1);
  });
}
