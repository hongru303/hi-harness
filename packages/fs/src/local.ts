import {
  access,
  cp,
  mkdir,
  open,
  readdir,
  realpath,
  rm,
  lstat,
  readFile,
  rename,
  stat,
  statfs,
  writeFile,
  type FileHandle,
} from 'node:fs/promises';
import path from 'node:path';
import { constants, type Stats } from 'node:fs';
import lockfile from 'proper-lockfile';
import type { LocalConfigReadOptions } from './api.js';
import { openRegular } from './open-regular.js';
import { installPrivateDirectory } from './private-install.js';

function configSizeLimit(maxBytes = 1_048_576): number {
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 1 || maxBytes > 16_777_216)
    throw new Error('Invalid configuration size limit');
  return maxBytes;
}

/** Read a regular UTF-8 file handle up to `limit` bytes without over-allocating on small files. */
export async function readBoundedUtf8(
  file: FileHandle,
  limit: number,
  initialStat?: Stats,
): Promise<string> {
  const info = initialStat ?? (await file.stat());
  if (!info.isFile() || info.size > limit)
    throw new Error('Configuration must be a regular file within size limit');
  let bytes = Buffer.allocUnsafe(Math.min(Math.max(info.size, 0) + 1, limit + 1));
  let length = 0;
  while (true) {
    if (length === bytes.length) {
      if (bytes.length > limit) break;
      const grown = Buffer.allocUnsafe(Math.min(bytes.length * 2, limit + 1));
      bytes.copy(grown, 0, 0, length);
      bytes = grown;
    }
    const result = await file.read(bytes, length, bytes.length - length, length);
    if (!result.bytesRead) break;
    length += result.bytesRead;
  }
  if (length > limit) throw new Error('Configuration exceeds size limit');
  return new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(0, length));
}

/** Trusted startup configuration, never a client-supplied path. No config content in errors. */
export async function readLocalConfigText(
  filename: string,
  options: LocalConfigReadOptions = {},
): Promise<string | undefined> {
  const limit = configSizeLimit(options.maxBytes);
  const file = await open(filename, constants.O_RDONLY | constants.O_NONBLOCK).catch(
    (error: NodeJS.ErrnoException) => {
      if (options.optional && error.code === 'ENOENT') return undefined;
      throw new Error('Cannot open local configuration file', { cause: error.code });
    },
  );
  if (!file) return undefined;
  try {
    return await readBoundedUtf8(file, limit);
  } finally {
    await file.close();
  }
}

/** Bundled, trusted package assets only; never pass a request-supplied URL. */
export async function readPackageText(url: { protocol: string; href: string }): Promise<string> {
  if (url.protocol !== 'file:') throw new Error('Package assets must use file URLs');
  return readFile(new URL(url.href), 'utf8');
}

/** Trusted service configuration only. Not an API for client-supplied file paths. */
export async function prepareLocalDatabaseFile(filename: string): Promise<string> {
  const absolute = path.resolve(filename);
  await mkdir(path.dirname(absolute), { recursive: true, mode: 0o700 });
  const directory = await realpath(path.dirname(absolute));
  const resolved = path.join(directory, path.basename(absolute));
  const existing = await lstat(resolved).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT') throw error;
    return undefined;
  });
  if (existing && (!existing.isFile() || existing.isSymbolicLink())) {
    throw new Error('Database must be a regular file, not a symbolic link');
  }
  const file = await open(resolved, 'a', 0o600);
  await file.close();
  return resolved;
}

function requireAbsolute(value: string): void {
  if (!path.isAbsolute(value)) throw new Error('Local file paths must be absolute');
}

