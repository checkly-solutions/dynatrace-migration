/**
 * Step 09 — build the alert plan and emit default_resources/alertChannels.ts
 * from Dynatrace Problem Notifications.
 *
 * Reads:
 *   exports/notifications.json
 *   exports/alerting-profiles.json
 *   exports/normalized-entities.json  (for the summary header; Dynatrace
 *                                      alerting profiles aren't per-entity
 *                                      so no routing is written here)
 *
 * Writes:
 *   default_resources/alertChannels.ts
 *   exports/alert-plan.json
 *   exports/alert-channel-mapping.json
 *
 * Caveat: Dynatrace Alerting Profiles route by severity + tag filter, not by
 * monitor id, so there's no clean per-entity subscription. This step emits
 * each notification destination as a Checkly alert channel and leaves per-
 * entity wiring as an operator TODO (the generated project subscribes the
 * full `alertChannels` array in standalone-project mode).
 */

import 'dotenv/config';
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { getExportsDir, getOutputRoot } from './shared/output-config.ts';
import { escapeString } from './shared/utils.ts';
import type {
  AlertChannelSpec,
  AlertPlan,
  DtAlertingProfile,
  DtNotification,
  NormalizedExportFile,
} from './shared/types.ts';

function sanitizeVarName(raw: string): string {
  const base = (raw ?? '').replace(/[^a-zA-Z0-9]/g, '_').replace(/^_+|_+$/g, '').replace(/_+/g, '_');
  if (!base) return 'channel';
  if (/^[0-9]/.test(base)) return `channel_${base}`;
  return base;
}

function sanitizeLogicalId(raw: string): string {
  return (raw ?? '').toLowerCase().replace(/[^a-z0-9-]/g, '-').replace(/-+/g, '-').replace(/^-|-$/g, '').slice(0, 64) || 'channel';
}

function classify(service: DtNotification): AlertChannelSpec['kind'] {
  const t = (service.type ?? '').toLowerCase();
  if (t.includes('email')) return 'email';
  if (t.includes('slack')) return 'slack';
  if (t.includes('pager')) return 'pagerduty';
  if (t.includes('ops')) return 'opsgenie';
  if (t.includes('teams') || t.includes('msteams') || t.includes('ms_teams')) return 'msteams';
  if (t.includes('incident')) return 'incidentio';
  if (t.includes('sms')) return 'sms';
  return 'webhook';
}

function normalizeRegion(raw: unknown): 'US' | 'EU' | undefined {
  const r = String(raw ?? '').toLowerCase();
  if (r === 'eu' || r.includes('europe')) return 'EU';
  if (r === 'us' || r.includes('america')) return 'US';
  return undefined;
}

export function buildAlertPlan(inputs: {
  notifications: DtNotification[];
  profiles: DtAlertingProfile[];
}): AlertPlan {
  const warnings: string[] = [];
  const channels = new Map<string, AlertChannelSpec>();
  const usedVarNames = new Set<string>();
  function ensureUniqueVar(base: string): string {
    let candidate = sanitizeVarName(base);
    let suffix = 2;
    while (usedVarNames.has(candidate)) candidate = `${sanitizeVarName(base)}_${suffix++}`;
    usedVarNames.add(candidate);
    return candidate;
  }

  for (const service of inputs.notifications) {
    const key = `svc:${service.id}`;
    if (channels.has(key)) continue;
    const kind = classify(service);
    const props = service.properties ?? {};
    const serviceWarnings: string[] = [];

    const emailAddress = kind === 'email' ? (props.receivers ?? '').split(/[,; ]+/).filter(Boolean)[0] : undefined;
    const serviceKey = kind === 'pagerduty' ? props.serviceApiKey ?? undefined : undefined;
    const apiKey = kind === 'opsgenie' || kind === 'incidentio' ? props.apiKey ?? undefined : undefined;
    const region = kind === 'opsgenie' ? normalizeRegion(props.domain) : undefined;
    const url = props.url;

    const needsUrl = kind === 'webhook' || kind === 'slack' || kind === 'msteams' || kind === 'incidentio';
    const missingUrl = needsUrl && !url;
    const missingKey =
      (kind === 'pagerduty' && !serviceKey) ||
      ((kind === 'opsgenie' || kind === 'incidentio') && !apiKey);
    const missingEmail = kind === 'email' && !emailAddress;
    const placeholder = missingUrl || missingKey || missingEmail;

    if (missingUrl) {
      serviceWarnings.push(
        `Notification ${service.name ?? service.id}: no URL in Dynatrace properties; fill in before deploying.`,
      );
    }
    if (missingKey) {
      serviceWarnings.push(
        `Notification ${service.name ?? service.id}: no ${kind === 'pagerduty' ? 'service key' : 'API key'} in Dynatrace properties; fill in before deploying.`,
      );
    }
    if (missingEmail) {
      serviceWarnings.push(
        `Notification ${service.name ?? service.id}: no recipient address in Dynatrace properties; fill in before deploying.`,
      );
    }

    const varName = ensureUniqueVar(`${kind}_${service.name ?? service.id}`);
    const spec: AlertChannelSpec = {
      varName,
      logicalId: sanitizeLogicalId(`${kind}-${service.name ?? service.id}`),
      kind,
      address: emailAddress,
      url,
      serviceKey,
      apiKey,
      region,
      priority: kind === 'opsgenie' ? 'P3' : undefined,
      sourceId: service.id,
      sourceName: service.name,
      entityIds: [],
      placeholder,
      warnings: serviceWarnings,
    };
    channels.set(key, spec);
  }

  if (inputs.profiles.length > 0) {
    warnings.push(
      `Dynatrace exposes ${inputs.profiles.length} Alerting Profile(s); profiles route by severity + tag filter, not by monitor id, so the migrator does not map profiles to per-check alert channels. Review default_resources/alertChannels.ts and attach channels per check if your routing requires it.`,
    );
  }

  return {
    generatedAt: new Date().toISOString(),
    channels: Array.from(channels.values()).sort((a, b) => a.varName.localeCompare(b.varName)),
    entitySubscriptions: [],
    warnings,
  };
}

