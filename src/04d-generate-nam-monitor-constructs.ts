/**
 * Step 04d: Emit Checkly network monitors (TcpMonitor, IcmpMonitor, DnsMonitor)
 * for Dynatrace Network Availability Monitor (NAM) tests.
 *
 * Reads:
 *   exports/normalized-entities.json  (filters type === 'NamMonitor')
 *
 * Writes:
 *   __checks__/network/{public,private}/<slug>-<protocol>-<i>.check.ts
 *
 * A Dynatrace NAM contains a list of per-protocol tests. Each test becomes
 * its own Checkly monitor keyed by protocol → TCP/ICMP/DNS. Unsupported
 * protocols are dropped at normalization time (step 02) and surface in the
 * migration report as skipped.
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
  sanitizeSlug,
  tsStringArray,
  uniqueLogicalId,
} from './shared/utils.ts';
import type {
  NormalizedExportFile,
  NormalizedNamMonitor,
  NormalizedNamTest,
} from './shared/types.ts';

interface GenerateOptions {
  withAlertChannels?: boolean;
}

function commonTags(parent: NormalizedNamMonitor, test: NormalizedNamTest): string[] {
  return [
    `migration_check_id:${parent.id}`,
    'source:dynatrace',
    'dynatrace:nam',
    `nam-protocol:${test.protocol.toLowerCase()}`,
    ...(parent.tags ?? []),
  ];
}

function privateLocationsLine(entity: NormalizedNamMonitor): string {
  if (entity.privateLocations.length === 0) return '';
  return `\n  privateLocations: ${tsStringArray(entity.privateLocations)},`;
}

function responseTimes(parent: NormalizedNamMonitor): { max: number; degraded: number } {
  return deriveResponseTimes({ hardMs: parent.loadTimeThresholdMs ?? null });
}

export function generateTcpCode(
  parent: NormalizedNamMonitor,
  test: NormalizedNamTest,
  childLogicalId: string,
  opts: GenerateOptions = {},
): string {
  const { max, degraded } = responseTimes(parent);
  const port = test.port ?? 80;
  const alertChannelsImport = opts.withAlertChannels
    ? '\nimport { alertChannels } from "../../../default_resources/alertChannels";\n'
    : '';
  const alertChannelsProp = opts.withAlertChannels ? '  alertChannels,\n' : '';
  return `/**
 * Migrated from Dynatrace NAM TCP test: ${parent.id} / ${escapeString(test.name)}
 */
import { TcpMonitor, Frequency } from "checkly/constructs";${alertChannelsImport}

new TcpMonitor("${childLogicalId}", {
  name: "${escapeString(`${parent.name} — ${test.name}`)}",
  tags: ${tsStringArray(commonTags(parent, test))},
  request: {
    hostname: "${escapeString(test.destination)}",
    port: ${port},
  },
  frequency: Frequency.${convertFrequency(parent.intervalMinutes)},
  locations: ${tsStringArray(parent.locations)},${privateLocationsLine(parent)}
  degradedResponseTime: ${degraded},
  maxResponseTime: ${max},
  activated: ${parent.isActive},
  muted: false,
${alertChannelsProp}});
`;
}

export function generateIcmpCode(
  parent: NormalizedNamMonitor,
  test: NormalizedNamTest,
  childLogicalId: string,
  opts: GenerateOptions = {},
): string {
  const { max, degraded } = responseTimes(parent);
  const alertChannelsImport = opts.withAlertChannels
    ? '\nimport { alertChannels } from "../../../default_resources/alertChannels";\n'
    : '';
  const alertChannelsProp = opts.withAlertChannels ? '  alertChannels,\n' : '';
  return `/**
 * Migrated from Dynatrace NAM ICMP test: ${parent.id} / ${escapeString(test.name)}
 */
import { IcmpMonitor, Frequency } from "checkly/constructs";${alertChannelsImport}

