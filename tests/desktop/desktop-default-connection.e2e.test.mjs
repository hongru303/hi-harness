import { piInstallations } from '../fixtures/pi-cli.mjs';
import assert from 'node:assert/strict';
import { appendFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { test } from 'node:test';
import { assembleRuntime } from '../../apps/runtime-service/dist/bootstrap/runtime.js';
import { createChatClient } from '../../packages/client-sdk/dist/index.js';
import { startGateway } from '../../packages/gateway/dist/index.js';
import { openSqliteStorage } from '../../plugins/storage/sqlite/dist/index.js';
import { createDiagnosticService } from '../../packages/diagnostics/dist/index.js';
import { configureLogging, resetLogging } from '../../packages/observability/dist/index.js';

const { unzipSync, strFromU8 } = createRequire(
  new URL('../../packages/diagnostics/package.json', import.meta.url),
)('fflate');

const owner = {
  scope: { tenantId: 'local', accountId: 'desktop', agentId: 'default' },
  principalId: 'desktop',
  requestId: 'desktop-readiness',
  traceId: 'desktop-readiness',
};

const codexAppServer = String.raw`
import { appendFileSync, existsSync, readFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
const [root, log, sessionFile, callToolFile] = process.argv.slice(2, 6);
const send = (frame) => console.log(JSON.stringify(frame));
const record = (frame) => appendFileSync(log, JSON.stringify({ pid: process.pid, ...frame }) + '\n');
let thread, turn, turnCount = 0;
createInterface({ input: process.stdin }).on('line', (line) => {
  const { id, method, params, result } = JSON.parse(line);
  const reply = (data) => send({ id, result: data });
  if (method === 'initialize') {
    const sidechat = params.clientInfo.name === 'hh-sidechat';
    record({ method, sidechat });
    if (sidechat) reply({ userAgent: 'codex/0.171.0' });
    else {
      process.stderr.write('fixture-native-stderr-must-not-escape');
      process.on('SIGTERM', () => {});
    }
    // Keep the default process alive and deliberately never answer its handshake.
  } else if (method === 'config/read') {
    reply({ config: {} });
  } else if (method === 'thread/start' || method === 'thread/resume' || method === 'thread/read') {
    thread = params.threadId ?? readFileSync(sessionFile, 'utf8');
    reply({ thread: { id: thread, cwd: root, path: null, status: { type: 'idle' }, turns: [] } });
  } else if (method === 'turn/start') {
    turn = 'sidechat-' + ++turnCount;
    record({ method, turn });
    reply({ turn: { id: turn } });
    send({ method: 'turn/started', params: { threadId: thread, turn: { id: turn } } });
    const waiting = setInterval(() => {
      if (!existsSync(callToolFile)) return;
      clearInterval(waiting);
      send({
        id: 'tool-' + turn, method: 'item/tool/call',
        params: { threadId: thread, turnId: turn, tool: 'read_probe', arguments: {}, callId: turn },
      });
    }, 15);
  } else if (id === 'tool-' + turn) {
    record({ method: 'tool-result', success: result?.success === true });
    send({ method: 'item/completed', params: {
      threadId: thread, turnId: turn,
      item: { id: turn, type: 'agentMessage', text: 'sidechat complete' },
    } });
    send({ method: 'turn/completed', params: { threadId: thread, turn: { id: turn, status: 'completed' } } });
  } else if (id !== undefined) reply({});
});
`;

function piModel(response, request, sequence) {
  const toolResult = request.messages.some(
    (message) => message.role === 'tool' && message.tool_call_id === 'pi-probe',
  );
  const alreadyCalled = request.messages.some((message) =>
    message.tool_calls?.some((tool) => tool.id === 'pi-probe'),
  );
  const call = !toolResult && !alreadyCalled;
  const chunk = {
    id: 'pi-response-' + sequence,
    object: 'chat.completion.chunk',
    created: 1,
    model: 'pi-fixture',
    choices: [
      {
        index: 0,
        delta: call
          ? {
              role: 'assistant',
              tool_calls: [
                {
                  id: 'pi-probe',
                  index: 0,
                  type: 'function',
                  function: { name: 'read_probe', arguments: '{}' },
                },
              ],
            }
          : { role: 'assistant', content: 'pi complete' },
        finish_reason: null,
      },
    ],
  };
  response.writeHead(200, { 'content-type': 'text/event-stream' });
  response.write('data: ' + JSON.stringify(chunk) + '\n\n');
  response.write(
    'data: ' +
      JSON.stringify({
        ...chunk,
        choices: [{ index: 0, delta: {}, finish_reason: call ? 'tool_calls' : 'stop' }],
      }) +
      '\n\n',
  );
  response.end('data: [DONE]\n\n');
}

test(
  'desktop catalog and Pi tools work during a hung Codex handshake and an isolated retry',
  { timeout: 90_000 },
  async (t) => {
    const root = await mkdtemp(join(tmpdir(), 'hh-desktop-default-'));
    const rpcFile = join(root, 'codex.mjs');
    const logFile = join(root, 'rpc.jsonl');
    const runtimeLog = join(root, 'runtime.log');
    const reportFrom = new Date(Date.now() - 1000).toISOString();
    const sessionFile = join(root, 'collision-id');
    const callToolFile = join(root, 'sidechat-tool');
    const runtimeFile = join(root, 'runtimes.json');
    await writeFile(rpcFile, codexAppServer);
    await writeFile(logFile, '');
    const access = [];
    configureLogging({
      sink(line) {
        if (line.includes('"event":"runtime.codex.default_startup"'))
          appendFileSync(runtimeLog, line + '\n');
        if (line.includes('"event":"http.request"'))
          access.push(JSON.parse(line.slice(line.indexOf('[{') + 1, -1)));
      },
    });
    t.after(resetLogging);
    await writeFile(
      runtimeFile,
      JSON.stringify({
        profiles: [
          {
            profileId: 'codex',
            requireConnection: true,
            kind: 'codex',
            cwd: root,
            codexHome: root,
            scope: owner.scope,
            command: process.execPath,
            commandArgs: [rpcFile, root, logFile, sessionFile, callToolFile],
          },
          { profileId: 'pi', kind: 'pi', cwd: root },
        ],
      }),
    );
    let assembled;
    let gateway;
    let storage;
    const modelRequests = [];
    const provider = createServer(async (request, response) => {
      const body = JSON.parse(Buffer.concat(await Array.fromAsync(request)).toString());
      modelRequests.push(body);
      piModel(response, body, modelRequests.length);
    });
    const rpcEvents = async () =>
      (await readFile(logFile, 'utf8')).trim().split('\n').filter(Boolean).map(JSON.parse);
    const defaultStarts = async () =>
      (await rpcEvents()).filter((event) => event.method === 'initialize' && !event.sidechat);
    await new Promise((resolve) => provider.listen(0, '127.0.0.1', resolve));
    t.after(async () => {
      await assembled?.close();
      await gateway?.close();
      await storage?.close();
      provider.closeAllConnections();
      await new Promise((resolve) => provider.close(resolve));
      await rm(root, { recursive: true, force: true });
    });
    const calls = [];
    const probe = {
      list: async () => [
        {
          name: 'read_probe',
          description: 'Read the host probe',
          inputSchema: { type: 'object', properties: {} },
        },
      ],
      async invoke(request, call) {
        calls.push(call);
        assert.deepEqual(request.scope, owner.scope);
        return { callId: call.callId, isError: false, output: { probeRunId: call.origin?.runId } };
      },
    };
    storage = await openSqliteStorage({ dataRoot: root });
    assembled = await assembleRuntime(storage, owner, runtimeFile, {
      harnessInstallations: piInstallations,
      storage,
      sharedProfiles: true,
      backgroundSubagentRecovery: true,
      conversationModelUpgrade: {
        id: 'fixture-upgrade',
        matches: (model) => model.id === 'legacy-model',
        async select(_kind, catalog) {
          return (await catalog())[0];
        },
      },
      models: {
        providers: {
          fixture: {
            id: 'fixture',
            model: 'pi-fixture',
            protocol: 'chat-completions',
            baseUrl: 'http://127.0.0.1:' + provider.address().port + '/v1',
            parameters: {},
          },
        },
      },
      createConversationIntegration: () => ({
        tools: probe,
        sidechatToolNames: ['read_probe'],
        snapshotData: async () => ({}),
        excludedTools: () => [],
        resume: async () => {},
        isIdle: () => true,
        close: async () => {},
      }),
    });
    const defaultStatusReads = [];
    const desktopDefaultStatus = assembled.runtimes.desktopDefaultStatus;
    assembled.runtimes.desktopDefaultStatus = (context, profileId) => {
      defaultStatusReads.push(profileId);
      return desktopDefaultStatus(context, profileId);
    };
    gateway = await startGateway(
      { host: '127.0.0.1', port: 0 },
      {
        conversations: assembled.queue,
        services: {
          conversations: assembled.conversations,
          runtimes: assembled.runtimes,
          tools: assembled.tools,
        },
        authenticate: async (token) =>
          token === 'desktop'
            ? owner
            : { ...owner, scope: { ...owner.scope, accountId: 'other' }, principalId: 'other' },
        status: { protocolVersion: 1, persistence: 'sqlite', execution: 'external' },
      },
    );
    const request = async (path, method = 'GET', body) => {
      const response = await fetch(gateway.url + path, {
        method,
        headers: { authorization: 'Bearer desktop', 'content-type': 'application/json' },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        signal: AbortSignal.timeout(
          path.endsWith('/default-connection') || path.endsWith('?kind=codex') ? 45_000 : 20_000,
        ),
      });
      const result = await response.json();
      assert.equal(response.status, 200, JSON.stringify(result));
      return result;
    };
    const client = createChatClient({ request });
    const savedMain = await assembled.queue.main(owner);
    await assembled.queue.selectProfile(owner, savedMain.conversationId, 'codex', {
      id: 'legacy-model',
    });
    await assembled.queue.resume(owner);
    assert.equal((await client.mainConversation()).runtimeModel.id, 'legacy-model');
    assert.deepEqual(await defaultStarts(), []);
    const initialStatusReads = defaultStatusReads.length;
    const piOnly = await client.profiles(undefined, true, 'pi');
    assert.deepEqual(
      piOnly.map(({ profileId, availability }) => [profileId, availability]),
      [['pi', 'ready']],
    );
    assert.equal(defaultStatusReads.length, initialStatusReads);
    assert.deepEqual(await defaultStarts(), []);
    const first = await client.profiles(undefined, true);
    assert.deepEqual(
      first.map(({ profileId, availability }) => [profileId, availability]),
      [
        ['codex', 'unavailable'],
        ['pi', 'ready'],
      ],
    );
    await client.profiles(undefined, true);
    assert.deepEqual(await defaultStarts(), []);
    const forbidden = await fetch(gateway.url + '/v1/runtime-profiles/codex/default-connection', {
      method: 'POST',
      headers: { authorization: 'Bearer other', 'content-type': 'application/json' },
      body: '{"retry":true}',
    });
    assert.equal(forbidden.status, 403);

    const activation = client.startDesktopDefault(false);
    const [old] = await t.waitFor(
      async () => {
        const attempts = await defaultStarts();
        assert.equal(attempts.length, 1);
        return attempts;
      },
      { timeout: 5000, interval: 25 },
    );
    const pending = await client.profiles(undefined, true);
    assert.equal(pending[0].recovering, true);
    assert.equal(pending[1].availability, 'ready');
    assert.deepEqual(await client.profiles(undefined, true), pending);
    assert.equal((await defaultStarts()).length, 1);
    const readsBeforePi = defaultStatusReads.length;
    assert.deepEqual(await client.profiles(undefined, true, 'pi'), piOnly);
    assert.equal(defaultStatusReads.length, readsBeforePi);
    let strongCheckSettled = false;
    const strongCheck = client.profiles('codex').then((profiles) => {
      strongCheckSettled = true;
      return profiles;
    });

    const [pi] = await client.models('pi');
    assert.equal(pi.id, 'pi-fixture');
    const main = await client.main('pi');
    assert.equal(main.model.id, pi.id);
    await client.send(main.conversationId, 'Run the Pi probe', 'pi-first');
    const piRun = await t.waitFor(
      async () => {
        assert.ok(calls[0]?.origin, 'Pi tool call must have a live product Run');
        const detail = await client.run(main.conversationId, calls[0].origin.runId);
        assert.equal(detail.status, 'succeeded', JSON.stringify(detail));
        return detail;
      },
      { timeout: 8000, interval: 50 },
    );
    const mainAfterPi = await client.get(main.conversationId);
    assert.ok(mainAfterPi.nativeSessionId);
    await writeFile(sessionFile, mainAfterPi.nativeSessionId);
    assert.equal(process.kill(old.pid, 0), true);
    assert.equal(strongCheckSettled, false);
    assert.ok(JSON.stringify(piRun.messages).includes('read_probe'));
    assert.ok(
      modelRequests.some((request) =>
        request.messages.some(
          (message) => message.role === 'tool' && message.content.includes(piRun.runId),
        ),
      ),
    );
    assert.equal(calls[0].origin.runtimeKind, 'pi');
    assert.equal(calls[0].origin.conversationId, main.conversationId);
    assert.equal(calls[0].origin.runId, piRun.runId);

    const sidechat = await client.createHistoryDraft('codex', 'codex-sidechat');
    await client.send(sidechat.conversationId, 'Run the sidechat probe', 'sidechat-message');
    const writer = await t.waitFor(
      async () => {
        const event = (await rpcEvents()).find((entry) => entry.method === 'turn/start');
        assert.ok(event, 'the sidechat writer must be active before retry');
        return event;
      },
      { timeout: 5000, interval: 25 },
    );

    const failedActivation = await activation;
    assert.equal(failedActivation.availability, 'unavailable');
    assert.equal(failedActivation.connectionFailure, 'driver_unavailable');
    assert.ok(
      access.some(
        (entry) =>
          entry.route === '/v1/runtime-profiles/codex/default-connection' &&
          entry.connectionTrigger === 'activation' &&
          entry.connectionOutcome === 'unavailable' &&
          entry.connectionFailure === 'driver_unavailable' &&
          entry.rtMs >= 0,
      ),
    );
    assert.equal((await strongCheck)[0].availability, 'unavailable');
    assert.equal((await client.profiles(undefined, true))[0].recovering, undefined);
    const retries = [client.startDesktopDefault(true), client.startDesktopDefault(true)];
    const [, replacement] = await t.waitFor(
      async () => {
        const attempts = await defaultStarts();
        assert.equal(attempts.length, 2);
        return attempts;
      },
      { timeout: 5000, interval: 25 },
    );
    assert.throws(() => process.kill(old.pid, 0), { code: 'ESRCH' });
    assert.equal(process.kill(replacement.pid, 0), true);
    assert.equal((await client.profiles(undefined, true))[0].recovering, true);

    await writeFile(callToolFile, '');
    const sideRun = await t.waitFor(
      async () => {
        const snapshot = await client.get(sidechat.conversationId);
        assert.equal(snapshot.status, 'succeeded', JSON.stringify(snapshot));
        return snapshot;
      },
      { timeout: 5000, interval: 50 },
    );
    assert.equal(sideRun.nativeSessionId, mainAfterPi.nativeSessionId);
    assert.equal(calls[1].origin.runtimeKind, 'codex');
    assert.equal(calls[1].origin.conversationId, sidechat.conversationId);
    assert.equal(calls[1].origin.runId, sideRun.runId);
    const events = await rpcEvents();
    assert.deepEqual(
      events.find((event) => event.method === 'tool-result'),
      {
        pid: writer.pid,
        method: 'tool-result',
        success: true,
      },
    );
    assert.equal((await defaultStarts()).length, 2);
    assert.equal(process.kill(replacement.pid, 0), true);

    // Exercise shutdown during the second handshake without waiting for another timeout.
    await assembled.runtimes.release(owner, 'codex');
    assert.throws(() => process.kill(replacement.pid, 0), { code: 'ESRCH' });
    for (const result of await Promise.all(retries))
      assert.equal(result.availability, 'unavailable');

    const report = await createDiagnosticService({ storage, logPath: runtimeLog }).export(owner, {
      from: reportFrom,
      to: new Date(Date.now() + 1000).toISOString(),
    });
    const logs = strFromU8(unzipSync(Buffer.from(report.archiveBase64, 'base64'))['runtime.log']);
    assert.doesNotMatch(logs, /fixture-native-stderr-must-not-escape|codex\.mjs|sidechat-tool/);
    const marks = logs
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line.slice(line.indexOf('[{') + 1, -1)));
    const ids = marks.filter((mark) => mark.phase === 'attempt_started');
    assert.deepEqual(
      ids.map((mark) => mark.trigger),
      ['activation', 'retry'],
    );
    const activationMarks = marks.filter((mark) => mark.attemptId === ids[0].attemptId);
    assert.ok(
      activationMarks.some((mark) => mark.phase === 'process_spawned' && mark.pid === old.pid),
    );
    assert.ok(activationMarks.some((mark) => mark.phase === 'initialize_written'));
    assert.ok(!activationMarks.some((mark) => mark.phase === 'initialize_reply'));
    const timeout = activationMarks.find((mark) => mark.phase === 'driver_failed');
    assert.equal(timeout.outcome, 'deadline');
    assert.equal(timeout.stdoutBytes, 0);
    assert.ok(timeout.stderrBytes > 0);
    assert.ok(
      activationMarks.every((mark) => Number.isInteger(mark.elapsedMs) && mark.elapsedMs >= 0),
    );
    assert.ok(
      activationMarks.some(
        (mark) =>
          mark.phase === 'process_exited' &&
          (mark.signal === 'SIGKILL' || (process.platform === 'win32' && mark.exitCode === 0)),
      ),
    );
    assert.ok(
      marks.findIndex((mark) => mark.attemptId === ids[0].attemptId && mark.phase === 'reaped') <
        marks.findIndex(
          (mark) => mark.attemptId === ids[1].attemptId && mark.phase === 'process_spawned',
        ),
    );
  },
);