export async function readOptionalTextFile(filename: string): Promise<string | null> {
  requireAbsolute(filename);
  try {
    return await readFile(filename, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
}

export async function readOptionalTextFilePrefix(
  filename: string,
  maxBytes: number,
): Promise<string | null> {
  requireAbsolute(filename);
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 1 || maxBytes > 65_536)
    throw new Error('Invalid local file prefix size');
  const file = await open(filename, constants.O_RDONLY | constants.O_NONBLOCK).catch(
    (error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return null;
      throw error;
    },
  );
  if (!file) return null;
  try {
    if (!(await file.stat()).isFile()) return null;
    const buffer = Buffer.allocUnsafe(maxBytes + 1);
    let size = 0;
    while (size < buffer.length) {
      const { bytesRead } = await file.read(buffer, size, buffer.length - size, size);
      if (!bytesRead) return buffer.toString('utf8', 0, size);
      size += bytesRead;
    }
    const prefix = buffer.subarray(0, maxBytes);
    return prefix.toString('utf8', 0, prefix.lastIndexOf(10) + 1);
  } finally {
    await file.close();
  }
}

export function fileRevision(
  file: Record<'dev' | 'ino' | 'mtimeNs' | 'ctimeNs' | 'size', bigint>,
): string {
  return `${file.dev}:${file.ino}:${file.mtimeNs}:${file.ctimeNs}:${file.size}`;
}

export async function localFileRevision(filename: string): Promise<string | null> {
  requireAbsolute(filename);
  try {
    const file = await stat(filename, { bigint: true });
    return fileRevision(file);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
}

/** Last modification time of a regular file, or null when it does not exist. */
export async function fileModifiedAt(filename: string): Promise<Date | null> {
  requireAbsolute(filename);
  try {
    return (await stat(filename)).mtime;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
}

export async function localFileSize(filename: string): Promise<number | null> {
  requireAbsolute(filename);
  try {
    return (await stat(filename)).size;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
}

/** Size in bytes of an existing regular file (returns `0` if missing). */
export async function getLocalFileSizeBytes(filePath: string): Promise<number> {
  requireAbsolute(filePath);
  try {
    const info = await stat(filePath);
    return info.isFile() ? info.size : 0;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ENOTDIR') return 0;
    throw error;
  }
}

export interface LocalSqliteInstanceFiles {
  readonly directoryPath: string;
  readonly sqliteFiles: readonly string[];
  readonly totalBytes: number;
}

/**
 * Enumerates SQLite database files and total disk bytes for a local storage instance path.
 * - When `targetPath` is a regular file (e.g. single-file SQLite v1), counts that file plus its
 *   direct `-wal` / `-shm` sidecars and returns `path.dirname(targetPath)` as `directoryPath`.
 * - When `targetPath` is a directory (e.g. SQLite v2 instance directory), recursively sums all
 *   regular files (skipping symlinks) and collects all `.sqlite` files under that directory.
 * Returns `null` when the path does not exist or is a symlink.
 */
export async function listLocalSqliteFiles(
  targetPath: string,
): Promise<LocalSqliteInstanceFiles | null> {
  requireAbsolute(targetPath);
  let info;
  try {
    info = await lstat(targetPath);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ENOTDIR') return null;
    throw error;
  }
  if (info.isSymbolicLink()) return null;

  if (info.isFile()) {
    let totalBytes = info.size;
    for (const suffix of ['-wal', '-shm']) {
      const sidecarStat = await lstat(`${targetPath}${suffix}`).catch(() => undefined);
      if (sidecarStat && !sidecarStat.isSymbolicLink() && sidecarStat.isFile()) {
        totalBytes += sidecarStat.size;
      }
    }
    return {
      directoryPath: path.dirname(targetPath),
      sqliteFiles: [targetPath],
      totalBytes,
    };
  }

  if (!info.isDirectory()) return null;

  const sqliteFiles: string[] = [];
  let totalBytes = 0;

  async function walk(dir: string): Promise<void> {
    const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue;
      const entryPath = path.join(dir, entry.name);
      if (entry.isFile()) {
        const entryStat = await lstat(entryPath).catch(() => undefined);
        if (entryStat && !entryStat.isSymbolicLink() && entryStat.isFile()) {
          totalBytes += entryStat.size;
          if (entry.name.endsWith('.sqlite')) {
            sqliteFiles.push(entryPath);
          }
        }
      } else if (entry.isDirectory()) {
        await walk(entryPath);
      }
    }
  }

  await walk(targetPath);
  sqliteFiles.sort();
  return {
    directoryPath: targetPath,
    sqliteFiles,
    totalBytes,
  };
}

/**
 * Computes total regular-file byte size of a single file or recursively across a directory tree.
 * Symbolic links are skipped and missing paths return `0`.
 */
export async function getLocalPathSizeBytes(targetPath: string): Promise<number> {
  requireAbsolute(targetPath);
  let info;
  try {
    info = await lstat(targetPath);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ENOTDIR') return 0;
    throw error;
  }
  if (info.isSymbolicLink()) return 0;
  if (info.isFile()) return info.size;
  if (!info.isDirectory()) return 0;

  let total = 0;
  const entries = await readdir(targetPath, { withFileTypes: true });
  for (const entry of entries) {
    if (entry.isSymbolicLink()) continue;
    const entryPath = path.join(targetPath, entry.name);
    if (entry.isFile()) {
      const entryStat = await lstat(entryPath).catch(() => undefined);
      if (entryStat && !entryStat.isSymbolicLink() && entryStat.isFile()) {
        total += entryStat.size;
      }
    } else if (entry.isDirectory()) {
      total += await getLocalPathSizeBytes(entryPath);
    }
  }
  return total;
}

/**
 * Returns free disk space in bytes available to unprivileged callers (`bavail * bsize`) on the
 * filesystem containing `dirPath`, walking up to the nearest existing ancestor when `dirPath`
 * does not exist yet. Returns `null` only when `statfs` is unsupported on the platform.
 */
export async function getAvailableDiskSpaceBytes(dirPath: string): Promise<number | null> {
  requireAbsolute(dirPath);
  if (typeof statfs !== 'function') return null;

  let current = path.resolve(dirPath);
  while (true) {
    try {
      await stat(current);
      break;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== 'ENOENT' && code !== 'ENOTDIR') {
        throw error;
      }
      const parent = path.dirname(current);
      if (parent === current) break;
      current = parent;
    }
  }

  try {
    const stats = await statfs(current);
    const bytes = Number(stats.bavail) * Number(stats.bsize);
    return Number.isFinite(bytes) && bytes >= 0 ? bytes : null;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOSYS' || code === 'ENOTSUP' || code === 'EOPNOTSUPP') {
      return null;
    }
    throw error;
  }
}

/** Whether a trusted absolute path resolves to a regular executable file. */
export async function isLocalExecutableFile(filename: string): Promise<boolean> {
  requireAbsolute(filename);
  try {
    if (!(await stat(filename)).isFile()) return false;
    await access(filename, constants.X_OK);
    return true;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ENOTDIR' || code === 'EACCES' || code === 'EPERM')
      return false;
    throw error;
  }
}

/** Canonical path of a trusted CLI executable, including targets of installation symlinks. */
export async function resolveLocalExecutableFile(filename: string): Promise<string | null> {
  if (!(await isLocalExecutableFile(filename))) return null;
  try {
    return await realpath(filename);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ENOTDIR' || code === 'EACCES') return null;
    throw error;
  }
}

/** Check a trusted absolute path for a regular file without requiring execute access. */
export async function isLocalRegularFile(filename: string): Promise<boolean> {
  requireAbsolute(filename);
  try {
    return (await stat(filename)).isFile();
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ENOTDIR') return false;
    throw error;
  }
}

export interface LocalSqliteFileInspection {
  readonly exists: boolean;
  readonly isRegularFile: boolean;
  readonly sizeBytes: number;
  readonly hasSqliteHeader: boolean;
}

const SQLITE_FORMAT_HEADER = Buffer.from('SQLite format 3\0', 'ascii');

/**
 * Inspects a local SQLite database file strictly read-only without ever creating files or directories.
 * Rejects symlinks and non-regular files by reporting `isRegularFile: false`.
 */
export async function inspectLocalSqliteFile(filePath: string): Promise<LocalSqliteFileInspection> {
  requireAbsolute(filePath);

  let entryStat;
  try {
    entryStat = await lstat(filePath);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ENOTDIR') {
      return { exists: false, isRegularFile: false, sizeBytes: 0, hasSqliteHeader: false };
    }
    throw error;
  }

  if (entryStat.isSymbolicLink() || !entryStat.isFile()) {
    return { exists: true, isRegularFile: false, sizeBytes: 0, hasSqliteHeader: false };
  }

  const openFlags =
    process.platform === 'win32'
      ? constants.O_RDONLY
      : constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW;

  let handle;
  try {
    handle = await open(filePath, openFlags);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ENOTDIR') {
      return { exists: false, isRegularFile: false, sizeBytes: 0, hasSqliteHeader: false };
    }
    if (code === 'ELOOP') {
      return { exists: true, isRegularFile: false, sizeBytes: 0, hasSqliteHeader: false };
    }
    throw error;
  }

  try {
    const fstat = await handle.stat();
    if (!fstat.isFile()) {
      return { exists: true, isRegularFile: false, sizeBytes: 0, hasSqliteHeader: false };
    }
    const sizeBytes = fstat.size;
    if (sizeBytes < SQLITE_FORMAT_HEADER.length) {
      return { exists: true, isRegularFile: true, sizeBytes, hasSqliteHeader: false };
    }
    const header = Buffer.allocUnsafe(SQLITE_FORMAT_HEADER.length);
    let offset = 0;
    while (offset < header.length) {
      const { bytesRead } = await handle.read(header, offset, header.length - offset, offset);
      if (bytesRead === 0) break;
      offset += bytesRead;
    }
    const hasSqliteHeader =
      offset === SQLITE_FORMAT_HEADER.length && header.equals(SQLITE_FORMAT_HEADER);
    return {
      exists: true,
      isRegularFile: true,
      sizeBytes,
      hasSqliteHeader,
    };
  } finally {
    await handle.close();
  }
}

