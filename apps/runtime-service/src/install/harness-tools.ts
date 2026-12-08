import { z } from 'zod';
import { readLocalCodexLogin } from '@hh/credentials';
import type { CodexInstallationStatus } from '@hh/contracts';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { devNull, homedir } from 'node:os';
import { delimiter, dirname, isAbsolute, join, basename } from 'node:path';
import {
  hashLocalFile,
  prepareFilePath,
  readLocalConfigText,
  updatePrivateTextFile,
  withPrivateTempDirectory,
  installPrivateDirectory,
  isLocalExecutableFile,
  isLocalRegularFile,
  isPrivateTempDirectoryError,
  listDirectories,
} from '@hh/fs';
import { createHarness, selectedHarnesses } from '@hh/harness-adapter';
import {
  managedCodexEntries,
  releaseForStatus,
  codexLoginStatus,
  needsUpdate,
  validateCodexUpdate,
  distributionCodex,
  distributionPolicy,
  findWindowsCodex,
  usableCodexVersion,
  versionForStatus,
  selectCodexRelease,
  supported,
  systemTool,
} from './codex.js';
import { installEnvironment } from './environment.js';
import type { RuntimeLaunchInput } from '../launch/control.js';

const exec = promisify(execFile);
const windows = process.platform === 'win32';
const platform = (windows ? 'windows' : process.platform) + '-' + process.arch;
export const harnessKinds = ['pi', 'codex', 'opencode', 'openclaw'] as const;
export type InstallKind = (typeof harnessKinds)[number];
type Entry = { command: string; args: string[] };
const direct = (command: string): Entry => ({ command, args: [] });
const versions = { pi: '1.5.2', opencode: '1.19.5', openclaw: '2026.10.9' };
const piHashes: Record<string, string> = {
  'darwin-arm64': '56b5e194d485ced555667b8ba3276157a8272e9ecde9e001e428af80985bdd9b',
  'darwin-x64': 'f997a088613514ac97d913aeea7642094d84fe6d46854ff7e64e2c12e536dc50',
  'linux-arm64': '42805cd5615952fcbbfc9c56b04f8feb84395134952e169a6cdc8d7676975666',
  'linux-x64': '811c6f2c9e7aaee252b5404252e556fb713aa209c1f7f924226aa77d4ef70cb5',
  'windows-arm64': 'e83404bc5a6003ac950683edd9b6cf499dac91ec890d8439a8c32528de534a77',
  'windows-x64': 'e6adb8cb8c84eca14391ad24b363de9d2be98a89ca3ba3fdee1fa4de32b7f2e8',
};

function managedEntry(kind: Exclude<InstallKind, 'codex'>, root: string): Entry {
  if (kind === 'pi') return direct(join(root, 'pi', windows ? 'pi.exe' : 'pi'));
  if (kind === 'opencode')
    return direct(join(root, 'node_modules', 'opencode-ai', 'bin', 'opencode.exe'));
  const modules = join(root, 'node_modules');
  return {
    command: join(root, 'runtime', 'node_modules', 'node', 'bin', windows ? 'node.exe' : 'node'),
    args: [join(modules, 'openclaw', 'openclaw.mjs')],
  };
}

async function fetchArchive(
  url: string,
  archive: string,
  hash: string,
  algorithm: 'sha256' | 'sha512',
) {
  await exec(
    systemTool('curl'),
    [
      '--disable',
      '--fail',
      '--silent',
      '--show-error',
      '--location',
      '--proto',
      '=https',
      '--proto-redir',
      '=https',
      '--connect-timeout',
      '15',
      '--retry',
      '2',
      '--max-time',
      '600',
      '--output',
      archive,
      url,
    ],
    { env: installEnvironment(dirname(archive)), timeout: 900000, windowsHide: true },
  );
  if ((await hashLocalFile(archive, algorithm, algorithm === 'sha256' ? 'hex' : 'base64')) !== hash)
    throw new Error('harness_install_integrity');
}

