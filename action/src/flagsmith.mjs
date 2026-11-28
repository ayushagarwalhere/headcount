// A small Flagsmith Admin API client: only the endpoints Headcount uses.
// Paths are from Flagsmith's source (api/environments/urls.py, api/experimentation/*_urls.py,
// api/api/urls/v1.py) at the pinned release, and were run against it.

import { HeadcountError } from './ui.mjs';

export class Flagsmith {
  /**
   * baseUrl: e.g. http://127.0.0.1:8300 (no /api/ suffix)
   * auth: { token } for a user token, or { apiKey } for an organisation API key
   */
  constructor(baseUrl, auth = {}) {
    this.base = baseUrl.replace(/\/$/, '');
    this.auth = auth;
    this.calls = [];
  }

  headers() {
    const h = { 'content-type': 'application/json', accept: 'application/json' };
    if (this.auth.token) h.authorization = `Token ${this.auth.token}`;
    if (this.auth.apiKey) h.authorization = `Api-Key ${this.auth.apiKey}`;
    return h;
  }

  async request(method, path, body, { ok = [200, 201, 202, 204], retries = 0 } = {}) {
    const url = `${this.base}/api/v1${path}`;
    let lastErr;
    for (let attempt = 0; attempt <= retries; attempt++) {
      const started = Date.now();
      try {
        const res = await fetch(url, {
          method,
          headers: this.headers(),
          body: body === undefined ? undefined : JSON.stringify(body),
        });
        const text = await res.text();
        let data = null;
        try {
          data = text ? JSON.parse(text) : null;
        } catch {
          data = text;
        }
        this.calls.push({ method, path, status: res.status, ms: Date.now() - started });
        if (!ok.includes(res.status)) {
          const detail = typeof data === 'string' ? data.slice(0, 300) : JSON.stringify(data).slice(0, 500);
          const err = new HeadcountError(`Flagsmith ${method} ${path} answered ${res.status}: ${detail}`);
          err.status = res.status;
          err.data = data;
          throw err;
        }
        return data;
      } catch (err) {
        lastErr = err;
        if (err.status && err.status < 500) throw err;
        if (attempt < retries) await new Promise((r) => setTimeout(r, 1000));
      }
    }
    throw lastErr;
  }

  get = (p, o) => this.request('GET', p, undefined, o);
  post = (p, b, o) => this.request('POST', p, b ?? {}, o);
  patch = (p, b, o) => this.request('PATCH', p, b, o);

  // ---- users and structure -------------------------------------------------

  async signUp(email, password) {
    const data = await this.post('/auth/users/', {
      email,
      password,
      first_name: 'Headcount',
      last_name: 'CI',
      sign_up_type: 'NO_INVITE',
    });
    this.auth = { token: data.key };
    return data;
  }

  createOrganisation(name) {
    return this.post('/organisations/', { name });
  }

  createProject(name, organisation) {
    return this.post('/projects/', { name, organisation });
  }

  createEnvironment(name, project) {
    return this.post('/environments/', { name, project });
  }

  /** A server-side environment key (`ser.`...), for SDKs that evaluate flags locally. */
  createServerKey(envKey, name) {
    return this.post(`/environments/${envKey}/api-keys/`, { name });
  }

  // ---- flags and segments --------------------------------------------------

  listFeatures(projectId, search) {
    const q = search ? `?search=${encodeURIComponent(search)}` : '';
    return this.get(`/projects/${projectId}/features/${q}`);
  }

  createFeature(projectId, body) {
    return this.post(`/projects/${projectId}/features/`, body);
  }

  listMvOptions(projectId, featureId) {
    return this.get(`/projects/${projectId}/features/${featureId}/mv-options/`);
  }

  createMvOption(projectId, featureId, body) {
    return this.post(`/projects/${projectId}/features/${featureId}/mv-options/`, { feature: featureId, ...body });
  }

  listSegments(projectId) {
    return this.get(`/projects/${projectId}/segments/?page_size=999`);
  }

  getSegment(projectId, segmentId) {
    return this.get(`/projects/${projectId}/segments/${segmentId}/`);
  }

  createSegment(projectId, body) {
    return this.post(`/projects/${projectId}/segments/`, { project: projectId, ...body });
  }

  // ---- experimentation -----------------------------------------------------

  createWarehouseConnection(envKey) {
    return this.post(`/environments/${envKey}/warehouse-connections/`, {
      warehouse_type: 'postgres',
      config: { source: 'flagsmith_database' },
    });
  }

  listWarehouseConnections(envKey) {
    return this.get(`/environments/${envKey}/warehouse-connections/?exclude_event_stats=true`);
  }

  warehouseEventNames(envKey, connectionId) {
    return this.get(`/environments/${envKey}/warehouse-connections/${connectionId}/events/`);
  }

  listMetrics(envKey) {
    return this.get(`/environments/${envKey}/experiment-metrics/?page_size=999`);
  }

  createMetric(envKey, body) {
    return this.post(`/environments/${envKey}/experiment-metrics/`, body);
  }

  listExperiments(envKey, query = '') {
    return this.get(`/environments/${envKey}/experiments/${query}`);
  }

  getExperiment(envKey, id) {
    return this.get(`/environments/${envKey}/experiments/${id}/`);
  }

  createExperiment(envKey, body) {
    return this.post(`/environments/${envKey}/experiments/`, body);
  }

  startExperiment(envKey, id) {
    return this.post(`/environments/${envKey}/experiments/${id}/start/`);
  }

  refreshExposures(envKey, id) {
    return this.post(`/environments/${envKey}/experiments/${id}/exposures/refresh/`);
  }

  refreshResults(envKey, id) {
    return this.post(`/environments/${envKey}/experiments/${id}/results/refresh/`);
  }

  exposures(envKey, id) {
    return this.get(`/environments/${envKey}/experiments/${id}/exposures/`);
  }

  results(envKey, id) {
    return this.get(`/environments/${envKey}/experiments/${id}/results/`);
  }
}

/** Wait until Flagsmith answers its readiness probe. */
export async function waitHealthy(baseUrl, { timeoutMs = 300_000, onWait } = {}) {
  const deadline = Date.now() + timeoutMs;
  let tries = 0;
  while (Date.now() < deadline) {
    tries += 1;
    try {
      const res = await fetch(`${baseUrl.replace(/\/$/, '')}/health/readiness/`);
      if (res.ok) {
        const api = await fetch(`${baseUrl.replace(/\/$/, '')}/api/v1/`);
        if (api.ok) return;
      }
    } catch {
      // not up yet
    }
    if (tries % 15 === 0) onWait?.(tries);
    await new Promise((r) => setTimeout(r, 1000));
  }
  throw new HeadcountError(
    `Flagsmith did not become healthy at ${baseUrl} within ${Math.round(timeoutMs / 1000)} s.`,
    'Check `docker compose logs` for the flagsmith service; the first boot runs all migrations.',
  );
}