export function renderAlertChannelsTs(plan: AlertPlan): string {
  const imports = new Set<string>();
  const decls: string[] = [];
  for (const ch of plan.channels) {
    const sourceLabel = escapeString(ch.sourceName ?? ch.varName);
    switch (ch.kind) {
      case 'email':
        imports.add('EmailAlertChannel');
        decls.push(
          `export const ${ch.varName} = new EmailAlertChannel("${ch.logicalId}", {
  address: "${escapeString(ch.address ?? '')}",
  sendRecovery: true,
  sendFailure: true,
  sendDegraded: false,
});`,
        );
        break;
      case 'sms':
        imports.add('SmsAlertChannel');
        decls.push(
          `export const ${ch.varName} = new SmsAlertChannel("${ch.logicalId}", {
  phoneNumber: "${escapeString(ch.phoneNumber ?? '')}",
  sendRecovery: true,
  sendFailure: true,
});`,
        );
        break;
      case 'slack':
        imports.add('SlackAlertChannel');
        decls.push(
          `export const ${ch.varName} = new SlackAlertChannel("${ch.logicalId}", {
  url: new URL("${escapeString(ch.url ?? 'https://hooks.slack.com/TODO')}"),
  channel: "#alerts",
  sendRecovery: true,
  sendFailure: true,
});`,
        );
        break;
      case 'pagerduty':
        imports.add('PagerdutyAlertChannel');
        decls.push(
          `export const ${ch.varName} = new PagerdutyAlertChannel("${ch.logicalId}", {
  // PagerDuty integration ported from Dynatrace: ${sourceLabel}
  ${ch.serviceKey ? '' : '// TODO: fill in the PagerDuty service key (install the Checkly PagerDuty integration to obtain it).\n  '}serviceKey: "${escapeString(ch.serviceKey ?? 'TODO_PAGERDUTY_SERVICE_KEY')}",
  serviceName: "${sourceLabel}",
  sendRecovery: true,
  sendFailure: true,
});`,
        );
        break;
      case 'opsgenie':
        imports.add('OpsgenieAlertChannel');
        decls.push(
          `export const ${ch.varName} = new OpsgenieAlertChannel("${ch.logicalId}", {
  // Opsgenie integration ported from Dynatrace: ${sourceLabel}
  name: "${sourceLabel}",
  ${ch.apiKey ? '' : '// TODO: fill in the Opsgenie API key.\n  '}apiKey: "${escapeString(ch.apiKey ?? 'TODO_OPSGENIE_API_KEY')}",
  region: "${ch.region ?? 'US'}",
  priority: "${ch.priority ?? 'P3'}",
  sendRecovery: true,
  sendFailure: true,
});`,
        );
        break;
      case 'msteams':
        imports.add('MSTeamsAlertChannel');
        decls.push(
          `export const ${ch.varName} = new MSTeamsAlertChannel("${ch.logicalId}", {
  // MS Teams integration ported from Dynatrace: ${sourceLabel}
  name: "${sourceLabel}",
  ${ch.url ? '' : '// TODO: fill in the MS Teams webhook URL.\n  '}url: "${escapeString(ch.url ?? 'https://outlook.office.com/webhook/TODO')}",
  sendRecovery: true,
  sendFailure: true,
});`,
        );
        break;
      case 'incidentio':
        imports.add('IncidentioAlertChannel');
        decls.push(
          `export const ${ch.varName} = new IncidentioAlertChannel("${ch.logicalId}", {
  // Incident.io integration ported from Dynatrace: ${sourceLabel}
  name: "${sourceLabel}",
  ${ch.url ? '' : '// TODO: fill in the Incident.io webhook URL.\n  '}url: "${escapeString(ch.url ?? 'https://api.incident.io/v2/alert_events/http/TODO')}",
  ${ch.apiKey ? '' : '// TODO: fill in the Incident.io API key.\n  '}apiKey: "${escapeString(ch.apiKey ?? 'TODO_INCIDENTIO_API_KEY')}",
  sendRecovery: true,
  sendFailure: true,
});`,
        );
        break;
      default:
        imports.add('WebhookAlertChannel');
        decls.push(
          `export const ${ch.varName} = new WebhookAlertChannel("${ch.logicalId}", {
  // Webhook integration from Dynatrace: ${sourceLabel}
  // ${ch.placeholder ? 'TODO: fill in the real webhook URL before deploying.' : 'Verify the webhook URL matches the Checkly payload shape.'}
  name: "${sourceLabel}",
  url: new URL("${escapeString(ch.url ?? 'https://example.com/webhook/TODO')}"),
  method: "POST",
  sendRecovery: true,
  sendFailure: true,
});`,
        );
        break;
    }
  }
  const importList = Array.from(imports).sort().join(',\n  ');
  const varList = plan.channels.map((c) => `  ${c.varName}`).join(',\n');
  return `/**
 * Alert channels generated from Dynatrace Problem Notifications.
 * Generated by step 09 — do not edit by hand. Re-run \`npm run generate:alerts\`
 * after changing the Dynatrace notification configuration.
 */
import {
${importList ? `  ${importList},\n` : ''}} from "checkly/constructs";

${decls.join('\n\n')}

export const alertChannels = [
${varList}
];
`;
}

