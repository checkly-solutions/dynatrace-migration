/**
 * Dynatrace Synthetic API v2 shapes, pared down to what the migrator
 * actually reads. Field names come straight from the public REST API docs
 * (/api/v2/synthetic/*). Unlisted fields are intentionally left as `unknown`.
 */

/** Dynatrace Synthetic entity types the migrator has generators for. */
export type SupportedEntityType =
  | 'HttpMonitor'
  | 'MultiStepHttpMonitor'
  | 'BrowserMonitor'
  | 'NamMonitor';

/* ---------- raw Dynatrace shapes (minimal subset) ---------- */

/** Dynatrace's `type` discriminator on /api/v2/synthetic/monitors entries. */
export type DtMonitorType = 'HTTP' | 'BROWSER';

export interface DtMonitorListEntry {
  entityId: string;
  name: string;
  type: DtMonitorType;
  enabled: boolean;
  [extraKey: string]: unknown;
}

/** Common fields on both HTTP and Browser monitor details. */
export interface DtMonitorCommon {
  entityId: string;
  name: string;
  type: DtMonitorType;
  enabled: boolean;
  frequencyMin?: number;
  locations?: string[];
  manuallyAssignedApps?: string[];
  tags?: Array<{ key?: string; value?: string | null; context?: string | null; source?: string | null }>;
  anomalyDetection?: {
    outageHandling?: {
      globalOutage?: boolean;
      localOutage?: boolean;
      retryOnProblem?: boolean;
    };
    loadingTimeThresholds?: {
      enabled?: boolean;
      thresholds?: Array<{
        type?: string;
        valueMs?: number;
        requestIndex?: number;
        eventIndex?: number;
      }>;
    };
  };
  [extraKey: string]: unknown;
}

/** Single-request and multi-request HTTP monitors share the same endpoint
 *  (/api/v2/synthetic/monitors/{id}) with a `script.requests[]` array. A
 *  single-request monitor has length 1; anything longer is multi-step. */
export interface DtHttpScriptRequest {
  description?: string;
  url: string;
  method?: string;
  requestBody?: string | null;
  configuration?: {
    acceptAnyCertificate?: boolean;
    followRedirects?: boolean;
    shouldNotPersistSensitiveData?: boolean;
    requestHeaders?: Array<{ name: string; value: string }>;
    userAgent?: string;
  };
  validation?: {
    rules?: Array<{
      type?: string;
      value?: string | number;
      passIfFound?: boolean;
    }>;
  };
  preProcessingScript?: string;
  postProcessingScript?: string;
  [extraKey: string]: unknown;
}

export interface DtHttpMonitor extends DtMonitorCommon {
  type: 'HTTP';
  script?: {
    version?: string;
    requests?: DtHttpScriptRequest[];
  };
}

/** Dynatrace browser clickpaths serialize as a tree of "events" grouped
 *  into "keyframes". The migrator only reads the minimal envelope — the
 *  generator walks the events array and emits best-effort Playwright. */
export interface DtBrowserEvent {
  type?: string;
  description?: string;
  target?: {
    locators?: Array<{ type?: string; value?: string }>;
    window?: { name?: string; frame?: string };
  };
  url?: string;
  textValue?: string;
  button?: string;
  waitFor?: { waitFor?: string; milliseconds?: number; validation?: unknown };
  validate?: Array<{ type?: string; match?: string; target?: unknown }>;
  [extraKey: string]: unknown;
}

export interface DtBrowserMonitor extends DtMonitorCommon {
  type: 'BROWSER';
  script?: {
    type?: 'clickpath' | 'availability';
    version?: string;
    configuration?: {
      device?: { deviceName?: string; orientation?: string };
      bandwidth?: { networkType?: string };
      bypassCSP?: boolean;
      ignoreStatusCodes?: number[];
    };
    events?: DtBrowserEvent[];
  };
}

/* ---------- raw NAM shapes ----------
 * Network Availability Monitors live under their own endpoint
 * (/api/v2/synthetic/nam/monitors). Each NAM contains a list of tests across
 * TCP, ICMP, DNS protocols, so one NAM can expand into several Checkly
 * monitors. */
export type DtNamTestProtocol = 'TCP' | 'ICMP' | 'DNS';

export interface DtNamTest {
  protocol: DtNamTestProtocol;
  name?: string;
  destination?: string;
  port?: number;
  dnsQuery?: { hostname?: string; recordType?: string; dnsServer?: string };
  [extraKey: string]: unknown;
}

export interface DtNamMonitor {
  entityId: string;
  name: string;
  enabled: boolean;
  frequencyMin?: number;
  locations?: string[];
  tests?: DtNamTest[];
  tags?: Array<{ key?: string; value?: string | null }>;
  [extraKey: string]: unknown;
}

/* ---------- raw notification shapes ----------
 * Dynatrace models alerting as Problem Notifications attached to Alerting
 * Profiles. The migrator reads the notification destinations (the tenant-
 * wide list of Slack/PagerDuty/Email/etc. endpoints) and emits them as
 * Checkly alert channels. Alerting Profile → per-entity routing stays a
 * TODO because the Dynatrace model is severity-filtered rather than
 * per-entity. */
