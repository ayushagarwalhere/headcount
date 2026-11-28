// Boot limits: a slow cold migrate must not be marked unhealthy, and a Flagsmith that never comes
// up must still fail the job within a bound.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { bootGraceSeconds, waitTimeoutMs, upFailureHint, COMPOSE_FILE } from '../src/boot.mjs';

test('default boot grace covers the measured cold boots (190 s, 229 s) with room', () => {
  assert.equal(bootGraceSeconds({}), 600);
  assert.ok(bootGraceSeconds({}) >= 2 * 229);
});

test('HEADCOUNT_BOOT_TIMEOUT overrides the grace, clamped to 60-3600 s', () => {
  assert.equal(bootGraceSeconds({ HEADCOUNT_BOOT_TIMEOUT: '900' }), 900);
  assert.equal(bootGraceSeconds({ HEADCOUNT_BOOT_TIMEOUT: '5' }), 60);
  assert.equal(bootGraceSeconds({ HEADCOUNT_BOOT_TIMEOUT: '99999' }), 3600);
  assert.equal(bootGraceSeconds({ HEADCOUNT_BOOT_TIMEOUT: 'soon' }), 600);
  assert.equal(bootGraceSeconds({ HEADCOUNT_BOOT_TIMEOUT: '0' }), 600);
});

test('Headcount waits past the healthcheck verdict, never forever', () => {
  // 3 retries x 5 s interval after the start period is when docker calls it unhealthy.
  assert.ok(waitTimeoutMs(600) > (600 + 3 * 5) * 1000);
  assert.ok(waitTimeoutMs(600) <= 11 * 60 * 1000);
  assert.ok(waitTimeoutMs(3600) <= 61 * 60 * 1000);
});

test('an unhealthy container gets a healthcheck hint, not a port hint', () => {
  const out = 'Container headcount-flagsmith-1  Error dependency failed to start: container headcount-flagsmith-1 is unhealthy';
  const hint = upFailureHint(out, { code: 1, port: 8300, graceSeconds: 600 });
  assert.match(hint, /healthcheck within 600 s/);
  assert.match(hint, /HEADCOUNT_BOOT_TIMEOUT/);
  assert.doesNotMatch(hint, /port/i);
  assert.match(upFailureHint('bind: address already in use', { code: 1, port: 8300, graceSeconds: 600 }), /Is port 8300 free/);
  assert.match(upFailureHint('', { code: 127, port: 8300, graceSeconds: 600 }), /Install Docker/);
});

test('compose overrides the image healthcheck with a start period from HEADCOUNT_BOOT_GRACE', () => {
  const yml = readFileSync(COMPOSE_FILE, 'utf8');
  const flagsmith = yml.slice(yml.indexOf('\n  flagsmith:'), yml.indexOf('\n  flagsmith-task-processor:'));
  assert.match(flagsmith, /healthcheck:\s*\n\s*test: \['CMD-SHELL', 'flagsmith healthcheck tcp'\]/);
  assert.match(flagsmith, /start_period: \$\{HEADCOUNT_BOOT_GRACE:-600s\}/);
  assert.match(flagsmith, /retries: 3/);
  assert.match(flagsmith, /interval: 5s/);
  // The task processor still waits for a healthy API (it needs the migrated schema).
  const processor = yml.slice(yml.indexOf('\n  flagsmith-task-processor:'));
  assert.match(processor, /flagsmith:\s*\n\s*condition: service_healthy/);
});
