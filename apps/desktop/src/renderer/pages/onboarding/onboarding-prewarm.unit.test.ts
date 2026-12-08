import assert from 'node:assert/strict';
import test, { after, before } from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { runtimeKinds, type ChatProfile, type RuntimeKind } from '@hh/contracts';

const originalWindow = Object.getOwnPropertyDescriptor(globalThis, 'window');
const originalBroadcastChannel = Object.getOwnPropertyDescriptor(globalThis, 'BroadcastChannel');

let beginAgentScan: typeof import('./onboarding.js').beginAgentScan;
let maybePrewarmStep2Codex: typeof import('./onboarding.js').maybePrewarmStep2Codex;
let resolveSetupProfile: typeof import('./setup-after-harness.js').resolveSetupProfile;
let prewarmSetupCodex: typeof import('./setup-after-harness.js').prewarmSetupCodex;

before(async () => {
  Object.defineProperties(globalThis, {
    window: {
      configurable: true,
      value: {
        addEventListener() {},
        removeEventListener() {},
        dispatchEvent() {},
        localStorage: { getItem: () => null },
        location: { origin: 'http://localhost', reload() {} },
      },
    },
    BroadcastChannel: { configurable: true, value: undefined },
  });
  ({ beginAgentScan, maybePrewarmStep2Codex } = await import('./onboarding.js'));
  ({ resolveSetupProfile, prewarmSetupCodex } = await import('./setup-after-harness.js'));
});

after(() => {
  if (originalWindow) Object.defineProperty(globalThis, 'window', originalWindow);
  else Reflect.deleteProperty(globalThis, 'window');
  if (originalBroadcastChannel) {
    Object.defineProperty(globalThis, 'BroadcastChannel', originalBroadcastChannel);
  } else {
    Reflect.deleteProperty(globalThis, 'BroadcastChannel');
  }
});

const profile = (
  profileId: string,
  kind: RuntimeKind,
  availability: ChatProfile['availability'] = 'ready',
): ChatProfile => ({ profileId, hostId: 'local', kind, availability });

const installations = async () => ({
  pi: true,
  codex: true,
  openclaw: false,
  opencode: true,
  canManage: true,
});

test('beginAgentScan batches /v1/runtime-profiles?view=selection and falls back per kind on failure', async () => {
  const codex = profile('codex', 'codex', 'unavailable');
  const pi = profile('pi-1', 'pi', 'ready');
  const calls: Array<{
    kind: RuntimeKind | undefined;
    desktopMain: boolean | 'selection' | undefined;
  }> = [];

  const single = beginAgentScan('scan-single', false, {
    readProfiles: async (kind, desktopMain) => {
      calls.push({ kind, desktopMain });
      return [codex, pi];
    },
    readInstallations: installations,
  });
  await Promise.all(single.catalog.map(({ read }) => read));
  await setImmediate();
  assert.deepEqual(calls, [{ kind: undefined, desktopMain: 'selection' }]);
  assert.deepEqual(single.profiles, [codex, pi]);
  assert.deepEqual(single.failedKinds, []);

  calls.length = 0;
  const fallback = beginAgentScan('scan-fallback', false, {
    readProfiles: async (kind, desktopMain) => {
      calls.push({ kind, desktopMain });
      if (kind === undefined) throw new Error('single_request_failed');
      if (kind === 'pi') throw new Error('pi_unavailable');
      return kind === 'codex' ? [codex] : [];
    },
    readInstallations: installations,
  });
  await Promise.allSettled(fallback.catalog.map(({ read }) => read));
  await setImmediate();
  assert.deepEqual(calls, [
    { kind: undefined, desktopMain: 'selection' },
    ...runtimeKinds.map((kind) => ({ kind, desktopMain: 'selection' as const })),
  ]);
  assert.deepEqual(fallback.profiles, [codex]);
  assert.deepEqual(fallback.failedKinds, ['pi']);
});

