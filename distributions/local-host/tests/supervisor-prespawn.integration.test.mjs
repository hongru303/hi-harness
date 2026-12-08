import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { chmod, lstat, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';

const supervisorUrl = new URL('../dist/supervisor.js', import.meta.url).href;
const launchControlUrl = import.meta.resolve('@hh/runtime-service/launch-control');

function isPidAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e?.code !== 'ESRCH';
  }
}

async function waitForJson(filePath, predicate = () => true, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const value = JSON.parse(await readFile(filePath, 'utf8'));
      if (predicate(value)) return value;
    } catch {}
    await new Promise((r) => setTimeout(r, 15));
  }
  throw new Error(`Timed out waiting for ${filePath}`);
}

async function setupHarness(t, prefix) {
  const root = await mkdtemp(join(tmpdir(), prefix));
  t.after(() => rm(root, { recursive: true, force: true }));
  const monitorPath = join(root, 'mock-monitor.mjs');
  await writeFile(
    monitorPath,
    `process.send?.({ type: 'hh.monitoring.ready' });
setInterval(() => {}, 1000).unref();
process.on('disconnect', () => process.exit(0));\n`,
  );
  return { root, monitorUrl: pathToFileURL(monitorPath).href };
}

function runScript(runnerPath, { deleteCompileCache = false, env } = {}) {
  const merged = { ...process.env, ...env };
  if (deleteCompileCache) delete merged.NODE_COMPILE_CACHE;
  const child = spawn(process.execPath, [runnerPath], {
    env: merged,
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  let stderr = '';
  child.stderr.on('data', (chunk) => {
    stderr += chunk.toString('utf8');
  });
  const done = new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('exit', (code, signal) => resolve({ code, signal, stderr }));
  });
  return { child, done };
}

test('prepare() failure and abort_startup cleanly reap pre-spawned worker without unhandled rejections', async (t) => {
  const { root, monitorUrl } = await setupHarness(t, 'hh-supervisor-reap-');

  // 1. prepare() failure reaps pre-spawned worker.
  const failDir = join(root, 'fail');
  await mkdir(failDir);
  const prespawnedFile = join(failDir, 'prespawned.json');
  const workerPath = join(failDir, 'worker.mjs');
  await writeFile(
    workerPath,
    `import { writeFile } from 'node:fs/promises';
await writeFile(${JSON.stringify(prespawnedFile)}, JSON.stringify({ pid: process.pid, hhConfig: process.env.HH_CONFIG ?? null }));
setInterval(() => {}, 10_000);\n`,
  );
  const failRunner = join(failDir, 'runner.mjs');
  await writeFile(
    failRunner,
    `import { readFile } from 'node:fs/promises';
import { superviseRuntime } from ${JSON.stringify(supervisorUrl)};
process.on('unhandledRejection', (e) => { process.stderr.write('UNHANDLED:' + e); process.exit(99); });
let msg = null;
try {
  await superviseRuntime({
    entry: ${JSON.stringify(workerPath)}, directory: ${JSON.stringify(failDir)}, resources: ${JSON.stringify(failDir)}, setup: false,
    monitoringWorker: { entry: new URL(${JSON.stringify(monitorUrl)}), signalsReady: true },
    prepare: async () => {
      for (let i = 0; i < 200; i++) { try { await readFile(${JSON.stringify(prespawnedFile)}, 'utf8'); break; } catch {} await new Promise(r => setTimeout(r, 15)); }
      throw new Error('prepare_failed_boom');
    },
  });
} catch (e) { msg = e instanceof Error ? e.message : String(e); }
if (msg !== 'prepare_failed_boom') process.exit(2);\n`,
  );
  const failRes = await runScript(failRunner).done;
  assert.equal(failRes.code, 0, failRes.stderr);
  const prespawned = JSON.parse(await readFile(prespawnedFile, 'utf8'));
  assert.equal(prespawned.hhConfig, join(failDir, 'hh.json'));
  assert.equal(isPidAlive(prespawned.pid), false);

  // 2. abort_startup during slow prepare() reaps pre-spawned worker and returns exit 79.
  const abortDir = join(root, 'abort');
  await mkdir(abortDir);
  const abortPre = join(abortDir, 'prespawned.json');
  const startupFile = join(abortDir, 'startup.json');
  const abortWorker = join(abortDir, 'worker.mjs');
  await writeFile(
    abortWorker,
    `import { writeFile } from 'node:fs/promises';
await writeFile(${JSON.stringify(abortPre)}, JSON.stringify({ pid: process.pid }));
setInterval(() => {}, 10_000);\n`,
  );
  const abortRunner = join(abortDir, 'runner.mjs');
  await writeFile(
    abortRunner,
    `import { writeFile } from 'node:fs/promises';
import { storageStartupTimeoutExitCode } from ${JSON.stringify(launchControlUrl)};
import { superviseRuntime } from ${JSON.stringify(supervisorUrl)};
process.on('unhandledRejection', (e) => { process.stderr.write('UNHANDLED:' + e); process.exit(99); });
let rejectLater;
const code = await superviseRuntime({
  entry: ${JSON.stringify(abortWorker)}, directory: ${JSON.stringify(abortDir)}, resources: ${JSON.stringify(abortDir)}, setup: false,
  monitoringWorker: { entry: new URL(${JSON.stringify(monitorUrl)}), signalsReady: true },
  publishStartup: async (s) => { await writeFile(${JSON.stringify(startupFile)}, JSON.stringify(s)); },
  prepare: () => new Promise((_, reject) => { rejectLater = () => reject(new Error('late_prepare')); }),
});
rejectLater?.();
await new Promise(r => setTimeout(r, 50));
if (code !== storageStartupTimeoutExitCode) process.exit(3);\n`,
  );
  const { child, done } = runScript(abortRunner);
  const abortedPre = await waitForJson(abortPre);
  const startup = await waitForJson(startupFile, (s) => typeof s.attemptId === 'string');
  assert.equal(startup.workerPid, abortedPre.pid);
  child.stdin.write(JSON.stringify({ kind: 'abort_startup', attemptId: startup.attemptId }) + '\n');
  const abortRes = await done;
  assert.equal(abortRes.code, 0, abortRes.stderr);
  assert.equal(isPidAlive(abortedPre.pid), false);
});