new IcmpMonitor("${childLogicalId}", {
  name: "${escapeString(`${parent.name} — ${test.name}`)}",
  tags: ${tsStringArray(commonTags(parent, test))},
  request: {
    hostname: "${escapeString(test.destination)}",
  },
  frequency: Frequency.${convertFrequency(parent.intervalMinutes)},
  locations: ${tsStringArray(parent.locations)},${privateLocationsLine(parent)}
  degradedResponseTime: ${degraded},
  maxResponseTime: ${max},
  activated: ${parent.isActive},
  muted: false,
${alertChannelsProp}});
`;
}

export function generateDnsCode(
  parent: NormalizedNamMonitor,
  test: NormalizedNamTest,
  childLogicalId: string,
  opts: GenerateOptions = {},
): string {
  const { max, degraded } = responseTimes(parent);
  const alertChannelsImport = opts.withAlertChannels
    ? '\nimport { alertChannels } from "../../../default_resources/alertChannels";\n'
    : '';
  const alertChannelsProp = opts.withAlertChannels ? '  alertChannels,\n' : '';
  const hostname = test.dnsQueryHostname ?? test.destination;
  const recordType = (test.dnsRecordType ?? 'A').toUpperCase();
  const dnsServerLine = test.dnsServer
    ? `    nameserver: "${escapeString(test.dnsServer)}",\n`
    : '';
  return `/**
 * Migrated from Dynatrace NAM DNS test: ${parent.id} / ${escapeString(test.name)}
 */
import { DnsMonitor, Frequency } from "checkly/constructs";${alertChannelsImport}

new DnsMonitor("${childLogicalId}", {
  name: "${escapeString(`${parent.name} — ${test.name}`)}",
  tags: ${tsStringArray(commonTags(parent, test))},
  request: {
    hostname: "${escapeString(hostname)}",
    recordType: "${recordType}",
${dnsServerLine}  },
  frequency: Frequency.${convertFrequency(parent.intervalMinutes)},
  locations: ${tsStringArray(parent.locations)},${privateLocationsLine(parent)}
  degradedResponseTime: ${degraded},
  maxResponseTime: ${max},
  activated: ${parent.isActive},
  muted: false,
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
    (e) => e.type === 'NamMonitor',
  ) as NormalizedNamMonitor[];

  console.log('='.repeat(60));
  console.log('Checkly NAM Generator (TCP + ICMP + DNS)');
  console.log('='.repeat(60));
  console.log(`NAM monitors: ${monitors.length}`);
  if (monitors.length === 0) return;

  for (const lt of ['public', 'private'] as const) {
    await mkdir(path.join(destRoot, '__checks__', 'network', lt), { recursive: true });
  }

  const counts: Record<'tcp' | 'icmp' | 'dns', number> = { tcp: 0, icmp: 0, dns: 0 };
  const seen = new Set<string>();

  for (const parent of monitors) {
    const lt: 'public' | 'private' = parent.privateLocations.length > 0 ? 'private' : 'public';
    const parentSlug = sanitizeFilename(parent.name, parent.id);
    for (let i = 0; i < parent.tests.length; i++) {
      const test = parent.tests[i];
      const protoSlug = test.protocol.toLowerCase();
      const childLogicalId = uniqueLogicalId(
        protoSlug,
        `${parent.name}-${test.name}`,
        `${parent.id}-${i}`,
      );
      let slug = `${parentSlug}-${protoSlug}-${sanitizeSlug(test.name)}-${i}`;
      if (seen.has(slug)) slug = `${slug}-${parent.id.slice(-8)}`;
      seen.add(slug);
      let code: string;
      if (test.protocol === 'TCP') {
        code = generateTcpCode(parent, test, childLogicalId);
        counts.tcp++;
      } else if (test.protocol === 'ICMP') {
        code = generateIcmpCode(parent, test, childLogicalId);
        counts.icmp++;
      } else {
        code = generateDnsCode(parent, test, childLogicalId);
        counts.dns++;
      }
      await writeFile(
        path.join(destRoot, '__checks__', 'network', lt, `${slug}.check.ts`),
        code,
        'utf-8',
      );
    }
  }
  console.log(`TcpMonitor:  ${counts.tcp}`);
  console.log(`IcmpMonitor: ${counts.icmp}`);
  console.log(`DnsMonitor:  ${counts.dns}`);
}

const __filename = fileURLToPath(import.meta.url);
if (typeof process.argv[1] === 'string' && path.resolve(__filename) === path.resolve(process.argv[1])) {
  main().catch((err) => {
    console.error('NAM generator failed:', err instanceof Error ? err.message : err);
    process.exit(1);
  });
}
