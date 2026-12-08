import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { configureLogging, resetLogging } from '@hh/observability';
import { loadInstalledPlugins } from '@hh/plugin-sdk';
import { closeRuntimeStorage, openRuntimeStorage, startRuntimeService } from '../dist/index.js';

const repoRoot = resolve(fileURLToPath(new URL('../../..', import.meta.url)));
const sqliteEntry = join(repoRoot, 'plugins/storage/sqlite/dist/index.js');
const localAgentEntry = join(repoRoot, 'plugins/agent-definitions/local/dist/index.js');

async function createCatalog(rootDir) {
  const catalogPath = join(rootDir, 'plugin-catalog.json');
  await writeFile(
    catalogPath,
    JSON.stringify({
      version: 1,
      plugins: [
        {
          manifest: {
            id: 'storage-sqlite',
            kind: 'storage',
            version: '0.1.0',
            contractVersion: 1,
            implementation: 'implemented',
            name: 'SQLite Storage',
            description: 'SQLite storage',
          },
          module: sqliteEntry,
          export: 'sqliteStoragePlugin',
        },
        {
          manifest: {
            id: 'local',
            kind: 'agent-definition',
            version: '0.1.0',
            contractVersion: 1,
            implementation: 'implemented',
          },
          module: localAgentEntry,
          export: 'localAgentDefinePlugin',
        },
      ],
    }),
  );
  return loadInstalledPlugins(catalogPath, (specifier) => import.meta.resolve(specifier));
}

function makeConfig(rootDir, dataRoot, overrides = {}) {
  return {
    eventMaxAgeSeconds: 300,
    gateway: { host: '127.0.0.1', port: 0, allowedOrigins: [] },
    accounts: [
      { tenantId: 'default', accountId: 'local-user', token: 'test-account-token-1234567890' },
    ],
    logLevel: 'info',
    databasePath: join(dataRoot, 'db', 'pa.sqlite'),
    databasePathExplicit: false,
    storage: { dataRoot },
    debugExecution: false,
    agent: {
      provider: 'local',
      config: { workspaceRoot: join(dataRoot, 'agents') },
      baseDirectory: rootDir,
    },
    plugins: {},
    models: { providers: {} },
    ...overrides,
  };
}

function captureLogs() {
  const records = [];
  configureLogging({
    level: 'info',
    sink(line) {
      const i = line.lastIndexOf('][');
      if (i === -1) return;
      try {
        records.push({ raw: line, data: JSON.parse(line.slice(i + 2, -1)) });
      } catch {}
    },
  });
  return records;
}

async function until(predicate, msg = 'condition timeout') {
  const deadline = Date.now() + 5_000;
  while (!(await predicate())) {
    assert.ok(Date.now() < deadline, msg);
    await delay(10);
  }
}

const stubIntegration = (resume) => () => ({
  snapshotData: {},
  tools: { list: () => [], invoke: async () => ({ content: [] }) },
  sidechatToolNames: [],
  excludedTools: () => [],
  resume,
  isIdle: () => true,
  async close() {},
});

test('deferBackgroundResume publishes connection/state before post-listen bootstrap and isolates agent errors', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'hh-deferred-startup-ready-'));
  t.after(async () => {
    resetLogging();
    await rm(root, { recursive: true, force: true });
  });
  const dataRoot = join(root, 'data');
  const runtimeConfigPath = join(root, 'native-profiles.json');
  await writeFile(runtimeConfigPath, '{"profiles":[]}\n');
  const installed = await createCatalog(root);
  const logs = captureLogs();

  const localStarted = Promise.withResolvers();
  const releaseLocal = Promise.withResolvers();
  let resumeCalls = 0;

  const service = await startRuntimeService(makeConfig(root, dataRoot, { runtimeConfigPath }), {
    installedPlugins: installed,
    deferBackgroundResume: true,
    diagnostics: { logPath: join(root, 'runtime.log') },
    async startLocalRuntimes() {
      localStarted.resolve();
      await releaseLocal.promise;
    },
    createConversationIntegration: stubIntegration(async () => {
      resumeCalls++;
    }),
  });
  t.after(() => releaseLocal.resolve());
  t.after(() => service.stop());

  const conn = JSON.parse(await readFile(join(dataRoot, 'desktop-connection.json'), 'utf8'));
  assert.equal(conn.url, service.url);
  assert.equal(
    JSON.parse(await readFile(join(dataRoot, 'runtime-state.json'), 'utf8')).url,
    service.url,
  );
  assert.equal(
    (
      await fetch(`${service.url}/v1/agents`, {
        headers: { Authorization: 'Bearer test-account-token-1234567890' },
      })
    ).status,
    200,
  );

  await localStarted.promise;
  assert.equal(
    logs.some((e) => e.data?.phase === 'gateway_listening'),
    true,
  );
  assert.equal(
    logs.some((e) => e.data?.phase === 'post_listen_ready'),
    false,
  );

  releaseLocal.resolve();
  await until(() => logs.some((e) => e.data?.phase === 'post_listen_ready'));
  assert.ok(resumeCalls >= 1);
  assert.equal(
    JSON.parse(await readFile(join(dataRoot, 'runtime-goals.json'), 'utf8')).agentId,
    'default',
  );
});