export interface DtNotification {
  id: string;
  name?: string;
  /** e.g. "EMAIL", "SLACK", "PAGER_DUTY", "OPS_GENIE", "MS_TEAMS", "WEBHOOK". */
  type?: string;
  alertingProfile?: string;
  active?: boolean;
  properties?: {
    receivers?: string;              // EMAIL
    url?: string;                    // SLACK / MS_TEAMS / WEBHOOK
    channel?: string;                // SLACK
    serviceApiKey?: string;          // PAGER_DUTY
    serviceName?: string;            // PAGER_DUTY
    apiKey?: string;                 // OPS_GENIE
    domain?: string;                 // OPS_GENIE region
    [extraKey: string]: unknown;
  };
  [extraKey: string]: unknown;
}

export interface DtAlertingProfile {
  id: string;
  displayName?: string;
  rules?: Array<{ severityLevel?: string; tagFilter?: unknown }>;
  [extraKey: string]: unknown;
}

/* ---------- normalized shapes written by step 02 ---------- */

export interface NormalizedBase {
  id: string;
  name: string;
  type: SupportedEntityType;
  rawType: string;
  intervalMinutes: number;
  /** Dynatrace exposes an `enabled` flag per monitor; we carry it as-is. */
  isActive: boolean;
  tags: string[];
  /** Alerting-profile ids that cover this entity (best-effort — Dynatrace
   *  profiles are tag/severity scoped, not per-entity, so the mapping may
   *  be empty). */
  alertingProfileIds: string[];
  /** Thresholds in ms. */
  loadTimeThresholdMs?: number;
  /** Public Checkly locations — Dynatrace location ids don't map 1:1 to
   *  Checkly region slugs, so step 02 drops a sensible default and the
   *  operator widens afterwards. */
  locations: string[];
  privateLocations: string[];
  warnings: string[];
}

export interface NormalizedHttpMonitor extends NormalizedBase {
  type: 'HttpMonitor';
  request: {
    url: string;
    method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE' | 'HEAD';
    headers: Array<{ key: string; value: string }>;
    body?: string;
    basicAuth?: { username: string; password: string };
    bearerToken?: string;
  };
  expectedStatusCode?: number;
  contentAssertion?: string;
  raw: DtHttpMonitor;
}

export interface NormalizedMultiStepHttpMonitor extends NormalizedBase {
  type: 'MultiStepHttpMonitor';
  steps: Array<{
    description: string;
    url: string;
    method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE' | 'HEAD';
    headers: Array<{ key: string; value: string }>;
    body?: string;
    expectedStatusCode?: number;
    contentAssertion?: string;
    preProcessingScript?: string;
    postProcessingScript?: string;
  }>;
  raw: DtHttpMonitor;
}

export interface NormalizedBrowserMonitor extends NormalizedBase {
  type: 'BrowserMonitor';
  startUrl?: string;
  events: DtBrowserEvent[];
  raw: DtBrowserMonitor;
}

export interface NormalizedNamTest {
  protocol: DtNamTestProtocol;
  name: string;
  destination: string;
  port?: number;
  dnsQueryHostname?: string;
  dnsRecordType?: string;
  dnsServer?: string;
}

export interface NormalizedNamMonitor extends NormalizedBase {
  type: 'NamMonitor';
  tests: NormalizedNamTest[];
  raw: DtNamMonitor;
}

export type NormalizedEntity =
  | NormalizedHttpMonitor
  | NormalizedMultiStepHttpMonitor
  | NormalizedBrowserMonitor
  | NormalizedNamMonitor;

/* ---------- file shapes ---------- */

export interface DtExportFile {
  exportedAt: string;
  envUrl: string;
  counts: Record<string, number>;
  httpMonitors: DtHttpMonitor[];
  browserMonitors: DtBrowserMonitor[];
  namMonitors: DtNamMonitor[];
  notifications: DtNotification[];
  alertingProfiles: DtAlertingProfile[];
}

export interface NormalizedExportFile {
  convertedAt: string;
  count: number;
  entities: NormalizedEntity[];
  skipped: Array<{ id: string; name: string; type: string; reason: string }>;
}

/* ---------- alerting shapes ---------- */

export interface AlertChannelSpec {
  varName: string;
  logicalId: string;
  kind: 'email' | 'sms' | 'slack' | 'pagerduty' | 'opsgenie' | 'msteams' | 'incidentio' | 'webhook';
  address?: string;
  phoneNumber?: string;
  url?: string;
  /** PagerDuty service/integration key. */
  serviceKey?: string;
  /** Opsgenie or Incident.io API key. */
  apiKey?: string;
  /** Opsgenie region: 'US' or 'EU'. Defaults to 'US' when unknown. */
  region?: 'US' | 'EU';
  /** Opsgenie priority: P1..P5. Defaults to 'P3' when unknown. */
  priority?: 'P1' | 'P2' | 'P3' | 'P4' | 'P5';
  sourceId: string;
  sourceName?: string;
  entityIds: string[];
  placeholder: boolean;
  warnings: string[];
}

export interface AlertPlan {
  generatedAt: string;
  channels: AlertChannelSpec[];
  entitySubscriptions: Array<{ id: string; name: string; channelVars: string[] }>;
  warnings: string[];
}
