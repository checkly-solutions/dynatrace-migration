# AGENTS.md

Operating manual for AI coding assistants working in this repo. Read this first, then defer to `README.md` for depth.

## What this is

A one-way ETL pipeline that converts Dynatrace Synthetic monitors (HTTP single-request, HTTP multi-request, Browser clickpaths, Network Availability Monitors) into Checkly CLI TypeScript constructs. Modeled on the [SolarWinds Observability migrator](https://github.com/checkly-solutions/solarwinds-migration) — when extending a step, read the corresponding step there first.

## What this is NOT

- NOT the Dynatrace Platform API client. The Platform API (`/platform/synthetic/v1/*`) is OAuth/platform-token gated and gated by tenant generation; this migrator hits the universally available Classic API Token flow at `/api/v2/synthetic/*`. Adding a platform client is on the roadmap.
- NOT a one-to-one map for Dynatrace Alerting Profiles. Profiles are severity + tag filtered; the migrator emits notification destinations as Checkly alert channels and leaves per-check wiring to the operator.

## Running scripts

TypeScript runs directly via `jiti` — there is no build step.

```bash
npm install
cp .env.example .env
npm run migrate:all
```

Individual stages (see `package.json`):

```bash
npm run export             # 01  Dynatrace Synthetic v2 API → exports/*.json
npm run convert:api        # 02  normalize entities
npm run filter             # 03  partition by type
npm run generate:http      # 04  HTTP single-request → UrlMonitor / ApiCheck
npm run generate:multistep # 04b HTTP multi-request → MultiStepCheck scaffold
npm run generate:browser   # 04c Browser clickpath → BrowserCheck scaffold
npm run generate:nam       # 04d NAM tests → TCP / ICMP / DNS monitors
npm run generate:alerts    # 09  Problem Notifications → default_resources/alertChannels.ts
npm run generate:report    # 10  migration-report.md + .json + migration-mapping.csv
```

## Conventions that bite if missed

- **ESM + `.ts` import specifiers.** `package.json` has `"type": "module"` and `tsconfig` uses `NodeNext`. Relative imports must include the `.ts` extension.
- **Public/private split is structural.** An entity whose `privateLocations` array is non-empty is routed to `private/` folders; everything else goes to `public/`. Dynatrace private locations don't map 1:1 to Checkly private locations, so `privateLocations` is always empty until a tenant-specific mapping lands.
- **Shared helpers only.** Frequency conversion, logical-id derivation, filename sanitization, response-time derivation, string escaping, and Dynatrace threshold extraction all live in `src/shared/utils.ts`. Don't reimplement them in a numbered step.
- **Keep the raw entity around.** Every `NormalizedEntity` carries its raw Dynatrace payload. Generators read it when they need a field the normalizer hasn't surfaced yet.
- **The routing predicate is one file.** `src/shared/http-routing.ts shouldBeUrlMonitor` decides UrlMonitor vs ApiCheck for single-request HTTP. The migration report (step 10) calls the same predicate so the CSV mapping and the generated code never drift.
- **Browser clickpaths and multi-step HTTP are scaffolds.** They come in `activated: false` with a `manual-review` tag. Don't flip them to true in the generator — that's an operator step after the spec is reviewed.
- **NAM expands to many Checkly monitors.** One Dynatrace NAM can contain several TCP/ICMP/DNS tests; each becomes its own Checkly monitor with a child logical-id derived from `(parent.id, test-index)`.

## Checkly capability claims — verify, don't guess

Verify against live Checkly docs (checklyhq.com) rather than this repo's comments. The Checkly CLI version in use is pinned in `package.json` (`^8.15.0`).

## Dynatrace API notes

- Base URL. `.env.example` uses the SaaS pattern (`https://<env-id>.live.dynatrace.com`). Managed and ActiveGate hosts work too; see `.env.example` for the exact shapes.
- Auth is `Authorization: Api-Token dt0c01....` with a token carrying the Synthetic v2 scopes (ExternalSyntheticIntegration, settings.read, entities.read).
- The `/api/v2/synthetic/nam/monitors`, `/api/config/v1/notifications`, and `/api/config/v1/alertingProfiles` endpoints are tier-dependent; the client swallows 403/404 for those so the pipeline keeps going.
- Monitor list pagination uses `nextPageKey` as a cursor query param. The client's `listPaged` helper already wraps it.