async function installPackage(kind: Exclude<InstallKind, 'codex'>, stage: string, scratch: string) {
  if (kind === 'pi') {
    const hash = piHashes[platform];
    if (!hash) throw new Error('harness_install_unsupported');
    const archive = join(scratch, windows ? 'pi.zip' : 'pi.tar.gz');
    await fetchArchive(
      'https://github.com/earendil-works/pi/releases/download/v' +
        versions.pi +
        '/pi-' +
        platform +
        (windows ? '.zip' : '.tar.gz'),
      archive,
      hash,
      'sha256',
    );
    // The Windows ZIP has pi.exe at its root; the Unix archives include the pi directory.
    const executable = managedEntry('pi', stage).command;
    if (windows) await prepareFilePath(executable);
    const destination = windows ? dirname(executable) : stage;
    await exec(systemTool('tar'), ['-xf', archive, '-C', destination], {
      env: installEnvironment(scratch),
      windowsHide: true,
    });
    return;
  }
  // A packaged Runtime can supply Node without npm. Bootstrap the official installer in scratch.
  const archive = join(scratch, 'npm.tgz');
  await fetchArchive(
    'https://registry.npmjs.org/npm/-/npm-11.9.0.tgz',
    archive,
    'BBZoU926FCypj4b7V7ElinxsWcy4Kss88UG3ejFYmKyq7Uc5XnT34Me2nEhgCOaL5qY4HvGu5aI92C4OYd7NaA==',
    'sha512',
  );
  await exec(systemTool('tar'), ['-xf', archive, '-C', scratch], {
    env: installEnvironment(scratch),
    windowsHide: true,
  });
  const npm = join(scratch, 'package/bin/npm-cli.js');
  async function installWith(node: string, prefix: string, packages: string[]) {
    await exec(node, [npm, 'install', '--no-audit', '--no-fund', '--prefix', prefix, ...packages], {
      cwd: scratch,
      env: {
        ...installEnvironment(scratch),
        PATH: dirname(node) + delimiter + (process.env.PATH ?? ''),
        npm_config_userconfig: devNull,
        npm_config_globalconfig: join(scratch, 'npm-global-config'),
        npm_config_cache: join(scratch, 'npm-cache'),
      },
      timeout: 900000,
      windowsHide: true,
      maxBuffer: 4000000,
    });
  }
  if (kind === 'opencode')
    await installWith(process.execPath, stage, ['opencode-ai@' + versions.opencode]);
  else {
    // npm can replace binaries in its target tree during lifecycle scripts. Keep Node outside it.
    // The generic node package shells out to a global npm. Install its native payload directly.
    const nodePackage =
      platform === 'darwin-arm64'
        ? 'node-bin-darwin-arm64'
        : 'node-' + (windows ? 'win' : process.platform) + '-' + process.arch;
    await installWith(process.execPath, join(stage, 'runtime'), [
      'node@npm:' + nodePackage + '@24.22.1',
    ]);
    await installWith(managedEntry('openclaw', stage).command, stage, [
      'openclaw@' + versions.openclaw,
    ]);
  }
}

// Environment discovery never starts an RPC session or checks runtime capabilities.
export async function probeHarnessVersion(entry: Entry) {
  try {
    return await withPrivateTempDirectory(async (home) => {
      const { stdout } = await exec(entry.command, [...entry.args, '--version'], {
        timeout: 5000,
        windowsHide: true,
        maxBuffer: 65536,
        cwd: home,
        env: installEnvironment(home),
      });
      return /\b\d+\.\d+\.\d+(?:[-+][\w.-]+)?\b/.exec(stdout)?.[0];
    });
  } catch (error) {
    if (isPrivateTempDirectoryError(error)) throw error;
    return undefined;
  }
}

