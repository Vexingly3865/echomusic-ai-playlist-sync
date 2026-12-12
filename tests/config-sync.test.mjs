import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { randomUUID } from 'node:crypto';
import { DEFAULT_LLM_PROFILE } from '../src/constants.js';
import { PluginDatabase } from '../src/storage/db.js';
import { ConfigSync } from '../src/sync/config.js';
import { decryptConfig, encryptConfig, webdavClient } from '../src/sync/webdav.js';

// 所有连接信息和密钥均临时生成。这里只使用内存数据库和模拟请求，不访问网络。
const address = () => 'https://' + randomUUID() + '.invalid/' + randomUUID();
const login = () => ({ address: address(), username: '测试' + randomUUID(), password: randomUUID() });

function server() {
  const requests = [];
  const remote = { text: null, tag: 0, requests };
  remote.request = async (req) => {
    requests.push(req);
    if (req.method === 'PROPFIND') return { status: 207, data: '<d:collection/>' };
    if (req.method === 'GET') {
      if (!remote.text) return { status: 404 };
      return { status: 200, data: remote.text, headers: { etag: '"' + remote.tag + '"' } };
    }
    if (req.method === 'PUT') {
      if (req.headers['If-None-Match'] === '*' && remote.text) return { status: 412 };
      if (remote.text && req.headers['If-Match'] !== '"' + remote.tag + '"') return { status: 412 };
      remote.text = req.body;
      remote.tag++;
      return { status: 201 };
    }
    return { status: 405 };
  };
  return remote;
}

async function device(t, net) {
  const sql = new DatabaseSync(':memory:');
  t.after(() => sql.close());
  const handle = {
    ok: true,
    exec: (q) => { sql.exec(q); return { ok: true }; },
    run: (q, args) => ({ ok: true, ...sql.prepare(q).run(...args) }),
    get: (q, args) => ({ ok: true, row: sql.prepare(q).get(...args) }),
    all: (q, args, { limit }) => ({ ok: true, rows: sql.prepare(q + ' LIMIT ?').all(...args, limit) }),
    transaction(statements) {
      sql.exec('BEGIN');
      try {
        for (const { sql: q, params } of statements) handle.run(q, params);
        sql.exec('COMMIT');
        return { ok: true };
      } catch {
        sql.exec('ROLLBACK');
        return { ok: false };
      }
    },
  };
  const ctx = { net, sqlite: { open: () => handle } };
  const db = new PluginDatabase(ctx);
  await db.open();
  return { db, sql, sync: new ConfigSync(ctx, db) };
}

