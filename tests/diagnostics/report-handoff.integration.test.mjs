import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import {
  chmod,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  stat,
  symlink,
  utimes,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import test, { after } from 'node:test';
import { createDesktopDiagnosticReports } from '../../apps/runtime-service/dist/bootstrap/desktop-diagnostic-reports.js';

const DAY = 86_400_000;
const BASE_NOW = Date.UTC(2026, 6, 15, 12, 0, 0);

const owner = {
  scope: { tenantId: 'test', accountId: 'alice', agentId: 'pa' },
  principalId: 'alice',
  requestId: 'diagnostic-test',
  traceId: 'diagnostic-test',
};
const report = (overrides = {}) => ({
  id: randomUUID(),
  deviceId: randomUUID(),
  formatVersion: 1,
  encoding: 'json',
  kind: 'runtime_exit',
  capturedAt: new Date().toISOString(),
  os: { release: '24.1', arch: 'arm64', name: 'macOS', version: 'Sequoia 15.1' },
  payload: { build: { version: '1.0.1' }, selectedRuntime: 'codex' },
  ...overrides,
});
function receiptKey(entry, context = owner) {
  const { tenantId, accountId, agentId } = context.scope;
  return createHash('sha256')
    .update(
      JSON.stringify([tenantId, accountId, agentId, context.principalId, entry.deviceId, entry.id]),
    )
    .digest('hex');
}
function storedReceipt(entry, overrides = {}) {
  const payload = JSON.stringify(entry);
  return {
    id: entry.id,
    kind: entry.kind,
    capturedAt: entry.capturedAt,
    deviceId: entry.deviceId,
    context: owner,
    detailed: false,
    pendingBytes: overrides.file === 'delivered' ? 0 : Buffer.byteLength(payload),
    ...(overrides.file === 'delivered' && overrides.notification !== 'pending'
      ? {}
      : { report: entry }),
    file: 'pending',
    notification: 'skipped',
    attempts: 0,
    nextAttempt: 0,
    uploadDay: -1,
    uploadedBytes: 0,
    ...overrides,
  };
}

const directories = [];
after(async () => {
  await Promise.all(
    directories.map(async (path) => {
      await chmod(path, 0o700).catch(() => {});
      await rm(path, { recursive: true, force: true });
    }),
  );
});
async function directory() {
  const path = await mkdtemp(join(tmpdir(), 'hh-diagnostic-receiver-'));
  directories.push(path);
  return path;
}
async function until(predicate) {
  const deadline = Date.now() + 4_000;
  while (!(await predicate())) {
    assert.ok(Date.now() < deadline, '等待诊断交付超时');
    await delay(10);
  }
}
async function receipts(dir) {
  const names = (await readdir(dir)).filter((name) => /^[0-9a-f]{64}\.json$/.test(name));
  return Promise.all(
    names.map(async (name) => JSON.parse(await readFile(join(dir, name), 'utf8'))),
  );
}

test('接收回执可跨重启；重复提交及并发详情升级沿用报告 ID，非幂等通知只尝试一次', async (t) => {
  const dir = await directory();
  const original = report();
  const details = {
    ...original,
    payload: { ...original.payload, nodeReport: { stack: 'synthetic' } },
  };
  const files = [];
  let notifications = 0;
  let notificationStateAtSend;
  const firstUpload = Promise.withResolvers();
  const reporter = {
    async upload(_context, entry) {
      files.push(entry);
      if (files.length === 1) await firstUpload.promise;
    },
    async prepareNotification() {
      return async () => {
        notificationStateAtSend = (await receipts(dir))[0].notification;
        notifications++;
        throw new Error('unknown_outcome');
      };
    },
  };
  let service = await createDesktopDiagnosticReports(dir, reporter);
  assert.deepEqual(await service.accept(owner, original), { reportId: original.id });
  await service.close();
  assert.equal((await receipts(dir))[0].file, 'pending');
  service = await createDesktopDiagnosticReports(dir, reporter);
  t.after(() => service.close());
  await until(() => files.length === 1 && notifications === 1);
  await Promise.all([
    service.accept(owner, details),
    service.accept(owner, details),
    service.accept(owner, original),
  ]);
  firstUpload.resolve();
  await until(async () => (await receipts(dir))[0].notification === 'failed');
  await service.close();
  service = await createDesktopDiagnosticReports(dir, reporter);
  await until(async () => (await receipts(dir))[0].file === 'delivered');
  assert.equal(files.length, 2);
  assert.ok(files[1].payload.nodeReport);
  assert.equal(notifications, 1);
  assert.equal(notificationStateAtSend, 'attempted');
  assert.equal((await receipts(dir))[0].report, undefined);
});

test('延迟加载期间 close 拒绝等待中的 accept，不可读目录 fail-closed 并在恢复权限后重试成功', async (t) => {
  const dir = await directory();
  const existing = report({ capturedAt: new Date(BASE_NOW - 1_000).toISOString() });
  const existingKey = receiptKey(existing);
  await writeFile(
    join(dir, `${existingKey}.json`),
    JSON.stringify(storedReceipt(existing, { file: 'delivered', notification: 'sent' })),
  );

  const scanStarted = Promise.withResolvers();
  const releaseScan = Promise.withResolvers();
  const service = await createDesktopDiagnosticReports(
    dir,
    { async upload() {} },
    {
      now: () => BASE_NOW,
      async onBeforeReadEntry(key) {
        if (key === existingKey) {
          scanStarted.resolve();
          await releaseScan.promise;
        }
      },
    },
  );
  const incoming = report({ capturedAt: new Date(BASE_NOW).toISOString() });
  const pendingAccept = service.accept(owner, incoming);
  await scanStarted.promise;
  const closing = service.close();
  releaseScan.resolve();
  await assert.rejects(pendingAccept, (e) => e?.code === 'unavailable');
  await closing;
  assert.equal((await receipts(dir)).length, 1);

  if (process.platform !== 'win32' && process.getuid?.() !== 0) {
    const lockedDir = await directory();
    await chmod(lockedDir, 0o000);
    const uploads = [];
    const s2 = await createDesktopDiagnosticReports(
      lockedDir,
      {
        async upload(_ctx, item) {
          uploads.push(item.id);
        },
      },
      { now: () => BASE_NOW },
    );
    t.after(async () => {
      await chmod(lockedDir, 0o700).catch(() => {});
      await s2.close();
    });
    const r2 = report({ capturedAt: new Date(BASE_NOW).toISOString() });
    await assert.rejects(s2.accept(owner, r2), (e) => e?.code === 'unavailable');
    await chmod(lockedDir, 0o700);
    assert.deepEqual(await s2.accept(owner, r2), { reportId: r2.id });
    await until(() => uploads.length === 1);
  }
});

test('symlink、损坏回执与消失回执持久化到 damaged-receipts.json，跨重启保留且仅在 UTC 跨天后恢复上传', async (t) => {
  const dir = await directory();
  const extDir = await directory();
  let currentNow = BASE_NOW;
  const deviceId = randomUUID();

  // 1. Symlink pointing to a valid receipt + backdated corrupt file + vanished receipt mid-scan.
  const symRep = report({ deviceId, capturedAt: new Date(currentNow - 3_000).toISOString() });
  const symKey = receiptKey(symRep);
  const extFile = join(extDir, 'ext.json');
  await writeFile(extFile, JSON.stringify(storedReceipt(symRep)));
  await symlink(extFile, join(dir, `${symKey}.json`));

  const badRep = report({ deviceId, capturedAt: new Date(currentNow - 2_000).toISOString() });
  const badKey = receiptKey(badRep);
  const badPath = join(dir, `${badKey}.json`);
  await writeFile(badPath, '{corrupt');
  const yesterday = new Date(currentNow - DAY);
  await utimes(badPath, yesterday, yesterday);

  const vanishedRep = report({ deviceId, capturedAt: new Date(currentNow - 1_500).toISOString() });
  const vanishedKey = receiptKey(vanishedRep);
  await writeFile(join(dir, `${vanishedKey}.json`), JSON.stringify(storedReceipt(vanishedRep)));

  const pendingRep = report({ deviceId, capturedAt: new Date(currentNow - 1_000).toISOString() });
  await writeFile(
    join(dir, `${receiptKey(pendingRep)}.json`),
    JSON.stringify(storedReceipt(pendingRep)),
  );

  const uploads = [];
  let dropOnce = true;
  const s1 = await createDesktopDiagnosticReports(
    dir,
    {
      async upload(_ctx, item) {
        uploads.push(item.id);
      },
    },
    {
      now: () => currentNow,
      async onBeforeReadEntry(key) {
        if (dropOnce && key === vanishedKey) {
          dropOnce = false;
          await rm(join(dir, `${vanishedKey}.json`));
        }
      },
    },
  );
  t.after(() => s1.close());

  const fresh = report({ deviceId, capturedAt: new Date(currentNow).toISOString() });
  assert.deepEqual(await s1.accept(owner, fresh), { reportId: fresh.id });
  await delay(40);
  assert.equal(uploads.length, 0, 'damaged receipts freeze uploads on discovery UTC day');
  await assert.rejects(s1.accept(owner, symRep), (e) => e?.code === 'unavailable');
  await assert.rejects(s1.accept(owner, badRep), (e) => e?.code === 'unavailable');
  await assert.rejects(s1.accept(owner, vanishedRep), (e) => e?.code === 'unavailable');

  // Advance past UTC midnight -> uploads resume while damaged entries stay blocked across restart.
  currentNow += DAY;
  await s1.accept(owner, {
    ...report({ deviceId, capturedAt: new Date(currentNow).toISOString() }),
    delivery: { file: 'delivered' },
  });
  await until(() => uploads.length === 2);
  await s1.close();

  const s2 = await createDesktopDiagnosticReports(
    dir,
    { async upload() {} },
    { now: () => currentNow },
  );
  t.after(() => s2.close());
  await assert.rejects(s2.accept(owner, vanishedRep), (e) => e?.code === 'unavailable');
  assert.ok((await stat(badPath)).isFile(), 'damaged file must never be auto-deleted');
});

test('损坏或溢出 damaged-receipts.json 保持 fail-closed 直至修复，并验证 1000 条容量淘汰', async (t) => {
  // 1. Corrupt & overflowed marker stay fail-closed across restart until remediated.
  const dir = await directory();
  const entries = {};
  for (let i = 0; i < 2000; i++) {
    entries[i.toString(16).padStart(64, '0')] = {
      observedAt: BASE_NOW,
      observedDay: Math.floor(BASE_NOW / DAY),
    };
  }
  await writeFile(join(dir, 'damaged-receipts.json'), JSON.stringify({ version: 1, entries }));
  const extra = report({ capturedAt: new Date(BASE_NOW).toISOString() });
  await writeFile(join(dir, `${receiptKey(extra)}.json`), 'broken');

  const uploads = [];
  const s1 = await createDesktopDiagnosticReports(
    dir,
    {
      async upload(_ctx, item) {
        uploads.push(item.id);
      },
    },
    { now: () => BASE_NOW },
  );
  t.after(() => s1.close());
  const candidate = report({ capturedAt: new Date(BASE_NOW).toISOString() });
  await assert.rejects(s1.accept(owner, candidate), (e) => e?.code === 'unavailable');
  assert.equal(
    await readFile(join(dir, 'damaged-receipts.json'), 'utf8'),
    '{"version":1,"overflowed":true,"entries":{}}',
  );
  await s1.close();

  await rm(join(dir, `${receiptKey(extra)}.json`));
  const s2 = await createDesktopDiagnosticReports(
    dir,
    {
      async upload(_ctx, item) {
        uploads.push(item.id);
      },
    },
    { now: () => BASE_NOW },
  );
  t.after(() => s2.close());
  await assert.rejects(s2.accept(owner, candidate), (e) => e?.code === 'unavailable');
  await rm(join(dir, 'damaged-receipts.json'));
  assert.deepEqual(await s2.accept(owner, candidate), { reportId: candidate.id });
  await until(() => uploads.length === 1);
});
