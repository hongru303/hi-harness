import { createHash } from 'node:crypto';
import { dirname, extname, isAbsolute, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { readLocalConfigText, readPackageAsset } from '@hh/fs';
import {
  ApplicationError,
  pluginDisplayLocalizationSchema,
  pluginLocaleTagSchema,
  type PluginManifest,
  type PluginCatalogEntry,
  type DesktopDecisionContribution,
} from '@hh/contracts';
import { z } from 'zod';
import type { StorageFormatRegistration } from '@hh/storage';
import type {
  AgentDefineProviderPlugin,
  DecisionProviderPlugin,
  PluginDefinition,
  PluginRegistration,
  StoragePluginDefinition,
  StoragePluginRegistration,
} from './api.js';
import type { ChannelPluginFactory } from './channel-deployment.js';
import type { PluginRegistry } from './registry.js';
import { prepareInstalledPets, type PetCatalogPort } from './pets.js';

const id = z.string().regex(/^[a-z][a-z0-9-]{0,63}$/);
const assetPath = z
  .string()
  .regex(/^[a-zA-Z0-9_/-]+(?:\.[a-zA-Z0-9_-]+)*$/)
  .refine((path) => path.split('/').every((part) => part !== '' && part !== '.' && part !== '..'));
const capability = z.enum([
  'tools:register',
  'events:read',
  'channels:deliver',
  'channels:invoke',
  'channels:manage',
  'ideas:register',
  'http:register',
  'conversation:push',
  'prompt:transform',
  'storage:read',
  'storage:write',
  'storage:intercept',
  'secrets:manage',
]);
const ui = z
  .strictObject({
    contractVersion: z.literal(1),
    defaultLocale: pluginLocaleTagSchema.optional(),
    entries: z
      .strictObject({
        desktop: assetPath.optional(),
        ios: assetPath.optional(),
        android: assetPath.optional(),
      })
      .refine((entries) => Object.keys(entries).length > 0),
    files: z
      .array(z.strictObject({ path: assetPath, sha256: z.string().regex(/^[a-f0-9]{64}$/) }))
      .min(1)
      .max(256),
    contributions: z
      .array(
        z.strictObject({
          id,
          label: z.string().min(1).max(100),
          labels: z.record(pluginLocaleTagSchema, z.string().max(100)).optional(),
          kind: z.enum(['page', 'slot']),
          target: z.string().regex(/^[a-z][a-z0-9.-]{0,100}$/),
          mode: z.enum(['append', 'replace']),
          replaces: z
            .string()
            .regex(/^[a-z][a-z0-9.:-]{0,150}$/)
            .optional(),
          layout: z.enum(['document', 'workspace']).optional(),
          icon: assetPath.optional(),
          order: z.number().int().min(-1000).max(1000).optional(),
        }),
      )
      .max(32),
  })
  .superRefine((value, context) => {
    if (
      Object.values(value.entries).some(
        (entry) => !value.files.some((file) => file.path === entry),
      ) ||
      new Set(value.files.map((file) => file.path)).size !== value.files.length ||
      new Set(value.contributions.map((item) => item.id)).size !== value.contributions.length ||
      (!value.defaultLocale && value.contributions.some((item) => item.labels)) ||
      value.contributions.some(
        (item) =>
          item.icon &&
          !['ideas', 'apps', 'link', 'puzzle'].includes(item.icon) &&
          !value.files.some((file) => file.path === item.icon),
      ) ||
      value.contributions.some((item) => (item.mode === 'replace') !== Boolean(item.replaces))
    )
      context.addIssue({
        code: 'custom',
        message: 'Invalid UI entry, contributions or resource allowlist',
      });
  });
const manifest = z.strictObject({
  id,
  kind: z.enum(['extension', 'channel', 'decision', 'agent-definition', 'runtime', 'storage']),
  version: z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,79}$/),
  contractVersion: z.number().int().positive(),
  implementation: z.enum(['implemented', 'experimental', 'scaffold']),
  capabilities: z.array(capability).optional(),
  name: z.string().min(1).max(100).optional(),
  description: z.string().max(1000).optional(),
  localization: pluginDisplayLocalizationSchema.optional(),
  ui: ui.optional(),
});
const schema = z.strictObject({
  version: z.literal(1),
  desktop: z.strictObject({ defaultPetId: id }).optional(),
  plugins: z
    .array(
      z.union([
        z.strictObject({
          manifest,
          module: z.string().min(1),
          export: z.string().regex(/^[a-zA-Z_$][\w$]*$/),
          grants: z.array(capability).default([]),
          tools: z
            .array(
              z.strictObject({
                name: z.string().regex(/^[A-Za-z][A-Za-z0-9_]{0,63}$/),
                description: z.string().min(1),
                inputSchema: z.json(),
                interactiveOnly: z.literal(true).optional(),
              }),
            )
            .max(256)
            .optional(),
          storageCollections: z.array(z.string().min(1)).default([]),
          /** Asset root relative to the resolved server module, not the current working directory. */
          assets: z.string().optional(),
          configurationKey: id.optional(),
          configurationOptional: z.literal(true).optional(),
          desktopSetup: z.literal(true).optional(),
          desktopDecision: z
            .strictObject({
              label: z.string().min(1).max(100),
              labels: z.record(z.string(), z.string().min(1).max(100)).optional(),
              description: z.string().max(1000),
              authentication: z.enum(['token', 'account', 'none']),
              loginProviderId: id.optional(),
              previousPreset: z
                .strictObject({ providerId: id, model: z.string(), keepEmptyForModel: z.string() })
                .optional(),
              defaultModel: z.string().max(256),
              defaultEndpoint: z.url().optional(),
              modelOptional: z.boolean().optional(),
            })
            .refine(
              (value) => (value.authentication === 'account') === Boolean(value.loginProviderId),
            )
            .optional(),
          defaults: z
            .strictObject({
              enabled: z.boolean(),
              config: z.record(z.string(), z.json()).optional(),
            })
            .optional(),
        }),
        z.strictObject({
          manifest: z.looseObject({
            id,
            kind: z.literal('pet'),
            version: z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,79}$/),
            name: z.string().min(1).max(100),
            description: z.string().max(1000).optional(),
          }),
          assets: z.unknown(),
          files: z.unknown(),
          contentDigest: z.unknown(),
        }),
      ]),
    )
    .max(256),
});
export interface InstalledPlugins {
  register(registry: PluginRegistry): void;
  storages(isEnabled?: (pluginId: string) => boolean): Promise<StoragePluginRegistration[]>;
  extensions(): PluginRegistration[];
  agents(): AgentDefineProviderPlugin[];
  channels(): ChannelPluginFactory[];
  desktopDecisions(): readonly DesktopDecisionContribution[];
  decision(id: string): Promise<DecisionProviderPlugin>;
  pets(registry: PluginRegistry): PetCatalogPort;
}

