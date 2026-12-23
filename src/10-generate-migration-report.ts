/**
 * Step 10 — write the migration report and CSV mapping.
 */

import 'dotenv/config';
import { readFile, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { getExportsDir, getOutputRoot } from './shared/output-config.ts';
import { sanitizeFilename, uniqueLogicalId } from './shared/utils.ts';
import { shouldBeUrlMonitor } from './shared/http-routing.ts';
import type {
  NormalizedEntity,
  NormalizedExportFile,
  NormalizedHttpMonitor,
  NormalizedNamMonitor,
} from './shared/types.ts';

type ChecklyTypeKey =
  | 'UrlMonitor'
  | 'ApiCheck'
  | 'MultiStepCheck'
  | 'BrowserCheck'
  | 'TcpMonitor'
  | 'IcmpMonitor'
  | 'DnsMonitor';

const TYPES: Array<{ key: ChecklyTypeKey; label: string; dir: string }> = [
  { key: 'UrlMonitor',    label: 'URL Monitors',    dir: 'url' },
  { key: 'ApiCheck',      label: 'API Checks',      dir: 'api' },
  { key: 'MultiStepCheck',label: 'Multi-Step Checks (from multi-request HTTP monitors)', dir: 'multistep' },
  { key: 'BrowserCheck',  label: 'Browser Checks (from clickpath monitors)', dir: 'browser' },
  { key: 'TcpMonitor',    label: 'TCP Monitors (from NAM TCP tests)',        dir: 'network' },
  { key: 'IcmpMonitor',   label: 'ICMP Monitors (from NAM ICMP tests)',      dir: 'network' },
  { key: 'DnsMonitor',    label: 'DNS Monitors (from NAM DNS tests)',        dir: 'network' },
];

interface MappingRow {
  dt_id: string;
  dt_name: string;
  dt_type: string;
  checkly_logical_id: string;
  checkly_uuid: string;
  checkly_check_type: string;
  checkly_locations: string;
  filename: string;
  status: 'migrated' | 'scaffold' | 'skipped';
  reason: string;
}

function md(text: string | undefined): string {
  return (text ?? '').replace(/\|/g, '\\|').replace(/\n/g, ' ');
}

function csvEscape(value: string | undefined): string {
  if (value == null) return '';
  const s = String(value);
  if (/[",\n]/.test(s)) return `"${s.replace(/"/g, '""')}"`;
  return s;
}

function checklyTypeFor(entity: NormalizedEntity): ChecklyTypeKey | ChecklyTypeKey[] {
  switch (entity.type) {
    case 'HttpMonitor':
      return shouldBeUrlMonitor(entity as NormalizedHttpMonitor) ? 'UrlMonitor' : 'ApiCheck';
    case 'MultiStepHttpMonitor':
      return 'MultiStepCheck';
    case 'BrowserMonitor':
      return 'BrowserCheck';
    case 'NamMonitor': {
      const nam = entity as NormalizedNamMonitor;
      return nam.tests.map((t) =>
        t.protocol === 'TCP' ? 'TcpMonitor' : t.protocol === 'ICMP' ? 'IcmpMonitor' : 'DnsMonitor',
      );
    }
  }
}

function buildMappingRows(entity: NormalizedEntity): MappingRow[] {
  const types = checklyTypeFor(entity);
  const lt: 'public' | 'private' = entity.privateLocations.length > 0 ? 'private' : 'public';
  const locations = (lt === 'private' ? entity.privateLocations : entity.locations).join('|');
  if (Array.isArray(types)) {
    // NAM — one row per expanded test.
    const nam = entity as NormalizedNamMonitor;
    return nam.tests.map((t, i) => {
      const key = types[i];
      const protoSlug = t.protocol.toLowerCase();
      return {
        dt_id: `${entity.id}#${i}`,
        dt_name: `${entity.name} — ${t.name}`,
        dt_type: `NAM/${t.protocol}`,
        checkly_logical_id: uniqueLogicalId(protoSlug, `${entity.name}-${t.name}`, `${entity.id}-${i}`),
        checkly_uuid: 'FILL_AFTER_DEPLOY',
        checkly_check_type: key,
        checkly_locations: locations,
        filename: `__checks__/network/${lt}/${sanitizeFilename(entity.name, entity.id)}-${protoSlug}-${sanitizeFilename(t.name, `${entity.id}-${i}`)}.check.ts`,
        status: 'migrated',
        reason: '',
      };
    });
  }
  const checklyType = types;
  const slug = sanitizeFilename(entity.name, entity.id);
  const dir = TYPES.find((t) => t.key === checklyType)!.dir;
  const prefix =
    checklyType === 'UrlMonitor' ? 'url'
    : checklyType === 'ApiCheck' ? 'api'
    : checklyType === 'MultiStepCheck' ? 'ms'
    : 'br';
  const isScaffold = checklyType === 'BrowserCheck' || checklyType === 'MultiStepCheck';
  return [{
    dt_id: entity.id,
    dt_name: entity.name,
    dt_type: entity.rawType,
    checkly_logical_id: uniqueLogicalId(prefix, entity.name, entity.id),
    checkly_uuid: 'FILL_AFTER_DEPLOY',
    checkly_check_type: checklyType,
    checkly_locations: locations,
    filename: `__checks__/${dir}/${lt}/${slug}.check.ts`,
    status: isScaffold ? 'scaffold' : 'migrated',
    reason: isScaffold
      ? checklyType === 'BrowserCheck'
        ? 'Browser clickpath scaffold — review Playwright spec before activating.'
        : 'Multi-step HTTP scaffold — review the step script before activating.'
      : '',
  }];
}

async function main(): Promise<void> {
  const outputRoot = await getOutputRoot();
  const exportsDir = await getExportsDir();
  const inPath = path.join(exportsDir, 'normalized-entities.json');
  if (!existsSync(inPath)) {
    console.error(`Missing ${inPath} — run "npm run convert:api" first.`);
    process.exit(1);
  }
  const data = JSON.parse(await readFile(inPath, 'utf-8')) as NormalizedExportFile;

  const byType: Record<ChecklyTypeKey, { public: number; private: number }> = {
    UrlMonitor:     { public: 0, private: 0 },
    ApiCheck:       { public: 0, private: 0 },
    MultiStepCheck: { public: 0, private: 0 },
    BrowserCheck:   { public: 0, private: 0 },
    TcpMonitor:     { public: 0, private: 0 },
    IcmpMonitor:    { public: 0, private: 0 },
    DnsMonitor:     { public: 0, private: 0 },
  };
  const rows: MappingRow[] = [];
  for (const entity of data.entities) {
    const lt: 'public' | 'private' = entity.privateLocations.length > 0 ? 'private' : 'public';
    const entityRows = buildMappingRows(entity);
    for (const row of entityRows) {
      rows.push(row);
      byType[row.checkly_check_type as ChecklyTypeKey][lt]++;
    }
  }
  for (const skip of data.skipped) {
    rows.push({
      dt_id: skip.id,
      dt_name: skip.name,
      dt_type: skip.type,
      checkly_logical_id: '',
      checkly_uuid: '',
      checkly_check_type: 'Unsupported',
      checkly_locations: '',
      filename: '',
      status: 'skipped',
      reason: skip.reason,
    });
  }

  const header = [
    'dt_id', 'dt_name', 'dt_type',
    'checkly_logical_id', 'checkly_uuid', 'checkly_check_type',
    'checkly_locations', 'filename', 'status', 'reason',
  ];
  const csv = [header.join(','), ...rows.map((r) => header.map((c) => csvEscape(r[c as keyof MappingRow] as string)).join(','))].join('\n') + '\n';
  await writeFile(path.join(outputRoot, 'migration-mapping.csv'), csv, 'utf-8');

  const lines: string[] = [];
  const p = (s = '') => lines.push(s);
  p('# Dynatrace → Checkly Migration Report');
  p('');
  p(`- **Generated:** ${new Date().toISOString()}`);
  p(`- **Account:** \`${path.basename(outputRoot)}\``);
  p(`- **Source:** Dynatrace Synthetic API v2 (/api/v2/synthetic/*)`);
  p('');
  p('## Totals');
  p('');
  p(`- Entities normalized: **${data.entities.length}**`);
  p(`- Entities skipped:    **${data.skipped.length}**`);
  p('');
  p('## What Migrated, By Checkly Type');
  p('');
  p('| Checkly type | Public | Private | Total | Output path |');
  p('|---|---:|---:|---:|---|');
  for (const t of TYPES) {
    const v = byType[t.key];
    const total = v.public + v.private;
    if (total === 0) continue;
    p(`| ${t.label} | ${v.public} | ${v.private} | ${total} | \`__checks__/${t.dir}/{public,private}/\` |`);
  }
  p('');
  if (data.skipped.length > 0) {
    p('## Not Migrated');
    p('');
    p('| Dynatrace ID | Name | Type | Reason |');
    p('|---|---|---|---|');
    for (const s of data.skipped) p(`| \`${s.id}\` | ${md(s.name)} | ${md(s.type)} | ${md(s.reason)} |`);
    p('');
  }
  const scaffolds = rows.filter((r) => r.status === 'scaffold');
  if (scaffolds.length > 0) {
    p('## Scaffolds (Manual Review)');
    p('');
    p('Each scaffold starts with `activated: false` and a `manual-review` tag. Browser clickpaths and multi-step HTTP both port best-effort — walk each spec, tighten selectors / assertions / status expectations, then flip `activated: true`.');
    p('');
    p('| Dynatrace ID | Name | Checkly type |');
    p('|---|---|---|');
    for (const s of scaffolds) p(`| \`${s.dt_id}\` | ${md(s.dt_name)} | ${s.checkly_check_type} |`);
    p('');
  }
  p('## Next Steps');
  p('');
  p('1. Review `migration-mapping.csv` for the per-entity mapping.');
  p('2. Fill in any placeholder destinations in `default_resources/alertChannels.ts`.');
  p('3. Walk the browser and multi-step scaffolds and activate them.');
  p('4. Alerting profiles don\'t map 1:1 — attach channels per check if your routing requires it.');
  p('5. `cd checkly-migrated/<account>/ && npx checkly test` then `npx checkly deploy`.');

  await writeFile(path.join(outputRoot, 'migration-report.md'), lines.join('\n') + '\n', 'utf-8');
  await writeFile(
    path.join(outputRoot, 'migration-report.json'),
    JSON.stringify({ generatedAt: new Date().toISOString(), totals: { byType, skipped: data.skipped.length }, rows }, null, 2) + '\n',
    'utf-8',
  );

  console.log('='.repeat(60));
  console.log('Migration Report');
  console.log('='.repeat(60));
  console.log(`  migration-report.md    ${data.entities.length} migrated, ${data.skipped.length} skipped`);
  console.log(`  migration-report.json  full structured report`);
  console.log(`  migration-mapping.csv  ${rows.length} rows`);
}

const __filename = fileURLToPath(import.meta.url);
if (typeof process.argv[1] === 'string' && path.resolve(__filename) === path.resolve(process.argv[1])) {
  main().catch((err) => {
    console.error('Migration report failed:', err instanceof Error ? err.message : err);
    process.exit(1);
  });
}
