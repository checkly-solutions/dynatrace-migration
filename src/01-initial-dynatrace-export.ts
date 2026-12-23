/**
 * Step 01: Export Dynatrace Synthetic monitors (HTTP, Browser, NAM) and the
 * alerting surface (notification destinations, alerting profiles) into JSON
 * files under <output>/exports/.
 *
 * Writes:
 *   exports/dynatrace-export.json       (every monitor + alerting payload)
 *   exports/notifications.json
 *   exports/alerting-profiles.json
 *   exports/export-summary.json
 *
 * Reads credentials from .env (DT_API_TOKEN, DT_ENV_URL).
 */

import 'dotenv/config';
import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DtClient, DtAPIError } from './shared/dynatrace-client.ts';
import { getExportsDir } from './shared/output-config.ts';
import { auditChecklyTypes, logAuditResult } from './shared/checkly-types-check.ts';
import type {
  DtAlertingProfile,
  DtBrowserMonitor,
  DtExportFile,
  DtHttpMonitor,
  DtMonitorListEntry,
  DtNamMonitor,
  DtNotification,
} from './shared/types.ts';

const DETAIL_CONCURRENCY = 4;

async function main(): Promise<void> {
  const token = process.env.DT_API_TOKEN?.trim();
  if (!token) {
    console.error('Missing DT_API_TOKEN. Copy .env.example to .env and fill it in.');
    process.exit(1);
  }
  const envUrl = process.env.DT_ENV_URL?.trim();
  if (!envUrl) {
    console.error('Missing DT_ENV_URL. Copy .env.example to .env and fill it in.');
    process.exit(1);
  }

  const client = new DtClient({ token, envUrl });
  const exportsDir = await getExportsDir();

  console.log('='.repeat(60));
  console.log('Dynatrace Synthetic Export');
  console.log('='.repeat(60));
  console.log(`Env:    ${envUrl}`);
  console.log(`Output: ${exportsDir}`);

  const audit = await auditChecklyTypes();
  logAuditResult(audit);

  async function safeStep<T>(label: string, fn: () => Promise<T[]>): Promise<T[]> {
    console.log(`\nFetching ${label}...`);
    try {
      const data = await fn();
      console.log(`  wrote ${data.length} ${label}`);
      return data;
    } catch (err) {
      if (err instanceof DtAPIError) {
        console.error(`  ${label} fetch failed (${err.statusCode}): ${err.message}`);
      } else {
        console.error(`  ${label} fetch failed: ${err instanceof Error ? err.message : err}`);
      }
      return [];
    }
  }

  // List once, then fan out to the detail endpoints.
  const monitorList = await safeStep<DtMonitorListEntry>(
    'monitor list',
    () => client.listMonitors() as unknown as Promise<DtMonitorListEntry[]>,
  );
  const httpMonitors: DtHttpMonitor[] = [];
  const browserMonitors: DtBrowserMonitor[] = [];
  const skippedDetail: string[] = [];

  const httpIds = monitorList.filter((m) => m.type === 'HTTP').map((m) => m.entityId);
  const browserIds = monitorList.filter((m) => m.type === 'BROWSER').map((m) => m.entityId);

  console.log('\nFetching monitor details...');
  console.log(`  HTTP:    ${httpIds.length}`);
  console.log(`  BROWSER: ${browserIds.length}`);

  async function fetchDetails<T>(ids: string[], sink: T[]): Promise<void> {
    for (let i = 0; i < ids.length; i += DETAIL_CONCURRENCY) {
      const slice = ids.slice(i, i + DETAIL_CONCURRENCY);
      const results = await Promise.allSettled(slice.map((id) => client.getMonitor<T>(id)));
      for (let j = 0; j < results.length; j++) {
        const r = results[j];
        if (r.status === 'fulfilled') sink.push(r.value);
        else {
          skippedDetail.push(slice[j]);
          console.warn(`    detail fetch failed for ${slice[j]}: ${r.reason instanceof Error ? r.reason.message : r.reason}`);
        }
      }
    }
  }

  await fetchDetails<DtHttpMonitor>(httpIds, httpMonitors);
  await fetchDetails<DtBrowserMonitor>(browserIds, browserMonitors);

  // NAM is tier-dependent; swallow 404/403 inside the client and move on.
  const namList = await safeStep<{ entityId: string; name: string }>('NAM list', () => client.listNamMonitors());
  const namMonitors: DtNamMonitor[] = [];
  if (namList.length > 0) {
    console.log(`\nFetching NAM details (${namList.length})...`);
    await fetchDetails<DtNamMonitor>(namList.map((n) => n.entityId), namMonitors);
  }

  const notificationsSummary = await safeStep<{ id: string }>(
    'notification list',
    () => client.listNotifications() as unknown as Promise<{ id: string }[]>,
  );
  const notifications: DtNotification[] = [];
  if (notificationsSummary.length > 0) {
    console.log(`\nFetching notification details (${notificationsSummary.length})...`);
    for (const n of notificationsSummary) {
      const detail = await client.getNotification<DtNotification>(n.id);
      if (detail) notifications.push(detail);
    }
  }

  const alertingProfiles = await safeStep<DtAlertingProfile>(
    'alerting profiles',
    () => client.listAlertingProfiles() as Promise<DtAlertingProfile[]>,
  );

  const exportFile: DtExportFile = {
    exportedAt: new Date().toISOString(),
    envUrl,
    counts: {
      httpMonitors: httpMonitors.length,
      browserMonitors: browserMonitors.length,
      namMonitors: namMonitors.length,
      notifications: notifications.length,
      alertingProfiles: alertingProfiles.length,
      skippedDetailFetches: skippedDetail.length,
    },
    httpMonitors,
    browserMonitors,
    namMonitors,
    notifications,
    alertingProfiles,
  };

  await writeFile(path.join(exportsDir, 'dynatrace-export.json'), JSON.stringify(exportFile, null, 2) + '\n');
  await writeFile(path.join(exportsDir, 'notifications.json'), JSON.stringify(notifications, null, 2) + '\n');
  await writeFile(path.join(exportsDir, 'alerting-profiles.json'), JSON.stringify(alertingProfiles, null, 2) + '\n');
  await writeFile(
    path.join(exportsDir, 'export-summary.json'),
    JSON.stringify(
      { exportedAt: exportFile.exportedAt, envUrl, counts: exportFile.counts, skippedDetail },
      null,
      2,
    ) + '\n',
  );

  console.log('\nExport complete.');
  console.log(`Next: npm run convert:api`);
}

const __filename = fileURLToPath(import.meta.url);
if (typeof process.argv[1] === 'string' && path.resolve(__filename) === path.resolve(process.argv[1])) {
  main().catch((err) => {
    console.error('Export failed:', err instanceof Error ? err.message : err);
    process.exit(1);
  });
}