test('the retired attempt closes a late resource before either retry can open the same key', async (t) => {
  const { createRuntimeHost } = await import('../../packages/runtime/dist/index.js');
  const resourceArrived = Promise.withResolvers();
  const closeStarted = Promise.withResolvers();
  const processExited = Promise.withResolvers();
  const firstCreated = Promise.withResolvers();
  let attempts = 0;
  let oldCloses = 0;
  let selectedOpens = 0;
  let selectedCloses = 0;
  const profile = { profileId: 'codex', hostId: 'local', kind: 'codex' };
  const selection = {
    conversationId: 'configured-conversation',
    model: { id: 'configured-model', configurationId: 'fixture' },
  };
  const first = {
    harness: {},
    async close() {
      oldCloses++;
      closeStarted.resolve();
      await processExited.promise;
    },
  };
  const host = createRuntimeHost(
    {
      systemPrompt: '',
      tools: { list: async () => [] },
      modelRegistry: {
        resolve: async () => ({
          model: {
            id: 'configured-model',
            provider: 'fixture',
            baseUrl: 'http://127.0.0.1',
          },
        }),
      },
      async bindRuntime() {
        return {
          adapter: { capabilities: async () => ({ kind: 'codex' }) },
          idle: () => true,
          resolveToolOrigin: () => null,
          close: async () => {},
        };
      },
    },
    [
      {
        ...profile,
        desktopDefaultConnection: true,
        async create({ model }) {
          if (model) {
            selectedOpens++;
            return {
              harness: {},
              close: async () => {
                selectedCloses++;
              },
            };
          }
          if (++attempts === 1) {
            firstCreated.resolve();
            return resourceArrived.promise;
          }
          return {
            harness: { describe: async () => ({ availability: 'ready' }), mount() {} },
            close: async () => {},
          };
        },
      },
    ],
  );
  t.after(async () => {
    resourceArrived.resolve(first);
    processExited.resolve();
    await host.close();
  });
  const start = host.startDesktopDefault(owner, 'codex', false);
  await firstCreated.promise;
  const release = host.release(owner, 'codex');
  assert.equal(host.desktopDefaultStatus(owner, 'codex').recovering, undefined);
  assert.equal((await start).availability, 'unavailable');
  const retries = [
    host.startDesktopDefault(owner, 'codex', true),
    host.startDesktopDefault(owner, 'codex', true),
  ];
  const selected = await host.acquire(owner, profile, selection);
  resourceArrived.resolve(first);
  await closeStarted.promise;
  assert.equal(oldCloses, 1);
  assert.equal(attempts, 1);
  processExited.resolve();
  await release;
  for (const status of await Promise.all(retries)) assert.equal(status.availability, 'ready');
  assert.equal(attempts, 2);
  assert.equal(await host.acquire(owner, profile, selection), selected);
  assert.equal(selectedOpens, 1);
  assert.equal(selectedCloses, 0);
  assert.equal((await host.startDesktopDefault(owner, 'codex', true)).availability, 'ready');
  assert.equal(attempts, 2);
});