test('两个设备同步完整模型和分组，云端与本机连接存储隔离，未选内容不改动', async (t) => {
  const net = server();
  const a = await device(t, net);
  const b = await device(t, net);
  const conn = login();
  const phrase = randomUUID();
  const custom = {
    ...DEFAULT_LLM_PROFILE, id: randomUUID(), name: '自定义方案', model: randomUUID(), baseUrl: address(),
    apiKey: randomUUID(), temperature: 0.4, maxTokens: 2048, extraSystemPrompt: '分类补充提示',
  };
  await a.db.saveLlmProfile(custom);
  const automation = { owner: randomUUID(), mode: 'add', enabled: true };
  await a.db.setKv('settings', { automation, llmConcurrency: 4 });
  await a.db.setKv('preview:v1:' + automation.owner, { at: Date.now(), edits: [] });
  const groups = { 2: 'scene', 4: 'exclusive', 8: 'era' };
  await a.db.saveSettings({ activeLlmProfileId: custom.id, playlistGroups: groups, classifierMode: 'local', other: randomUUID() });
  await a.db.addIgnoredTrack({ trackKey: 'A', name: '仅留本机的歌曲' });
  await a.sync.remember(conn, phrase);
  const saved = await a.db.getKv('webdav_connection_v1');
  for (const value of [...Object.values(conn), phrase]) assert.ok(!saved.includes(value));
  assert.deepEqual(await a.sync.unlock(phrase), conn);
  await assert.rejects(a.sync.unlock(randomUUID()), /口令/);
  await assert.rejects(decryptConfig(saved, phrase, 'settings'), /口令/);
  assert.equal(net.requests.length, 0);
  await a.sync.test(conn);
  const probe = net.requests[0];
  assert.equal(probe.headers.Depth, '0');
  assert.ok(probe.headers.Authorization === 'Basic ' + Buffer.from(conn.username + ':' + conn.password).toString('base64'));
  assert.equal(probe.maxRedirects, 0);
  assert.ok(probe.url.endsWith('/'));
  const preview = await a.sync.preview('upload', conn, phrase);
  assert.equal(preview.creating, true);
  assert.deepEqual(preview.defaults, { models: true, playlistGroups: true, ignoredTracks: false });
  assert.equal(net.text, null);
  const scope = { models: true, playlistGroups: true };
  await assert.rejects(preview.apply(scope, randomUUID()), /不一致/);
  await preview.apply(scope, phrase);
  const write = net.requests.find((r) => r.method === 'PUT');
  assert.equal(write.headers['If-None-Match'], '*');
  for (const value of [...Object.values(conn), phrase, custom.apiKey, custom.baseUrl, custom.model, custom.name]) {
    assert.ok(!net.text.includes(value));
    assert.ok(!JSON.stringify(preview).includes(value));
  }
  const file = await decryptConfig(net.text, phrase, 'settings');
  assert.deepEqual(Object.keys(file.config).sort(), ['models', 'playlistGroups']);
  assert.deepEqual(file.config.playlistGroups, groups);
  assert.ok(!JSON.stringify(file).includes(automation.owner));
  assert.equal(file.config.models.automation, undefined);
  assert.equal(file.config.models.llmConcurrency, undefined);
  for (const value of [...Object.values(conn), phrase, '仅留本机的歌曲', saved, (await a.db.getSettings()).other]) {
    assert.ok(!JSON.stringify(file).includes(value));
  }
  await b.db.setKv('remote_models:old', ['过期缓存']);
  await b.db.setKv('playlist_catalog', [{ listId: '2' }]);
  const newDevice = await b.sync.preview('upload', conn, phrase);
  assert.equal(newDevice.wouldClearKeys, true);
  assert.equal(newDevice.defaults.models, false);
  assert.equal(newDevice.defaults.playlistGroups, false);
  await b.db.saveSettings({ prefix: '自定义', playlistGroups: { 6: 'scene' } });
  await b.db.addIgnoredTrack({ trackKey: 'B', name: '接收设备的歌曲' });
  const download = await b.sync.preview('download', conn, phrase);
  assert.equal(download.remote.ignoredTracks, null);
  assert.equal(download.defaults.ignoredTracks, false);
  assert.equal((await b.db.getLlmProfiles()).length, 1);
  const restored = await download.apply(scope);
  assert.equal(restored.prefix, '自定义');
  assert.equal(restored.classifierMode, 'local');
  assert.equal(restored.activeLlmProfileId, custom.id);
  assert.deepEqual(restored.playlistGroups, groups);
  const profiles = await b.db.getLlmProfiles();
  assert.equal(profiles.length, 2);
  const { updatedAt, ...imported } = profiles.find((p) => p.id === custom.id);
  assert.deepEqual(imported, custom);
  assert.equal(await b.db.getKv('remote_models:old'), null);
  assert.deepEqual(await b.db.getKv('playlist_catalog'), [{ listId: '2' }]);
  assert.equal((await b.db.getIgnoredTracks())[0].trackKey, 'B');
  assert.equal(await b.sync.hasConnection(), false);
  await a.sync.forget();
  assert.equal(await a.sync.hasConnection(), false);
  assert.ok(net.text);
});

