import { testDirectory } from '../support/test-directory.mjs';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { randomUUID } from 'node:crypto';
import { openSqliteStorage } from '../../plugins/storage/sqlite/dist/index.js';
import { createRuntimeConversationService } from '../../packages/conversations/dist/index.js';

const owner = {
  scope: { tenantId: 'tenant-prewarm', accountId: 'alice', agentId: 'default' },
  principalId: 'alice',
  requestId: 'prewarm-test',
  traceId: 'prewarm-test',
};

const profiles = [
  { profileId: 'codex', kind: 'codex', hostId: 'local', defaultPermission: 'auto' },
  { profileId: 'pi', kind: 'pi', hostId: 'local', defaultPermission: 'ask' },
];

const availableModels = {
  codex: [
    { id: 'mA', name: 'mA', source: 'native', available: true },
    { id: 'mB', name: 'mB', source: 'native', available: true },
  ],
  pi: [{ id: 'mB', name: 'mB', source: 'custom', available: true }],
};

async function eventually(check, timeoutMs = 5000) {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    const result = await check();
    if (result) return result;
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error('condition timed out');
}

function createFakeRuntimes({ onCreateSession } = {}) {
  const createSessionCalls = [];
  const openSessions = new Set();
  const closedSessions = [];
  const sentCalls = [];
  const adapter = {
    capabilities: async () => ({
      kind: 'codex',
      version: 'fixture',
      supportsResume: false,
      supportsSteer: false,
      supportsInterrupt: true,
      supportsToolBridge: true,
      promptModes: ['append'],
      enforcement: 'cooperative',
    }),
    async createSession(input) {
      const idx = createSessionCalls.length;
      createSessionCalls.push({ idx, modelId: input.context?.runtime?.model?.id });
      const session = (onCreateSession && (await onCreateSession(input, idx))) || {
        runtimeSessionId: `rt-${idx}-${randomUUID().slice(0, 8)}`,
        nativeSessionId: `native-${idx}-${randomUUID().slice(0, 8)}`,
        kind: input.context?.runtime?.model?.id === 'mB' ? 'pi' : 'codex',
        state: 'ready',
      };
      openSessions.add(session.runtimeSessionId);
      return session;
    },
    async send(input) {
      sentCalls.push(input);
      return {
        runId: input.runId,
        attemptId: input.attemptId,
        nativeRunId: randomUUID(),
        nativeSessionId: input.runtimeSessionId,
      };
    },
    async *observe(handle) {
      yield { nativeRunId: handle.nativeRunId, sequence: 1, type: 'started' };
      yield {
        nativeRunId: handle.nativeRunId,
        sequence: 2,
        type: 'text',
        text: 'ok',
        mode: 'replace',
        itemId: 'a',
      };
      yield { nativeRunId: handle.nativeRunId, sequence: 3, type: 'terminal', state: 'succeeded' };
    },
    reconcile: async () => ({ state: 'succeeded' }),
    interrupt: async () => ({ status: 'accepted' }),
    async closeSession(session) {
      openSessions.delete(session.runtimeSessionId);
      closedSessions.push(session.runtimeSessionId);
    },
  };

  return {
    createSessionCalls,
    openSessions,
    closedSessions,
    sentCalls,
    list: () => profiles,
    historySources: () => profiles.map(({ profileId, kind }) => ({ profileId, kind })),
    models: async (_ctx, profileId) => availableModels[profileId] ?? [],
    acquire: async () => adapter,
    capabilities: adapter.capabilities,
    release: async () => {},
    close: async () => {},
    definition: async () => ({ systemPrompt: '', version: '2', tools: [] }),
    recordNativeHook: async () => {},
  };
}

function wrapStorage(baseStorage, interceptOperation) {
  return {
    ...baseStorage,
    transaction(context, operation, txOptions) {
      return baseStorage.transaction(
        context,
        async (tx) => {
          const hooks = interceptOperation ? await interceptOperation(tx, txOptions) : undefined;
          const result = await operation(tx);
          if (hooks?.afterOperation) await hooks.afterOperation(result);
          return result;
        },
        txOptions,
      );
    },
  };
}

async function readSessions(storage, conversationId) {
  return storage.transaction(
    owner,
    async (tx) => (await tx.get('conversation-runtime-sessions', conversationId))?.value ?? [],
    { isolation: 'occ' },
  );
}