export async function probeHarness(kind: InstallKind, entry: Entry, signal?: AbortSignal) {
  try {
    if (signal?.aborted) return;
    if (kind === 'pi') {
      return await withPrivateTempDirectory(async (cwd) => {
        const harness = createHarness('pi', {
          cwd,
          command: entry.command,
          commandArgs: entry.args,
          env: installEnvironment(cwd),
        });
        try {
          const info = await harness.describe();
          return info.availability === 'ready' ? info.version : undefined;
        } finally {
          await harness.dispose();
        }
      });
    }
    if (kind === 'codex') return await usableCodexVersion(entry.command);
    return await withPrivateTempDirectory(async (home) => {
      if (signal?.aborted) return;
      const options = {
        env: installEnvironment(home),
        cwd: home,
        timeout: 15000,
        windowsHide: true,
        ...(signal ? { signal } : {}),
      };
      const result = await exec(entry.command, [...entry.args, '--version'], {
        ...options,
        maxBuffer: 65536,
      });
      if (signal?.aborted) return;
      const version = /\b\d+\.\d+\.\d+(?:[-+][\w.-]+)?\b/.exec(result.stdout)?.[0];
      if (!version) return;
      {
        const command = kind === 'opencode' ? 'serve' : 'gateway';
        const help = await exec(entry.command, [...entry.args, command, '--help'], {
          ...options,
          maxBuffer: 512000,
        });
        if (!(help.stdout + help.stderr).includes(command)) return;
      }
      return version;
    });
  } catch (error) {
    if (isPrivateTempDirectoryError(error)) throw error;
    return;
  }
}