test('同数量的模型方案中仅一套缺少密钥，上传和下载都默认保留目标端密钥', async (t) => {
  const net = server();
  const a = await device(t, net);
  const b = await device(t, net);
  const conn = login();
  const phrase = randomUUID();
  const first = { ...DEFAULT_LLM_PROFILE, apiKey: randomUUID() };
  const second = { ...first, id: randomUUID(), apiKey: randomUUID() };
  for (const dev of [a, b]) await dev.db.saveLlmProfile(first);
  await a.db.saveLlmProfile(second);
  await b.db.saveLlmProfile({ ...second, apiKey: '' });
  const start = await a.sync.preview('upload', conn, phrase);
  await start.apply(start.defaults, phrase);
  const partial = await b.sync.preview('upload', conn, phrase);
  assert.equal(partial.local.models, partial.remote.models);
  assert.equal(partial.keysAtRisk, 1);
  assert.equal(partial.defaults.models, false);
  await partial.apply(partial.defaults);
  const remote = await decryptConfig(net.text, phrase, 'settings');
  assert.ok(remote.config.models.profiles.find((p) => p.id === second.id).apiKey === second.apiKey);

  // 明确勾选仍可主动清除密钥。再次下载时，另一台设备的密钥也须得到保护。
  const explicit = await b.sync.preview('upload', conn, phrase);
  await explicit.apply({ models: true });
  const down = await a.sync.preview('download', conn, phrase);
  assert.equal(down.keysAtRisk, 1);
  assert.equal(down.defaults.models, false);
  await down.apply(down.defaults);
  assert.ok((await a.db.getLlmProfiles()).find((p) => p.id === second.id).apiKey === second.apiKey);
  await b.db.deleteLlmProfile(second.id);
  const missing = await b.sync.preview('upload', conn, phrase);
  await missing.apply({ models: true });
  const fewer = await a.sync.preview('download', conn, phrase);
  assert.equal(fewer.keysAtRisk, 1);
  assert.equal(fewer.defaults.models, false);
});

test('可只同步分组或忽略清单，未勾选的远端内容保留，写入失败整批回滚', async (t) => {
  const net = server();
  const a = await device(t, net);
  const b = await device(t, net);
  const conn = login();
  const phrase = randomUUID();
  for (let i = 0; i < 91; i++) await a.db.addIgnoredTrack({ trackKey: 'T' + i, name: '曲目' + i });
  const first = await a.sync.preview('upload', conn, phrase);
  await first.apply({ ignoredTracks: true }, phrase);
  await a.db.removeIgnoredTrack('T1');
  await a.db.saveSettings({ playlistGroups: { 6: 'era' } });
  const second = await a.sync.preview('upload', conn, phrase);
  await second.apply({ playlistGroups: true });
  const down = await b.sync.preview('download', conn, phrase);
  assert.equal(down.remote.models, null);
  assert.equal(down.defaults.models, false);
  const blank = await b.sync.preview('upload', conn, phrase);
  assert.equal(blank.defaults.playlistGroups, false);
  assert.equal(down.remote.ignoredTracks, '91 首');
  await b.db.addIgnoredTrack({ trackKey: 'old', name: '原有歌曲' });
  await assert.rejects(down.apply({ ignoredTracks: true }), /本机配置已变化/);
  const latest = await b.sync.preview('download', conn, phrase);
  b.sql.exec("CREATE TRIGGER stop BEFORE INSERT ON ignored_tracks BEGIN SELECT RAISE(ABORT, 'test'); END");
  await assert.rejects(latest.apply({ ignoredTracks: true, playlistGroups: true }), /恢复配置失败/);
  assert.equal((await b.db.getIgnoredTracks())[0].trackKey, 'old');
  assert.deepEqual((await b.db.getSettings()).playlistGroups, {});
  b.sql.exec('DROP TRIGGER stop');
  await latest.apply({ ignoredTracks: true, playlistGroups: true });
  assert.equal((await b.db.getIgnoredTracks()).length, 91);
  assert.deepEqual((await b.db.getSettings()).playlistGroups, { 6: 'era' });
});

