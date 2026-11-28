// Live check of `headcount watch` against a throwaway Flagsmith:
//   boot the stack with webhooks allowed to reach the host, seed the sample experiment at its
//   committed rollout (10%), start the watcher, register an organisation webhook pointing at it,
//   PATCH the rollout to 25%, and wait for the watcher to prepare the pull request.
//
//   node faults/webhook-demo.mjs [--port 8331] [--keep]
//
// Writes everything to .run/webhook-demo/ (git-ignored): the watcher's log, every delivery it
// received (--record), the proposal folder, and demo.json with the API answers. Needs Docker;
// takes the shared lab lock when HEADCOUNT_LAB_LOCK is set.

import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { cpSync, mkdirSync, rmSync, writeFileSync, createWriteStream, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { fileURLToPath } from 'node:url';
import { withLabLock } from './lab-lock.mjs';
import { bootFlagsmith } from '../../action/src/boot.mjs';
import { seedExperiment } from '../../action/src/seed.mjs';

const app = fileURLToPath(new URL('..', import.meta.url));
const action = fileURLToPath(new URL('../../action/', import.meta.url));
const { values } = parseArgs({ options: { port: { type: 'string' }, keep: { type: 'boolean' } } });
const receiverPort = Number(values.port ?? 8331);
const out = join(app, '.run', 'webhook-demo');
rmSync(out, { recursive: true, force: true });
const repo = join(out, 'repo');
mkdirSync(join(repo, '.headcount'), { recursive: true });
cpSync(join(app, '.headcount', 'experiment.json'), join(repo, '.headcount', 'experiment.json'));

const cli = join(action, 'bin', 'headcount.mjs');
const spec = JSON.parse(readFileSync(join(repo, '.headcount', 'experiment.json'), 'utf8'));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const say = (m) => console.log(`[demo] ${m}`);
const record = {};

function runCli(args, env) {
  return new Promise((done) => {
    const child = spawn(process.execPath, [cli, ...args], { cwd: repo, env: { ...process.env, NO_COLOR: '1', ...env }, windowsHide: true });
    let output = '';
    child.stdout.on('data', (d) => (output += d));
    child.stderr.on('data', (d) => (output += d));
    child.on('close', (code) => done({ code, output }));
  });
}

await withLabLock(
  async () => {
    process.env.HEADCOUNT_SSRF_ALLOWED_HOSTS = 'host.docker.internal';
    const started = Date.now();
    const stack = await bootFlagsmith({ port: 8300, project: 'headcount', log: { detail: say, warn: say, error: say } });
    let watcher;
    try {
      say(`Flagsmith ${stack.version} up in ${((Date.now() - started) / 1000).toFixed(1)} s at ${stack.url}`);
      const seeded = await seedExperiment(stack.url, spec, { keepRollout: true, log: { detail: say } });
      const fs = seeded.client;
      const orgs = await fs.get('/organisations/');
      const org = (orgs.results ?? orgs)[0];
      const env = { FLAGSMITH_ADMIN_TOKEN: fs.auth.token };

      // The Admin API answers the export reads, kept so the unit tests can replay them.
      const capture = async () => {
        const e = await fs.getExperiment(seeded.envKey, seeded.experimentId);
        const paths = [
          `/environments/${seeded.envKey}/`,
          `/environments/${seeded.envKey}/experiments/${seeded.experimentId}/`,
          `/projects/${seeded.projectId}/features/${e.feature.id}/`,
          ...(e.metrics ?? []).map((m) => `/environments/${seeded.envKey}/experiment-metrics/${m.metric}/`),
          ...(e.experiment_rollout?.audience?.segments ?? []).map((sg) => `/projects/${seeded.projectId}/segments/${sg.id}/`),
        ];
        const outp = {};
        for (const p of paths) outp[p] = await fs.get(p);
        return outp;
      };
      record.ids = { envKey: seeded.envKey, projectId: seeded.projectId, experimentId: seeded.experimentId, featureId: seeded.featureId, organisationId: org.id };
      record.adminBefore = await capture();

      // The committed file matches the seeded experiment before anything changes.
      const before = await runCli(['export', '--api', stack.url, '--environment', seeded.envKey, '--experiment', String(seeded.experimentId), '--check'], env);
      record.checkBefore = { code: before.code, output: before.output.trim() };
      say(`export --check before: exit ${before.code}`);

      // Start the watcher (the real CLI), with a fresh secret that only lives in this process.
      const secret = randomBytes(24).toString('hex');
      const logFile = createWriteStream(join(out, 'watch.log'));
      watcher = spawn(
        process.execPath,
        [cli, 'watch', '--api', stack.url, '--environment', seeded.envKey, '--port', String(receiverPort), '--out-dir', join(out, 'proposals'), '--record', join(out, 'deliveries.jsonl'), '--debounce', '2000'],
        { cwd: repo, env: { ...process.env, NO_COLOR: '1', ...env, HEADCOUNT_WEBHOOK_SECRET: secret }, windowsHide: true },
      );
      watcher.stdout.pipe(logFile);
      watcher.stderr.pipe(logFile);
      const exited = new Promise((r) => watcher.on('close', r));
      for (let i = 0; i < 60; i++) {
        const ok = await fetch(`http://127.0.0.1:${receiverPort}/healthz`).then((r) => r.ok).catch(() => false);
        if (ok) break;
        await sleep(500);
      }
      say(`watcher listening on ${receiverPort}`);

      // Private addresses are refused even here (only host.docker.internal is allowed).
      const privateTry = await fs.post(`/organisations/${org.id}/webhooks/`, { url: `http://192.168.1.10:${receiverPort}/flagsmith/webhook`, enabled: true, secret }, { ok: [400] }).catch((e) => ({ error: e.message }));
      record.privateAddress = privateTry;
      say(`private address webhook: ${JSON.stringify(privateTry)}`);

      const hook = await fs.post(`/organisations/${org.id}/webhooks/`, { url: `http://host.docker.internal:${receiverPort}/flagsmith/webhook`, enabled: true, secret });
      record.webhook = { id: hook.id, url: hook.url, enabled: hook.enabled };
      say(`organisation webhook ${hook.id} -> ${hook.url}`);

      // Deliveries that must be refused.
      const target = `http://127.0.0.1:${receiverPort}/flagsmith/webhook`;
      const body = JSON.stringify({ event_type: 'AUDIT_LOG_CREATED', data: { id: 1 } });
      record.unsigned = (await fetch(target, { method: 'POST', body })).status;
      record.badlySigned = (await fetch(target, { method: 'POST', body, headers: { 'x-flagsmith-signature': '0'.repeat(64) } })).status;
      say(`unsigned -> ${record.unsigned}, badly signed -> ${record.badlySigned}`);

      // The change someone makes in Flagsmith, through the rollout endpoint.
      const exp = await fs.getExperiment(seeded.envKey, seeded.experimentId);
      const r = exp.experiment_rollout;
      const setRollout = (pct) =>
        fs.patch(`/environments/${seeded.envKey}/experiments/${seeded.experimentId}/rollout/`, {
          enabled: r.enabled,
          rollout_percentage: pct,
          feature_state_value: r.feature_state_value,
          multivariate_feature_state_values: r.multivariate_feature_state_values.map((v) => ({ multivariate_feature_option: v.multivariate_feature_option, percentage_allocation: v.percentage_allocation })),
        });
      const proposals = () => readdirSync(join(out, 'proposals'), { withFileTypes: true }).filter((d) => d.isDirectory()).length;
      const waitFor = async (n, ms = 120_000) => {
        const t = Date.now();
        while (Date.now() - t < ms) {
          try {
            if (proposals() >= n) return Number(((Date.now() - t) / 1000).toFixed(1));
          } catch {
            // folder not there yet
          }
          await sleep(200);
        }
        return null;
      };
      const liveRollout = async () => (await fs.getExperiment(seeded.envKey, seeded.experimentId)).experiment_rollout.rollout_percentage;

      // Stage A: one change, 10% -> 25%.
      let t = Date.now();
      await setRollout(25);
      record.stageA = { patchMs: Date.now() - t, live: await liveRollout() };
      record.stageA.secondsToProposal = await waitFor(1);
      say(`A: PATCH 25% (${record.stageA.patchMs} ms), live ${record.stageA.live}%, proposal after ${record.stageA.secondsToProposal} s`);
      record.adminAfter = await capture();

      // Stage B: a burst, 30% -> 35% -> 40% back to back; debounce makes it one export.
      t = Date.now();
      for (const pct of [30, 35, 40]) await setRollout(pct);
      record.stageB = { patchMs: Date.now() - t, live: await liveRollout() };
      record.stageB.secondsToProposal = await waitFor(2);
      await sleep(5000);
      record.stageB.proposalsAfterQuiet = proposals();
      say(`B: 3 PATCHes in ${record.stageB.patchMs} ms, live ${record.stageB.live}%, proposal after ${record.stageB.secondsToProposal} s, ${record.stageB.proposalsAfterQuiet} proposals`);
      record.adminFinal = await capture();

      // Stage C: the same value again; the export finds the state already prepared.
      await setRollout(40);
      await sleep(5000);
      record.stageC = { proposals: proposals() };
      say(`C: PATCH 40% again, ${record.stageC.proposals} proposals`);
      watcher.kill();
      await Promise.race([exited, sleep(5000)]);

      const after = await runCli(['export', '--api', stack.url, '--environment', seeded.envKey, '--experiment', String(seeded.experimentId), '--check'], env);
      record.checkAfter = { code: after.code, output: after.output.trim() };
      record.proposals = readdirSync(join(out, 'proposals'));
      record.secretInOutputs = [...record.proposals].some((p) =>
        readdirSync(join(out, 'proposals', p)).some((f) => f !== '.headcount' && readFileSync(join(out, 'proposals', p, f), 'utf8').includes(fs.auth.token)),
      );
    } finally {
      if (watcher && watcher.exitCode === null) watcher.kill();
      writeFileSync(join(out, 'demo.json'), `${JSON.stringify(record, null, 2)}\n`);
      if (!values.keep) {
        await stack.down();
        say('stack removed');
      }
    }
  },
  { owner: 'headcount-webhook', pollMs: 60_000 },
);