test('maybePrewarmStep2Codex gates and dedupes per identity', async () => {
  const prewarmed = new Set<string>();
  const started: boolean[] = [];
  const base = {
    hasBridge: true,
    identity: 'id-1',
    codex: { state: 'ready' as const, signedIn: true },
    codexAction: undefined as string | undefined,
    selectedProfileId: 'codex' as string | undefined,
    selectedProfileKind: 'codex' as RuntimeKind | undefined,
    hasReadyCodex: true,
    prewarmed,
    startDefault: async (retry: boolean) => {
      started.push(retry);
      return profile('codex', 'codex', 'ready');
    },
  };

  for (const skip of [
    { hasBridge: false },
    { codex: { state: 'ready' as const, signedIn: false } },
    { codex: { state: 'login' as const, signedIn: true } },
    { codexAction: 'login' },
    { selectedProfileId: 'pi-1', selectedProfileKind: 'pi' as const },
    { selectedProfileId: 'codex-custom', selectedProfileKind: 'codex' as const },
    { selectedProfileId: undefined, selectedProfileKind: undefined, hasReadyCodex: false },
  ]) {
    assert.equal(maybePrewarmStep2Codex({ ...base, ...skip }), false);
  }
  assert.equal(started.length, 0);

  assert.equal(
    maybePrewarmStep2Codex({
      ...base,
      selectedProfileId: undefined,
      selectedProfileKind: undefined,
    }),
    true,
  );
  assert.equal(maybePrewarmStep2Codex(base), false);
  assert.deepEqual(started, [false]);
});

test('resolveSetupProfile and prewarmSetupCodex follow selection precedence and fast-path non-codex kinds', async () => {
  const codexUnavailable = profile('codex', 'codex', 'unavailable');
  const codexReady = profile('codex', 'codex', 'ready');
  const codexCustom = profile('codex-custom', 'codex', 'ready');
  const piReady = profile('pi-1', 'pi', 'ready');

  assert.equal(resolveSetupProfile([codexReady, piReady], 'codex', 'pi-1')?.profileId, 'pi-1');
  assert.equal(
    resolveSetupProfile([codexUnavailable, piReady], 'pi-1', 'codex')?.profileId,
    'codex',
  );
  assert.equal(resolveSetupProfile([codexReady, piReady], 'pi-1', '')?.profileId, 'pi-1');
  assert.equal(resolveSetupProfile([piReady, codexReady], undefined, '')?.profileId, 'codex');

  const run = async (opts: {
    preferredKind?: RuntimeKind;
    preferredProfile: string;
    main?: string;
    profiles: ChatProfile[];
    signedIn?: boolean;
  }) => {
    const events: string[] = [];
    const didPrewarm = await prewarmSetupCodex({
      access: true,
      pendingRuntime: false,
      hasBridge: true,
      preferredKind: opts.preferredKind,
      preferredProfile: opts.preferredProfile,
      codexStatus: Promise.resolve({ signedIn: opts.signedIn ?? true }),
      readMainConversation: async () => {
        events.push('main');
        return opts.main ? { runtimeProfileId: opts.main } : {};
      },
      readProfiles: async () => opts.profiles,
      startDesktopDefault: async (retry) => {
        events.push(`start:${retry}`);
        return codexReady;
      },
      readModels: async (rev) => {
        events.push(`models:${rev}`);
        return {};
      },
    });
    await setImmediate();
    return { didPrewarm, events };
  };

  assert.deepEqual(
    await run({
      preferredKind: 'codex',
      preferredProfile: '',
      main: 'pi-1',
      profiles: [codexUnavailable],
    }),
    { didPrewarm: true, events: ['main', 'start:false', 'models:0'] },
  );
  assert.deepEqual(
    await run({ preferredProfile: 'pi-1', main: 'codex', profiles: [codexReady, piReady] }),
    { didPrewarm: false, events: ['main'] },
  );
  assert.deepEqual(
    await run({ preferredKind: 'pi', preferredProfile: '', profiles: [codexReady, piReady] }),
    { didPrewarm: false, events: [] },
  );
  assert.deepEqual(
    await run({
      preferredKind: 'codex',
      preferredProfile: 'codex-custom',
      main: 'codex',
      profiles: [codexReady, codexCustom],
    }),
    { didPrewarm: false, events: ['main'] },
  );
  assert.deepEqual(
    await run({
      preferredKind: 'codex',
      preferredProfile: '',
      profiles: [codexReady],
      signedIn: false,
    }),
    { didPrewarm: false, events: [] },
  );
});