test('错误口令、损坏数据、版本冲突和非法分组不会覆盖配置', async (t) => {
  const net = server();
  const { sync, db } = await device(t, net);
  const conn = login();
  const phrase = randomUUID();
  await assert.rejects(sync.preview('download', conn, phrase), /没有云端配置/);
  await assert.rejects(sync.preview('upload', conn, conn.password), /不能与/);
  const start = await sync.preview('upload', conn, phrase);
  await start.apply({ models: true }, phrase);
  const saved = net.text;
  await assert.rejects(sync.preview('upload', conn, randomUUID()), /口令/);
  const race = await sync.preview('upload', conn, phrase);
  net.tag++;
  await assert.rejects(race.apply({ playlistGroups: true }), /云端配置已变化/);
  assert.equal(net.text, saved);
  const corrupted = JSON.parse(saved);
  corrupted.data = (corrupted.data.startsWith('A') ? 'B' : 'A') + corrupted.data.slice(1);
  net.text = JSON.stringify(corrupted);
  await assert.rejects(sync.preview('download', conn, phrase), /损坏/);
  net.text = await encryptConfig({ updatedAt: Date.now(), config: { playlistGroups: { 1: 'unknown' } } }, phrase, 'settings');
  await assert.rejects(sync.preview('download', conn, phrase), /格式/);
  assert.deepEqual((await db.getSettings()).playlistGroups, {});
  assert.equal(net.tag, 2);
});

test('拒绝明文和含凭据的地址，错误信息不回显服务端内容，上传必须读回核对', async () => {
  const conn = login();
  const net = server();
  for (const url of [conn.address.replace('https:', 'http:'), conn.address + '?secret', conn.address.replace('//', '//abc@')]) {
    assert.throws(() => webdavClient({ net }, { ...conn, address: url }), /HTTPS|登录信息/);
  }
  assert.equal(net.requests.length, 0);
  const bad = webdavClient({ net: { request() { throw new Error(JSON.stringify(conn)); } } }, conn);
  await assert.rejects(bad.test(), (err) => !Object.values(conn).some((s) => err.message.includes(s)));
  for (const status of [301, 401, 403, 500]) {
    const client = webdavClient({ net: { request: () => ({ status, data: JSON.stringify(conn) }) } }, conn);
    await assert.rejects(client.read(), (err) => !Object.values(conn).some((s) => err.message.includes(s)));
  }
  const fakeSuccess = webdavClient({ net: { request: () => ({ status: 200, data: '' }) } }, conn);
  await assert.rejects(fakeSuccess.write('encrypted', null), /校验不一致/);
  await assert.rejects(fakeSuccess.write('encrypted', { text: 'changed', etag: '' }), /云端配置已变化/);
});

test('保留十个加密历史版本，恢复历史只更新本机，差异隐藏密钥及地址', async (t) => {
  const net = server();
  const { db, sync } = await device(t, net);
  const conn = login();
  const phrase = randomUUID();
  const profile = { ...DEFAULT_LLM_PROFILE, apiKey: randomUUID(), baseUrl: address() };
  await db.setKv('playlist_catalog', [{ listId: '8', name: '专题' }]);
  for (let i = 0; i < 12; i++) {
    await db.saveLlmProfile({ ...profile, model: 'test-' + i });
    await db.saveSettings({ playlistGroups: { 8: i % 2 ? 'scene' : 'era' } });
    const plan = await sync.preview('upload', conn, phrase);
    await plan.apply(plan.defaults, phrase);
  }
  assert.ok(!net.text.includes(profile.apiKey));
  const latest = await sync.preview('download', conn, phrase);
  assert.equal(latest.history.length, 10);
  await db.saveLlmProfile({ ...profile, apiKey: randomUUID(), baseUrl: address() });
  const old = await sync.preview('download', conn, phrase, latest.history[8].updatedAt);
  const changes = old.changes();
  assert.ok(changes.some((r) => r.label === '专题' && r.remote === '年代'));
  for (const s of [profile.apiKey, profile.baseUrl]) assert.ok(!JSON.stringify(changes).includes(s));
  const before = net.text;
  await old.apply(old.defaults);
  assert.equal((await db.getLlmProfiles())[0].model, 'test-2');
  assert.ok(net.text === before);
  assert.equal((await sync.status()).auto, false);
});

