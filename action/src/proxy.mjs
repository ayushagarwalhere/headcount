// A recording reverse proxy between the app under test and the throwaway Flagsmith.
//
// The app's FLAGSMITH_API_URL points here. Every request is forwarded unchanged; the proxy
// writes down what the app's SDK actually sent and what Flagsmith answered:
//   - identity flag lookups (which variant each tracer was served, and whether it was enrolled)
//   - event batches posted to /api/v1/events (names, identifiers, timestamps, sizes, status,
//     and Flagsmith's own accepted / rejected counts)
// This is the driver's record of "exactly what was sent". The verdict itself never reads it as a
// pass condition; it only uses it to explain a failure Flagsmith's endpoints reported.

import http from 'node:http';
import { URL } from 'node:url';

const IDENTITY_PATH = /\/api\/v1\/identities\/?$/;
const EVENTS_PATH = /\/api\/v1\/events\/?$/;

function summariseIdentityResponse(body) {
  // Flagsmith returns { identifier, flags: [{ feature: { name }, enabled, feature_state_value,
  // variant, metadata: { experiment: { id, name, in_experiment } } }], traits }.
  const flags = Array.isArray(body?.flags) ? body.flags : [];
  return flags.map((f) => ({
    feature: f?.feature?.name ?? null,
    enabled: Boolean(f?.enabled),
    value: f?.feature_state_value ?? null,
    variant: f?.variant ?? null,
    experimentId: f?.metadata?.experiment?.id ?? null,
    inExperiment: f?.metadata?.experiment ? Boolean(f.metadata.experiment.in_experiment) : null,
  }));
}

/** Long values (an image attached to an event) are kept as a prefix plus their size. */
export function shortValue(v) {
  if (typeof v !== 'string' || v.length <= 200) return v ?? null;
  return `${v.slice(0, 64)}... (${Buffer.byteLength(v)} bytes)`;
}

function summariseEvents(body) {
  const events = Array.isArray(body?.events) ? body.events : [];
  return events.map((e) => ({
    event: e?.event ?? null,
    feature: e?.feature_name ?? null,
    identifier: e?.identifier ?? null,
    value: shortValue(e?.value),
    timestamp: e?.timestamp ?? null,
    metadataBytes: e?.metadata ? Buffer.byteLength(JSON.stringify(e.metadata)) : 0,
  }));
}

function tryJson(buf) {
  try {
    return JSON.parse(buf.toString('utf8'));
  } catch {
    return undefined;
  }
}

/**
 * Start the proxy. Returns { url, port, records, close() }.
 * records: { lookups: [], batches: [], other: [] } filled as traffic flows.
 */
export function startRecordingProxy({ target, port = 0, host = '127.0.0.1', onRecord } = {}) {
  const upstream = new URL(target);
  const records = { lookups: [], batches: [], other: [] };
  const sockets = new Set();

  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const requestBody = Buffer.concat(chunks);
      const receivedAt = Date.now();
      const headers = { ...req.headers, host: upstream.host };
      const forward = http.request(
        {
          protocol: upstream.protocol,
          hostname: upstream.hostname,
          port: upstream.port || 80,
          method: req.method,
          path: req.url,
          headers,
        },
        (up) => {
          const out = [];
          up.on('data', (c) => out.push(c));
          up.on('end', () => {
            const responseBody = Buffer.concat(out);
            res.writeHead(up.statusCode ?? 502, up.headers);
            res.end(responseBody);
            record(req, requestBody, up.statusCode, responseBody, receivedAt);
          });
        },
      );
      forward.on('error', (err) => {
        res.writeHead(502, { 'content-type': 'text/plain' });
        res.end(`headcount proxy: upstream error: ${err.message}`);
        record(req, requestBody, 502, Buffer.from(''), receivedAt, err.message);
      });
      forward.end(requestBody);
    });
  });

  function record(req, requestBody, status, responseBody, at, error) {
    const url = new URL(req.url, 'http://proxy');
    let entry;
    if (IDENTITY_PATH.test(url.pathname)) {
      const reqJson = tryJson(requestBody);
      const identifier = url.searchParams.get('identifier') ?? reqJson?.identifier ?? null;
      const traits = Array.isArray(reqJson?.traits)
        ? Object.fromEntries(reqJson.traits.map((t) => [t.trait_key, t.trait_value]))
        : null;
      entry = {
        kind: 'lookup',
        at,
        status,
        identifier,
        traits,
        flags: status >= 200 && status < 300 ? summariseIdentityResponse(tryJson(responseBody)) : [],
      };
      records.lookups.push(entry);
    } else if (EVENTS_PATH.test(url.pathname) && req.method === 'POST') {
      const reqJson = tryJson(requestBody);
      const resJson = tryJson(responseBody);
      entry = {
        kind: 'batch',
        at,
        status,
        bytes: requestBody.length,
        events: summariseEvents(reqJson),
        accepted: typeof resJson?.accepted === 'number' ? resJson.accepted : null,
        rejected: Array.isArray(resJson?.rejected) ? resJson.rejected : [],
        responseText: resJson === undefined ? responseBody.toString('utf8').slice(0, 200) : null,
        error: error ?? null,
      };
      records.batches.push(entry);
    } else {
      entry = { kind: 'other', at, status, method: req.method, path: url.pathname };
      records.other.push(entry);
    }
    onRecord?.(entry);
  }

  server.on('connection', (s) => {
    sockets.add(s);
    s.on('close', () => sockets.delete(s));
  });

  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => {
      const actual = server.address().port;
      resolve({
        port: actual,
        url: `http://${host}:${actual}`,
        records,
        lastEventBatchAt: () => records.batches.at(-1)?.at ?? null,
        close: () =>
          new Promise((r) => {
            for (const s of sockets) s.destroy();
            server.close(() => r());
          }),
      });
    });
  });
}

