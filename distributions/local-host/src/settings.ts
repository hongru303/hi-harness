import { resolveDecisionPreset } from '@hh/plugin-sdk';
import { selectedHarnesses } from '@hh/harness-adapter';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { homedir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { z } from 'zod';
import {
  prepareAgentWorkspace,
  readLocalConfigText,
  removePrivateFile,
  writePrivateTextFile,
} from '@hh/fs';
import { readLocalCodexLogin, type SecretStore } from '@hh/credentials';
import type { HhConfigFile } from '@hh/runtime-service';
import { installedPlugins } from '@hh/runtime-service/launch-control';
import { desktopDecisionSchema, decisionProviderSettings, readDesktopDefaults } from './bundle.js';

const text = z
  .string()
  .max(4096)
  .refine((value) => !/[\u0000-\u001f\u007f]/.test(value));
const accountKey = z.string().regex(/^[a-f0-9]{64}$/);
const accountChange = z.discriminatedUnion('mode', [
  z.strictObject({ mode: z.literal('local'), key: accountKey }),
  z.strictObject({ mode: z.literal('browser') }),
  z.strictObject({ mode: z.literal('logout') }),
]);
const settingsSchema = z.strictObject({
  version: z.literal(2),
  codexPath: text.refine((value) => value === '' || isAbsolute(value)),
  isolatedCodexHome: z.boolean().optional(),
  chosenCodexPath: text.optional(),
  reuseLocalCodexLogin: z.boolean().optional(),
  localCodexAccountKey: accountKey.optional(),
  firstRunSetupPending: z.literal(true).optional(),
  decision: desktopDecisionSchema,
});
export type DesktopSettings = z.infer<typeof settingsSchema>;

export async function readDesktopSettings(directory: string): Promise<DesktopSettings> {
  const parsed = settingsSchema.safeParse(await readJson(join(directory, 'desktop-settings.json')));
  if (!parsed.success) throw new Error('desktop_settings_invalid');
  return parsed.data;
}

async function readJson(file: string): Promise<unknown | undefined> {
  const value = await readLocalConfigText(file, { optional: true });
  if (value === undefined) return undefined;
  try {
    return JSON.parse(value);
  } catch {
    throw new Error('desktop_configuration_invalid_json');
  }
}
const writeJson = (file: string, value: unknown) =>
  writePrivateTextFile(file, JSON.stringify(value, null, 2) + '\n');
export const decisionSecretKey = (directory: string) =>
  'hh-desktop-decision-' + createHash('sha256').update(directory).digest('hex');

/** The installed application owns this directory, never the developer checkout. */
export async function prepareDesktop(
  directory: string,
  resources: string,
): Promise<DesktopSettings> {
  if (!isAbsolute(directory)) throw new Error('desktop_absolute_directory_required');
  const { decision: defaults, channels } = await readDesktopDefaults(resources);
  await prepareAgentWorkspace(directory);
  for (const child of ['collector', 'runtime-workspace', 'workspaces'])
    await prepareAgentWorkspace(join(directory, child));
  const configFile = join(directory, 'hh.json');
  const config = (await readJson(configFile)) as HhConfigFile | undefined;
  const installed = await installedPlugins(undefined, { loadPets: false });
  const providers = installed.desktopDecisions();
  if (config === undefined) {
    const initialConfig: HhConfigFile = {
      version: 1,
      memory: { enabled: true },
      startup: {
        manageEmbedding: true,
        backgroundSubagentRecovery: true,
        ignoreUnknownIngestionChannels: true,
      },
      gateway: { host: '127.0.0.1', port: 0, allowedOrigins: [] },
      storage: { dataRoot: 'data' },
      accounts: [
        {
          tenantId: 'desktop-' + randomUUID(),
          accountId: 'local-user',
          token: randomBytes(32).toString('base64url'),
        },
      ],
      agent: { provider: 'local', config: { name: 'hi bot', workspaceRoot: 'workspaces' } },
      runtimeConfigPath: 'runtime-profiles.json',
      ingestionConfigPath: 'ingestion.json',
      decision: { enabled: false },
    };
    await writeJson(configFile, initialConfig);
  } else if (config.decision && config.decision.enabled !== false) {
    const updated = resolveDecisionPreset(config.decision, providers, undefined, false);
    if (updated !== config.decision) {
      config.decision = updated;
      await writeJson(configFile, config);
    }
  }
  if (config && (config.memory === undefined || config.startup === undefined)) {
    config.memory ??= { enabled: true };
    config.startup ??= {
      manageEmbedding: true,
      backgroundSubagentRecovery: true,
      ignoreUnknownIngestionChannels: true,
    };
    await writeJson(configFile, config);
  }
  const ingestionFile = join(directory, 'ingestion.json');
  const ingestion = z
    .record(z.string(), z.unknown())
    .parse((await readJson(ingestionFile)) ?? { captureOnly: true });
  for (const channel of installed.channels()) {
    if (!channel.desktop) continue;
    if (ingestion[channel.id] === undefined && !channels.includes(channel.id)) continue;
    const configured = await channel.desktop.prepare(ingestion[channel.id], {
      directory,
      resources,
    });
    if (configured !== undefined) ingestion[channel.id] = configured;
  }
  await writeJson(ingestionFile, ingestion);
  const existing = await readJson(join(directory, 'desktop-settings.json'));
  if (existing !== undefined) {
    // Upgrade the first distributed installer without retaining its optional main-chat model.
    const legacy = z
      .object({
        version: z.literal(1),
        codexPath: text,
        decision: z.object({
          enabled: z.boolean(),
          provider: desktopDecisionSchema.shape.provider,
          endpoint: text,
          model: text,
        }),
      })
      .safeParse(existing);
    let settings: DesktopSettings;
    if (legacy.success) {
      const previous = legacy.data;
      settings = {
        version: 2,
        codexPath: previous.codexPath,
        decision: previous.decision.endpoint
          ? { ...previous.decision, tokenEnv: 'HH_DECISION_TOKEN' }
          : defaults,
      };
    } else {
      const parsed = settingsSchema.safeParse(existing);
      if (!parsed.success) throw new Error('desktop_settings_invalid', { cause: parsed.error });
      settings = parsed.data;
    }
    const updated = resolveDecisionPreset(settings.decision, providers, undefined, false);
    if (updated !== settings.decision) {
      settings.decision = updated;
      await writeJson(join(directory, 'desktop-settings.json'), settings);
    }
    const isolate =
      (await readJson(join(resources, 'codex-distribution.json'))) !== undefined ||
      (settings.isolatedCodexHome ?? true);
    if (isolate) await prepareAgentWorkspace(join(directory, 'codex-home'));
    if (isolate && !settings.isolatedCodexHome) {
      settings.isolatedCodexHome = true;
      settings.reuseLocalCodexLogin ??= false;
      await writeJson(join(directory, 'desktop-settings.json'), settings);
    }
    return settings;
  }
  await prepareAgentWorkspace(join(directory, 'codex-home'));
  const initialSettings: DesktopSettings = {
    version: 2,
    codexPath: '',
    isolatedCodexHome: true,
    firstRunSetupPending: true,
    reuseLocalCodexLogin: true,
    decision: defaults,
  };
  await writeJson(join(directory, 'desktop-settings.json'), initialSettings);
  return structuredClone(initialSettings);
}

export async function saveDesktopSettings(
  directory: string,
  value: unknown,
  secrets: SecretStore,
): Promise<DesktopSettings> {
  const parsed = z
    .strictObject({
      settings: settingsSchema,
      token: text.optional(),
      completeFirstRun: z.literal(true).optional(),
    })
    .safeParse(value);
  if (!parsed.success) throw new Error('desktop_settings_invalid');
  const { settings, token } = parsed.data;
  const { enabled, tokenEnv } = settings.decision;
  const installed = await installedPlugins(undefined, { loadPets: false });
  const contribution = installed
    .desktopDecisions()
    .find((item) => item.providerId === settings.decision.provider);
  if (!contribution) throw new Error('desktop_decision_not_installed');
  const accountDecision = contribution.authentication === 'account';
  const provider = enabled
    ? await decisionProviderSettings(settings.decision, installed)
    : undefined;
  if (accountDecision && token !== undefined)
    throw new Error('desktop_decision_uses_account_login');
  if (token !== undefined && !token.trim()) throw new Error('desktop_decision_token_empty');
  const file = join(directory, 'hh.json');
  const config = (await readJson(file)) as HhConfigFile;
  const previous = (await readJson(join(directory, 'desktop-settings.json'))) as DesktopSettings;
  settings.isolatedCodexHome ??= previous.isolatedCodexHome;
  settings.codexPath = previous.codexPath;
  settings.chosenCodexPath = previous.chosenCodexPath;
  settings.reuseLocalCodexLogin = settings.isolatedCodexHome
    ? (settings.reuseLocalCodexLogin ?? previous.reuseLocalCodexLogin)
    : undefined;
  if (settings.reuseLocalCodexLogin && previous.localCodexAccountKey)
    settings.localCodexAccountKey = previous.localCodexAccountKey;
  const sameEndpoint =
    previous.decision.provider === settings.decision.provider &&
    previous.decision.endpoint === settings.decision.endpoint;
  if (!accountDecision) {
    const existingToken =
      enabled && token === undefined && sameEndpoint
        ? await secrets.read(decisionSecretKey(directory))
        : null;
    if (enabled && token === undefined && existingToken === null)
      throw new Error('desktop_decision_token_required');
    if (!sameEndpoint && token === undefined) await secrets.delete(decisionSecretKey(directory));
    // Account-authenticated providers never access the model-token store, including cleanup.
    if (token !== undefined) await secrets.write(decisionSecretKey(directory), token);
  }
  config.decision = provider
    ? { enabled: true, ...provider, ...(accountDecision ? {} : { tokenEnv }) }
    : { enabled: false };
  await writeJson(file, config);
  settings.firstRunSetupPending = parsed.data.completeFirstRun
    ? undefined
    : previous.firstRunSetupPending;
  await writeJson(join(directory, 'desktop-settings.json'), settings);
  return settings;
}

export async function saveCodexIsolation(directory: string, enabled: boolean) {
  const file = join(directory, 'desktop-settings.json');
  const parsed = settingsSchema.safeParse(await readJson(file));
  if (!parsed.success) throw new Error('desktop_settings_invalid');
  const settings = parsed.data;
  if (settings.isolatedCodexHome !== enabled) {
    settings.isolatedCodexHome = enabled;
    settings.reuseLocalCodexLogin = enabled ? false : undefined;
    delete settings.localCodexAccountKey;
    await writeJson(file, settings);
  }
  return settings;
}

export async function queueCodexAccountChange(directory: string, value: unknown) {
  const change = accountChange.parse(value);
  if (!(await readDesktopSettings(directory)).isolatedCodexHome)
    throw new Error('codex_isolation_required');
  const request = join(directory, 'codex-account-change.json');
  if ((await readJson(request)) !== undefined) throw new Error('codex_account_change_pending');
  if (change.mode === 'local' && (await readLocalCodexLogin())?.accountKey !== change.key)
    throw new Error('codex_login_changed');
  await writeJson(request, change);
}

// Consume the request only during worker startup, after active turns and the old
// Codex clients have drained. Reapplying after an interrupted launch is safe.
async function applyCodexAccountChange(directory: string, settings: DesktopSettings) {
  const request = join(directory, 'codex-account-change.json');
  const value = await readJson(request);
  if (value === undefined) return;
  if (!settings.isolatedCodexHome) throw new Error('codex_isolation_required');
  const change = accountChange.parse(value);
  const auth = join(directory, 'codex-home', 'auth.json');
  const staged = join(directory, 'codex-browser-login', 'auth.json');
  if (change.mode === 'browser') {
    const credentials = await readLocalConfigText(staged, { maxBytes: 65536 });
    if (!credentials) throw new Error('codex_browser_login_missing');
    await writePrivateTextFile(auth, credentials);
  } else {
    await removePrivateFile(auth);
  }
  settings.reuseLocalCodexLogin = change.mode === 'local';
  if (change.mode === 'local') settings.localCodexAccountKey = change.key;
  else delete settings.localCodexAccountKey;
  await writeJson(join(directory, 'desktop-settings.json'), settings);
  await removePrivateFile(request);
  await removePrivateFile(staged);
}

/** Executable paths are resolved again on launch, so moving/upgrading hi harness.app is supported. */
export async function writeLaunchConfiguration(
  directory: string,
  resources: string,
  setup = false,
) {
  const settings = await prepareDesktop(directory, resources);
  if (!setup) await applyCodexAccountChange(directory, settings);
  const reuseLocalCodexLogin = settings.isolatedCodexHome && settings.reuseLocalCodexLogin === true;
  let runtimeConfigured = false;
  if (!setup) {
    const runtimeFile = join(directory, 'runtime-profiles.json');
    const current = await readJson(runtimeFile);
    const runtime =
      current === undefined
        ? { profiles: [] }
        : z
            .looseObject({ profiles: z.array(z.looseObject({ profileId: z.string() })) })
            .parse(current);
    const selected = selectedHarnesses();
    // Preserve saved profiles from other builds so changing editions is reversible.
    const additional = runtime.profiles.filter(
      ({ profileId }) =>
        !(profileId === 'codex' || profileId === 'pi') || !selected.includes(profileId),
    );
    const profiles = [
      ...(selected.includes('codex')
        ? [
            {
              profileId: 'codex',
              requireConnection: true,
              kind: 'codex',
              cwd: join(directory, 'runtime-workspace'),
              sandbox: 'workspace-write',
              approvalPolicy: 'on-request',
              ...(settings.isolatedCodexHome
                ? {
                    codexHome: join(directory, 'codex-home'),
                    codexHistoryHome: join(homedir(), '.codex'),
                  }
                : {}),
              ...(reuseLocalCodexLogin
                ? {
                    reuseLocalCodexLogin: true,
                    localCodexAccountKey: settings.localCodexAccountKey,
                  }
                : {}),
              ...(reuseLocalCodexLogin ? { commandArgs: ['--no-daemon'] } : {}),
            },
          ]
        : []),
      ...(selected.includes('pi')
        ? [
            {
              profileId: 'pi',
              kind: 'pi',
              cwd: join(directory, 'runtime-workspace'),
            },
          ]
        : []),
      ...additional,
    ];
    runtimeConfigured = profiles.some(
      (profile) => typeof profile.kind === 'string' && selected.includes(profile.kind),
    );
    await writeJson(runtimeFile, { ...runtime, profiles });
  }
  const file = join(directory, 'ingestion.json');
  const ingestion = (await readJson(file)) as Record<string, unknown>;
  const { isolatedCodexHome, reuseLocalCodexLogin: reuseLogin, localCodexAccountKey } = settings;
  return {
    ingestion,
    runtimeConfigured,
    codexLogin: { isolatedCodexHome, reuseLocalCodexLogin: reuseLogin, localCodexAccountKey },
  };
}
