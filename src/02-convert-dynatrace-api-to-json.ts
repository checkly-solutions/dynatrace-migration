/**
 * Step 02: Normalize the raw Dynatrace payload into the shape downstream
 * generators consume.
 *
 * Writes:
 *   exports/normalized-entities.json  every supported entity normalized
 *   exports/skipped-entities.json     entities with no Checkly mapping
 */

import 'dotenv/config';
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { getExportsDir } from './shared/output-config.ts';
import { pickDtThresholdMs } from './shared/utils.ts';
import type {
  DtBrowserMonitor,
  DtExportFile,
  DtHttpMonitor,
  DtHttpScriptRequest,
  DtMonitorCommon,
  DtNamMonitor,
  DtNamTest,
  NormalizedBrowserMonitor,
  NormalizedEntity,
  NormalizedExportFile,
  NormalizedHttpMonitor,
  NormalizedMultiStepHttpMonitor,
  NormalizedNamMonitor,
  NormalizedNamTest,
} from './shared/types.ts';

const DEFAULT_LOCATIONS = ['us-east-1'];

function tagsOf(raw: DtMonitorCommon): string[] {
  const out: string[] = [];
  for (const t of raw.tags ?? []) {
    if (!t?.key) continue;
    out.push(t.value ? `${t.key}:${t.value}` : t.key);
  }
  return out;
}

function expectedStatus(rules: Array<{ type?: string; value?: string | number }> | undefined): number | undefined {
  if (!rules) return undefined;
  for (const r of rules) {
    const type = (r.type ?? '').toLowerCase();
    if (!type.includes('status')) continue;
    const n = typeof r.value === 'number' ? r.value : Number(r.value);
    if (Number.isInteger(n) && n >= 100 && n < 600) return n;
  }
  return undefined;
}

function contentAssertion(rules: Array<{ type?: string; value?: string | number; passIfFound?: boolean }> | undefined): string | undefined {
  if (!rules) return undefined;
  for (const r of rules) {
    const type = (r.type ?? '').toLowerCase();
    if (type.includes('content') || type.includes('text') || type.includes('pattern')) {
      const v = typeof r.value === 'string' ? r.value : String(r.value ?? '');
      if (v) return v;
    }
  }
  return undefined;
}

function normalizeMethod(value: string | null | undefined): NormalizedHttpMonitor['request']['method'] {
  const upper = (value ?? 'GET').toString().toUpperCase().trim();
  if (upper === 'POST' || upper === 'PUT' || upper === 'PATCH' || upper === 'DELETE' || upper === 'HEAD') {
    return upper;
  }
  return 'GET';
}

function headersFromRaw(
  raw: Array<{ name: string; value: string }> | null | undefined,
): Array<{ key: string; value: string }> {
  return (raw ?? []).filter((h) => h?.name).map((h) => ({ key: h.name, value: h.value ?? '' }));
}

function baseFields(raw: DtMonitorCommon, type: NormalizedEntity['type']): Pick<
  NormalizedEntity,
  | 'id'
  | 'name'
  | 'type'
  | 'rawType'
  | 'intervalMinutes'
  | 'isActive'
  | 'tags'
  | 'alertingProfileIds'
  | 'loadTimeThresholdMs'
  | 'locations'
  | 'privateLocations'
  | 'warnings'
> {
  return {
    id: raw.entityId,
    name: raw.name,
    type: type as NormalizedEntity['type'],
    rawType: raw.type,
    intervalMinutes: raw.frequencyMin ?? 5,
    isActive: Boolean(raw.enabled),
    tags: tagsOf(raw),
    // Alerting profile → entity routing is tag/severity based in Dynatrace;
    // step 09 fills this in best-effort, leave empty here.
    alertingProfileIds: [],
    loadTimeThresholdMs: pickDtThresholdMs(raw.anomalyDetection),
    // Dynatrace location ids are opaque internal entity ids (e.g.
    // SYNTHETIC_LOCATION-...). They don't map 1:1 to Checkly region slugs,
    // so default to one public location and let the operator widen.
    locations: [...DEFAULT_LOCATIONS],
    privateLocations: [],
    warnings: [],
  };
}

function normalizeHttpSingle(raw: DtHttpMonitor, req: DtHttpScriptRequest): NormalizedHttpMonitor {
  const warnings: string[] = [];
  const url = (req.url ?? '').trim();
  if (!url) warnings.push('HTTP monitor has no url on request[0]; generator will fail until this is fixed.');
  return {
    ...baseFields(raw, 'HttpMonitor'),
    type: 'HttpMonitor',
    warnings,
    request: {
      url,
      method: normalizeMethod(req.method),
      headers: headersFromRaw(req.configuration?.requestHeaders),
      body: req.requestBody ?? undefined,
    },
    expectedStatusCode: expectedStatus(req.validation?.rules),
    contentAssertion: contentAssertion(req.validation?.rules),
    raw,
  };
}

