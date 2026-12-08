import { selectedHarnesses } from '@hh/harness-adapter';
import { spawn, type ChildProcess } from 'node:child_process';
import { createHash, generateKeyPairSync, randomBytes } from 'node:crypto';
import { createServer, type AddressInfo } from 'node:net';
import { delimiter, dirname, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { eventDispatchTools, dataScopeKey, type DataScope } from '@hh/contracts';
import {
  openPrivateAppendFile,
  prepareAgentWorkspace,
  readLocalConfigText,
  writeDirectorySnapshot,
  writePrivateTextFile,
} from '@hh/fs';
import { createLogger } from '@hh/observability';
import type { RuntimeServiceDependencies } from '../api.js';
import { z } from 'zod';

import { createHarnessInstallations } from '../install/harness-tools.js';

const log = createLogger('desktop-harnesses');
export const harnessKind = z.enum(['openclaw', 'opencode']);
const savedHarness = z.strictObject({
  kind: harnessKind,
  scope: z.strictObject({
    tenantId: z.string().min(1),
    accountId: z.string().min(1),
    agentId: z.string().min(1),
  }),
  port: z.number().int().min(1024).max(65535),
});
type Harness = z.infer<typeof savedHarness>;
type Control = Parameters<NonNullable<RuntimeServiceDependencies['startLocalRuntimes']>>[0];
const writeJson = (file: string, value: unknown) =>
  writePrivateTextFile(file, JSON.stringify(value, null, 2) + '\n');
const profileId = (kind: Harness['kind'], scope: DataScope) =>
  'desktop-' +
  kind +
  '-' +
  createHash('sha256').update(dataScopeKey(scope)).digest('hex').slice(0, 32);

async function freePort() {
  const socket = createServer();
  await new Promise<void>((resolve, reject) => {
    socket.once('error', reject);
    socket.listen(0, '127.0.0.1', resolve);
  });
  const { port } = socket.address() as AddressInfo;
  await new Promise<void>((resolve, reject) =>
    socket.close((error) => (error ? reject(error) : resolve())),
  );
  return port;
}

async function waitReady(
  harness: Harness,
  child: ChildProcess,
  token: string,
  signal: AbortSignal,
) {
  const openCode = harness.kind === 'opencode';
  const endpoint = 'http://127.0.0.1:' + harness.port;
  const headers = openCode
    ? { authorization: 'Basic ' + Buffer.from('opencode:' + token).toString('base64') }
    : {};
  // A cold gateway loads its native plugins before accepting sessions.
  const expires = Date.now() + (openCode ? 65_000 : 300_000);
  while (Date.now() < expires) {
    if (signal.aborted) throw new Error('harness_start_aborted');
    if (!child.pid || child.exitCode !== null || child.signalCode !== null)
      throw new Error('harness_start_failed');
    const result = await fetch(endpoint + (openCode ? '/global/health' : '/readyz'), {
      headers,
      signal: AbortSignal.any([AbortSignal.timeout(800), signal]),
    })
      .then(async (response) => (response.ok ? await response.json() : null))
      .catch(() => null);
    if (signal.aborted) throw new Error('harness_start_aborted');
    if (
      result &&
      typeof result === 'object' &&
      (openCode
        ? 'healthy' in result && result.healthy === true
        : 'ready' in result && result.ready === true)
    )
      return;
    try {
      await delay(200, undefined, { signal });
    } catch {
      throw new Error('harness_start_aborted');
    }
  }
  throw new Error('harness_start_timeout');
}

export function createManagedHarnesses(
  directory: string,
  resources: string,
  installations = createHarnessInstallations(directory, resources),
) {
  const file = join(directory, 'desktop-harnesses.json');
  const children = new Map<string, ChildProcess>();
  const starting = new Map<string, Promise<void>>();
  const harnessLocks = new Map<string, Promise<unknown>>();
  const registered = new Set<string>();
  const closeController = new AbortController();
  let closed = false;
  let entries: Harness[] = [];
  let entriesLoaded: Promise<void> | undefined;
  const pending = new Set<string>();
  const reservedPorts = new Set<number>();
  let saving = Promise.resolve();

  function loadEntries() {
    entriesLoaded ??= (async () => {
      const saved = await readLocalConfigText(file, { optional: true });
      if (!saved) return;
      entries = z.array(savedHarness).parse(JSON.parse(saved));
      for (const harness of entries) reservedPorts.add(harness.port);
    })().catch((error) => {
      entriesLoaded = undefined;
      throw error;
    });
    return entriesLoaded;
  }

  function effectiveSignal(signal?: AbortSignal) {
    return signal ? AbortSignal.any([closeController.signal, signal]) : closeController.signal;
  }

  function withHarnessLock<T>(id: string, fn: () => Promise<T>): Promise<T> {
    const previous = harnessLocks.get(id) ?? Promise.resolve();
    const current = previous.then(fn, fn);
    const tracked = current.finally(() => {
      if (harnessLocks.get(id) === tracked) harnessLocks.delete(id);
    });
    void tracked.catch(() => {});
    harnessLocks.set(id, tracked);
    return current;
  }

  function save(harness: Harness, control: Control, runtime: Awaited<ReturnType<typeof prepare>>) {
    // Serialize just the registry write. Downloads and process readiness run independently.
    const commit = saving.then(async () => {
      const next = [...entries, harness];
      await writeJson(file, next);
      try {
        register(control, runtime);
      } catch (error) {
        await writeJson(file, entries);
        throw error;
      }
      entries = next;
    });
    saving = commit.catch(() => {});
    return commit;
  }

  async function prepare(harness: Harness, control: Control) {
    const id = profileId(harness.kind, harness.scope);
    const root = join(directory, 'harnesses', id);
    const workspace = join(root, 'workspace');
    await prepareAgentWorkspace(root);
    await prepareAgentWorkspace(workspace);
    const connection = await control.connection(harness.scope);
    const { definition, registeredTools } = JSON.parse((await readLocalConfigText(connection))!);
    const tools: string[] = (registeredTools ?? definition.tools).map(
      (tool: { name: string }) => tool.name,
    );
    const tokenFile = join(root, 'token');
    let token = await readLocalConfigText(tokenFile, { optional: true });
    if (!token) {
      token = randomBytes(32).toString('base64url');
      await writePrivateTextFile(tokenFile, token);
    }
    const plugin = join(resources, 'harness-plugins', harness.kind);
    const endpoint = '127.0.0.1:' + harness.port;
    const common = { profileId: id, hostId: 'local', scope: harness.scope };
    const configFile = join(root, 'harness.json');
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      HOME: root,
      ...(process.platform === 'win32'
        ? {
            USERPROFILE: root,
            APPDATA: join(root, 'AppData/Roaming'),
            LOCALAPPDATA: join(root, 'AppData/Local'),
          }
        : {}),
      HH_RUNTIME_CONNECTION_FILE: connection,
    };
    let profile: Parameters<Control['register']>[0];
    let args: string[];
    if (harness.kind === 'opencode') {
      profile = {
        ...common,
        kind: 'opencode',
        driver: {
          kind: 'opencode',
          options: {
            baseUrl: 'http://' + endpoint,
            directory: workspace,
            headers: {
              authorization: 'Basic ' + Buffer.from('opencode:' + token).toString('base64'),
            },
          },
        },
      };
      await writeJson(configFile, { plugin: [pathToFileURL(join(plugin, 'entry.mjs')).href] });
      // OpenCode installs plugin dependencies here during the first tool catalogue read.
      // Keep npm's advisory request off that startup path, scoped to the managed plugin directory.
      const npmConfig = join(root, 'config', 'opencode', '.npmrc');
      if ((await readLocalConfigText(npmConfig, { optional: true })) === undefined)
        await writePrivateTextFile(npmConfig, 'audit=false\n');
      Object.assign(env, {
        XDG_CONFIG_HOME: join(root, 'config'),
        XDG_DATA_HOME: join(root, 'data'),
        XDG_STATE_HOME: join(root, 'state'),
        XDG_CACHE_HOME: join(root, 'cache'),
        OPENCODE_CONFIG: configFile,
        OPENCODE_SERVER_PASSWORD: token,
        OPENCODE_DISABLE_DEFAULT_PLUGINS: 'true',
        OPENCODE_DISABLE_MODELS_FETCH: 'true',
      });
      args = ['serve', '--hostname', '127.0.0.1', '--port', String(harness.port)];
    } else {
      const identityFile = join(root, 'device.json');
      const storedIdentity = await readLocalConfigText(identityFile, { optional: true });
      let deviceIdentity = storedIdentity ? JSON.parse(storedIdentity) : undefined;
      if (!deviceIdentity) {
        const { publicKey, privateKey } = generateKeyPairSync('ed25519');
        deviceIdentity = {
          deviceId: createHash('sha256')
            .update(publicKey.export({ type: 'spki', format: 'der' }).subarray(-32))
            .digest('hex'),
          publicKeyPem: publicKey.export({ type: 'spki', format: 'pem' }),
          privateKeyPem: privateKey.export({ type: 'pkcs8', format: 'pem' }),
        };
        await writeJson(identityFile, deviceIdentity);
      }
      profile = {
        ...common,
        kind: 'openclaw',
        driver: {
          kind: 'openclaw',
          options: {
            url: 'ws://' + endpoint,
            agentId: 'main',
            token,
            deviceIdentity,
          },
        },
      };
      const plugins = join(root, 'plugins');
      const localPlugin = join(plugins, 'openclaw');
      await writeDirectorySnapshot(plugins, [['openclaw', plugin]]);
      const manifestFile = join(localPlugin, 'openclaw.plugin.json');
      const manifest = JSON.parse((await readLocalConfigText(manifestFile))!);
      manifest.contracts.tools = [...tools, ...eventDispatchTools.map((tool) => tool.name)];
      await writeJson(manifestFile, manifest);
      await writeJson(configFile, {
        gateway: {
          mode: 'local',
          bind: 'loopback',
          port: harness.port,
          auth: { mode: 'token', token },
        },
        agents: { defaults: { workspace, skipBootstrap: true } },
        plugins: {
          allow: ['hh-tools'],
          load: { paths: [localPlugin] },
          slots: { memory: 'none' },
          entries: {
            'hh-tools': {
              enabled: true,
              hooks: { allowPromptInjection: true, allowConversationAccess: true },
            },
          },
        },
        cron: { enabled: false },
      });
      Object.assign(env, {
        OPENCLAW_STATE_DIR: join(root, 'state'),
        OPENCLAW_CONFIG_PATH: configFile,
        OPENCLAW_DISABLE_BONJOUR: '1',
        OPENCLAW_NO_RESPAWN: '1',
        OPENCLAW_SKIP_CHANNELS: '1',
        OPENCLAW_EXEC_SHELL_SNAPSHOT: '0',
      });
      args = ['gateway', '--allow-unconfigured'];
    }
    return { id, root, workspace, profile, env, args, token, tools };
  }

  function register(control: Control, runtime: Awaited<ReturnType<typeof prepare>>) {
    if (registered.has(runtime.id)) return;
    control.register(runtime.profile);
    registered.add(runtime.id);
  }

  function start(
    harness: Harness,
    runtime: Awaited<ReturnType<typeof prepare>>,
    tool: NonNullable<Awaited<ReturnType<typeof installations.discover>>>,
    signal?: AbortSignal,
  ): Promise<void> {
    const abortSignal = effectiveSignal(signal);
    if (closed || abortSignal.aborted) return Promise.reject(new Error('harness_start_aborted'));
    // Check in-flight startup before children.has() so callers wait for readiness, not just spawn.
    const inFlight = starting.get(runtime.id);
    if (inFlight) return inFlight;
    if (children.has(runtime.id)) return Promise.resolve();

    const run = (async () => {
      const { command, args } = tool;
      const output = await openPrivateAppendFile(join(runtime.root, 'harness.log'));
      let child: ChildProcess;
      try {
        if (closed || abortSignal.aborted) throw new Error('harness_start_aborted');
        child = spawn(command, [...args, ...runtime.args], {
          cwd: runtime.workspace,
          env: {
            ...runtime.env,
            PATH: [dirname(command), process.env.PATH].filter(Boolean).join(delimiter),
          },
          stdio: ['ignore', output.fd, output.fd],
        });
        child.on('error', () => {});
      } finally {
        await output.close();
      }
      children.set(runtime.id, child);
      child.once('close', () => {
        if (children.get(runtime.id) === child) children.delete(runtime.id);
      });
      const onAbort = () => {
        child.kill();
      };
      abortSignal.addEventListener('abort', onAbort, { once: true });
      try {
        if (closed || abortSignal.aborted) throw new Error('harness_start_aborted');
        await waitReady(harness, child, runtime.token, abortSignal);
        if (harness.kind === 'opencode' && runtime.tools.length) {
          const url = new URL('http://127.0.0.1:' + harness.port + '/experimental/tool/ids');
          url.searchParams.set('directory', runtime.workspace);
          const response = await fetch(url, {
            headers: {
              authorization: 'Basic ' + Buffer.from('opencode:' + runtime.token).toString('base64'),
            },
            // OpenCode installs its own plugin dependencies on first use of a workspace.
            signal: AbortSignal.any([AbortSignal.timeout(180_000), abortSignal]),
          });
          const ids = await response.json();
          if (
            !response.ok ||
            !Array.isArray(ids) ||
            !runtime.tools.every((tool) => ids.includes(tool))
          )
            throw new Error('harness_plugin_unavailable');
        }
      } catch (error) {
        if (children.get(runtime.id) === child) children.delete(runtime.id);
        child.kill();
        throw error;
      } finally {
        abortSignal.removeEventListener('abort', onAbort);
      }
    })();

    starting.set(runtime.id, run);
    return run.finally(() => {
      if (starting.get(runtime.id) === run) starting.delete(runtime.id);
    });
  }

  return {
    beginClose() {
      closed = true;
      closeController.abort();
    },
    close() {
      closed = true;
      closeController.abort();
      for (const child of children.values()) child.kill();
    },
    async restore(control: Control, signal?: AbortSignal) {
      const abortSignal = effectiveSignal(signal);
      await loadEntries();
      if (closed || abortSignal.aborted) return;
      await Promise.all(
        entries
          .filter(({ kind }) => selectedHarnesses().includes(kind))
          .map((harness) => {
            const id = profileId(harness.kind, harness.scope);
            return withHarnessLock(id, async () => {
              try {
                if (closed || abortSignal.aborted) return;
                if (children.has(id) && !starting.has(id) && registered.has(id)) return;
                const runtime = await prepare(harness, control);
                if (closed || abortSignal.aborted) return;
                register(control, runtime);
                const tool = await installations.discover(harness.kind, false, abortSignal);
                if (closed || abortSignal.aborted) return;
                if (!tool) throw new Error('harness_cli_missing');
                await start(harness, runtime, tool, abortSignal);
              } catch {
                if (!closed && !abortSignal.aborted) {
                  log.warn('harness.restore_unavailable', { kind: harness.kind });
                }
              }
            });
          }),
      );
    },
    async connect(control: Control, scope: DataScope, kind: Harness['kind']) {
      if (!selectedHarnesses().includes(kind)) throw new Error('harness_unavailable');

      const id = profileId(kind, scope);
      if (pending.has(id)) throw new Error('harness_connecting');
      pending.add(id);
      let newPort: number | undefined;
      try {
        await loadEntries();
        return await withHarnessLock(id, async () => {
          if (children.has(id) && !starting.has(id) && registered.has(id)) return id;
          const tool = await installations.discover(kind, false, closeController.signal);
          if (!tool) throw new Error('harness_cli_missing');
          const existing = entries.find(
            (harness) =>
              harness.kind === kind && dataScopeKey(harness.scope) === dataScopeKey(scope),
          );
          if (!existing) {
            do {
              newPort = await freePort();
            } while (reservedPorts.has(newPort));
            reservedPorts.add(newPort);
          }
          const harness = existing ?? { kind, scope, port: newPort! };
          const runtime = await prepare(harness, control);
          await start(harness, runtime, tool);
          if (!existing) {
            try {
              await save(harness, control, runtime);
              newPort = undefined; // Persisted ports remain reserved for this worker.
            } catch (error) {
              children.get(runtime.id)?.kill();
              throw error;
            }
          } else register(control, runtime);
          return runtime.id;
        });
      } finally {
        if (newPort !== undefined) reservedPorts.delete(newPort);
        pending.delete(id);
      }
    },
  };
}
