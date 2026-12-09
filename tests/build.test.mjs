import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

test('打包后的单文件 plugin/index.js 符合 EchoMusic Blob/ESM 加载规范并导出 activate/deactivate', async () => {
  const pluginDir = path.resolve('plugin');
  const manifest = JSON.parse(fs.readFileSync(path.join(pluginDir, 'manifest.json'), 'utf8'));
  assert.equal(manifest.id, 'ai-playlist-sync');
  assert.equal(manifest.main, 'index.js');
  assert.equal(manifest.capabilities.kugouApi, true);
  assert.equal(manifest.capabilities.kugouVerification, true);
  assert.equal(manifest.capabilities.sqlite, true);
  assert.equal(manifest.capabilities.unrestrictedNetwork, true);

  const bundlePath = path.join(pluginDir, 'index.js');
  const source = fs.readFileSync(bundlePath, 'utf8');
  assert.ok(source.length > 5000, 'Bundle should contain all modules');
  assert.ok(!/^import\s+/m.test(source), 'Single-file Blob ESM bundle must not contain external import statements');

  const mod = await import(pathToFileURL(bundlePath).href + `?t=${Date.now()}`);
  assert.equal(typeof mod.activate, 'function');
  assert.equal(typeof mod.deactivate, 'function');
  assert.equal(typeof mod.default, 'function');

  // 端到端模拟 EchoMusic 宿主上下文调用 activate() 与 deactivate()
  const registered = { pages: [], settings: [], commands: [], disposables: [] };
  const mockCtx = {
    vue: {
      defineComponent: (x) => x,
      ref: (v) => ({ value: v }),
      reactive: (v) => v,
      computed: (fn) => ({ get value() { return fn(); } }),
      onMounted: () => {},
      h: () => ({}),
    },
    sqlite: {
      open: async () => ({
        ok: true,
        exec: async () => ({ ok: true }),
        run: async () => ({ ok: true, changes: 1 }),
        get: async () => ({ ok: true, row: null }),
        all: async () => ({ ok: true, rows: [] }),
        transaction: async () => ({ ok: true }),
        close: async () => ({ ok: true }),
      }),
    },
    ui: {
      addPage: (p) => registered.pages.push(p),
      settings: { define: (s) => registered.settings.push(s) },
    },
    commands: { register: (id, fn, meta) => registered.commands.push({ id, fn, meta }) },
    toast: { info: () => {}, success: () => {}, warning: () => {}, danger: () => {} },
    dispose: (fn) => registered.disposables.push(fn),
  };

  await mod.activate(mockCtx);
  assert.equal(registered.pages.length, 1);
  assert.equal(registered.pages[0].sidebar.id, 'ai-playlist-sync-nav');
  assert.equal(registered.settings.length, 1);
  assert.equal(registered.commands.length, 1);
  await mod.deactivate();
});