function normalizeHttpMulti(raw: DtHttpMonitor): NormalizedMultiStepHttpMonitor {
  const steps = (raw.script?.requests ?? []).map((req, i) => ({
    description: req.description ?? `Step ${i + 1}`,
    url: (req.url ?? '').trim(),
    method: normalizeMethod(req.method),
    headers: headersFromRaw(req.configuration?.requestHeaders),
    body: req.requestBody ?? undefined,
    expectedStatusCode: expectedStatus(req.validation?.rules),
    contentAssertion: contentAssertion(req.validation?.rules),
    preProcessingScript: req.preProcessingScript ?? undefined,
    postProcessingScript: req.postProcessingScript ?? undefined,
  }));
  return {
    ...baseFields(raw, 'MultiStepHttpMonitor'),
    type: 'MultiStepHttpMonitor',
    steps,
    raw,
  };
}

function normalizeBrowser(raw: DtBrowserMonitor): NormalizedBrowserMonitor {
  const events = raw.script?.events ?? [];
  const startEvent = events.find((e) => (e.type ?? '').toLowerCase() === 'navigate');
  return {
    ...baseFields(raw, 'BrowserMonitor'),
    type: 'BrowserMonitor',
    startUrl: startEvent?.url ?? undefined,
    events,
    raw,
  };
}

function normalizeNamTest(test: DtNamTest): NormalizedNamTest | null {
  const protocol = (test.protocol ?? '').toUpperCase() as NormalizedNamTest['protocol'];
  if (protocol !== 'TCP' && protocol !== 'ICMP' && protocol !== 'DNS') return null;
  const destination = (test.destination ?? test.dnsQuery?.hostname ?? '').trim();
  if (!destination) return null;
  return {
    protocol,
    name: test.name ?? destination,
    destination,
    port: typeof test.port === 'number' ? test.port : undefined,
    dnsQueryHostname: test.dnsQuery?.hostname,
    dnsRecordType: test.dnsQuery?.recordType,
    dnsServer: test.dnsQuery?.dnsServer,
  };
}

function normalizeNam(raw: DtNamMonitor): NormalizedNamMonitor {
  const tests = (raw.tests ?? [])
    .map(normalizeNamTest)
    .filter((t): t is NormalizedNamTest => t !== null);
  return {
    id: raw.entityId,
    name: raw.name,
    type: 'NamMonitor',
    rawType: 'NAM',
    intervalMinutes: raw.frequencyMin ?? 5,
    isActive: Boolean(raw.enabled),
    tags: (raw.tags ?? [])
      .filter((t) => t?.key)
      .map((t) => (t.value ? `${t.key}:${t.value}` : t.key!)),
    alertingProfileIds: [],
    loadTimeThresholdMs: undefined,
    locations: [...DEFAULT_LOCATIONS],
    privateLocations: [],
    warnings: [],
    tests,
    raw,
  };
}

async function main(): Promise<void> {
  const exportsDir = await getExportsDir();
  const inputPath = path.join(exportsDir, 'dynatrace-export.json');
  const data: DtExportFile = JSON.parse(await readFile(inputPath, 'utf-8'));

  const normalized: NormalizedEntity[] = [];
  const skipped: NormalizedExportFile['skipped'] = [];

  for (const h of data.httpMonitors ?? []) {
    const requests = h.script?.requests ?? [];
    if (requests.length === 0) {
      skipped.push({
        id: h.entityId,
        name: h.name,
        type: 'HTTP',
        reason: 'HTTP monitor had no script.requests[] on the Dynatrace payload.',
      });
      continue;
    }
    if (requests.length === 1) {
      normalized.push(normalizeHttpSingle(h, requests[0]));
    } else {
      normalized.push(normalizeHttpMulti(h));
    }
  }

  for (const b of data.browserMonitors ?? []) {
    normalized.push(normalizeBrowser(b));
  }

  for (const n of data.namMonitors ?? []) {
    const norm = normalizeNam(n);
    if (norm.tests.length === 0) {
      skipped.push({
        id: n.entityId,
        name: n.name,
        type: 'NAM',
        reason: 'NAM monitor contained no TCP/ICMP/DNS tests we could normalize.',
      });
      continue;
    }
    normalized.push(norm);
  }

  const out: NormalizedExportFile = {
    convertedAt: new Date().toISOString(),
    count: normalized.length,
    entities: normalized,
    skipped,
  };

  await writeFile(path.join(exportsDir, 'normalized-entities.json'), JSON.stringify(out, null, 2) + '\n');
  await writeFile(path.join(exportsDir, 'skipped-entities.json'), JSON.stringify(skipped, null, 2) + '\n');

  console.log('='.repeat(60));
  console.log('Dynatrace → Checkly Normalization');
  console.log('='.repeat(60));
  const byType: Record<string, number> = {};
  for (const n of normalized) byType[n.type] = (byType[n.type] ?? 0) + 1;
  console.log(`  normalized: ${normalized.length}`);
  for (const [type, count] of Object.entries(byType)) console.log(`    ${type}: ${count}`);
  console.log(`  skipped:    ${skipped.length}`);
}

const __filename = fileURLToPath(import.meta.url);
if (typeof process.argv[1] === 'string' && path.resolve(__filename) === path.resolve(process.argv[1])) {
  main().catch((err) => {
    console.error('Normalization failed:', err instanceof Error ? err.message : err);
    process.exit(1);
  });
}