test('custom HH_CONFIG respawns worker with custom config and re-publishes startup state', async (t) => {
  const { root, monitorUrl } = await setupHarness(t, 'hh-supervisor-custom-cfg-');
  const spawnsFile = join(root, 'spawns.json');
  const resultFile = join(root, 'result.json');
  const customConfig = join(root, 'custom-hh.json');
  const workerPath = join(root, 'worker.mjs');
  const runnerPath = join(root, 'runner.mjs');

  await writeFile(
    workerPath,
    `import { readFile, writeFile } from 'node:fs/promises';
import { once } from 'node:events';
let items = []; try { items = JSON.parse(await readFile(${JSON.stringify(spawnsFile)}, 'utf8')); } catch {}
items.push({ pid: process.pid, hhConfig: process.env.HH_CONFIG ?? null });
await writeFile(${JSON.stringify(spawnsFile)}, JSON.stringify(items));
const [msg] = await once(process, 'message');
if (msg?.type !== 'hh.launch') process.exit(2);
process.send({ type: 'hh.ready', ready: { url: 'http://127.0.0.1:4318', dataRoot: ${JSON.stringify(root)}, canRestart: true, storageControlAvailable: true } });
await new Promise(r => setTimeout(r, 20));
process.exit(0);\n`,
  );
  await writeFile(
    runnerPath,
    `import { readFile, writeFile } from 'node:fs/promises';
import { superviseRuntime } from ${JSON.stringify(supervisorUrl)};
const states = []; let readyPid = null;
const exitCode = await superviseRuntime({
  entry: ${JSON.stringify(workerPath)}, directory: ${JSON.stringify(root)}, resources: ${JSON.stringify(root)}, setup: false,
  monitoringWorker: { entry: new URL(${JSON.stringify(monitorUrl)}), signalsReady: true },
  publishStartup: async (s) => { states.push(structuredClone(s)); },
  prepare: async () => {
    for (let i = 0; i < 200; i++) { try { if (JSON.parse(await readFile(${JSON.stringify(spawnsFile)}, 'utf8')).length >= 1) break; } catch {} await new Promise(r => setTimeout(r, 15)); }
    return {
      warnings: [],
      input: { file: {}, directory: ${JSON.stringify(root)}, resources: ${JSON.stringify(root)}, env: { HH_CONFIG: ${JSON.stringify(customConfig)} }, memoryEnvironment: {} },
      ready: async (_info, pid) => { readyPid = pid; },
    };
  },
});
await writeFile(${JSON.stringify(resultFile)}, JSON.stringify({ exitCode, states, readyPid }));\n`,
  );

  const res = await runScript(runnerPath).done;
  assert.equal(res.code, 0, res.stderr);
  const spawns = JSON.parse(await readFile(spawnsFile, 'utf8'));
  const result = JSON.parse(await readFile(resultFile, 'utf8'));
  assert.equal(result.exitCode, 0);
  assert.equal(spawns.length, 2);
  assert.equal(spawns[0].hhConfig, join(root, 'hh.json'));
  assert.equal(spawns[1].hhConfig, customConfig);
  assert.equal(isPidAlive(spawns[0].pid), false);
  assert.equal(result.readyPid, spawns[1].pid);
  assert.equal(result.states.at(-1).workerPid, spawns[1].pid);
});

