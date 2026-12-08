import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { crc32, deflateSync } from 'node:zlib';
import { createPluginRegistry, loadInstalledPlugins, petContentDigest } from '../dist/index.js';

function minimalPng() {
  const chunk = (type, data) => {
    const kind = Buffer.from(type, 'ascii');
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length, 0);
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(crc32(Buffer.concat([kind, data])), 0);
    return Buffer.concat([len, kind, data, crc]);
  };
  const ihdr = Buffer.from([0, 0, 0, 1, 0, 0, 0, 1, 8, 6, 0, 0, 0]);
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk('IHDR', ihdr),
    chunk('IDAT', deflateSync(Buffer.alloc(5, 0))),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

function makeCatalog(pngBytes) {
  const clip = { frames: [0], durationsMs: [100] };
  const petManifest = {
    id: 'test-pet',
    kind: 'pet',
    version: '1.0.0',
    contractVersion: 1,
    implementation: 'implemented',
    name: 'Test Pet',
    pet: {
      schemaVersion: 1,
      renderer: 'sprite-sheet',
      atlas: 'atlas.png',
      frameWidth: 1,
      frameHeight: 1,
      columns: 1,
      rows: 1,
      posterFrame: 0,
      clips: Object.fromEntries(
        ['idle', 'working', 'waiting', 'failed', 'review', 'greet', 'dragLeft', 'dragRight'].map(
          (k) => [k, clip],
        ),
      ),
    },
  };
  const files = [
    { path: 'atlas.png', sha256: createHash('sha256').update(pngBytes).digest('hex') },
  ];
  return {
    version: 1,
    desktop: { defaultPetId: 'test-pet' },
    plugins: [
      {
        manifest: {
          id: 'test-decision',
          kind: 'decision',
          version: '1.0.0',
          contractVersion: 1,
          implementation: 'implemented',
        },
        module: './decision.mjs',
        export: 'decisionPlugin',
        desktopDecision: {
          label: 'Test Decision',
          description: 'Test decision provider',
          authentication: 'token',
          defaultModel: 'test-model',
        },
      },
      {
        manifest: petManifest,
        assets: './pets/test-pet',
        files,
        contentDigest: petContentDigest(petManifest, files),
      },
    ],
  };
}

test('loadInstalledPlugins supports loadPets: false without reading pet assets and preserves default behavior', async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'hh-load-pets-option-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const pngBytes = minimalPng();
  const catalogPath = path.join(dir, 'plugins.json');
  await writeFile(catalogPath, JSON.stringify(makeCatalog(pngBytes)));
  const noResolve = () => {
    throw new Error('unexpected package resolution');
  };

  // Without pet files on disk, default loadPets fails while loadPets: false succeeds and skips pet registration.
  await assert.rejects(() => loadInstalledPlugins(catalogPath, noResolve), {
    message: 'Distribution default Pet must be installed and valid',
  });

  const withoutPets = await loadInstalledPlugins(catalogPath, noResolve, { loadPets: false });
  assert.equal(withoutPets.desktopDecisions().length, 1);
  const regWithout = createPluginRegistry();
  withoutPets.register(regWithout);
  assert.deepEqual(
    regWithout.list().map((e) => e.manifest.id),
    ['test-decision'],
  );
  assert.throws(() => withoutPets.pets(regWithout), {
    message: 'Installed plugin catalog loaded without pets',
  });

  // With valid pet files, default loadPets loads and registers pets cleanly.
  await mkdir(path.join(dir, 'pets', 'test-pet'), { recursive: true });
  await writeFile(path.join(dir, 'pets', 'test-pet', 'atlas.png'), pngBytes);
  const withPets = await loadInstalledPlugins(catalogPath, noResolve);
  const regWith = createPluginRegistry();
  withPets.register(regWith);
  assert.deepEqual(
    regWith
      .list()
      .map((e) => e.manifest.id)
      .sort(),
    ['test-decision', 'test-pet'],
  );
  assert.equal((await withPets.pets(regWith).catalog()).defaultPetId, 'test-pet');
});