export function createHarnessInstallations(
  directory: string,
  resources: string,
  login: RuntimeLaunchInput['codexLogin'] = {},
) {
  const selectionFile = join(directory, 'harnesses', 'codex-entry.json');
  async function selection() {
    let stored = await readLocalConfigText(selectionFile, { optional: true });
    if (stored === undefined) {
      await updatePrivateTextFile(selectionFile, async (current) => {
        if (current !== undefined) return current;
        const legacy = await readLocalConfigText(join(directory, 'desktop-settings.json'), {
          optional: true,
        });
        const old = z
          .object({ chosenCodexPath: z.string().optional(), codexPath: z.string().optional() })
          .parse(JSON.parse(legacy ?? '{}'));
        return JSON.stringify({ selected: old.chosenCodexPath, fallback: old.codexPath });
      });
      stored = await readLocalConfigText(selectionFile);
    }
    return parseSelection(stored);
  }
  function parseSelection(stored: string | undefined) {
    const value: unknown = JSON.parse(stored ?? '{}');
    return typeof value === 'string'
      ? { selected: value, fallback: undefined, lastVerified: undefined }
      : z
          .object({
            selected: z.string().optional(),
            fallback: z.string().optional(),
            lastVerified: z.string().optional(),
          })
          .parse(value);
  }
  async function saveSelection(path: string) {
    await selection();
    let changed = false;
    await updatePrivateTextFile(selectionFile, (current) => {
      const previous = parseSelection(current);
      changed = previous.selected !== path;
      return JSON.stringify({ ...previous, selected: path });
    });
    return changed;
  }
  const tools = join(directory, 'harnesses', 'tools');
  const root = (kind: Exclude<InstallKind, 'codex'>) =>
    join(tools, kind + '-' + versions[kind] + '-managed');
  async function* candidates(kind: InstallKind, signal?: AbortSignal): AsyncGenerator<Entry> {
    if (kind === 'codex') {
      const saved = await selection();
      if (saved.selected && isAbsolute(saved.selected)) yield direct(saved.selected);
      for (const entry of await managedCodexEntries(directory, resources))
        yield direct(entry.command);
      if (saved.lastVerified && isAbsolute(saved.lastVerified)) yield direct(saved.lastVerified);
      if (saved.fallback && isAbsolute(saved.fallback)) yield direct(saved.fallback);
    } else {
      yield managedEntry(kind, root(kind));
      const otherVersions = (await listDirectories(tools))
        .filter((name) => {
          const match = /^(pi|opencode|openclaw)-(\d+\.\d+\.\d+)-managed$/.exec(name);
          return match?.[1] === kind && match[2] !== versions[kind];
        })
        .sort((a, b) => b.localeCompare(a, 'en', { numeric: true }));
      for (const name of otherVersions) yield managedEntry(kind, join(tools, name));
      // Entries installed by releases preceding the Runtime-managed layout.
      if (kind === 'opencode') yield direct(join(tools, 'opencode-1.19.5/bin/opencode'));
      if (kind === 'openclaw' && platform === 'darwin-arm64')
        yield {
          command: join(tools, 'openclaw-2026.10.9/node-v24.22.1-darwin-arm64/bin/node'),
          args: [join(tools, 'openclaw-2026.10.9/node_modules/openclaw/openclaw.mjs')],
        };
    }
    const home = homedir();
    const dirs = [
      ...(process.env.PATH ?? '').split(delimiter),
      join(home, '.local/bin'),
      join(home, 'Library/pnpm'),
      join(home, '.bun/bin'),
      '/opt/homebrew/bin',
      '/usr/local/bin',
    ];
    for (const dir of new Set(dirs.filter(isAbsolute))) {
      yield direct(join(dir, windows ? kind + '.exe' : kind));
      if (windows && kind === 'openclaw')
        yield {
          command: process.execPath,
          args: [join(dir, 'node_modules/openclaw/openclaw.mjs')],
        };
      if (windows && kind === 'pi')
        yield {
          command: process.execPath,
          args: [join(dir, 'node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js')],
        };
    }
    if (kind === 'codex' && windows) {
      const command = await findWindowsCodex('');
      if (command) yield direct(command);
    }
    if (process.platform === 'darwin') {
      if (signal?.aborted) return;
      const shell = await exec('/bin/zsh', ['-lic', 'command -v ' + kind], {
        env: installEnvironment(home),
        timeout: 5000,
        maxBuffer: 16384,
        ...(signal ? { signal } : {}),
      }).catch(() => undefined);
      const path = shell?.stdout.trim().split('\n').at(-1);
      if (path && isAbsolute(path) && basename(path) === kind) yield direct(path);
      if (kind === 'codex')
        for (const apps of ['/Applications', join(home, 'Applications')])
          for (const app of ['Codex.app', 'ChatGPT.app'])
            yield direct(
              join(apps, app, 'Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex'),
            );
    }
  }
  // Discovery and the Codex detail request can overlap. Share each live CLI probe.
  const probes = new Map<string, Promise<string | null | undefined>>();
  function probe(kind: InstallKind, entry: Entry, signal?: AbortSignal) {
    if (signal) return probeHarness(kind, entry, signal);
    const key = JSON.stringify([kind, entry.command, entry.args]);
    const existing = probes.get(key);
    if (existing) return existing;
    const result = probeHarness(kind, entry).finally(() => probes.delete(key));
    probes.set(key, result);
    return result;
  }
  type Found = Entry & { version: string };
  let findingCodex: Promise<Found | undefined> | undefined;
  let inspectingCodex: Promise<Found | undefined> | undefined;
  function discover(kind: InstallKind, versionOnly = false, signal?: AbortSignal) {
    if (kind !== 'codex') return find(kind, versionOnly, signal);
    if (signal) return find(kind, versionOnly, signal);
    if (versionOnly)
      return (inspectingCodex ??= find(kind, true).finally(() => {
        inspectingCodex = undefined;
      }));
    return (findingCodex ??= find(kind).finally(() => {
      findingCodex = undefined;
    }));
  }
  async function find(kind: InstallKind, versionOnly = false, signal?: AbortSignal) {
    if (!selectedHarnesses().includes(kind) || signal?.aborted) return;
    const seen = new Set<string>();
    for await (const entry of candidates(kind, signal)) {
      if (signal?.aborted) return;
      const key = JSON.stringify(entry);
      if (seen.has(key)) continue;
      seen.add(key);
      if (
        !(await isLocalExecutableFile(entry.command)) ||
        (entry.args[0] && !(await isLocalRegularFile(entry.args[0])))
      )
        continue;
      if (signal?.aborted) return;
      const version = versionOnly
        ? kind === 'codex'
          ? await versionForStatus(entry.command)
          : await probeHarnessVersion(entry)
        : await probe(kind, entry, signal);
      if (signal?.aborted) return;
      if (version) {
        if (kind === 'codex' && (await selection()).lastVerified !== entry.command) {
          await updatePrivateTextFile(selectionFile, (current) =>
            JSON.stringify({ ...parseSelection(current), lastVerified: entry.command }),
          );
        }
        return { ...entry, version };
      }
    }
  }
  const pending = new Map<
    InstallKind,
    Promise<NonNullable<Awaited<ReturnType<typeof discover>>>>
  >();
  async function install(kind: InstallKind) {
    if (!selectedHarnesses().includes(kind)) throw new Error('harness_unavailable');
    const current = await discover(kind);
    if (current) return current;
    if (kind === 'codex') {
      const command = await distributionCodex(directory, resources);
      if (!command) {
        if (!supported) throw new Error('harness_install_unsupported');
        await selectCodexRelease(directory, null);
      }
    } else {
      await installPrivateDirectory(root(kind), async (stage, scratch) => {
        await installPackage(kind, stage, scratch);
        if (!(await probeHarness(kind, managedEntry(kind, stage))))
          throw new Error('harness_install_probe_failed');
      });
    }
    const result = await discover(kind);
    if (!result) throw new Error('harness_install_probe_failed');
    return result;
  }
  async function codexCandidates() {
    const seen = new Set<string>();
    const entries: Entry[] = [];
    for await (const entry of candidates('codex')) {
      if (
        !seen.has(entry.command) &&
        !entry.args.length &&
        (await isLocalExecutableFile(entry.command))
      ) {
        seen.add(entry.command);
        entries.push(entry);
      }
    }
    const verified = await Promise.all(
      entries.map(async (entry) => {
        const version = await probe('codex', entry);
        return version ? { command: entry.command, version } : undefined;
      }),
    );
    return verified.filter((item) => item !== undefined);
  }
  return {
    async codexStatus(selectedOnly = false): Promise<CodexInstallationStatus> {
      const [all, release, policy] = await Promise.all([
        selectedOnly
          ? discover('codex', true).then((entry) => (entry ? [entry] : []))
          : codexCandidates(),
        selectedOnly ? undefined : releaseForStatus(directory),
        distributionPolicy(resources),
      ]);
      const selected = selectedHarnesses().includes('codex') ? all[0] : undefined;
      const local = login.isolatedCodexHome ? await readLocalCodexLogin() : undefined;
      const loginStatus =
        login.reuseLocalCodexLogin && login.isolatedCodexHome
          ? local &&
            (!login.localCodexAccountKey || login.localCodexAccountKey === local.accountKey)
            ? 'localChatgpt'
            : 'signedOut'
          : selected
            ? await codexLoginStatus(
                selected.command,
                login.isolatedCodexHome ? join(directory, 'codex-home') : undefined,
              )
            : 'unknown';
      return {
        requiresLocalLogin: !policy,
        installOnFirstLogin: policy?.mode === 'download',
        canApplyCodex: true,
        runningPath: selected?.command ?? '',
        candidates: all.map((entry) => entry.command),
        currentVersion: selected?.version ?? null,
        cliAvailability: selected ? 'available' : 'unavailable',
        loginStatus,
        accountManageable: login.isolatedCodexHome === true,
        preferLocalAccount: login.reuseLocalCodexLogin === undefined,
        ...(local ? { localAccountKey: local.accountKey } : {}),
        recommendedVersion: release?.recommendedVersion ?? null,
        latestVersionIsCached: release?.latestVersionIsCached ?? false,
        canRepair: supported && !selected,
        canUpdate:
          !!selected &&
          !!release?.release &&
          needsUpdate(selected.version, release.release.version),
        helperFailures: [],
        restartRequired: false,
      };
    },
    async selectCodex(path: string) {
      if (!(await codexCandidates()).some((entry) => entry.command === path))
        throw new Error('harness_unknown_entry');
      return saveSelection(path);
    },
    async updateCodex(version: string) {
      validateCodexUpdate(version);
      const path = await selectCodexRelease(directory, version);
      return saveSelection(path);
    },
    discover,
    install(kind: InstallKind) {
      let task = pending.get(kind);
      if (!task) {
        task = install(kind).finally(() => pending.delete(kind));
        pending.set(kind, task);
      }
      return task;
    },
  };
}