const storageFormatNamePattern = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/;

function validateStorageFormatRegistration(value: unknown): StorageFormatRegistration {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('Invalid storage format registration');
  }
  const candidate = value as Record<string, unknown>;
  if (
    typeof candidate['format'] !== 'string' ||
    candidate['format'].length > 64 ||
    !storageFormatNamePattern.test(candidate['format'])
  ) {
    throw new Error('Invalid storage format name');
  }
  if (
    typeof candidate['formatVersion'] !== 'number' ||
    !Number.isSafeInteger(candidate['formatVersion']) ||
    candidate['formatVersion'] < 1
  ) {
    throw new Error('Invalid storage formatVersion');
  }
  if (
    candidate['displayName'] !== undefined &&
    (typeof candidate['displayName'] !== 'string' || candidate['displayName'].length === 0)
  ) {
    throw new Error('Invalid storage format displayName');
  }
  if (candidate['creatable'] !== undefined && typeof candidate['creatable'] !== 'boolean') {
    throw new Error('Invalid storage format creatable flag');
  }
  const factory = candidate['factory'];
  if (
    !factory ||
    typeof factory !== 'object' ||
    typeof (factory as Record<string, unknown>)['open'] !== 'function'
  ) {
    throw new Error('Storage format registration requires a factory with open()');
  }
  return value as StorageFormatRegistration;
}
const mime: Record<string, string> = {
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.woff2': 'font/woff2',
};
/** Local installation authority. Neither the catalog path nor module specifiers come from HTTP. */
export async function loadInstalledPlugins(
  filename: string,
  resolvePackage: (specifier: string) => string,
  options?: { loadPets?: boolean | undefined },
): Promise<InstalledPlugins> {
  const loadPets = options?.loadPets ?? true;
  const text = await readLocalConfigText(filename);
  let value: unknown;
  try {
    value = JSON.parse(text!);
  } catch {
    throw new Error('Invalid installed plugin catalog JSON');
  }
  const parsed = schema.safeParse(value);
  if (!parsed.success) throw new Error('Invalid installed plugin catalog');
  // JSON input cannot contain explicit undefined properties; Zod optional fields are wider.
  const all = parsed.data.plugins;
  if (new Set(all.map((entry) => entry.manifest.id)).size !== all.length)
    throw new Error('Duplicate installed plugin ID');
  const pets = loadPets
    ? await prepareInstalledPets(
        all.filter((entry) => !('module' in entry)),
        dirname(filename),
        parsed.data.desktop?.defaultPetId,
      )
    : undefined;
  const entries = all
    .filter((entry) => 'module' in entry)
    .map((entry) => ({
      ...entry,
      manifest: entry.manifest as PluginManifest,
    }));
  const channels = entries.filter((entry) => entry.manifest.kind === 'channel');
  if (
    new Set(channels.map((entry) => entry.configurationKey ?? entry.manifest.id)).size !==
    channels.length
  )
    throw new Error('Duplicate channel configuration key');
  if (new Set(entries.map((entry) => entry.manifest.id)).size !== entries.length)
    throw new Error('Duplicate installed plugin ID');
  if (
    entries.some(
      (entry) =>
        (entry.desktopSetup && entry.manifest.kind !== 'channel') ||
        (entry.desktopDecision && entry.manifest.kind !== 'decision'),
    )
  )
    throw new Error('Invalid desktop plugin contribution');
  const statuses = new Map<string, NonNullable<PluginCatalogEntry['installation']>>();
  const modules = new Map<string, Promise<unknown>>();
  const urls = new Map<string, string>();
  for (const entry of entries) {
    statuses.set(
      entry.manifest.id,
      entry.manifest.contractVersion === 1
        ? { state: 'unloaded' }
        : { state: 'error', error: 'Unsupported plugin contract version' },
    );
  }
  function url(entry: (typeof entries)[number]) {
    let value = urls.get(entry.manifest.id);
    if (!value) {
      value =
        entry.module.startsWith('.') || isAbsolute(entry.module)
          ? pathToFileURL(resolve(dirname(filename), entry.module)).href
          : resolvePackage(entry.module);
      if (new URL(value).protocol !== 'file:')
        throw new Error('Only installed local plugin modules are supported');
      urls.set(entry.manifest.id, value);
    }
    return value;
  }
  function verify(expected: PluginManifest, actual: PluginManifest) {
    if (
      !actual ||
      ['id', 'kind', 'version', 'contractVersion', 'implementation'].some(
        (key) => actual[key as keyof PluginManifest] !== expected[key as keyof PluginManifest],
      ) ||
      JSON.stringify([...(actual.capabilities ?? [])].sort()) !==
        JSON.stringify([...(expected.capabilities ?? [])].sort())
    )
      throw new Error('Installed plugin manifest does not match module');
  }
  function load(entry: (typeof entries)[number]): Promise<unknown> {
    const pluginId = entry.manifest.id;
    let pending = modules.get(pluginId);
    if (!pending) {
      pending = (async () => {
        try {
          if (entry.manifest.contractVersion !== 1) throw new Error('Unsupported plugin contract');
          // Reviewed dynamic import boundary: only trusted, locally installed catalog entries.
          const namespace = (await import(url(entry))) as Record<string, unknown>;
          const exported = namespace[entry.export];
          const value = Array.isArray(exported)
            ? exported.find(
                (plugin: { manifest?: PluginManifest }) => plugin.manifest?.id === pluginId,
              )
            : exported;
          if (!value || typeof value !== 'object') throw new Error('Missing plugin export');
          if (entry.manifest.kind === 'channel') {
            const factory = value as ChannelPluginFactory;
            if (
              factory.id !== (entry.configurationKey ?? pluginId) ||
              typeof factory.configure !== 'function'
            )
              throw new Error('Invalid channel factory');
            if (
              entry.desktopSetup &&
              (!factory.desktop ||
                typeof factory.desktop.bundle !== 'function' ||
                typeof factory.desktop.prepare !== 'function')
            )
              throw new Error('Invalid desktop channel setup');
          } else if (entry.manifest.kind === 'storage') {
            const storagePlugin = value as StoragePluginDefinition;
            verify(entry.manifest, storagePlugin.manifest);
            const hasCreate = typeof storagePlugin.create === 'function';
            const hasFormat = storagePlugin.storageFormat !== undefined;
            if (!hasCreate && !hasFormat) {
              throw new Error('Invalid storage plugin export');
            }
            if (hasFormat) {
              validateStorageFormatRegistration(storagePlugin.storageFormat);
            }
          } else {
            verify(entry.manifest, (value as PluginDefinition).manifest);
            if (typeof (value as PluginDefinition).create !== 'function')
              throw new Error('Invalid plugin factory');
          }
          statuses.set(pluginId, { state: 'loaded' });
          return value;
        } catch {
          statuses.set(pluginId, {
            state: 'error',
            error: 'Plugin module unavailable or incompatible; check installation and restart',
          });
          throw new ApplicationError('unavailable', 'Plugin module unavailable: ' + pluginId);
        }
      })();
      modules.set(pluginId, pending);
    }
    return pending;
  }
  const family = (kind: PluginManifest['kind']) =>
    entries.filter((entry) => entry.manifest.kind === kind && entry.manifest.contractVersion === 1);
  return {
    register(registry) {
      pets?.register(registry);
      for (const entry of entries)
        registry.register({
          manifest: entry.manifest,
          installation: () => ({ ...statuses.get(entry.manifest.id)! }),
        });
    },
    pets: (registry) => {
      if (!pets) throw new Error('Installed plugin catalog loaded without pets');
      return pets.port(registry);
    },
    async storages(isEnabled = () => true): Promise<StoragePluginRegistration[]> {
      const storageEntries = entries.filter(
        (entry) => entry.manifest.kind === 'storage' && isEnabled(entry.manifest.id),
      );
      const seenFormats = new Set<string>();
      const loadedRegistrations: StoragePluginRegistration[] = [];

      // Fail closed: any incompatible, unreadable, or malformed storage plugin rejects startup.
      for (const entry of storageEntries) {
        if (entry.manifest.contractVersion !== 1) {
          statuses.set(entry.manifest.id, {
            state: 'error',
            error: 'Unsupported plugin contract version',
          });
          throw new ApplicationError(
            'unavailable',
            'Unsupported storage plugin contract version: ' + entry.manifest.id,
          );
        }
        const plugin = (await load(entry)) as StoragePluginDefinition;
        let formats: readonly StorageFormatRegistration[];
        try {
          if (typeof plugin.create === 'function') {
            const created = await plugin.create();
            const list = Array.isArray(created) ? created : [created];
            if (list.length === 0) {
              throw new Error('Storage plugin returned no format registrations');
            }
            formats = list.map((item) => validateStorageFormatRegistration(item));
          } else {
            formats = [validateStorageFormatRegistration(plugin.storageFormat)];
          }
        } catch (error) {
          statuses.set(entry.manifest.id, {
            state: 'error',
            error: 'Storage plugin unavailable or incompatible; check installation and restart',
          });
          if (error instanceof ApplicationError) throw error;
          throw new ApplicationError(
            'unavailable',
            'Invalid storage plugin registration: ' + entry.manifest.id,
          );
        }
        const storageManifest = { ...entry.manifest, kind: 'storage' as const };
        const migratorHooks = {
          ...(typeof plugin.migrateFromV1 === 'function'
            ? { migrateFromV1: plugin.migrateFromV1 }
            : {}),
          ...(typeof plugin.migrateFromV2 === 'function'
            ? { migrateFromV2: plugin.migrateFromV2 }
            : {}),
          ...(typeof plugin.cleanupAbandonedStaging === 'function'
            ? { cleanupAbandonedStaging: plugin.cleanupAbandonedStaging }
            : {}),
        };
        for (const storageFormat of formats) {
          const key = `${storageFormat.format}@${storageFormat.formatVersion}`;
          if (seenFormats.has(key)) {
            statuses.set(entry.manifest.id, {
              state: 'error',
              error: `Duplicate storage format registration: ${key}`,
            });
            throw new ApplicationError(
              'conflict',
              `Duplicate storage format registration "${key}" from plugin "${entry.manifest.id}"`,
            );
          }
          seenFormats.add(key);
          loadedRegistrations.push({ manifest: storageManifest, storageFormat, ...migratorHooks });
        }
      }
      return loadedRegistrations;
    },
    extensions: () =>
      family('extension').map((entry) => ({
        definition: {
          manifest: entry.manifest,
          ...(entry.tools && {
            tools: entry.tools.map(({ interactiveOnly, ...tool }) => ({
              ...tool,
              ...(interactiveOnly ? { interactiveOnly } : {}),
            })),
          }),
          create: async (context) => ((await load(entry)) as PluginDefinition).create(context),
        },
        grants: entry.grants,
        storageCollections: entry.storageCollections,
        ...(entry.defaults
          ? {
              defaults: {
                enabled: entry.defaults.enabled,
                ...(entry.defaults.config ? { config: entry.defaults.config } : {}),
              },
            }
          : {}),
        ...(entry.manifest.ui
          ? {
              async readAsset(path: string) {
                const file = entry.manifest.ui!.files.find((file) => file.path === path);
                const contentType = mime[extname(path)];
                if (!file || !contentType)
                  throw new ApplicationError('not_found', 'Plugin asset not found');
                const root = resolve(dirname(fileURLToPath(url(entry))), entry.assets ?? '.');
                const bytes = await readPackageAsset(root, file.path);
                if (createHash('sha256').update(bytes).digest('hex') !== file.sha256)
                  throw new ApplicationError('unavailable', 'Plugin asset integrity check failed');
                return { bytes, contentType };
              },
            }
          : {}),
      })),
    agents: () =>
      family('agent-definition').map((entry) => ({
        manifest: { ...entry.manifest, kind: 'agent-definition' as const },
        create: async (input) => ((await load(entry)) as AgentDefineProviderPlugin).create(input),
      })),
    channels: () =>
      family('channel').map((entry) => ({
        id: entry.configurationKey ?? entry.manifest.id,
        pluginId: entry.manifest.id,
        ...(entry.configurationOptional ? { configurationOptional: true as const } : {}),
        ...(entry.desktopSetup
          ? {
              desktop: {
                async bundle(
                  value: unknown,
                  context: { baseDirectory: string; resources: string },
                ) {
                  await ((await load(entry)) as ChannelPluginFactory).desktop!.bundle(
                    value,
                    context,
                  );
                },
                async prepare(value: unknown, context: { directory: string; resources: string }) {
                  return ((await load(entry)) as ChannelPluginFactory).desktop!.prepare(
                    value,
                    context,
                  );
                },
              },
            }
          : {}),
        async configure(value, context) {
          const deployment = await ((await load(entry)) as ChannelPluginFactory).configure(
            value,
            context,
          );
          try {
            verify(entry.manifest, deployment.manifest);
          } catch (error) {
            await deployment.close();
            throw error;
          }
          return deployment;
        },
      })),
    desktopDecisions: () =>
      family('decision').flatMap((entry) =>
        entry.desktopDecision
          ? [
              {
                providerId: entry.manifest.id,
                ...entry.desktopDecision,
              } as DesktopDecisionContribution,
            ]
          : [],
      ),
    async decision(pluginId) {
      const entry = family('decision').find((entry) => entry.manifest.id === pluginId);
      if (!entry) throw new Error('Decision provider is not installed or compatible');
      const plugin = (await load(entry)) as DecisionProviderPlugin;
      if (typeof plugin.parseConfig !== 'function') throw new Error('Invalid decision parser');
      return plugin;
    },
  };
}