test('the default child starts during catalog preparation and shutdown can abandon a pending catalog', async (t) => {
  const { createRuntimeHost } = await import('../../packages/runtime/dist/index.js');
  const catalog = Promise.withResolvers();
  const firstSpawn = Promise.withResolvers();
  const firstDescribe = Promise.withResolvers();
  const secondSpawn = Promise.withResolvers();
  let opened = 0;
  let mounts = 0;
  let closed = 0;
  const host = createRuntimeHost(
    {
      systemPrompt: '',
      tools: { list: () => catalog.promise },
      async bindRuntime() {
        return {
          adapter: { capabilities: async () => ({ kind: 'codex' }) },
          close: async () => {},
        };
      },
    },
    [
      {
        profileId: 'codex',
        hostId: 'local',
        kind: 'codex',
        desktopDefaultConnection: true,
        async create(input) {
          assert.ok(input.startup);
          const first = ++opened === 1;
          (first ? firstSpawn : secondSpawn).resolve();
          return {
            harness: {
              async describe() {
                if (first) firstDescribe.resolve();
                return { availability: 'ready' };
              },
              mount() {
                mounts++;
              },
            },
            async close() {
              closed++;
            },
          };
        },
      },
    ],
  );
  t.after(async () => {
    catalog.resolve([]);
    await host.close();
  });
  const start = host.startDesktopDefault(owner, 'codex', false);
  await firstSpawn.promise;
  await firstDescribe.promise;
  const pendingRead = assert.rejects(host.readSubagentResult(owner, 'codex', 'child'));
  assert.equal(host.desktopDefaultStatus(owner, 'codex').recovering, true);
  assert.equal(mounts, 0);
  await host.release(owner, 'codex');
  assert.equal(closed, 1);
  assert.equal((await start).availability, 'unavailable');
  await pendingRead;
  const retry = host.startDesktopDefault(owner, 'codex', true);
  await secondSpawn.promise;
  catalog.resolve([]);
  assert.equal((await retry).availability, 'ready');
  assert.equal(opened, 2);
  assert.equal(mounts, 1);
});

