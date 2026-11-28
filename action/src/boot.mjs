// Boot and tear down the throwaway Flagsmith with docker compose, and build the pre-migrated
// database image that lets a run skip Flagsmith's migrations.

import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { HeadcountError } from './ui.mjs';
import { waitHealthy } from './flagsmith.mjs';

export const COMPOSE_FILE = fileURLToPath(new URL('../compose/flagsmith.yml', import.meta.url));
export const FLAGSMITH_TAG = '2.295.2';
export const PINNED_IMAGE = `docker.flagsmith.com/flagsmith/flagsmith:${FLAGSMITH_TAG}@sha256:48905c664152d8ae2c843ec9cee72ff197e7caff6e91b959bb851a235915ea35`;
export const POSTGRES_IMAGE = 'postgres:15.5-alpine';
export const PREMIGRATED_IMAGE = `headcount/flagsmith-db:${FLAGSMITH_TAG}`;
const PREMIGRATED_PGDATA = '/var/lib/postgresql/headcount-data';

function exec(cmd, args, { env, input } = {}) {
  return new Promise((resolve) => {
    const child = spawn(cmd, args, { env: { ...process.env, ...env }, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
    let output = '';
    child.stdout.on('data', (d) => (output += d));
    child.stderr.on('data', (d) => (output += d));
    child.on('error', (err) => resolve({ code: 127, output: String(err) }));
    child.on('close', (code) => resolve({ code, output }));
    child.stdin.end(input ?? '');
  });
}

/**
 * How long a boot may take before Headcount gives up, in seconds. A cold boot runs every Flagsmith
 * migration (190-229 s measured on a loaded laptop) and a pre-migrated boot has taken 3 min on the
 * same machine, so the default is 600 s. The compose healthcheck gets the same figure as its
 * start period, so docker and Headcount agree; past it the run fails with exit 2 instead of
 * hanging the job. HEADCOUNT_BOOT_TIMEOUT (seconds, clamped to 60-3600) overrides it.
 */
export function bootGraceSeconds(env = process.env) {
  const raw = Number(env.HEADCOUNT_BOOT_TIMEOUT);
  if (!Number.isFinite(raw) || raw <= 0) return 600;
  return Math.min(3600, Math.max(60, Math.round(raw)));
}

/** The healthcheck's verdict lands at most 3 probes x 5 s after the grace; wait a little past it. */
export const waitTimeoutMs = (graceSeconds) => (graceSeconds + 30) * 1000;

/** The next step for a failed `docker compose up`, read from its output. */
export function upFailureHint(output, { code, port, graceSeconds }) {
  if (code === 127) return 'Install Docker and make sure `docker compose` works.';
  if (/unhealthy/i.test(output)) {
    return `Flagsmith did not pass its healthcheck within ${graceSeconds} s (a first boot runs every migration). See the flagsmith log lines above; on a slow runner raise HEADCOUNT_BOOT_TIMEOUT (seconds).`;
  }
  return `Is port ${port} free? Pass --port to use another.`;
}

const compose = (args, { project, env, profiles = [], files = [] }) =>
  exec('docker', ['compose', '-p', project, '-f', COMPOSE_FILE, ...files.flatMap((f) => ['-f', f]), ...profiles.flatMap((p) => ['--profile', p]), ...args], { env });

/**
 * Patched builds of the pinned release: each one mounts patched Flagsmith source files over the
 * image's copies through a compose override. No image is built.
 *   srm  the sample-ratio check reads the rollout's split, so srm_p_value is a number for
 *        experiments created through the API (upstream Flagsmith/flagsmith#9128)
 */
export const FLAGSMITH_PATCHES = {
  srm: {
    file: fileURLToPath(new URL('../compose/flagsmith.srm-patch.yml', import.meta.url)),
    summary: 'srm_p_value computed from the rollout split (draft upstream fix for Flagsmith/flagsmith#9128)',
  },
};

/** Parse `srm` / `srm,other` / ['srm'] into known patch names; throws on an unknown name or image. */
export function resolvePatches(raw, { image } = {}) {
  const names = [...new Set((Array.isArray(raw) ? raw : String(raw ?? '').split(',')).map((x) => String(x).trim().toLowerCase()).filter((x) => x && x !== 'none'))];
  for (const name of names) {
    if (!FLAGSMITH_PATCHES[name]) {
      throw new HeadcountError(`Unknown Flagsmith patch "${name}".`, `Known patches: ${Object.keys(FLAGSMITH_PATCHES).join(', ')}.`);
    }
  }
  if (names.length && image && image !== PINNED_IMAGE) {
    throw new HeadcountError(
      `Flagsmith patches (${names.join(', ')}) only apply to the pinned ${FLAGSMITH_TAG} image, not ${image}.`,
      'Drop --image, or drop --flagsmith-patches: a patch replaces whole files of that release.',
    );
  }
  return names;
}

export async function imageExists(ref) {
  return (await exec('docker', ['image', 'inspect', ref])).code === 0;
}

/**
 * Start the stack and wait for Flagsmith. Returns { url, version, project, down() }.
 *   preMigrated: use the image from `headcount prepare` (skips migrations)
 *   taskMode:    'sync' (default) or 'processor' (the stock separate task processor)
 */
export async function bootFlagsmith({ port = 8300, project = 'headcount', image, preMigrated = 'auto', taskMode = 'sync', patches = [], log }) {
  const graceSeconds = bootGraceSeconds();
  const patchNames = resolvePatches(patches, { image });
  const files = patchNames.map((name) => FLAGSMITH_PATCHES[name].file);
  // Only the local webhook demo sets this: it lets Flagsmith deliver webhooks to a private host.
  if (process.env.HEADCOUNT_SSRF_ALLOWED_HOSTS) files.push(fileURLToPath(new URL('../compose/flagsmith.webhook-demo.yml', import.meta.url)));
  const env = { HEADCOUNT_PORT: String(port), HEADCOUNT_BOOT_GRACE: `${graceSeconds}s` };
  if (image) env.HEADCOUNT_FLAGSMITH_IMAGE = image;
  const usePre = preMigrated === true || (preMigrated === 'auto' && (await imageExists(PREMIGRATED_IMAGE)));
  if (usePre) {
    env.HEADCOUNT_DB_IMAGE = PREMIGRATED_IMAGE;
    env.HEADCOUNT_PGDATA = PREMIGRATED_PGDATA;
    env.HEADCOUNT_FLAGSMITH_COMMAND = 'serve';
  }
  const profiles = [];
  if (taskMode === 'processor') {
    env.HEADCOUNT_TASK_RUN_METHOD = 'TASK_PROCESSOR';
    profiles.push('processor');
  }
  // Under docker-in-docker (GitLab) the published port lives on the docker service's host.
  const url = `http://${process.env.HEADCOUNT_HOST ?? '127.0.0.1'}:${port}`;
  const all = ['processor'];
  const down = async () => {
    const r = await compose(['down', '-v', '--remove-orphans', '--timeout', '5'], { project, env, files, profiles: all });
    if (r.code !== 0) log?.warn(`docker compose down exited ${r.code}: ${r.output.trim().split('\n').at(-1)}`);
  };
  // A stack left over from an interrupted run would hold the port; remove it first.
  await compose(['down', '-v', '--remove-orphans', '--timeout', '5'], { project, env, files, profiles: all });
  log?.detail(`${usePre ? 'pre-migrated database image' : 'fresh database (runs migrations)'}, ${taskMode === 'processor' ? 'separate task processor' : 'synchronous tasks'}`);
  for (const name of patchNames) log?.detail(`patched build: ${name} (${FLAGSMITH_PATCHES[name].summary})`);
  const up = await compose(['up', '-d', '--quiet-pull'], { project, env, files, profiles });
  if (up.code !== 0) {
    if (up.code !== 127) {
      const logs = await compose(['logs', '--no-color', '--tail', '30', 'flagsmith'], { project, env, files });
      if (logs.output.trim()) log?.error(logs.output.trim().split('\n').slice(-10).join('\n'));
    }
    await down();
    const reason = up.output.trim().split('\n').slice(-3).join(' ');
    throw new HeadcountError(
      `docker compose could not start Flagsmith (exit ${up.code}): ${reason}`,
      upFailureHint(up.output, { code: up.code, port, graceSeconds }),
    );
  }
  try {
    await waitHealthy(url, { timeoutMs: waitTimeoutMs(graceSeconds), onWait: (s) => log?.detail(`waiting for Flagsmith (${s} s${usePre ? '' : ', the first boot runs migrations'})`) });
    const version = await fetch(`${url}/version/`).then((r) => r.json()).catch(() => ({}));
    /** Run a read-only query on the throwaway instance's Postgres; returns rows of text cells. */
    const sql = async (query) => {
      const r = await compose(['exec', '-T', 'postgres', 'psql', '-U', 'postgres', '-d', 'flagsmith', '-At', '-F', '\t', '-c', query], { project, env, files });
      if (r.code !== 0) return null;
      return r.output.trim().split('\n').filter(Boolean).map((l) => l.split('\t'));
    };
    return {
      url,
      sql,
      version: version.image_tag ?? 'unknown',
      experimentationEnabled: version.experimentation_enabled,
      project,
      preMigrated: usePre,
      taskMode,
      patches: patchNames,
      down,
    };
  } catch (err) {
    const logs = await compose(['logs', '--no-color', '--tail', '30', 'flagsmith'], { project, env, files });
    log?.error(logs.output.trim().split('\n').slice(-10).join('\n'));
    await down();
    throw err;
  }
}

/**
 * Build the pre-migrated database image: Postgres with Flagsmith's schema already applied, data
 * kept outside the image's declared volume so `docker commit` captures it.
 */
export async function prepareImage({ image = PINNED_IMAGE, log } = {}) {
  const net = 'headcount-prepare';
  const db = 'headcount-prepare-db';
  const cleanup = async () => {
    await exec('docker', ['rm', '-f', db]);
    await exec('docker', ['network', 'rm', net]);
  };
  await cleanup();
  const step = async (label, args) => {
    const r = await exec('docker', args);
    if (r.code !== 0) {
      await cleanup();
      throw new HeadcountError(`${label} failed: ${r.output.trim().split('\n').slice(-3).join(' ')}`);
    }
    return r;
  };
  await step('docker network create', ['network', 'create', net]);
  await step('starting Postgres', [
    'run', '-d', '--name', db, '--network', net,
    '-e', 'POSTGRES_PASSWORD=password', '-e', 'POSTGRES_DB=flagsmith', '-e', `PGDATA=${PREMIGRATED_PGDATA}`,
    POSTGRES_IMAGE,
  ]);
  for (let i = 0; i < 60; i++) {
    const r = await exec('docker', ['exec', db, 'pg_isready', '-d', 'flagsmith', '-U', 'postgres']);
    if (r.code === 0) break;
    await new Promise((res) => setTimeout(res, 1000));
  }
  log?.detail(`running Flagsmith ${FLAGSMITH_TAG} migrations`);
  await step('migrations', [
    'run', '--rm', '--network', net,
    '-e', `DATABASE_URL=postgresql://postgres:password@${db}:5432/flagsmith`,
    '-e', 'EXPERIMENTATION_ENABLED=true', '-e', 'DJANGO_SECRET_KEY=headcount-prepare', '-e', 'ENVIRONMENT=production',
    image, 'migrate',
  ]);
  await step('stopping Postgres', ['stop', '-t', '30', db]);
  await step('docker commit', ['commit', db, PREMIGRATED_IMAGE]);
  await cleanup();
  return PREMIGRATED_IMAGE;
}