test('selectRuntime returns immediately during slow createSession and first turn reuses prewarmed session', async (t) => {
  const storage = await openSqliteStorage({ dataRoot: await testDirectory('hh-prewarm-fast-') });
  const createStarted = Promise.withResolvers();
  const createGate = Promise.withResolvers();
  const runtimes = createFakeRuntimes({
    async onCreateSession() {
      createStarted.resolve();
      await createGate.promise;
    },
  });
  const bundle = createRuntimeConversationService({
    storage,
    runtimes,
    runtimeProfileId: 'codex',
    pollIntervalMs: 10,
  });
  t.after(async () => {
    createGate.resolve();
    await bundle.close();
    await storage.close();
  });

  const main = await bundle.conversations.main(owner);
  const selected = await bundle.chat.selectRuntime(owner, main.conversationId, {
    profileId: 'codex',
    model: { id: 'mA' },
  });
  assert.equal(selected.profileId, 'codex');
  assert.equal(runtimes.createSessionCalls.length, 0);

  await createStarted.promise;
  createGate.resolve();
  await eventually(async () => (await readSessions(storage, main.conversationId)).length === 1);

  await bundle.chat.append(owner, {
    conversationId: main.conversationId,
    clientMessageId: 'turn-1',
    text: 'hello prewarm',
  });
  await eventually(
    async () => (await bundle.chat.get(owner, main.conversationId)).status === 'succeeded',
  );
  assert.equal(runtimes.createSessionCalls.length, 1);
  assert.equal(runtimes.sentCalls.length, 1);
});

test('switching runtime during in-flight prewarm closes stale session and writes zero stale rows', async (t) => {
  const storage = await openSqliteStorage({
    dataRoot: await testDirectory('hh-prewarm-supersede-'),
  });
  const startedA = Promise.withResolvers();
  const gateA = Promise.withResolvers();
  const errors = [];
  const runtimes = createFakeRuntimes({
    async onCreateSession(input, idx) {
      if (idx === 0) {
        startedA.resolve();
        await gateA.promise;
        return {
          runtimeSessionId: 'session-A',
          nativeSessionId: 'native-A',
          kind: 'codex',
          state: 'ready',
        };
      }
      return {
        runtimeSessionId: `session-B-${idx}`,
        nativeSessionId: `native-B-${idx}`,
        kind: input.context?.runtime?.model?.id === 'mB' ? 'pi' : 'codex',
        state: 'ready',
      };
    },
  });
  const bundle = createRuntimeConversationService({
    storage,
    runtimes,
    runtimeProfileId: 'codex',
    pollIntervalMs: 10,
    onRuntimeError: (_ctx, err) => errors.push(err),
  });
  t.after(async () => {
    gateA.resolve();
    await bundle.close();
    await storage.close();
  });

  const main = await bundle.conversations.main(owner);
  await bundle.chat.selectRuntime(owner, main.conversationId, {
    profileId: 'codex',
    model: { id: 'mA' },
  });
  await startedA.promise;

  await bundle.chat.selectRuntime(owner, main.conversationId, { profileId: 'codex', model: null });
  gateA.resolve();
  await eventually(() => runtimes.closedSessions.includes('session-A'));
  assert.deepEqual(await readSessions(storage, main.conversationId), []);
  assert.equal(errors.length, 0);

  await bundle.chat.selectRuntime(owner, main.conversationId, {
    profileId: 'pi',
    model: { id: 'mB' },
  });
  await bundle.chat.append(owner, {
    conversationId: main.conversationId,
    clientMessageId: 'turn-b',
    text: 'use B',
  });
  await eventually(
    async () => (await bundle.chat.get(owner, main.conversationId)).status === 'succeeded',
  );
  assert.equal((await readSessions(storage, main.conversationId))[0].profileId, 'pi');
});