test('NODE_COMPILE_CACHE validates private dirs, preserves user env, and rejects symlinks and 0o777 dirs', async (t) => {
  const { root, monitorUrl } = await setupHarness(t, 'hh-supervisor-cache-');
  const workerPath = join(root, 'worker.mjs');
  const runnerPath = join(root, 'runner.mjs');

  async function runCase(caseDir, opts = {}) {
    await mkdir(caseDir, { recursive: true });
    const observedFile = join(caseDir, 'observed.json');
    await writeFile(
      workerPath,
      `import { writeFile } from 'node:fs/promises';
import { once } from 'node:events';
await once(process, 'message');
await writeFile(${JSON.stringify(observedFile)}, JSON.stringify({ cache: process.env.NODE_COMPILE_CACHE ?? null }));
process.send({ type: 'hh.ready', ready: { url: 'http://127.0.0.1:4318', dataRoot: ${JSON.stringify(caseDir)}, canRestart: true, storageControlAvailable: true } });
await new Promise(r => setTimeout(r, 15));
process.exit(0);\n`,
    );
    await writeFile(
      runnerPath,
      `import { superviseRuntime } from ${JSON.stringify(supervisorUrl)};
const code = await superviseRuntime({
  entry: ${JSON.stringify(workerPath)}, directory: ${JSON.stringify(caseDir)}, resources: ${JSON.stringify(caseDir)}, setup: false,
  monitoringWorker: { entry: new URL(${JSON.stringify(monitorUrl)}), signalsReady: true },
  prepare: async () => ({ warnings: [], input: { file: {}, directory: ${JSON.stringify(caseDir)}, resources: ${JSON.stringify(caseDir)}, env: { HH_CONFIG: ${JSON.stringify(join(caseDir, 'hh.json'))} }, memoryEnvironment: {} }, ready: async () => {} }),
});
if (code !== 0) process.exit(code);\n`,
    );
    const res = await runScript(runnerPath, opts).done;
    assert.equal(res.code, 0, res.stderr);
    return { observed: JSON.parse(await readFile(observedFile, 'utf8')), stderr: res.stderr };
  }

  // Valid private dir
  const validDir = join(root, 'valid');
  const valid = await runCase(validDir, { deleteCompileCache: true });
  const expected = join(validDir, '.runtime', 'node-compile-cache');
  assert.equal(valid.observed.cache, expected);
  if (process.platform !== 'win32') {
    assert.equal((await lstat(expected)).mode & 0o077, 0);
  }

  // Preserves user-supplied NODE_COMPILE_CACHE
  const customCache = join(root, 'user-cache');
  const preserved = await runCase(join(root, 'preserve'), {
    env: { NODE_COMPILE_CACHE: customCache },
  });
  assert.equal(preserved.observed.cache, customCache);

  // Rejects symlinked .runtime and 0o777 cache dir without leaking paths
  const target = join(root, 'sym-target');
  await mkdir(target);
  const symDir = join(root, 'symlink');
  await mkdir(symDir);
  await symlink(target, join(symDir, '.runtime'));
  const symRes = await runCase(symDir, { deleteCompileCache: true });
  assert.equal(symRes.observed.cache, null);
  assert.equal(symRes.stderr.includes('runtime.compile_cache_unavailable'), true);
  assert.equal(symRes.stderr.includes(symDir), false);

  const openDir = join(root, 'mode777');
  await mkdir(join(openDir, '.runtime', 'node-compile-cache'), { recursive: true });
  await chmod(join(openDir, '.runtime'), 0o700);
  await chmod(join(openDir, '.runtime', 'node-compile-cache'), 0o777);
  const openRes = await runCase(openDir, { deleteCompileCache: true });
  assert.equal(openRes.observed.cache, null);
  assert.equal(openRes.stderr.includes('runtime.compile_cache_unavailable'), true);
});