test(
  'old catalog probes on cold start and an existing chat keeps its thread across Codex reconnects',
  { timeout: 30_000 },
  async (t) => {
    const root = await mkdtemp(join(tmpdir(), 'hh-desktop-reconnect-'));
    const rpcFile = join(root, 'codex.mjs');
    const rpcLog = join(root, 'rpc.jsonl');
    const runtimeFile = join(root, 'runtimes.json');
    await writeFile(rpcLog, '');
    await writeFile(
      rpcFile,
      String.raw`
import { appendFileSync, existsSync } from 'node:fs';
import { createInterface } from 'node:readline';
const [log, entry] = process.argv.slice(2);
let thread;
let count = 0;
const send = (message) => console.log(JSON.stringify(message));
createInterface({ input: process.stdin }).on('line', async (line) => {
  const { id, method, params } = JSON.parse(line);
  const reply = (result) => send({ id, result });
  if (id === undefined) return;
  const input = params.input?.[0]?.text;
  const turnLabel = typeof input === 'string' ? [...input.matchAll(/Reply to (first|second|third|fourth|fifth)/g)].at(-1)?.[1] : undefined;
  appendFileSync(log, JSON.stringify({ pid: process.pid, entry, method, thread: params.threadId, turnLabel }) + '\n');
  switch (method) {
    case 'initialize': return reply({ userAgent: 'codex/0.171.0' });
    case 'model/list': return reply({ data: [{ model: 'fixture', displayName: 'Fixture', isDefault: true }] });
    case 'account/read': return reply({ requiresOpenaiAuth: false });
    case 'config/read': return reply({ config: { model: 'fixture' } });
    case 'thread/start':
      thread = 'fixture-thread';
      return reply({ thread: { id: thread }, model: 'fixture' });
    case 'thread/resume':
      thread = params.threadId;
      return reply({ thread: { id: thread }, model: 'fixture' });
    case 'thread/read':
      return reply({ thread: { id: params.threadId, cwd: process.cwd(), status: { type: 'idle' }, turns: [] } });
    case 'turn/start': {
      if (thread !== params.threadId) throw new Error('Thread was not attached to this process');
      const turnId = String(process.pid) + '-' + ++count;
      reply({ turn: { id: turnId } });
      send({ method: 'turn/started', params: { threadId: thread, turn: { id: turnId } } });
      if (turnLabel === 'fourth')
        while (!existsSync(log + '.finish')) await new Promise(resolve => setTimeout(resolve, 20));
      send({ method: 'item/completed', params: { threadId: thread, turnId, item: { type: 'agentMessage', id: turnId, text: 'fixture answer' } } });
      return send({ method: 'turn/completed', params: { threadId: thread, turn: { id: turnId, status: 'completed' } } });
    }
    default: return reply({});
  }
});
`,
    );
    await writeFile(
      runtimeFile,
      JSON.stringify({
        profiles: [
          {
            profileId: 'codex',
            requireConnection: true,
            kind: 'codex',
            cwd: root,
            codexHome: root,
          },
        ],
      }),
    );
    const storage = await openSqliteStorage({ dataRoot: root });
    let assembled;
    let gateway;
    const access = [];
    configureLogging({
      sink(line) {
        if (line.includes('"event":"http.request"'))
          access.push(JSON.parse(line.slice(line.indexOf('[{') + 1, -1)));
      },
    });
    t.after(async () => {
      resetLogging();
      await gateway?.close();
      await assembled?.close();
      await storage.close();
      await rm(root, { recursive: true, force: true });
    });
    let entry = 'A';
    assembled = await assembleRuntime(storage, owner, runtimeFile, {
      storage,
      sharedProfiles: true,
      harnessInstallations: {
        discover: async () => ({ command: process.execPath, args: [rpcFile, rpcLog, entry] }),
      },
      backgroundSubagentRecovery: true,
    });
    gateway = await startGateway(
      { host: '127.0.0.1', port: 0 },
      {
        conversations: assembled.queue,
        services: { conversations: assembled.conversations, runtimes: assembled.runtimes },
        authenticate: async () => owner,
        status: { protocolVersion: 1, persistence: 'sqlite', execution: 'external' },
      },
    );
    const request = async (path, method = 'GET', body) => {
      const response = await fetch(gateway.url + path, {
        method,
        headers: { authorization: 'Bearer desktop', 'content-type': 'application/json' },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        signal: AbortSignal.timeout(8_000),
      });
      assert.equal(response.status, 200);
      return response.json();
    };
    const client = createChatClient({ request });
    const events = async () =>
      (await readFile(rpcLog, 'utf8')).trim().split('\n').filter(Boolean).map(JSON.parse);
    const defaultStatus = async () => (await client.profiles('codex', true))[0];
    assert.equal((await defaultStatus()).availability, 'unavailable');
    assert.deepEqual(await events(), []);
    assert.equal((await client.profiles('codex'))[0].availability, 'ready');
    const main = await client.main('codex');
    const send = async (id) => {
      let last;
      await client.send(main.conversationId, 'Reply to ' + id, id);
      return t
        .waitFor(
          async () => {
            const chat = (last = await client.get(main.conversationId));
            const message = chat.messages.find((message) => message.clientMessageId === id);
            assert.ok(message?.runId);
            const run = await client.run(main.conversationId, message.runId);
            assert.equal(run.status, 'succeeded');
            return chat;
          },
          { timeout: 5000, interval: 25 },
        )
        .catch(async (error) => {
          throw new Error(
            'Failed turn ' +
              id +
              ' (' +
              last?.status +
              '): ' +
              JSON.stringify({
                events: await events(),
                messages: last?.messages.map(({ text, clientMessageId, runId }) => ({
                  text,
                  clientMessageId,
                  runId,
                })),
              }),
            { cause: error },
          );
        });
    };
    const stop = async () => {
      const starts = (await events()).filter(({ method }) => method === 'initialize');
      process.kill(starts.at(-1).pid, 'SIGTERM');
      await t.waitFor(async () =>
        assert.equal((await defaultStatus()).connectionFailure, 'transport_closed'),
      );
    };
    const first = await send('first');
    await stop();
    const retries = await Promise.all([
      client.startDesktopDefault(true),
      client.startDesktopDefault(true),
    ]);
    assert.deepEqual(
      retries.map(({ availability }) => availability),
      ['ready', 'ready'],
    );
    const second = await send('second');
    await stop();
    const third = await send('third');
    assert.equal(first.nativeSessionId, second.nativeSessionId);
    assert.equal(first.nativeSessionId, third.nativeSessionId);
    const recorded = await events();
    assert.equal(recorded.filter(({ method }) => method === 'thread/start').length, 1);
    const sends = recorded.filter(({ method, turnLabel }) => method === 'turn/start' && turnLabel);
    assert.deepEqual(
      [...new Set(sends.map(({ turnLabel }) => turnLabel))],
      ['first', 'second', 'third'],
    );
    assert.equal(new Set(sends.map(({ pid }) => pid)).size, 3);
    for (const { pid, thread } of sends.slice(1)) {
      const attached = recorded.findIndex(
        (entry) => entry.pid === pid && entry.method === 'thread/resume',
      );
      assert.ok(
        attached >= 0 &&
          attached <
            recorded.findIndex((entry) => entry.pid === pid && entry.method === 'turn/start'),
      );
      assert.equal(recorded[attached].thread, thread);
    }
    const fourth = send('fourth');
    await t.waitFor(async () =>
      assert.ok(
        (await events()).some((e) => e.method === 'turn/start' && e.turnLabel === 'fourth'),
      ),
    );
    entry = 'B';
    await assembled.runtimes.invalidateManagedEntry('codex');
    await writeFile(rpcLog + '.finish', '');
    await fourth;
    const fifth = await send('fifth');
    assert.ok(fifth.messages.some((message) => message.clientMessageId === 'first'));
    const switched = (await events()).filter((e) => e.method === 'turn/start');
    const a = switched.filter((e) => e.turnLabel === 'fourth');
    const b = switched.filter((e) => e.turnLabel === 'fifth');
    assert.deepEqual([...new Set(a.map((e) => e.entry))], ['A']);
    assert.deepEqual([...new Set(b.map((e) => e.entry))], ['B']);
    assert.notEqual(a.at(-1).pid, b.at(-1).pid);
    const route = '/v1/runtime-profiles/codex/default-connection';
    const invalid = await fetch(gateway.url + route, {
      method: 'POST',
      headers: { authorization: 'Bearer desktop', 'content-type': 'application/json' },
      body: '{}',
    });
    assert.equal(invalid.status, 400);
    const logs = access.filter((entry) => entry.route === route);
    assert.equal(
      logs.filter(
        (entry) => entry.connectionTrigger === 'retry' && entry.connectionOutcome === 'ready',
      ).length,
      2,
    );
    assert.ok(logs.some((entry) => entry.status === 400 && entry.errorCode === 'invalid_input'));
    assert.ok(logs.every((entry) => typeof entry.rtMs === 'number' && entry.rtMs >= 0));
  },
);