const ok = (status) => status >= 200 && status < 300;

/**
 * Reduce the proxy's records to per-tracer facts.
 *
 * Only lookups Flagsmith answered with 2xx count as lookups; a failed one (an upstream 502 on a
 * busy runner) says nothing about enrolment and is counted in `failedLookups`. Events count only
 * from batches Flagsmith accepted (2xx). `wire[event]` keeps every accepted row and the distinct
 * ones: an SDK retry resends byte-identical events (same timestamp), while an app that fires
 * twice produces new timestamps.
 */
export function tracerFacts(records, { feature, tracerPrefix }) {
  const facts = new Map();
  const get = (id) => {
    if (!facts.has(id)) {
      facts.set(id, {
        id,
        lookups: 0,
        failedLookups: 0,
        servedVariants: new Set(),
        inExperiment: false,
        traits: null,
        exposuresSent: 0,
        exposureVariants: new Set(),
        eventsSent: {},
        wire: {},
        firstLookupAt: null,
        firstEventAt: null,
      });
    }
    return facts.get(id);
  };
  for (const l of records.lookups) {
    if (!l.identifier || !l.identifier.startsWith(tracerPrefix)) continue;
    const f = get(l.identifier);
    if (!ok(l.status)) {
      f.failedLookups += 1;
      continue;
    }
    f.lookups += 1;
    f.firstLookupAt ??= l.at;
    if (l.traits) f.traits = { ...(f.traits ?? {}), ...l.traits };
    const flag = l.flags.find((x) => x.feature === feature);
    if (flag) {
      if (flag.variant != null) f.servedVariants.add(flag.variant);
      if (flag.inExperiment) f.inExperiment = true;
    }
  }
  for (const b of records.batches) {
    for (const [index, e] of b.events.entries()) {
      if (!e.identifier || !e.identifier.startsWith(tracerPrefix)) continue;
      const f = get(e.identifier);
      // Sent at all (even if refused): the evidence of what the app tried to send.
      if (e.event && e.event !== '$flag_exposure') f.eventsSent[e.event] = (f.eventsSent[e.event] ?? 0) + 1;
      const rejected = (b.rejected ?? []).some((r) => r.index === index);
      if (!ok(b.status) || rejected) continue;
      f.firstEventAt ??= b.at;
      if (e.event === '$flag_exposure' && e.feature === feature) {
        f.exposuresSent += 1;
        if (e.value != null) f.exposureVariants.add(String(e.value));
      } else if (e.event) {
        const w = (f.wire[e.event] ??= { rows: 0, distinct: 0, sum: 0, distinctSum: 0, seen: new Set() });
        const key = JSON.stringify([e.timestamp, e.value]);
        const v = Number(e.value);
        w.rows += 1;
        w.sum += Number.isFinite(v) ? v : 0;
        if (!w.seen.has(key)) {
          w.seen.add(key);
          w.distinct += 1;
          w.distinctSum += Number.isFinite(v) ? v : 0;
        }
      }
    }
  }
  return facts;
}

/**
 * Exposures Flagsmith accepted from identities that are not tracers (other specs in the suite,
 * a fixed e2e admin user), per variant value. They widen the upper bound and are reported.
 */
export function otherExposures(records, { feature, tracerPrefix }) {
  const byVariant = {};
  const seen = new Set();
  for (const b of records.batches) {
    if (!ok(b.status)) continue;
    for (const e of b.events) {
      if (e.event !== '$flag_exposure' || e.feature !== feature || !e.identifier) continue;
      if (e.identifier.startsWith(tracerPrefix) || seen.has(e.identifier)) continue;
      seen.add(e.identifier);
      const v = e.value == null || e.value === '' ? '' : String(e.value);
      byVariant[v] = (byVariant[v] ?? 0) + 1;
    }
  }
  return { byVariant, identities: [...seen] };
}

/** Failed flag lookups (non-2xx) for tracers, for a run note. */
export function failedLookupCount(records, tracerPrefix) {
  return records.lookups.filter((l) => l.identifier?.startsWith(tracerPrefix) && !ok(l.status)).length;
}
