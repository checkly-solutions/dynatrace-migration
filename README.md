# Dynatrace → Checkly migration

Automated migration of Dynatrace Synthetic monitors (HTTP single-request, HTTP multi-request, Browser clickpaths, Network Availability Monitors) and Problem Notifications into deployment-ready Checkly CLI TypeScript constructs.

> **Status:** `0.1` scaffold. Every supported Dynatrace synthetic type has a generator. Multi-step HTTP and Browser clickpaths are scaffolded (activated: false, manual-review tag). NAM tests expand into per-protocol Checkly monitors.

## What this migrator does NOT handle

- Dynatrace Managed hosts behind a VPN with no reachable API — point `DT_ENV_URL` at an ActiveGate if that's your setup.
- Alerting Profile → per-monitor routing. Dynatrace routes by severity + tag filter, not by monitor id; the migrator emits notification destinations as Checkly alert channels and leaves per-check wiring as a TODO.

## Prerequisites

- Node 18+
- A Dynatrace API token with the scopes the Synthetic v2 API requires (`ExternalSyntheticIntegration`, `settings.read`, `entities.read`). Token name varies by tenant generation; see Dynatrace docs.
- Your Dynatrace tenant base URL (SaaS / Managed / ActiveGate).

```bash
npm install
cp .env.example .env            # fill in DT_API_TOKEN, DT_ENV_URL, CHECKLY_ACCOUNT_NAME
npm run migrate:all
```

## Pipeline

```
01 export               Dynatrace Synthetic v2 API → exports/dynatrace-export.json + notifications.json + alerting-profiles.json
02 convert:api          raw Dynatrace payloads → exports/normalized-entities.json
03 filter               split normalized entities by type into exports/{http-monitors,...}.json
04  generate:http       HTTP single-request → __checks__/url/{public,private}/*.check.ts (bare GET) or api/ (headers/body/auth/content)
04b generate:multistep  HTTP multi-request → __checks__/multistep/{public,private}/*.check.ts + spec.ts (scaffold)
04c generate:browser    Browser clickpaths → __checks__/browser/{public,private}/*.check.ts + spec.ts (scaffold)
04d generate:nam        NAM tests → __checks__/network/{public,private}/*.check.ts (TCP / ICMP / DNS)
09  generate:alerts     Problem Notifications → default_resources/alertChannels.ts + alert-channel-mapping.json
10  generate:report     normalized + skipped entities → migration-report.md + .json + migration-mapping.csv
```

## Source entity → Checkly construct

| Dynatrace entity | Checkly target | Status | Notes |
|---|---|---|---|
| HTTP monitor (single request) | **UrlMonitor** (bare GET, no headers/body/auth/content assertion) or **ApiCheck** (everything else) | ✅ Implemented | Routing rule shared with the Uptrends / SolarWinds migrators: anything UrlMonitor cannot carry forces ApiCheck. |
| HTTP monitor (multi-request) | **MultiStepCheck** (Playwright `request` fixture chain) | ⚠️ Scaffold | Each request lands as a sequential `request.<method>` call with status + optional content assertions. Dynatrace pre/post-processing JavaScript carries as TODO comments. `activated: false`, `manual-review` tag. |
| Browser monitor (clickpath) | **BrowserCheck** + Playwright spec scaffold | ⚠️ Scaffold | Common events (navigate, click, keystrokes, select, validate, wait) map to Playwright. Unmapped events become TODO comments. `activated: false`, `manual-review` tag. |
| NAM test (TCP) | **TcpMonitor** | ✅ Implemented | Hostname + port from the NAM test. |
| NAM test (ICMP) | **IcmpMonitor** | ✅ Implemented | Hostname only. |
| NAM test (DNS) | **DnsMonitor** | ✅ Implemented | Hostname + record type; `nameserver` emitted when the NAM test specifies one. |

## Problem Notifications → Checkly alert channels

| Dynatrace notification type | Checkly channel |
|---|---|
| `EMAIL` | `EmailAlertChannel` |
| `SLACK` | `SlackAlertChannel` |
| `PAGER_DUTY` | `PagerdutyAlertChannel` (serviceKey pulled from `properties.serviceApiKey`) |
| `OPS_GENIE` | `OpsgenieAlertChannel` (apiKey + region; priority defaults to `P3`) |
| `MS_TEAMS` | `MSTeamsAlertChannel` |
| `INCIDENT_IO` | `IncidentioAlertChannel` |
| `WEBHOOK` | `WebhookAlertChannel` |

Notifications that are missing a required field in Dynatrace (service key for PagerDuty, API key for Opsgenie / Incident.io, webhook URL for Slack / MS Teams / Incident.io / generic webhook, recipient for email) are emitted with a `TODO_*` placeholder value and a comment so the generated project typechecks on first run. Every placeholder is flagged in the migration report.

**Alerting Profile caveat:** Dynatrace Alerting Profiles are severity + tag filtered rather than per-monitor subscriptions. The migrator does NOT attempt to map profiles to individual checks. In standalone-project mode the generators subscribe the full `alertChannels` array; refine per-entity by hand if your routing requires it.

## Runtime audit against Checkly's live construct list

Step 01 hits `/docs/llms.txt` on startup and warns if Checkly ships a construct this migrator doesn't know about. Non-fatal; update `src/shared/checkly-types-check.ts` when a new construct appears.

## Repo layout

```
src/
├── 01-initial-dynatrace-export.ts
├── 02-convert-dynatrace-api-to-json.ts
├── 03-filter-from-api-json.ts
├── 04-generate-http-monitor-constructs.ts
├── 04b-generate-multistep-http-constructs.ts
├── 04c-generate-browser-monitor-constructs.ts
├── 04d-generate-nam-monitor-constructs.ts
├── 09-generate-alert-channels.ts
├── 10-generate-migration-report.ts
└── shared/
    ├── types.ts              # Dynatrace + normalized shapes
    ├── output-config.ts      # account-name + output-root resolution
    ├── dynatrace-client.ts   # fetch-based Dynatrace Synthetic v2 client
    ├── http-routing.ts       # shouldBeUrlMonitor predicate
    ├── utils.ts              # convertFrequency, uniqueLogicalId, escapeString, deriveResponseTimes, pickDtThresholdMs
    └── checkly-types-check.ts
```

## Roadmap

- End-to-end validation against a real Dynatrace tenant (Wiley is the first target: ~246 monitors)
- Private location mapping (Dynatrace exposes synthetic locations via `/api/v2/synthetic/locations`; today every check lands on one default public Checkly location and the operator widens afterwards)
- Dynatrace Platform API (`/platform/synthetic/v1/*`) as an alternate client path for tenants on the new platform generation
- Tool-test suite (mirroring the Uptrends / Datadog migrator's `tool-tests/` layout)

## Related

- [Datadog → Checkly migrator](https://github.com/checkly-solutions/datadog-export-checkly-migration)
- [New Relic → Checkly migrator](https://github.com/checkly-solutions/newrelic-migrator)
- [Pingdom → Checkly migrator](https://github.com/checkly-solutions/pingdom-migration)
- [Uptrends → Checkly migrator](https://github.com/checkly-solutions/uptrends-migration)
- [SolarWinds Observability → Checkly migrator](https://github.com/checkly-solutions/solarwinds-migration)