async function readJsonSafe<T>(filePath: string, fallback: T): Promise<T> {
  if (!existsSync(filePath)) return fallback;
  try {
    return JSON.parse(await readFile(filePath, 'utf-8')) as T;
  } catch {
    return fallback;
  }
}

async function main(): Promise<void> {
  const outputRoot = await getOutputRoot();
  const exportsDir = await getExportsDir();
  const notifications = await readJsonSafe<DtNotification[]>(path.join(exportsDir, 'notifications.json'), []);
  const profiles = await readJsonSafe<DtAlertingProfile[]>(path.join(exportsDir, 'alerting-profiles.json'), []);
  const normalized = await readJsonSafe<NormalizedExportFile>(
    path.join(exportsDir, 'normalized-entities.json'),
    { convertedAt: '', count: 0, entities: [], skipped: [] },
  );

  console.log('='.repeat(60));
  console.log('Alert Channel Plan');
  console.log('='.repeat(60));
  console.log(`  notifications:    ${notifications.length}`);
  console.log(`  alerting profiles: ${profiles.length}`);
  console.log(`  entities:         ${normalized.entities.length}`);

  const plan = buildAlertPlan({ notifications, profiles });

  await mkdir(path.join(outputRoot, 'default_resources'), { recursive: true });
  await writeFile(path.join(outputRoot, 'default_resources', 'alertChannels.ts'), renderAlertChannelsTs(plan), 'utf-8');
  await writeFile(path.join(exportsDir, 'alert-plan.json'), JSON.stringify(plan, null, 2) + '\n');
  await writeFile(path.join(exportsDir, 'alert-channel-mapping.json'), JSON.stringify(plan.entitySubscriptions, null, 2) + '\n');

  const placeholderCount = plan.channels.filter((c) => c.placeholder).length;
  console.log('');
  console.log(`  channels emitted: ${plan.channels.length}`);
  if (placeholderCount > 0) console.log(`  placeholder destinations needing values: ${placeholderCount}`);
  console.log(`  wrote default_resources/alertChannels.ts`);
  console.log(`  wrote exports/alert-plan.json`);
  console.log(`  wrote exports/alert-channel-mapping.json`);
  for (const w of plan.warnings) console.log(`  note: ${w}`);
}

const __filename = fileURLToPath(import.meta.url);
if (typeof process.argv[1] === 'string' && path.resolve(__filename) === path.resolve(process.argv[1])) {
  main().catch((err) => {
    console.error('Alert channel generation failed:', err instanceof Error ? err.message : err);
    process.exit(1);
  });
}