test('自动同步只覆盖确认过的范围，锁定或其他设备上传后不覆盖云端', async (t) => {
  const net = server();
  const a = await device(t, net);
  const b = await device(t, net);
  const conn = login();
  const phrase = randomUUID();
  const plan = await a.sync.preview('upload', conn, phrase);
  await plan.apply({ playlistGroups: true }, phrase);
  await a.sync.remember(conn, phrase);
  await a.sync.unlock(phrase);
  await a.sync.setAuto(true);
  await a.db.saveSettings({ playlistGroups: { 2: 'era' } });
  assert.ok(await a.sync.afterSave());
  const data = await decryptConfig(net.text, phrase, 'settings');
  assert.deepEqual(data.config, { playlistGroups: { 2: 'era' } });
  assert.ok(await a.sync.checkRemote());
  a.sync.lock();
  await assert.rejects(a.sync.afterSave(), /解锁/);
  await a.sync.unlock(phrase);
  await b.db.saveSettings({ playlistGroups: { 2: 'scene' } });
  const other = await b.sync.preview('upload', conn, phrase);
  await other.apply({ playlistGroups: true });
  const before = net.text;
  await a.db.saveSettings({ playlistGroups: { 2: 'exclusive' } });
  assert.equal(await a.sync.checkRemote(), false);
  await assert.rejects(a.sync.afterSave(), /暂停/);
  assert.ok(before === net.text);
  assert.ok((await a.sync.preview('download', conn, phrase)).conflict);
});

test('分组说明可单独加密同步，旧版关键词和排除词不进入快照', async (t) => {
  const net = server();
  const a = await device(t, net);
  const b = await device(t, net);
  const conn = login();
  const phrase = randomUUID();
  const playlistRules = { 4: { description: '指定专题', keywords: '示例', excludeKeywords: '翻唱' } };
  await a.db.setKv('settings', { playlistRules });
  const up = await a.sync.preview('upload', conn, phrase);
  await up.apply({ playlistRules: true }, phrase);
  const down = await b.sync.preview('download', conn, phrase);
  const result = await down.apply(down.defaults);
  const expected = { 4: { description: '指定专题' } };
  assert.deepEqual(result.playlistRules, expected);
  assert.deepEqual((await decryptConfig(net.text, phrase, 'settings')).config.playlistRules, expected);
  assert.deepEqual(Object.keys((await decryptConfig(net.text, phrase, 'settings')).config), ['playlistRules']);
});

test('旧版云端规则只恢复说明，未勾选说明同步时生成说明不会触发上传', async (t) => {
  const net = server();
  const { db, sync } = await device(t, net);
  const conn = login();
  const phrase = randomUUID();
  const old = { 2: { description: '安静专注', keywords: '旧词' }, 3: { excludeKeywords: '忽略' } };
  net.text = await encryptConfig({ updatedAt: Date.now(), config: { playlistRules: old } }, phrase, 'settings');
  const preview = await sync.preview('download', conn, phrase);
  assert.equal(preview.remote.playlistRules, '1 张');
  await preview.apply(preview.defaults);
  assert.deepEqual((await db.getSettings()).playlistRules, { 2: { description: '安静专注' } });
  await sync.remember(conn, phrase);
  await sync.unlock(phrase);
  await sync.setAuto(true);
  await db.saveSettings({ playlistRules: { 2: { description: '安静专注' }, 4: { description: '新生成的说明' } } });
  assert.equal(await sync.afterSave('playlistRules'), true);
  assert.equal((await decryptConfig(net.text, phrase, 'settings')).config.playlistRules[4].description, '新生成的说明');
  const up = await sync.preview('upload', conn, phrase);
  await up.apply({ playlistGroups: true });
  const before = net.requests.length;
  await sync.afterSave('playlistRules');
  assert.equal(net.requests.length, before);
});