test('a hung tool catalog times out, reaps its child, and lets retry use a fresh catalog', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { createRuntimeHost } = await import('../../packages/runtime/dist/index.js');
  const entered = Promise.withResolvers();
  const unopenedCatalog = Promise.withResolvers();
  let reads = 0;
  let children = 0;
  let reaped = 0;
  const host = createRuntimeHost(
    {
      systemPrompt: '',
      tools: { list: async () => (++reads === 1 ? unopenedCatalog.promise : []) },
      async bindRuntime() {
        return {
          adapter: { capabilities: async () => ({ kind: 'codex' }) },
          close: async () => {},
        };
      },
    },
    [
      {
        profileId: 'codex',
        hostId: 'local',
        kind: 'codex',
        desktopDefaultConnection: true,
        async create() {
          assert.equal(children++, reaped);
          return {
            harness: {
              async describe() {
                entered.resolve();
                return { availability: 'ready' };
              },
              mount() {},
            },
            async close() {
              reaped++;
            },
          };
        },
      },
    ],
  );
  t.after(async () => {
    unopenedCatalog.resolve([]);
    await host.close();
  });
  const activation = host.startDesktopDefault(owner, 'codex', false);
  await entered.promise;
  assert.equal(host.desktopDefaultStatus(owner, 'codex').recovering, true);
  t.mock.timers.tick(40_000);
  assert.equal((await activation).connectionFailure, 'startup_deadline');
  assert.equal((await host.startDesktopDefault(owner, 'codex', true)).availability, 'ready');
  assert.equal(children, 2);
  assert.equal(reaped, 1);
});
