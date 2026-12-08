import { once } from 'node:events';
import { readLocalConfigText, writePrivateTextFile } from '@hh/fs';
import { dirname, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { configureLogging, createLogger } from '@hh/observability';
import { provisionBundledCodex } from './install/codex.js';
import { createHarnessInstallations } from './install/harness-tools.js';
import { startRuntimeService } from './bootstrap/application.js';
import { readConfigurationFile, resolveConfiguration } from './bootstrap/config.js';
import { loadEnvironment } from './bootstrap/environment.js';
import type { RuntimeServiceDependencies, RuntimeServiceHandle } from './api.js';
import { createManagedHarnesses } from './launch/managed-harnesses.js';
import { runtimeMemoryConfiguration } from './launch/memory-configuration.js';
import { startRuntimeMonitoring } from './launch/monitoring-client.js';
import {
  configurationRestartExitCode,
  embeddingRestartExitCode,
  databaseBusyExitCode,
  isStorageStartupOperationId,
  storageDesktopRestartExitCode,
  storageRestartExitCode,
  type RuntimeLaunchInput,
  type RuntimeReady,
  type RuntimeStartupMigrationProgress,
} from './launch/control.js';

const log = createLogger('runtime-service');

function sendHostMessage(message: Record<string, unknown>): Promise<void> {
  return new Promise((resolve, reject) => {
    if (!process.send || !process.connected) {
      reject(new Error('runtime_supervisor_ipc_required'));
      return;
    }
    process.send(message, (error) => (error ? reject(error) : resolve()));
  });
}

function createStartupMigrationReporter() {
  let started: Promise<void> | undefined;
  let deadline = Infinity;
  let deadlineAt = Infinity;
  const applyAcknowledgement = (message: unknown): boolean => {
    if (
      !message ||
      typeof message !== 'object' ||
      !('type' in message) ||
      message.type !== 'hh.startupMigrationAcknowledged'
    ) {
      return false;
    }
    const ack = message as { deadlineAt?: unknown; remainingMs?: unknown };
    if (
      typeof ack.deadlineAt !== 'number' ||
      !Number.isSafeInteger(ack.deadlineAt) ||
      typeof ack.remainingMs !== 'number' ||
      !Number.isFinite(ack.remainingMs) ||
      ack.remainingMs <= 0
    ) {
      throw new Error('storage_creation_interrupted');
    }
    deadlineAt = ack.deadlineAt;
    deadline = performance.now() + Math.min(ack.remainingMs, ack.deadlineAt - Date.now());
    return true;
  };
  const onProgressAck = (message: unknown) => {
    try {
      applyAcknowledgement(message);
    } catch {
      deadlineAt = 0;
      deadline = 0;
    }
  };
  return {
    async reportStartupMigration(progress: RuntimeStartupMigrationProgress) {
      // Do not block waiting for supervisor IPC acknowledgement when no IPC channel exists.
      if (typeof process.send !== 'function' || !process.connected) {
        return;
      }
      if (started) {
        await started;
        await sendHostMessage({ type: 'hh.startupMigrationProgress', progress });
        return;
      }
      const controller = new AbortController();
      const onDisconnect = () => controller.abort();
      const acknowledged = (async () => {
        for (;;) {
          const [message] = await once(process, 'message', { signal: controller.signal });
          if (applyAcknowledgement(message)) {
            return;
          }
        }
      })();
      process.once('disconnect', onDisconnect);
      started = Promise.all([
        acknowledged,
        sendHostMessage({ type: 'hh.startupMigrationStarted', progress }),
      ])
        .then(() => {
          process.on('message', onProgressAck);
        })
        .finally(() => {
          process.off('disconnect', onDisconnect);
          controller.abort();
        });
      await started;
    },
    assertStartupMigrationCurrent() {
      if (Date.now() >= deadlineAt || performance.now() >= deadline)
        throw new Error('storage_creation_interrupted');
    },
    dispose() {
      process.off('message', onProgressAck);
    },
  };
}
async function main(
  dependencies: RuntimeServiceDependencies,
  accountEmbedding?: Parameters<typeof runtimeMemoryConfiguration>[2],
) {
  const supervised = process.argv[2] === '--supervised';
  if (supervised) {
    configureLogging({ sink: (line) => void process.stderr.write(line + '\n') });
    process.on('uncaughtExceptionMonitor', (error) =>
      log.error('runtime.uncaught_exception', { error }),
    );
  }
  let launch: RuntimeLaunchInput | undefined;
  let stopping = false;
  let service: RuntimeServiceHandle | undefined;
  let embedding: Awaited<ReturnType<typeof runtimeMemoryConfiguration>> | undefined;
  let harnesses: ReturnType<typeof createManagedHarnesses> | undefined;
  let monitoring: ReturnType<typeof startRuntimeMonitoring> | undefined;
  let closing: Promise<void> | undefined;
  let restartPending = false;
  const shutdown = (code = 0) => {
    stopping = true;
    if (!service) return;
    return (closing ??= (async () => {
      if (supervised && process.connected) {
        try {
          process.send?.({ type: 'hh.shuttingDown', exitCode: code });
        } catch {
          // Best-effort notification before draining; the supervisor also monitors process exit.
        }
      }
      monitoring?.close();
      // Abort in-flight harness restores/connects (and kill only still-starting children) while
      // leaving already-running daemons alive until service.stop() drains active turns.
      harnesses?.beginClose();
      try {
        await service!.stop();
      } finally {
        harnesses?.close();
        await embedding?.close();
      }
      log.info('runtime_service.stopped');
      process.exitCode = code;
      if (
        !supervised &&
        process.platform !== 'win32' &&
        (code === embeddingRestartExitCode || code === configurationRestartExitCode)
      ) {
        const env = Object.fromEntries(
          Object.entries(process.env).filter(
            (pair): pair is [string, string] => pair[1] !== undefined,
          ),
        );
        process.execve?.(
          process.execPath,
          [process.execPath, ...process.execArgv, ...process.argv.slice(1)],
          env,
        );
      }
      if (supervised) {
        await Promise.all(
          [process.stdout, process.stderr].map(
            (stream) => new Promise<void>((done) => stream.write('', () => done())),
          ),
        );
        // Avoid native addon finalizers aborting after the supervisor has drained the service.
        if (process.platform === 'darwin')
          process.execve?.(
            '/bin/sh',
            ['sh', '-c', 'exit "$1"', 'hh-runtime-exit', String(code)],
            {},
          );
        process.exit(code);
      }
    })());
  };
  const stop = () => {
    void shutdown()?.catch(() => {
      process.exitCode = 1;
    });
  };
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
  const disconnected = new AbortController();
  if (supervised) {
    if (!process.connected) throw new Error('runtime_supervisor_ipc_required');
    const input = once(process, 'message', { signal: disconnected.signal });
    process.once('disconnect', () => {
      disconnected.abort();
      stop();
    });
    process.stdin.once('end', () => {
      disconnected.abort();
      stop();
    });
    process.stdin.resume();
    const [message] = await input;
    if (message?.type !== 'hh.launch') throw new Error('runtime_launch_input_required');
    launch = message.input as RuntimeLaunchInput;
  } else {
    if (process.platform === 'win32' && process.send) {
      if (!process.connected) stop();
      else {
        process.once('disconnect', stop);
        process.channel?.unref();
      }
    }
    await loadEnvironment();
  }
  const env = launch?.env ?? process.env;
  const { file, directory } = launch ?? (await readConfigurationFile(env));
  const resources = launch?.resources ?? resolve(dirname(process.argv[1]!), '../..');
  const startupPhase = (phase: string) => {
    if (launch?.diagnostics?.logPath ?? dependencies.diagnostics?.logPath) {
      log.info('desktop.startup_phase', {
        phase,
        workerElapsedMs: Math.round(process.uptime() * 1000),
      });
    }
  };
  startupPhase('worker_boot');
  async function restartWhenIdle(code: number, storageStartupOperationId?: string) {
    if (!service || restartPending) return;
    restartPending = true;
    try {
      if (storageStartupOperationId) {
        await sendHostMessage({ type: 'hh.storageRestartReady', storageStartupOperationId });
        if (!stopping) {
          service.beginStorageRestart?.();
          await shutdown(code);
        }
        return;
      }
      while (!stopping) {
        if (await (service.tryPauseForRestart?.() ?? true)) {
          if (!stopping) await shutdown(code);
          return;
        }
        await delay(1000);
      }
    } finally {
      restartPending = false;
    }
  }
  try {
    // The same installation configuration selects providers regardless of who launched the CLI.
    const memoryEnvironment = launch?.memoryEnvironment ?? env;
    if (file.startup?.manageEmbedding)
      embedding = await runtimeMemoryConfiguration(
        file.memory,
        directory,
        accountEmbedding,
        memoryEnvironment,
      );
    const config = resolveConfiguration(
      embedding ? { ...file, memory: embedding.memory } : file,
      directory,
      env,
      { memoryEnvironment },
    );
    startupPhase('embedding_config');
    const storageControlToken =
      !config.gateway.publicUrl && config.gateway.host === '127.0.0.1'
        ? launch?.storageControlToken
        : undefined;
    // The installed host hands its per-device credential to this privately launched worker.
    // Standalone deployments require explicit grants on provisioned account tokens.
    const device = config.accounts.length === 1 ? config.accounts[0] : undefined;
    if (
      launch &&
      !config.gateway.publicUrl &&
      config.gateway.host === '127.0.0.1' &&
      device?.accountId === 'local-user' &&
      device.manageHarnesses === undefined &&
      /^desktop-[0-9a-f-]{36}$/.test(device.tenantId)
    ) {
      config.accounts = [{ ...device, manageHarnesses: true }];
    }
    if (
      !launch &&
      !config.debugExecution &&
      !config.runtimeConfigPath &&
      !dependencies.execution &&
      !dependencies.createExecution
    ) {
      const path = resolve(config.storage.dataRoot, 'native-profiles.json');
      if ((await readLocalConfigText(path, { optional: true })) === undefined)
        await writePrivateTextFile(path, JSON.stringify({ profiles: [] }) + '\n');
      config.runtimeConfigPath = path;
    }
    await provisionBundledCodex(directory, resources).catch(() =>
      log.warn('runtime.codex_bundle_unavailable'),
    );
    const installations = createHarnessInstallations(directory, resources, launch?.codexLogin);
    harnesses = createManagedHarnesses(
      directory,
      launch?.resources ?? env['HH_DEV_HARNESS_RESOURCES'] ?? resources,
      installations,
    );
    startupPhase('codex_provision');
    monitoring = supervised ? startRuntimeMonitoring() : undefined;
    const migrationReporter =
      supervised && typeof process.send === 'function' && !dependencies.reportStartupMigration
        ? createStartupMigrationReporter()
        : undefined;
    try {
      service = await startRuntimeService(config, {
        ...(file.startup?.backgroundSubagentRecovery && { backgroundSubagentRecovery: true }),
        ...(file.startup?.ignoreUnknownIngestionChannels && {
          ignoreUnknownIngestionChannels: true,
        }),
        deferBackgroundResume: supervised,
        harnessInstallations: installations,
        connectManagedHarness: harnesses.connect,
        ...dependencies,
        ...(storageControlToken ? { storageControlToken } : {}),
        ...(launch?.storageStartupOperationId
          ? { storageStartupOperationId: launch.storageStartupOperationId }
          : {}),
        ...(migrationReporter
          ? {
              reportStartupMigration: migrationReporter.reportStartupMigration,
              assertStartupMigrationCurrent: migrationReporter.assertStartupMigrationCurrent,
            }
          : {}),
        ...(monitoring ? { monitoring } : {}),
        ...(launch?.diagnostics
          ? { diagnostics: { ...dependencies.diagnostics, ...launch.diagnostics } }
          : {}),
        ...(embedding
          ? {
              embeddingTransport: embedding.transport,
              embeddingSettings: embedding.settings,
              registerEmbeddingActivation: embedding.setActivationHandler,
            }
          : {}),
        ...(config.runtimeConfigPath && !dependencies.startLocalRuntimes
          ? { startLocalRuntimes: harnesses.restore }
          : {}),
      });
    } finally {
      migrationReporter?.dispose();
    }
    if (stopping) {
      await shutdown();
      return;
    }
    if (supervised) {
      const ready: RuntimeReady = {
        url: service.url,
        dataRoot: config.storage.dataRoot,
        canRestart: Boolean(service.tryPauseForRestart),
        ...(storageControlToken ? { storageControlAvailable: true } : {}),
      };
      process.on('message', (message: unknown) => {
        if (stopping || !message || typeof message !== 'object' || !('type' in message)) return;
        if (message.type === 'hh.finishOnboarding') {
          void embedding
            ?.startInitialDownload()
            .catch(() => log.warn('runtime.embedding_download_failed'));
          return;
        }
        if (message.type === 'hh.applyStoragePrimary' && storageControlToken) {
          const operationId =
            'storageStartupOperationId' in message &&
            isStorageStartupOperationId(message.storageStartupOperationId)
              ? message.storageStartupOperationId
              : undefined;
          const relaunchDesktop =
            operationId === undefined &&
            'relaunchDesktop' in message &&
            message.relaunchDesktop === true;
          void restartWhenIdle(
            relaunchDesktop ? storageDesktopRestartExitCode : storageRestartExitCode,
            operationId,
          ).catch(() => log.warn('runtime.storage_restart_failed'));
          return;
        }
        if (message.type === 'hh.restart' || message.type === 'hh.applyEmbedding') {
          void restartWhenIdle(
            message.type === 'hh.applyEmbedding'
              ? embeddingRestartExitCode
              : configurationRestartExitCode,
          ).catch(() => log.warn('runtime.restart_failed'));
          return;
        }
      });
      process.send?.({ type: 'hh.ready', ready });
    }
    log.info('runtime_service.started', { url: service.url });
    if (config.runtimeConfigPath)
      void embedding
        ?.startInitialDownload()
        .catch(() => log.warn('runtime.embedding_download_failed'));
  } catch (error) {
    monitoring?.close();
    harnesses?.close();
    await embedding?.close();
    await service?.stop();
    throw error;
  }
}

export function runRuntimeService(
  dependencies: RuntimeServiceDependencies = {},
  accountEmbedding?: Parameters<typeof runtimeMemoryConfiguration>[2],
) {
  void main(dependencies, accountEmbedding).catch((error: unknown) => {
    const busy = error instanceof Error && error.message === 'storage_in_use';
    // Parsing errors, provider errors and arbitrary file paths can contain secrets.
    const reason =
      error instanceof Error &&
      /^(?:[a-z][a-z0-9_]{1,90}|Invalid hh\.json at [a-zA-Z0-9_.]+: [a-zA-Z0-9 (),–-]+)$/.test(
        error.message,
      )
        ? error.message
        : 'runtime_start_failed';
    log.error('runtime_service.start_failed', { reason });
    process.exitCode = busy ? databaseBusyExitCode : 1;
    if (process.connected) process.disconnect?.();
    if (process.argv[2] === '--supervised') process.stdin.destroy();
  });
}
