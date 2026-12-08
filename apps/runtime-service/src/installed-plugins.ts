import { readLocalConfigText } from '@hh/fs';
import { loadInstalledPlugins } from '@hh/plugin-sdk';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

/** Deployment owns the data catalog; importing this module executes no plugin code. */
export function installedPlugins(filename?: string, options?: { loadPets?: boolean | undefined }) {
  const catalog = filename ?? process.env['HH_PLUGIN_CATALOG'];
  if (!catalog)
    throw new Error(
      'plugin_catalog_required: start through a distribution or supply pluginCatalog',
    );
  return loadInstalledPlugins(catalog, (specifier) => import.meta.resolve(specifier), options);
}

/** The build writes this reference relative to the installed Runtime package. */
export async function bundledInstalledPlugins() {
  const reference = await readLocalConfigText(
    fileURLToPath(new URL('./bundled-plugin-catalog.txt', import.meta.url)),
    { optional: true, maxBytes: 4096 },
  );
  if (!reference) return process.env['HH_PLUGIN_CATALOG'] ? installedPlugins() : undefined;
  return installedPlugins(resolve(dirname(fileURLToPath(import.meta.url)), reference.trim()));
}