test('post-callback-pre-commit out-of-band selection mutation triggers ReadSet conflict and close() drains prewarm', async (t) => {
  // 1. Out-of-band selection mutation causes ReadSet revision_conflict with zero stale writes.
  const baseStorage = await openSqliteStorage({ dataRoot: await testDirectory('hh-post-cb-occ-') });
  const reached = Promise.withResolvers();
  const allowCommit = Promise.withResolvers();
  let pausedOnce = false;
  const storage = wrapStorage(baseStorage, async (tx) => {
    const origPut = tx.put.bind(tx);
    let wrote = false;
    tx.put = async (col, input) => {
      if (!pausedOnce && col === 'conversation-runtime-sessions') wrote = true;
      return origPut(col, input);
    };
    return {
      async afterOperation() {
        if (wrote && !pausedOnce) {
          pausedOnce = true;
          reached.resolve();
          await allowCommit.promise;
        }
      },
    };
  });
  const runtimes = createFakeRuntimes({
    async onCreateSession(_input, idx) {
      return {
        runtimeSessionId: `session-${idx}`,
        nativeSessionId: `native-${idx}`,
        kind: idx === 0 ? 'codex' : 'pi',
        state: 'ready',
      };
    },
  });
  const bundle = createRuntimeConversationService({
    storage,
    runtimes,
    runtimeProfileId: 'codex',
    pollIntervalMs: 10,
  });
  t.after(async () => {
    allowCommit.resolve();
    await bundle.close();
    await baseStorage.close();
  });

  const main = await bundle.conversations.main(owner);
  await bundle.chat.selectRuntime(owner, main.conversationId, {
    profileId: 'codex',
    model: { id: 'mA' },
  });
  await reached.promise;

  await baseStorage.transaction(
    owner,
    async (tx) => {
      const cur = await tx.get('agent-runtime-selection', 'default');
      await tx.put('agent-runtime-selection', {
        id: 'default',
        expectedRevision: cur?.revision ?? null,
        value: { profileId: 'pi', model: { id: 'mB' }, permission: 'ask' },
      });
    },
    { isolation: 'occ' },
  );
  allowCommit.resolve();
  await eventually(() => runtimes.closedSessions.includes('session-0'));
  assert.deepEqual(await readSessions(baseStorage, main.conversationId), []);
  assert.equal(runtimes.openSessions.size, 0);

  // 2. close() drains in-flight prewarm before closing sessions/conversations.
  const closeGate = Promise.withResolvers();
  const closeStarted = Promise.withResolvers();
  const storage2 = await openSqliteStorage({ dataRoot: await testDirectory('hh-close-drain-') });
  const rt2 = createFakeRuntimes({
    async onCreateSession() {
      closeStarted.resolve();
      await closeGate.promise;
      return {
        runtimeSessionId: 'session-drain',
        nativeSessionId: 'native-drain',
        kind: 'codex',
        state: 'ready',
      };
    },
  });
  const bundle2 = createRuntimeConversationService({
    storage: storage2,
    runtimes: rt2,
    runtimeProfileId: 'codex',
    pollIntervalMs: 10,
  });
  t.after(async () => {
    closeGate.resolve();
    await bundle2.close();
    await storage2.close();
  });
  const main2 = await bundle2.conversations.main(owner);
  await bundle2.chat.selectRuntime(owner, main2.conversationId, {
    profileId: 'codex',
    model: { id: 'mA' },
  });
  await closeStarted.promise;
  let closed = false;
  const closing = bundle2.close().then(() => {
    closed = true;
  });
  await new Promise((r) => setTimeout(r, 25));
  assert.equal(closed, false);
  closeGate.resolve();
  await closing;
  assert.equal(closed, true);
  assert.deepEqual(rt2.closedSessions, ['session-drain']);
});

test('concurrent foreground open() callers share one createSession and failed prewarm does not poison foreground turns', async (t) => {
  const storage = await openSqliteStorage({ dataRoot: await testDirectory('hh-fg-singleflight-') });
  let attempt = 0;
  const fgStarted = Promise.withResolvers();
  const fgGate = Promise.withResolvers();
  const errors = [];
  const runtimes = createFakeRuntimes({
    async onCreateSession() {
      attempt++;
      if (attempt === 1) throw new Error('prewarm_transient_failure');
      fgStarted.resolve();
      await fgGate.promise;
      return {
        runtimeSessionId: 'fg-shared',
        nativeSessionId: 'fg-native',
        kind: 'codex',
        state: 'ready',
      };
    },
  });
  const bundle = createRuntimeConversationService({
    storage,
    runtimes,
    runtimeProfileId: 'codex',
    pollIntervalMs: 10,
    onRuntimeError: (_ctx, entry) => errors.push(entry),
  });
  t.after(async () => {
    fgGate.resolve();
    await bundle.close();
    await storage.close();
  });

  const main = await bundle.conversations.main(owner);
  await bundle.chat.selectRuntime(owner, main.conversationId, {
    profileId: 'codex',
    model: { id: 'mA' },
  });
  await eventually(() => errors.length === 1);

  const req = (suffix) => ({
    owner: { kind: 'conversation', conversationId: main.conversationId },
    requestKey: `turn-${suffix}`,
    triggerMessageId: `msg-${suffix}`,
    triggerText: `hello ${suffix}`,
    runtimeProfileId: 'codex',
    sessionPolicy: 'reuse_main',
    context: {
      scope: owner.scope,
      owner: { kind: 'conversation', conversationId: main.conversationId },
      inputVersions: {},
      instruction: `hello ${suffix}`,
      runtime: { model: { id: 'mA' }, permission: 'auto' },
    },
  });
  const s1 = bundle.execution.submit(owner, req('1'));
  const s2 = bundle.execution.submit(owner, req('2'));
  await fgStarted.promise;
  fgGate.resolve();
  const [r1, r2] = await Promise.all([s1, s2]);
  assert.equal(r1.binding.bindingId, 'fg-shared');
  assert.equal(r2.binding.bindingId, 'fg-shared');
  assert.equal(attempt, 2);
});
