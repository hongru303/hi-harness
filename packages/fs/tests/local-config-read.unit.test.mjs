import assert from 'node:assert/strict';
import { chmod, mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  listDirectEntries,
  readDirectRegularTextFile,
  readLocalConfigText,
} from '../dist/index.js';
import { readBoundedUtf8 } from '../dist/local.js';
import { openRegular } from '../dist/open-regular.js';

function stubHandle(chunks, initialSize) {
  let cursor = 0;
  let i = 0;
  return {
    async stat() {
      return { isFile: () => true, size: initialSize };
    },
    async read(buffer, offset, length, position) {
      assert.equal(position, cursor);
      if (i >= chunks.length) return { bytesRead: 0, buffer };
      const next = chunks[i++];
      const count = Math.min(length, next.length);
      next.copy(buffer, offset, 0, count);
      if (count < next.length) {
        chunks[i - 1] = next.subarray(count);
        i--;
      }
      cursor += count;
      return { bytesRead: count, buffer };
    },
    async close() {},
  };
}

test('readLocalConfigText, readDirectRegularTextFile, and readBoundedUtf8 enforce size limits and UTF-8', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'hh-fs-config-read-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const exactPath = join(dir, 'exact.txt');
  await writeFile(exactPath, '0123456789abcdef', 'utf8');
  assert.equal(await readLocalConfigText(exactPath, { maxBytes: 16 }), '0123456789abcdef');
  assert.deepEqual(await readDirectRegularTextFile(exactPath, { maxBytes: 16 }), {
    status: 'ok',
    text: '0123456789abcdef',
  });

  const oversizePath = join(dir, 'oversize.txt');
  await writeFile(oversizePath, Buffer.alloc(17, 0x61));
  await assert.rejects(readLocalConfigText(oversizePath, { maxBytes: 16 }), /size limit/);
  await assert.rejects(readDirectRegularTextFile(oversizePath, { maxBytes: 16 }), /size limit/);

  const missingPath = join(dir, 'missing.json');
  assert.equal(await readLocalConfigText(missingPath, { optional: true }), undefined);
  assert.deepEqual(await readDirectRegularTextFile(missingPath), { status: 'missing' });

  const payload = Buffer.from('你好🚀!', 'utf8');
  assert.equal(
    await readBoundedUtf8(
      stubHandle([payload.subarray(0, 3), payload.subarray(3, 7), payload.subarray(7)], 1),
      payload.length,
    ),
    '你好🚀!',
  );
  await assert.rejects(
    readBoundedUtf8(stubHandle([Buffer.from('abcdef'), Buffer.from('ghijkl')], 4), 10),
    /exceeds size limit/,
  );
  await assert.rejects(readBoundedUtf8(stubHandle([Buffer.from([0xff, 0xfe])], 2), 16), TypeError);
});

test('openRegular, listDirectEntries, and readDirectRegularTextFile classify symlinks, directories, and EACCES', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'hh-fs-direct-read-'));
  t.after(async () => {
    await chmod(dir, 0o700).catch(() => {});
    await rm(dir, { recursive: true, force: true });
  });

  const targetFile = join(dir, 'target.json');
  await writeFile(targetFile, '{"ok":true}', 'utf8');
  const symlinkPath = join(dir, 'link.json');
  await symlink(targetFile, symlinkPath);
  const subdirPath = join(dir, 'subdir');
  await mkdir(subdirPath);

  await assert.rejects(
    openRegular(symlinkPath),
    (e) => e?.code === 'ELOOP' || e?.message === 'file_not_regular',
  );
  assert.deepEqual(await listDirectEntries(dir), ['link.json', 'subdir', 'target.json']);
  assert.deepEqual(await listDirectEntries(join(dir, 'missing-dir')), []);
  assert.deepEqual(await readDirectRegularTextFile(symlinkPath), { status: 'not_regular' });
  assert.deepEqual(await readDirectRegularTextFile(subdirPath), { status: 'not_regular' });

  if (process.platform !== 'win32' && process.getuid?.() !== 0) {
    const locked = join(dir, 'locked.json');
    await writeFile(locked, '{}', 'utf8');
    await chmod(locked, 0o000);
    t.after(() => chmod(locked, 0o600).catch(() => {}));
    await assert.rejects(readDirectRegularTextFile(locked), (e) => e?.code === 'EACCES');
  }
});