test('resumeAgent retries blocked storage:intercept plugin, errors, and locale-change races', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'hh-deferred-startup-resume-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const dataRoot = join(root, 'data');
  await mkdir(join(root, '.runtime'), { recursive: true });
  const envFile = join(root, '.runtime', 'desktop-environment.json');
  await writeFile(envFile, JSON.stringify({ interfaceLanguage: 'en' }));
  const runtimeConfigPath = join(root, 'native-profiles.json');
  await writeFile(runtimeConfigPath, '{"profiles":[]}\n');
  const installed = await createCatalog(root);

  let pluginCreates = 0;
  let resumeAttempts = 0;
  const call2Started = Promise.withResolvers();
  const releaseCall2 = Promise.withResolvers();
  const localeFlipped = Promise.withResolvers();

  const blockerPlugin = {
    grants: ['storage:intercept'],
    defaults: { enabled: true },
    definition: {
      manifest: {
        id: 'test-blocker',
        kind: 'extension',
        version: '0.1.0',
        contractVersion: 1,
        implementation: 'implemented',
        capabilities: ['storage:intercept'],
      },
      async create() {
        pluginCreates++;
        if (pluginCreates === 1) throw new Error('transient_plugin_boot_failure');
        return { async stop() {} };
      },
    },
  };

  const service = await startRuntimeService(
    makeConfig(root, dataRoot, {
      gateway: { host: '127.0.0.1', port: 0, allowedOrigins: [], allowRegistration: true },
      logLevel: 'silent',
      runtimeConfigPath,
    }),
    {
      installedPlugins: installed,
      deferBackgroundResume: true,
      plugins: [blockerPlugin],
      createAccountOpening: () => ({
        async initialize(_ctx, locale) {
          if (locale === 'zh-CN') localeFlipped.resolve();
        },
        async step() {},
      }),
      createConversationIntegration: stubIntegration(async (ctx) => {
        if (ctx.scope.accountId !== 'local-user') return;
        resumeAttempts++;
        if (resumeAttempts === 1) throw new Error('first_resume_error');
        if (resumeAttempts === 2) {
          call2Started.resolve();
          await releaseCall2.promise;
        }
      }),
    },
  );
  t.after(() => releaseCall2.resolve());
  t.after(() => service.stop());

  await until(() => pluginCreates === 1);
  await delay(25);
  assert.equal(resumeAttempts, 0);

  const authHeaders = { Authorization: 'Bearer test-account-token-1234567890' };
  const enableRes = await fetch(`${service.url}/v1/plugins/test-blocker/enable`, {
    method: 'POST',
    headers: { ...authHeaders, 'Content-Type': 'application/json' },
    body: '{}',
  });
  assert.equal(enableRes.status, 200);
  assert.equal((await fetch(`${service.url}/v1/agents`, { headers: authHeaders })).ok, false);
  assert.equal(resumeAttempts, 1);

  const call2 = fetch(`${service.url}/v1/agents`, { headers: authHeaders });
  await call2Started.promise;
  await writeFile(envFile, JSON.stringify({ interfaceLanguage: 'zh-CN' }));
  const regRes = await fetch(`${service.url}/v1/auth/register`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      username: 'locale-trigger@example.com',
      password: 'Synthetic-test-password-42',
    }),
  });
  assert.equal(regRes.status, 200);
  await localeFlipped.promise;

  releaseCall2.resolve();
  assert.equal((await call2).status, 200);
  await until(() => resumeAttempts === 3, 'locale change must trigger gen-1 resume');
  assert.equal((await fetch(`${service.url}/v1/agents`, { headers: authHeaders })).status, 200);
  assert.equal(resumeAttempts, 3);
});

test('stop() aborts and drains deferred background resume before closing storage', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'hh-deferred-startup-stop-drain-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const dataRoot = join(root, 'data');
  const runtimeConfigPath = join(root, 'native-profiles.json');
  await writeFile(runtimeConfigPath, '{"profiles":[]}\n');
  const installed = await createCatalog(root);

  const opened = await openRuntimeStorage({
    dataRoot,
    exclusive: false,
    installedPlugins: installed,
  });
  t.after(() => closeRuntimeStorage(opened).catch(() => {}));

  const events = [];
  const origClose = opened.storage.close.bind(opened.storage);
  opened.storage.close = async (options) => {
    events.push('storage.close');
    return origClose(options);
  };

  const bgStarted = Promise.withResolvers();
  const bgRelease = Promise.withResolvers();
  const service = await startRuntimeService(
    makeConfig(root, dataRoot, { logLevel: 'silent', runtimeConfigPath }),
    {
      installedPlugins: installed,
      storage: opened.storage,
      deferBackgroundResume: true,
      async startLocalRuntimes() {
        events.push('bg.start');
        bgStarted.resolve();
        await bgRelease.promise;
        events.push('bg.finish');
      },
    },
  );

  await bgStarted.promise;
  const stopping = service.stop();
  await delay(25);
  assert.equal(events.includes('storage.close'), false);
  bgRelease.resolve();
  await stopping;
  assert.deepEqual(events, ['bg.start', 'bg.finish', 'storage.close']);
});
