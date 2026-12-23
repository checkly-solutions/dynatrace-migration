/**
 * Thin fetch-based client for the Dynatrace Synthetic API v2.
 *
 * Base URL:
 *   SaaS:                    https://<env-id>.live.dynatrace.com
 *   Managed:                 https://<domain>/e/<env-id>
 *   Environment ActiveGate:  https://<activegate-domain>:9999/e/<env-id>
 *
 * Auth: `Authorization: Api-Token dt0c01....` — generate under
 *   Settings → Integration → Dynatrace API → Generate token with at least
 *   ExternalSyntheticIntegration, settings.read, entities.read.
 *
 * Only reads are performed; the client never POSTs or PUTs anywhere.
 */

const MIN_INTERVAL_MS = 150;

export class DtAPIError extends Error {
  constructor(
    public statusCode: number,
    public endpoint: string,
    message: string,
  ) {
    super(`Dynatrace API ${statusCode} on ${endpoint}: ${message}`);
  }
}

export interface DtClientOptions {
  token: string;
  envUrl: string;
}

export class DtClient {
  private readonly base: string;
  private readonly authHeader: string;
  private lastCallAt = 0;

  constructor(opts: DtClientOptions) {
    if (!opts.token) {
      throw new Error('DtClient requires an API token (set DT_API_TOKEN).');
    }
    if (!opts.envUrl) {
      throw new Error('DtClient requires an environment base URL (set DT_ENV_URL).');
    }
    this.base = opts.envUrl.replace(/\/+$/, '');
    this.authHeader = `Api-Token ${opts.token}`;
  }

  async get<T = unknown>(endpoint: string, query?: Record<string, string | number | boolean>): Promise<T> {
    const url = new URL(this.base + endpoint);
    if (query) {
      for (const [k, v] of Object.entries(query)) {
        if (v === undefined || v === null) continue;
        url.searchParams.set(k, String(v));
      }
    }
    await this.throttle();
    const resp = await fetch(url.toString(), {
      method: 'GET',
      headers: {
        Authorization: this.authHeader,
        Accept: 'application/json',
        'User-Agent': 'dynatrace-to-checkly-migrator/0.1',
      },
      signal: AbortSignal.timeout(30_000),
    });
    if (!resp.ok) {
      const bodyText = await resp.text().catch(() => '');
      throw new DtAPIError(resp.status, endpoint, bodyText.slice(0, 500));
    }
    return (await resp.json()) as T;
  }

  /**
   * Paginated GET for `/api/v2/synthetic/monitors`-shaped endpoints. These
   * return `{ monitors: [...], nextPageKey?: string }` and expect cursors
   * as a `nextPageKey` query parameter.
   */
  async listPaged<T = unknown>(
    endpoint: string,
    arrayKey: string,
    pageSize = 500,
  ): Promise<T[]> {
    const out: T[] = [];
    let cursor: string | undefined;
    for (let page = 0; page < 200; page++) {
      const query: Record<string, string | number> = cursor
        ? { nextPageKey: cursor }
        : { pageSize };
      const raw = (await this.get<Record<string, unknown>>(endpoint, query)) as Record<string, unknown>;
      const items = (raw[arrayKey] as T[] | undefined) ?? [];
      out.push(...items);
      const next = raw['nextPageKey'];
      if (typeof next !== 'string' || !next) return out;
      cursor = next;
    }
    return out;
  }

  /**
   * List every HTTP + Browser synthetic monitor on the tenant. Returns the
   * lightweight list entries; call `getMonitor(entityId)` for full detail.
   */
  async listMonitors(): Promise<Array<{ entityId: string; name: string; type: string; enabled: boolean }>> {
    return this.listPaged('/api/v2/synthetic/monitors', 'monitors');
  }

  async getMonitor<T = unknown>(entityId: string): Promise<T> {
    return this.get<T>(`/api/v2/synthetic/monitors/${encodeURIComponent(entityId)}`);
  }

  /**
   * Network Availability Monitors (NAM) are under a separate endpoint and
   * are only present on tenants with Synthetic NAM enabled; return `[]` on
   * 404/403 so the pipeline keeps going.
   */
  async listNamMonitors(): Promise<Array<{ entityId: string; name: string }>> {
    try {
      return await this.listPaged('/api/v2/synthetic/nam/monitors', 'monitors');
    } catch (err) {
      if (err instanceof DtAPIError && (err.statusCode === 404 || err.statusCode === 403)) {
        return [];
      }
      throw err;
    }
  }

  async getNamMonitor<T = unknown>(entityId: string): Promise<T> {
    return this.get<T>(`/api/v2/synthetic/nam/monitors/${encodeURIComponent(entityId)}`);
  }

  async listLocations(): Promise<unknown[]> {
    try {
      const raw = await this.get<{ locations?: unknown[] }>('/api/v2/synthetic/locations');
      return raw?.locations ?? [];
    } catch (err) {
      if (err instanceof DtAPIError && (err.statusCode === 404 || err.statusCode === 403)) {
        return [];
      }
      throw err;
    }
  }

  /** Problem notification destinations. Config v1 endpoint — still the
   *  authoritative path as of Dynatrace Synthetic v2. */
  async listNotifications(): Promise<unknown[]> {
    try {
      const raw = await this.get<{ values?: unknown[] }>('/api/config/v1/notifications');
      return raw?.values ?? [];
    } catch (err) {
      if (err instanceof DtAPIError && (err.statusCode === 404 || err.statusCode === 403)) {
        return [];
      }
      throw err;
    }
  }

  async getNotification<T = unknown>(id: string): Promise<T | null> {
    try {
      return await this.get<T>(`/api/config/v1/notifications/${encodeURIComponent(id)}`);
    } catch (err) {
      if (err instanceof DtAPIError && (err.statusCode === 404 || err.statusCode === 403)) {
        return null;
      }
      throw err;
    }
  }

  async listAlertingProfiles(): Promise<unknown[]> {
    try {
      const raw = await this.get<{ values?: unknown[] }>('/api/config/v1/alertingProfiles');
      return raw?.values ?? [];
    } catch (err) {
      if (err instanceof DtAPIError && (err.statusCode === 404 || err.statusCode === 403)) {
        return [];
      }
      throw err;
    }
  }

  private async throttle(): Promise<void> {
    const now = Date.now();
    const sinceLast = now - this.lastCallAt;
    if (sinceLast < MIN_INTERVAL_MS) {
      await new Promise((resolve) => setTimeout(resolve, MIN_INTERVAL_MS - sinceLast));
    }
    this.lastCallAt = Date.now();
  }
}