export async function prepareFilePath(filename: string): Promise<void> {
  requireAbsolute(filename);
  const directory = path.dirname(filename);
  await mkdir(directory, { recursive: true, mode: 0o700 });
  try {
    if (!(await stat(filename)).isFile()) {
      throw new Error('Target path must identify a regular file');
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
}

/** Prepare an upper PA Runtime Service workspace from trusted Agent configuration. */
export async function prepareAgentWorkspace(directory: string): Promise<void> {
  requireAbsolute(directory);
  await mkdir(directory, { recursive: true, mode: 0o700 });
  if (!(await stat(directory)).isDirectory())
    throw new Error('Agent workspace must be a directory');
}

/** A missing or empty workspace has no files to protect during an ownership change. */
export async function localDirectoryHasEntries(directory: string): Promise<boolean> {
  requireAbsolute(directory);
  try {
    return (await readdir(directory)).length > 0;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw error;
  }
}

/** Names of the direct subdirectories; a missing directory has none. Symbolic links are skipped. */
export async function listDirectories(directory: string): Promise<string[]> {
  requireAbsolute(directory);
  try {
    return (await readdir(directory, { withFileTypes: true }))
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name)
      .sort();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
}

/** 可用作单个可见子目录的名称，保留原始拼写。 */
export function isVisibleDirectoryName(name: string): boolean {
  return name.trim().length > 0 && !name.startsWith('.') && !/[\\/\p{Cc}]/u.test(name);
}

/** 按目标目录串行发布技能快照；复制失败保留旧目录，不复制符号链接。 */
export async function writeDirectorySnapshot(
  target: string,
  sources: readonly (readonly [name: string, directory: string])[],
): Promise<void> {
  requireAbsolute(target);
  for (const [name, directory] of sources) {
    requireAbsolute(directory);
    if (!isVisibleDirectoryName(name)) throw new Error('Invalid snapshot entry name');
  }
  await mkdir(path.dirname(target), { recursive: true, mode: 0o700 });
  // 锁放在目标旁边，避免目录替换删除锁；解析父目录，统一符号链接别名。
  const destination = path.join(await realpath(path.dirname(target)), path.basename(target));
  const release = await lockfile.lock(destination, {
    realpath: false,
    retries: { retries: 30, minTimeout: 20, maxTimeout: 100 },
  });
  try {
    await installPrivateDirectory(destination, async (payload) => {
      for (const [name, directory] of sources)
        await cp(directory, path.join(payload, name), { recursive: true, filter: noLinks });
    });
  } finally {
    await release();
  }
}
type CopySource = readonly [name: string, directory: string, version: string, required: boolean];

/**
 * Keep `target` holding copies of the named source directories without rebuilding it. A manifest
 * beside `target` records the placed versions; only changed or missing entries are copied, a few
 * at a time, staged beside the target and swapped in, as copy-on-write clones where supported.
 * `ready` settles once stale entries are removed and the required entries are in place; `done`
 * once the rest is copied and the manifest is current. Links are not copied.
 */
export function syncDirectoryCopies(
  target: string,
  sources: readonly CopySource[],
  observe: <T>(
    stage: string,
    work: () => Promise<T>,
    counts?: Record<string, number>,
  ) => Promise<T> = (_stage, work) => work(),
  managedOnly = false,
): { ready: Promise<void>; done: Promise<void> } {
  requireAbsolute(target);
  for (const [name, directory] of sources) {
    requireAbsolute(directory);
    if (!isVisibleDirectoryName(name)) throw new Error('Invalid snapshot entry name');
  }
  const locked = (async () => {
    const parent = path.dirname(target);
    const destination = await observe('prepare_directory', async () => {
      await mkdir(parent, { recursive: true, mode: 0o700 });
      // Serialize aliases of the same directory through the same cross-process lock.
      return path.join(await realpath(parent), path.basename(target));
    });
    const release = await observe('lock', () =>
      lockfile.lock(destination, {
        realpath: false,
        retries: { retries: 30, minTimeout: 20, maxTimeout: 100 },
      }),
    );
    return { destination, release };
  })();
  const counts = { matched: 0, unrecorded: 0, versionChanged: 0, missingDirectory: 0 };
  const state = locked.then(({ destination }) =>
    observe(
      'manifest',
      async () => {
        const manifest = `${destination}.manifest.json`;
        const text = await readOptionalTextFile(manifest);
        const placed = placedVersions(text, manifest);
        await mkdir(destination, { recursive: true, mode: 0o700 });
        const present = new Set(await readdir(destination));
        const wanted = new Set(sources.map(([name]) => name));
        const next = JSON.stringify(sources.map(([name, , version]) => [name, version]));
        return {
          destination,
          manifest,
          // A missing copy is placed again, so a deleted target recovers on the next placement.
          changed: sources.filter(([name, , version]) => {
            const reason = !placed.has(name)
              ? 'unrecorded'
              : placed.get(name) !== version
                ? 'versionChanged'
                : !present.has(name)
                  ? 'missingDirectory'
                  : 'matched';
            counts[reason]++;
            return reason !== 'matched';
          }),
          stale: [...present].filter(
            (name) => !wanted.has(name) && (!managedOnly || placed.has(name)),
          ),
          next: next === text ? undefined : next,
        };
      },
      counts,
    ),
  );
  const copy = async (destination: string, entries: readonly CopySource[]) => {
    const staging = `${destination}.staging`;
    let index = 0;
    // A few copies at a time keep a large first placement from flooding the disk.
    await Promise.all(
      Array.from({ length: Math.min(4, entries.length) }, async () => {
        while (index < entries.length) {
          const [name, directory, , required] = entries[index++]!;
          const time = <T>(
            stage: string,
            work: () => Promise<T>,
            counts?: Record<string, number>,
          ) => (required ? observe('builtin.' + name + '.' + stage, work, counts) : work());
          const staged = path.join(staging, name);
          await time('clear_staging', () => rm(staged, { recursive: true, force: true }));
          const progress = { filesSeen: 0, statMs: 0 };
          let totalStatMs = 0;
          await time(
            'copy',
            () =>
              cp(directory, staged, {
                recursive: true,
                filter: required
                  ? async (source) => {
                      const start = performance.now();
                      const entry = await lstat(source);
                      totalStatMs += performance.now() - start;
                      progress.statMs = Math.round(totalStatMs);
                      if (entry.isFile()) progress.filesSeen++;
                      return !entry.isSymbolicLink();
                    }
                  : noLinks,
                mode: constants.COPYFILE_FICLONE,
              }),
            progress,
          );
          // The previous copy stays usable until the new one is complete.
          const skill = path.join(destination, name);
          await time('remove_previous', () => rm(skill, { recursive: true, force: true }));
          await time('publish', () => rename(staged, skill));
        }
      }),
    );
  };
  const ready = state.then(async ({ destination, changed, stale }) => {
    await observe(
      'remove_stale',
      async () => {
        for (const name of stale)
          await rm(path.join(destination, name), { recursive: true, force: true });
      },
      { stale: stale.length },
    );
    await copy(
      destination,
      changed.filter(([, , , required]) => required),
    );
  });
  const done = ready
    .then(async () => {
      const { destination, manifest, changed, next } = await state;
      const background = changed.filter(([, , , required]) => !required);
      await observe('background_copy', () => copy(destination, background), {
        skills: background.length,
      });
      if (changed.length) await rm(`${destination}.staging`, { recursive: true, force: true });
      if (next === undefined) return;
      await observe('write_manifest', async () => {
        await writeFile(`${manifest}.tmp`, next, { mode: 0o600 });
        await rename(`${manifest}.tmp`, manifest);
      });
    })
    .finally(() =>
      locked.then(
        ({ release }) => release(),
        () => undefined,
      ),
    );
  return { ready, done };
}

/** An unreadable manifest only costs a fresh copy of every entry, so it is not fatal. */
function placedVersions(text: string | null, manifest: string): Map<string, string> {
  if (text === null) return new Map();
  try {
    return new Map(JSON.parse(text) as [string, string][]);
  } catch {
    console.warn(`Ignoring unreadable placement manifest ${manifest}`);
    return new Map();
  }
}

async function noLinks(source: string): Promise<boolean> {
  return !(await lstat(source)).isSymbolicLink();
}

/** Remove a directory tree; a missing directory is already removed. */
export async function removeDirectory(directory: string): Promise<void> {
  requireAbsolute(directory);
  await rm(directory, { recursive: true, force: true });
}

/** Direct entry names in a directory (sorted); a missing directory returns none, all other I/O errors rethrow. */
export async function listDirectEntries(directory: string): Promise<string[]> {
  requireAbsolute(directory);
  try {
    return (await readdir(directory)).sort();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
}

export type DirectRegularTextReadResult =
  | { status: 'ok'; text: string }
  | { status: 'missing' }
  | { status: 'not_regular' };

/**
 * Open and read a regular UTF-8 file directly without following symbolic links.
 * Maps missing files to `missing` and symlinks/non-regular entries to `not_regular`,
 * while rethrowing transient I/O errors and permanent size/UTF-8 invalidity.
 */
export async function readDirectRegularTextFile(
  filename: string,
  options: { maxBytes?: number } = {},
): Promise<DirectRegularTextReadResult> {
  const limit = configSizeLimit(options.maxBytes);
  let file: FileHandle;
  try {
    file = await openRegular(filename);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') return { status: 'missing' };
    if (
      code === 'ELOOP' ||
      code === 'EISDIR' ||
      code === 'ENXIO' ||
      (error instanceof Error &&
        (error.message === 'file_not_regular' || error.message === 'file_changed'))
    ) {
      return { status: 'not_regular' };
    }
    throw error;
  }
  try {
    const info = await file.stat();
    if (!info.isFile()) return { status: 'not_regular' };
    return { status: 'ok', text: await readBoundedUtf8(file, limit, info) };
  } finally {
    await file.close();
  }
}

/** Direct regular filenames, skipping symlinks. Used for application crash reports. */
export async function listRegularFiles(directory: string): Promise<string[]> {
  requireAbsolute(directory);
  try {
    return (await readdir(directory, { withFileTypes: true }))
      .filter((entry) => entry.isFile())
      .map((entry) => entry.name)
      .sort();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
}

/** Explicit user-selected project directory; never creates missing ancestors. */
export async function projectDirectory(directory: string, newName?: string): Promise<string> {
  requireAbsolute(directory);
  const parent = await realpath(directory);
  if (!(await stat(parent)).isDirectory()) throw new Error('Project path must be a directory');
  if (newName === undefined) return parent;
  if (!newName.trim() || newName === '.' || newName === '..' || /[\\/\0]/.test(newName))
    throw new Error('Invalid project directory name');
  const target = path.join(parent, newName);
  await mkdir(target, { mode: 0o700 });
  return target;
}

/**
 * Resolves a path to its canonical location by resolving the deepest existing ancestor
 * with `realpath` and re-appending remaining non-existent path segments.
 */
export async function resolveCanonicalPath(targetPath: string): Promise<string> {
  const absolute = path.resolve(targetPath);
  const trailing: string[] = [];
  let current = absolute;
  while (true) {
    try {
      const resolved = await realpath(current);
      return trailing.length === 0 ? resolved : path.join(resolved, ...trailing.reverse());
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== 'ENOENT' && code !== 'ENOTDIR') {
        throw error;
      }
      const parent = path.dirname(current);
      if (parent === current) {
        return trailing.length === 0 ? current : path.join(current, ...trailing.reverse());
      }
      trailing.push(path.basename(current));
      current = parent;
    }
  }
}

function strictlyRelativeInside(baseDir: string, candidatePath: string): string | undefined {
  const normalizedBase = process.platform === 'win32' ? baseDir.toLowerCase() : baseDir;
  const normalizedCandidate =
    process.platform === 'win32' ? candidatePath.toLowerCase() : candidatePath;
  const rel = path.relative(normalizedBase, normalizedCandidate);
  if (rel === '' || rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) {
    return undefined;
  }
  return path.relative(baseDir, candidatePath);
}

/**
 * Resolves `candidatePath` relative to `rootDir`, verifies it lies strictly inside `rootDir`
 * (never equal to `rootDir`, no `..` traversal), and rejects any symlink component (including
 * internal symlinks pointing elsewhere inside `rootDir` and dangling symlinks).
 */
export async function resolveContainedLocalPath(
  rootDir: string,
  candidatePath: string,
): Promise<string> {
  if (!path.isAbsolute(rootDir)) {
    throw new Error('Containment root directory must be absolute');
  }
  if (
    typeof candidatePath !== 'string' ||
    candidatePath.length === 0 ||
    candidatePath.includes('\0')
  ) {
    throw new Error('storage_path_outside_instances_root');
  }
  const resolvedRoot = path.resolve(rootDir);
  const canonicalRoot = await resolveCanonicalPath(resolvedRoot);
  const resolvedCandidate = path.isAbsolute(candidatePath)
    ? path.resolve(candidatePath)
    : path.resolve(canonicalRoot, candidatePath);

  const rawRelative =
    strictlyRelativeInside(canonicalRoot, resolvedCandidate) ??
    strictlyRelativeInside(resolvedRoot, resolvedCandidate);
  const canonicalCandidate = await resolveCanonicalPath(resolvedCandidate);
  if (!strictlyRelativeInside(canonicalRoot, canonicalCandidate)) {
    throw new Error('storage_path_outside_instances_root');
  }
  if (!rawRelative) {
    throw new Error('storage_path_symlink_not_allowed');
  }

  // Reject any symlink component along the raw (pre-realpath) relative path inside canonicalRoot,
  // catching internal symlinks pointing inside rootDir as well as dangling symlinks.
  const segments = rawRelative.split(path.sep).filter((segment) => segment.length > 0);
  let cursor = canonicalRoot;
  for (const segment of segments) {
    cursor = path.join(cursor, segment);
    const statResult = await lstat(cursor).catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return undefined;
      throw error;
    });
    if (!statResult) break;
    if (statResult.isSymbolicLink()) {
      throw new Error('storage_path_symlink_not_allowed');
    }
  }

  return canonicalCandidate;
}
