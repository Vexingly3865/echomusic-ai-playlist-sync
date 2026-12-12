import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { AiPlaylistSyncService } from '../src/service.js';
import { buildClassificationMessages } from '../src/classifier/promptBuilder.js';
import { normalizeRemoteTrack } from '../src/kugou/client.js';
import { applyManualSelection, editTargets, previewRemovals } from '../src/sync/preview.js';
import { automationOptions, nextDailyDelay } from '../src/sync/automation.js';
import { executeSyncPlan } from '../src/sync/runner.js';

// 使用真实内存 SQLite，所有歌单、模型和宿主操作都在测试进程中模拟。
async function fixture(t) {
  const sql = new DatabaseSync(':memory:');
  t.after(() => sql.close());
  const db = {
    ok: true,
    exec: (query) => { sql.exec(query); return { ok: true }; },
    run: (query, args) => ({ ok: true, ...sql.prepare(query).run(...args) }),
    get: (query, args) => ({ ok: true, row: sql.prepare(query).get(...args) }),
    all: (query, args, { limit }) => ({
      ok: true, rows: sql.prepare(query + ' LIMIT ?').all(...args, limit),
    }),
    transaction: (stmts) => {
      for (const { sql: query, params } of stmts) db.run(query, params);
      return { ok: true };
    },
  };
  const lists = {
    1: { name: '我喜欢', ids: [1, 2, 3, 4] },
    2: { name: '【AI】工作', ids: [1, 2, 3] },
    3: { name: '【AI】90后', ids: [1, 2] },
    4: { name: '【AI】专题', ids: [1] },
  };
  const tasks = [];
  const ctx = {
    sqlite: { open: () => db },
    net: { request: async () => ({ status: 200, data: { choices: [{ message: { content: '{"results":[]}' } }] } }) },
    tasks: { register: () => ({
      signal: new AbortController().signal, update() {},
      finish: (status) => tasks.push(status),
    }) },
    kugou: {
      user: { getUserDetail: () => ({ userid: 7 }) },
      playlist: {
        getUserPlaylists: () => ({ status: 1, data: {
          info: Object.entries(lists).map(([id, list]) => ({
            listid: id, name: list.name, count: list.ids.length, type: 0, is_edit: 1,
            list_create_userid: 7, is_def: id === '1' ? 2 : 0,
          })),
        } }),
        getPlaylistTracksNew: (id) => ({ status: 1, data: {
          listid: id, count: lists[id].ids.length, list_ver: 1, info: lists[id].ids.map(rawTrack),
        } }),
      },
    },
  };
  const service = new AiPlaylistSyncService(ctx);
  await service.init();
  return { service, ctx, lists, tasks };
}

function rawTrack(id) {
  return { name: '歌手 - 曲目' + id, fileid: id, mixsongid: 100 + id, hash: 'HASH' + id };
}

function addPlan({ ctx, service, lists }, ids, batchSizeAdd = 35) {
  lists[1].ids = ids;
  lists[2].ids = [];
  const tracks = ids.map((id) => normalizeRemoteTrack(rawTrack(id)));
  return {
    ctx, db: service.db, kugouClient: service.kugou,
    settings: { batchSizeAdd, throttleMinMs: 0, throttleMaxMs: 0 },
    plan: { additions: [{ listId: '2', listName: lists[2].name, tracks }] },
  };
}

test('批量请求降级为单首后，35 首都经过写后核对，成功明细不重复', async (t) => {
  const f = await fixture(t);
  const ids = Array.from({ length: 35 }, (_, i) => i + 1);
  const args = addPlan(f, ids);
  f.service.kugou.addTracksRaw = async (id, tracks) => {
    if (tracks.length > 1) throw new Error('只接收单首');
    f.lists[id].ids.push(tracks[0].fileId);
  };
  const result = await executeSyncPlan(args);
  assert.deepEqual(f.lists[2].ids, ids);
  assert.equal(result.actualAdd, 35);
  assert.deepEqual(result.failedAdds, []);
  const [run] = await args.db.getSyncRuns();
  assert.equal(run.actualAdd, 35);
  assert.equal(run.status, 'completed');
  assert.deepEqual((await args.db.getSyncRunItems(run.runId)).map((i) => i.track.fileId), ids);
});

test('服务端部分接收时继续处理余项，单首被拒绝后仍处理后续歌曲', async (t) => {
  const f = await fixture(t);
  const args = addPlan(f, [1, 2, 3, 4]);
  f.service.kugou.addTracksRaw = async (id, tracks) => {
    if (tracks[0].fileId !== 2) f.lists[id].ids.push(tracks[0].fileId);
  };
  const result = await executeSyncPlan(args);
  assert.equal(result.ok, false);
  assert.deepEqual(f.lists[2].ids, [1, 3, 4]);
  assert.equal(result.actualAdd, 3);
  assert.deepEqual(result.failedAdds.map((f) => f.track.fileId), [2]);
  const [run] = await args.db.getSyncRuns();
  assert.equal(run.status, 'partial');
  assert.equal(run.actualAdd, 3);
  assert.deepEqual(f.tasks, ['error']);
  const items = await args.db.getSyncRunItems(run.runId);
  assert.deepEqual(items.map((i) => i.status), ['ok', 'failed', 'ok', 'ok']);
});

for (const interrupted of ['限流', '取消']) {
  test('后续写入遇到' + interrupted + '，前 5 首已落库并可从历史记录撤销', async (t) => {
    const f = await fixture(t);
    const args = addPlan(f, [1, 2, 3, 4, 5, 6, 7], 5);
    f.lists[2].ids.push(10);
    let during;
    f.service.kugou.addTracksRaw = async (id, tracks) => {
      if (tracks.length === 5) {
        f.lists[id].ids.push(...tracks.map((track) => track.fileId));
        return;
      }
      const [run] = await args.db.getSyncRuns();
      during = [run.status, run.actualAdd, (await args.db.getSyncRunItems(run.runId)).length];
      if (interrupted === '取消') throw new DOMException('取消', 'AbortError');
      throw new Error('429 限流');
    };
    await assert.rejects(executeSyncPlan(args), /限流|取消/);
    assert.deepEqual(during, ['running', 5, 5]);
    const [run] = await args.db.getSyncRuns();
    assert.equal(run.actualAdd, 5);
    assert.equal(run.status, interrupted === '取消' ? 'aborted' : 'error');
    const items = await args.db.getSyncRunItems(run.runId);
    assert.deepEqual(items.map((i) => i.track.fileId), [1, 2, 3, 4, 5]);
    f.ctx.kugou.playlist.deletePlaylistTrack = (id, files) => {
      const removed = files.split(',').map(Number);
      f.lists[id].ids = f.lists[id].ids.filter((n) => !removed.includes(n));
      return { status: 1 };
    };
    assert.equal((await f.service.rollbackRun(run.runId)).revertedRemove, 5);
    assert.deepEqual(f.lists[2].ids, [10]);
  });
}

test('撤销部分加回失败时停止后续删除，重试时跳过已恢复的歌曲', async (t) => {
  const { service, ctx, lists, tasks } = await fixture(t);
  const settings = { throttleMinMs: 0, throttleMaxMs: 0 };
  await service.db.saveSettings(settings);
  await service.db.appendSyncRunItems([5, 6, 1].map((id) => {
    const track = normalizeRemoteTrack(rawTrack(id));
    return { runId: 'undo', action: id === 1 ? 'add' : 'remove', track, trackKey: track.trackKey,
      listId: '2', listName: lists[2].name, status: 'ok' };
  }));
  let allowAll = false;
  service.kugou.addTracksRaw = async (id, batch) => {
    for (const track of batch) {
      if (allowAll || track.fileId === 5) lists[id].ids.push(track.fileId);
    }
  };
  ctx.kugou.playlist.deletePlaylistTrack = (id, files) => {
    lists[id].ids = lists[id].ids.filter((n) => n !== Number(files));
    return { status: 1 };
  };
  await assert.rejects(service.rollbackRun('undo'), /撤销未完成.*已恢复 1 首.*1 首未能加回/);
  assert.deepEqual(tasks, ['error']);
  assert.deepEqual(lists[2].ids, [1, 2, 3, 5]);
  allowAll = true;
  const retried = await service.rollbackRun('undo');
  assert.equal(retried.restoredAdd, 1);
  assert.deepEqual(lists[2].ids, [2, 3, 5, 6]);
  assert.deepEqual(tasks, ['error', 'completed']);
});

test('手动分组优先，改名后仍控制本地补维、AI 提示与独占冲突，恢复自动后重新推断', async (t) => {
  const { service, lists } = await fixture(t);
  const playlistGroups = { 2: 'era', 3: 'scene', 4: 'exclusive' };
  await service.db.saveSettings({ classifierMode: 'local', playlistGroups });
  const local = await service.scanAndPreview();
  assert.deepEqual(local.profiles.map((p) => p.dimensionGroup), ['era', 'scene', 'exclusive']);
  assert.deepEqual(local.profiles.map((p) => p.pinnedTracks.length), [3, 0, 0]);
  assert.deepEqual(local.diff.exclusiveConflicts.map((r) => r.listId), ['2', '3']);
  const partial = local.predictions.find((p) => p.track.fileId === 3);
  assert.deepEqual(partial.missingDimensions, ['scene']);
  assert.deepEqual(partial.selectedListIds, ['3']);

  lists[4].name = '【AI】新专题';
  let prompt;
  service.llmClient.classifyBatch = async (_profile, items, profiles) => {
    prompt = buildClassificationMessages({ items, profiles })[0].content;
    return { results: items.map((item) => ({
      id: item.trackKey, playlists: ['【AI】新专题', '【AI】工作'], confidence: 0.92,
    })) };
  };
  await service.db.saveSettings({ classifierMode: 'cloud' });
  const cloud = await service.scanAndPreview();
  assert.match(prompt, /### 年代维度[^#]+【AI】工作/);
  assert.match(prompt, /### 场景维度[^#]+【AI】90后/);
  assert.match(prompt, /### 独占专题[^#]+【AI】新专题/);
  assert.equal(cloud.llmUsedCount, 2);
  assert.deepEqual(cloud.predictions[0].selectedListIds, ['4']);

  await service.db.saveSettings({ classifierMode: 'local', playlistGroups: {} });
  await assert.rejects(service.reclassifyItemsWithLlm(cloud.predictions), /歌单分组已更改/);
  await assert.rejects(service.runConfirmedSync(), /歌单分组已更改/);
  const auto = await service.scanAndPreview();
  assert.deepEqual(auto.profiles.map((p) => p.dimensionGroup), ['scene', 'era', 'scene']);
  assert.equal(auto.diff.exclusiveConflicts.length, 0);
});

test('首次刷新分组只读取歌单目录，再次打开设置无需联网或先扫描歌曲', async (t) => {
  const { ctx, service, lists } = await fixture(t);
  ctx.kugou.playlist.getPlaylistTracksNew = () => assert.fail('不应读取曲目');
  const catalog = await service.getPlaylistGroupOptions(true);
  assert.equal(catalog.length, 3);
  assert.deepEqual(catalog[0], { listId: '2', name: '【AI】工作', count: 3, lastGroup: undefined });
  delete lists[4];
  const refreshed = await service.getPlaylistGroupOptions(true);
  assert.equal(refreshed.length, 2);
  ctx.kugou.playlist.getUserPlaylists = () => assert.fail('不应请求远端目录');
  assert.deepEqual(await service.getPlaylistGroupOptions(), refreshed);
});

test('酷狗未确认删除时保留云端红心的预览和宿主缓存，确认成功后才清除', async (t) => {
  const { ctx, service, lists } = await fixture(t);
  const track = normalizeRemoteTrack(rawTrack(1));
  const snap = service.lastSnapshot = {
    userId: '7',
    liked: { listId: '1', tracks: [track] },
    predictions: [{ trackKey: track.trackKey, track, localUnhearted: true }],
  };
  let forgotten = 0;
  ctx.stores = { playlist: { favoritesLoaded: true, isFavoriteSong: () => false, forgetPlaylistSongs: () => forgotten++ } };
  for (const reply of [
    { status: 0, error_code: 10001, msg: '删除被拒绝' },
    { status: 1, errcode: '123' }, { ok: true, data: { status: 0 } }, { ok: false }, {}, null,
  ]) {
    ctx.kugou.playlist.deletePlaylistTrack = () => reply;
    await assert.rejects(service.removeGhostLikedTrack(track), /删除被拒绝|酷狗未确认/);
    assert.equal(snap.liked.tracks.length, 1);
    assert.equal(snap.predictions.length, 1);
    assert.equal(forgotten, 0);
  }
  ctx.kugou.playlist.deletePlaylistTrack = (id, files) => {
    assert.deepEqual([id, files], ['1', '1']);
    lists[1].ids = [2, 3, 4];
    return { status: '1', error_code: 0 };
  };
  await service.removeGhostLikedTrack(track);
  assert.equal(snap.liked.tracks.length, 0);
  assert.equal(snap.predictions.length, 0);
  assert.equal(forgotten, 1);
});

test('批量移出中途失败，只记录已成功的数量，失败项和永久忽略不参与撤销', async (t) => {
  const { service, lists, ctx, tasks } = await fixture(t);
  const { db, kugou } = service;
  lists[2].ids = [5, 6];
  const removals = lists[2].ids.map((fileId) => ({
    fileId, selected: true, reasonType: 'unliked', listId: '2',
    listName: lists[2].name, track: normalizeRemoteTrack(rawTrack(fileId)),
  }));
  const ignoreEntries = [{ track: normalizeRemoteTrack(rawTrack(4)) }];
  const settings = { batchSizeDel: 1, throttleMinMs: 0, throttleMaxMs: 0 };
  ctx.kugou.playlist.deletePlaylistTrack = (_listId, files) => {
    if (files === '6') return { status: 0, error_code: 10001, msg: '删除失败' };
    lists[2].ids = [6];
    return { status: 1 };
  };
  await assert.rejects(executeSyncPlan({
    db, ctx, kugouClient: kugou, settings, plan: { removals, ignoreEntries },
  }), /删除失败.*10001/);
  const [run] = await db.getSyncRuns();
  assert.equal(run.status, 'error');
  assert.equal(run.actualRemove, 1);
  assert.deepEqual(tasks, ['error']);
  const items = await db.getSyncRunItems(run.runId);
  assert.deepEqual(items.map((x) => [x.action, x.status, x.track.fileId]), [
    ['ignore', 'ok', 4], ['remove', 'ok', 5], ['remove', 'failed', 6],
  ]);
  assert.match(items[2].error, /删除失败/);
  assert.equal(items[1].listName, '【AI】工作');
  ctx.kugou.playlist.addPlaylistTrack = (id, packed) => {
    assert.equal(id, '2');
    assert.match(packed, /HASH5/);
    assert.doesNotMatch(packed, /HASH4|HASH6/);
    lists[2].ids.push(5);
    return { status: 1 };
  };
  const rollback = await service.rollbackRun(run.runId);
  assert.equal(rollback.restoredAdd, 1);
  assert.equal((await db.getIgnoredTracks()).length, 1);
});

test('撤销新增时酷狗拒绝删除，不显示撤销成功', async (t) => {
  const { ctx, service, tasks } = await fixture(t);
  const track = normalizeRemoteTrack(rawTrack(1));
  await service.db.appendSyncRunItems([{
    runId: 'undo', action: 'add', track, trackKey: track.trackKey,
    listId: '2', listName: '【AI】工作', status: 'ok',
  }]);
  ctx.kugou.playlist.deletePlaylistTrack = () => ({ status: 0, msg: '拒绝移出' });
  await assert.rejects(service.rollbackRun('undo'), /拒绝移出/);
  assert.deepEqual(tasks, ['error']);
});

test('历史明细只读指定批次，分段读取不丢失、重复或混入其他批次', async (t) => {
  const { service } = await fixture(t);
  await service.db.appendSyncRunItems(Array.from({ length: 2003 }, (_, i) => ({
    runId: i === 1000 ? 'other' : 'large', action: 'add', listId: '2', listName: '【AI】工作',
    trackKey: String(i), track: { name: '歌手 - 歌曲' + i }, status: 'ok',
  })));
  const items = await service.db.getSyncRunItems('large');
  assert.equal(items.length, 2002);
  assert.equal(new Set(items.map((x) => x.trackKey)).size, 2002);
  assert.equal(items[1000].track.name, '歌手 - 歌曲1001');
  assert.ok(items.every((x) => x.runId === 'large'));
});

test('分组说明按 ID 保存，改名后继续应用，旧关键词被忽略，过期预览不能执行', async (t) => {
  const { service, lists } = await fixture(t);
  const rule = { description: '只收录指定专题', keywords: '曲目4，主题曲, 曲目4', excludeKeywords: '翻唱' };
  await service.db.saveSettings({ classifierMode: 'local', playlistGroups: { 4: 'exclusive' }, playlistRules: { 4: rule } });
  lists[4].name = '【AI】已改名';
  const snap = await service.scanAndPreview();
  const profile = snap.profiles.find((p) => p.listId === '4');
  assert.equal(profile.keywords, undefined);
  assert.equal(profile.excludeKeywords, undefined);
  assert.equal(profile.description, rule.description);
  assert.ok(!snap.predictions.find((p) => p.track.fileId === 4).selectedListIds.includes('4'));
  await service.db.saveSettings({ playlistRules: {} });
  await assert.rejects(service.runConfirmedSync(), /分组说明已更改/);
});

test('增量扫描仅实读变更的歌单，按输入复用有效推荐，改说明与完整扫描强制更新', async (t) => {
  const { service, ctx } = await fixture(t);
  const api = ctx.kugou.playlist;
  const catalog = api.getUserPlaylists;
  const detail = api.getPlaylistTracksNew;
  const versions = [0, 1, 1, 1, 1];
  const reads = [];
  const calls = [];
  api.getUserPlaylists = () => {
    const res = catalog();
    for (const list of res.data.info) list.list_ver = versions[list.listid];
    return res;
  };
  api.getPlaylistTracksNew = (id) => {
    reads.push(id);
    const res = detail(id);
    res.data.list_ver = versions[id];
    return res;
  };
  service.llmClient.classifyBatch = async (_profile, items) => {
    calls.push(items.length);
    return { results: items.map((item) => ({
      id: item.trackKey, playlists: ['【AI】工作', '【AI】90后'], confidence: 0.9,
    })) };
  };
  await service.db.saveSettings({ classifierMode: 'cloud', playlistGroups: { 2: 'scene', 3: 'era', 4: 'exclusive' } });
  const first = await service.scanAndPreview();
  assert.equal(first.llmUsedCount, 2);
  assert.equal(reads.length, 4);
  const second = await service.scanAndPreview();
  assert.equal(second.cachedPlaylistCount, 4);
  assert.equal(second.cachedPredictionCount, 2);
  assert.deepEqual(calls, [2]);
  assert.equal(reads.length, 4);
  versions[3]++;
  await service.scanAndPreview();
  assert.deepEqual(reads.slice(4), ['3']);
  await service.reclassifyItemsWithLlm(second.predictions.slice(0, 1));
  assert.equal((await service.scanAndPreview()).cachedPredictionCount, 1);
  await service.db.saveSettings({ playlistRules: { 2: { description: '陪伴写作' } } });
  assert.equal((await service.scanAndPreview()).cachedPredictionCount, 0);
  const full = await service.scanAndPreview(null, null, { full: true });
  assert.equal(full.cachedPlaylistCount, 0);
  assert.equal(full.cachedPredictionCount, 0);
  assert.equal(reads.length, 9);
  assert.deepEqual(calls, [2, 1, 1, 2, 2]);
});

test('目录无版本号时核实首页，只在首页、总数与有效版本均匹配时跳过后续页', async (t) => {
  const { service, ctx, lists } = await fixture(t);
  await service.db.saveSettings({ classifierMode: 'local' });
  const api = ctx.kugou.playlist;
  const read = api.getPlaylistTracksNew;
  const pages = [];
  let version = 1;
  api.getPlaylistTracksNew = (id, page) => {
    const res = read(id);
    if (id === '1') {
      pages.push(page);
      res.data.list_ver = version;
      res.data.info = res.data.info.slice((page - 1) * 2, page * 2);
    }
    return res;
  };
  await service.scanAndPreview();
  await service.scanAndPreview();
  assert.deepEqual(pages, [1, 2, 1]);
  lists[1].ids[0] = 8;
  assert.equal((await service.scanAndPreview()).liked.tracks[0].fileId, 8);
  version = 0;
  await service.scanAndPreview();
  await service.scanAndPreview();
  assert.deepEqual(pages.slice(3), [1, 2, 1, 2, 1, 2]);
});

test('预览后独占冲突消失则不移出，执行前清除涉及歌单的缓存', async (t) => {
  const { service, ctx, lists } = await fixture(t);
  await service.db.saveSettings({ classifierMode: 'local', playlistGroups: { 4: 'exclusive' } });
  const snap = await service.scanAndPreview();
  assert.equal(snap.diff.exclusiveConflicts.length, 2);
  for (const item of snap.predictions) item.skipped = true;
  lists[4].ids = [];
  ctx.kugou.playlist.deletePlaylistTrack = () => assert.fail('不应移出');
  const result = await service.runConfirmedSync();
  assert.equal(result.actualRemove, 0);
  assert.equal(await service.db.getKv('scan:v1:7:2'), null);
  assert.ok(await service.db.getKv('scan:v1:7:1'));
});

test('失败的模型调用不缓存，无待分类项时跳过特征提取和模型训练', async (t) => {
  const { service, lists } = await fixture(t);
  let attempts = 0;
  service.llmClient.classifyBatch = async () => { attempts++; throw new Error('测试异常'); };
  await service.db.saveSettings({ classifierMode: 'cloud' });
  await service.scanAndPreview();
  await service.scanAndPreview();
  assert.equal(attempts, 2);
  lists[1].ids = [1];
  service.db.getAllTrackFeatures = () => assert.fail('不应提取');
  service.localModel.fit = () => assert.fail('不应训练');
  const snap = await service.scanAndPreview();
  assert.equal(snap.predictions.length, 0);
});

async function historyFixture(t, rows) {
  const f = await fixture(t);
  const { db } = f.service;
  const runId = 'history-test';
  await db.saveSettings({
    throttleMinMs: 0, throttleMaxMs: 0, playlistGroups: { 2: 'scene', 3: 'era', 4: 'exclusive' },
  });
  await db.createSyncRun({ runId, status: 'partial', startedAt: 1, summary: { userId: 7 } });
  await db.appendSyncRunItems(rows.map(([id, list, action, status = 'failed']) => {
    const track = normalizeRemoteTrack(rawTrack(id));
    return {
      runId, action, track, trackKey: track.trackKey, listId: String(list), listName: f.lists[list].name,
      status, error: status === 'failed' ? '模拟拒绝' : '',
    };
  }), { updateCounts: true });
  const writes = [];
  f.service.kugou.addTracksRaw = async (id, tracks) => {
    writes.push(['add', id, ...tracks.map((track) => track.fileId)]);
    f.lists[id].ids.push(...tracks.map((track) => track.fileId));
  };
  f.ctx.kugou.playlist.deletePlaylistTrack = (id, files) => {
    const removed = files.split(',').map(Number);
    writes.push(['remove', id, ...removed]);
    f.lists[id].ids = f.lists[id].ids.filter((n) => !removed.includes(n));
    return { status: 1 };
  };
  return { ...f, db, writes, runId, items: await db.getSyncRunItems(runId) };
}

test('单曲撤销跨多张歌单，仅处理成功项，整批撤销不会再删用户后来加回的歌曲', async (t) => {
  const { db, lists, service, runId, items, writes } = await historyFixture(t, [
    [1, 2, 'add', 'ok'], [1, 3, 'add', 'ok'], [1, 4, 'remove'], [2, 2, 'add', 'ok'],
  ]);
  await service.rollbackRun(runId, items[0].trackKey);
  assert.deepEqual(writes, [['remove', '2', 1], ['remove', '3', 1]]);
  const [partial] = await db.getSyncRuns();
  assert.deepEqual([partial.undoable, partial.undone, partial.failed], [1, 2, 1]);
  assert.equal(partial.actualAdd, 3);
  lists[2].ids.push(1);
  await assert.rejects(service.rollbackRun(runId, items[0].trackKey), /没有可回滚/);
  await service.rollbackRun(runId);
  assert.deepEqual(lists[2].ids, [3, 1]);
  assert.equal(writes.length, 3);
  const [done] = await db.getSyncRuns();
  assert.deepEqual([done.undoable, done.undone, done.failed], [0, 3, 1]);
  await assert.rejects(service.rollbackRun(runId), /没有可回滚/);
});

test('单项重试新增只写原目标，新批次可撤销，原错误保留，重复重试被阻止', async (t) => {
  const { db, service, runId, items, writes } = await historyFixture(t, [[4, 2, 'add'], [3, 3, 'add']]);
  service.llmClient.classifyBatch = () => assert.fail('重试不应调用模型');
  const res = await service.retryFailed(runId, items[0].id);
  assert.equal(res.actualAdd, 1);
  assert.deepEqual(writes, [['add', '2', 4]]);
  const after = await db.getSyncRunItems(runId);
  assert.deepEqual(after.map((i) => i.status), ['retried', 'failed']);
  assert.equal(after[0].error, '模拟拒绝');
  const [latest, prior] = await db.getSyncRuns();
  assert.equal(latest.summary.retryOf, runId);
  assert.equal(prior.retried, 1);
  assert.equal(prior.undoable, 0);
  await assert.rejects(service.retryFailed(runId, items[0].id), /没有需要重试/);
  await service.rollbackRun(res.runId);
  assert.deepEqual(writes[1], ['remove', '2', 4]);
  assert.equal((await db.getSyncRuns(20, { failedOnly: true })).length, 1);
});

test('失败移出用当前 fileId 重试，服务端拒绝不会标为成功，已重新点红心则跳过', async (t) => {
  const { ctx, service, lists, db, runId, items } = await historyFixture(t, [[5, 2, 'remove'], [3, 2, 'remove']]);
  lists[2].ids.push(5);
  const api = ctx.kugou.playlist;
  const read = api.getPlaylistTracksNew;
  api.getPlaylistTracksNew = (id) => {
    const res = read(id);
    for (const track of res.data.info) if (track.fileid === 5) track.fileid = 55;
    return res;
  };
  let accept = false;
  let calls = 0;
  api.deletePlaylistTrack = (id, files) => {
    assert.equal(id, '2');
    assert.equal(files, '55');
    calls++;
    if (!accept) return { status: 0, msg: '请求被拒绝' };
    lists[2].ids = [1, 2, 3];
    return { status: 1 };
  };
  await assert.rejects(service.retryFailed(runId, items[1].id), /已变化/);
  await assert.rejects(service.retryFailed(runId, items[0].id), /请求被拒绝/);
  assert.equal((await db.getSyncRunItems(runId))[0].status, 'failed');
  accept = true;
  const result = await service.retryFailed(runId);
  assert.equal(result.actualRemove, 1);
  assert.equal(result.skipped, 1);
  assert.equal(calls, 2);
  assert.deepEqual((await db.getSyncRunItems(runId)).map((i) => i.status), ['retried', 'failed']);
});

test('不重试已取消红心、已忽略或原账号以外的失败操作', async (t) => {
  const { service, db, lists, writes, runId, items, ctx } = await historyFixture(t, [[4, 2, 'add'], [1, 2, 'add', 'ok']]);
  lists[1].ids = [1, 2, 3];
  await assert.rejects(service.retryFailed(runId), /已变化/);
  lists[1].ids.push(4);
  await db.addIgnoredTrack(items[0].track, '测试');
  await assert.rejects(service.retryFailed(runId), /已变化/);
  const catalog = ctx.kugou.playlist.getUserPlaylists;
  ctx.kugou.user.getUserDetail = () => ({ userid: 8 });
  ctx.kugou.playlist.getUserPlaylists = () => {
    const res = catalog();
    for (const row of res.data.info) row.list_create_userid = 8;
    return res;
  };
  await assert.rejects(service.retryFailed(runId), /切回/);
  await assert.rejects(service.rollbackRun(runId), /切回/);
  assert.equal(writes.length, 0);
});

test('跨批次搜索与分页按时间和批次号稳定排序，支持同一时刻、中文与特殊字符', async (t) => {
  const { service } = await fixture(t);
  const { db } = service;
  for (let id = 0; id < 42; id++) {
    const runId = 'batch-' + String(id).padStart(2, '0');
    await db.createSyncRun({ runId, startedAt: 100, status: 'completed' });
    await db.appendSyncRunItems([{
      runId, listId: '2', listName: id === 0 ? '【AI】特别歌单' : '【AI】场景', action: 'add',
      trackKey: String(id), track: { name: id === 0 ? '小舟 - Rain 100%' : '民谣' }, status: id === 0 ? 'failed' : 'ok',
    }]);
  }
  const first = await db.getSyncRuns(20);
  const next = await db.getSyncRuns(20, { before: first.at(-1) });
  const last = await db.getSyncRuns(20, { before: next.at(-1) });
  assert.equal(new Set([...first, ...next, ...last].map((r) => r.runId)).size, 42);
  for (const query of ['小舟', 'rain', '%', '特别歌单', 'batch-00', '1970-01']) {
    const hits = await db.getSyncRuns(20, { query, failedOnly: query === '1970-01' });
    assert.deepEqual(hits.map((r) => r.runId), ['batch-00']);
  }
  assert.equal((await db.getSyncRuns(20, { query: "x' OR 1=1 --" })).length, 0);
});

test('撤销时不移出后来手动重新添加的同曲新记录', async (t) => {
  const { ctx, service, runId, writes } = await historyFixture(t, [[4, 2, 'add']]);
  const read = ctx.kugou.playlist.getPlaylistTracksNew;
  let fileId = 500;
  ctx.kugou.playlist.getPlaylistTracksNew = (id) => {
    const res = read(id);
    if (id === '2') for (const track of res.data.info) if (track.fileid === 4) track.fileid = fileId;
    return res;
  };
  const retry = await service.retryFailed(runId);
  assert.equal(retry.items[0].track.addedFileId, 500);
  fileId++;
  const undone = await service.rollbackRun(retry.runId);
  assert.equal(undone.revertedRemove, 0);
  assert.deepEqual(writes, [['add', '2', 4]]);
});

test('AI 分类先批量补齐空白说明，当次立即使用，已有说明、手动微调和未扫描歌单保持不变', async (t) => {
  const { service, ctx } = await fixture(t);
  const descriptions = {
    2: { description: '我写的工作说明' }, 3: { description: '  ' }, 9: { description: '其他歌单' },
  };
  await service.db.saveSettings({
    classifierMode: 'cloud', playlistGroups: { 2: 'scene', 3: 'era', 4: 'exclusive' }, playlistRules: descriptions,
  });
  const requests = [];
  const classificationPrompts = [];
  const sync = [];
  service.configSync.afterSave = async (section) => sync.push(section);
  ctx.net.request = async ({ body }) => {
    const messages = JSON.parse(body).messages;
    const { playlists } = JSON.parse(messages[1].content);
    requests.push(playlists);
    const results = playlists.map((p) => ({ id: p.id, description: '自动说明 ' + p.name })).reverse();
    return { status: 200, data: { choices: [{ message: { content: JSON.stringify({ results }) } }] } };
  };
  service.llmClient.classifyBatch = async (profile, items, profiles) => {
    classificationPrompts.push(buildClassificationMessages({ items, profiles })[0].content);
    return { results: items.map((item) => ({ id: item.trackKey, playlists: ['2', '3'], confidence: 0.9 })) };
  };
  const snap = await service.scanAndPreview();
  assert.equal(requests.length, 1);
  assert.deepEqual(requests[0].map((p) => p.name), ['【AI】90后', '【AI】专题']);
  assert.deepEqual(requests[0].map((p) => p.group), ['年代维度', '独占专题']);
  assert.deepEqual(Object.keys(requests[0][0]), ['id', 'name', 'group', 'samples']);
  assert.equal(requests[0][0].samples.length, 2);
  assert.equal(snap.profiles[1].description, '自动说明 【AI】90后');
  assert.match(classificationPrompts[0], /我写的工作说明/);
  assert.match(classificationPrompts[0], /自动说明 【AI】专题/);
  assert.deepEqual(sync, ['playlistRules']);
  const saved = await service.db.getSettings();
  assert.equal(saved.playlistRules[9].description, '其他歌单');
  assert.equal(saved.playlistRules[3].description, '自动说明 【AI】90后');
  assert.equal(JSON.stringify(saved.playlistRules), snap.ruleVersion);
  assert.equal((await service.scanAndPreview()).cachedPredictionCount, 2);
  assert.equal(requests.length, 1);

  // 已打开但没有动过说明的设置页不能用过期内容覆盖新说明。
  await service.db.saveSettings({ playlistRules: { 2: descriptions[2], 9: descriptions[9] } },
    { 2: descriptions[2], 9: descriptions[9] });
  assert.deepEqual((await service.db.getSettings()).playlistRules, saved.playlistRules);
  saved.playlistRules[3].description = '只看原曲流行年代';
  await service.db.saveSettings({ playlistRules: saved.playlistRules });
  await service.scanAndPreview(null, null, { full: true });
  assert.equal(requests.length, 1);
  assert.match(classificationPrompts.at(-1), /只看原曲流行年代/);
  delete saved.playlistRules[4];
  await service.db.saveSettings({ playlistRules: saved.playlistRules });
  await service.scanAndPreview();
  assert.deepEqual(requests[1].map((p) => p.name), ['【AI】专题']);
});

test('模型漏答、错号、重复或返回无效内容时仍继续分类，下次只补缺失项', async (t) => {
  const { service, ctx } = await fixture(t);
  const batches = [];
  let classified = 0;
  service.llmClient.classifyBatch = async () => { classified++; return { results: [] }; };
  ctx.net.request = async ({ body }) => {
    const { playlists } = JSON.parse(JSON.parse(body).messages[1].content);
    batches.push(playlists);
    const results = [
      { id: 'p1', description: '  轻柔\n专注  ' },
      { id: 'p2', description: '重复一' }, { id: 'p2', description: '重复二' },
      { id: 'p3', description: ' ' }, { id: 'p9', description: '无关说明' },
    ];
    const content = batches.length === 1 ? JSON.stringify({ results }) : '返回格式错误';
    return { status: 200, data: { choices: [{ message: { content } }] } };
  };
  await service.scanAndPreview();
  await service.scanAndPreview();
  assert.equal(classified, 2);
  assert.deepEqual(batches[1].map((p) => p.name), ['【AI】90后', '【AI】专题']);
  assert.deepEqual((await service.db.getSettings()).playlistRules, { 2: { description: '轻柔 专注' } });
});

test('本地模式、设置页刷新不生成说明，主动重判才补齐，生成过程中保存的手动说明优先', async (t) => {
  const { service, ctx } = await fixture(t);
  const { db } = service;
  await db.saveSettings({ classifierMode: 'local' });
  let requests = 0;
  ctx.net.request = async () => {
    requests++;
    await db.saveSettings({ playlistRules: { 2: { description: '刚手动输入的说明' } }, localThreshold: 0.64 });
    const results = [1, 2, 3].map((i) => ({ id: 'p' + i, description: '自动生成' + i }));
    return { status: 200, data: { choices: [{ message: { content: JSON.stringify({ results }) } }] } };
  };
  await service.getPlaylistGroupOptions(true);
  const snap = await service.scanAndPreview();
  assert.equal(requests, 0);
  let profiles;
  service.llmClient.classifyBatch = async (_model, items, targets) => {
    profiles = targets;
    return { results: [{ id: items[0].trackKey, playlists: ['2', '3'], confidence: 0.9 }] };
  };
  await service.reclassifyItemsWithLlm([snap.predictions[0]]);
  assert.equal(requests, 1);
  assert.equal(profiles[0].description, '刚手动输入的说明');
  assert.equal(profiles[1].description, '自动生成2');
  const saved = await db.getSettings();
  assert.equal(saved.localThreshold, 0.64);
  assert.equal(saved.playlistRules[2].description, '刚手动输入的说明');
  service.checkPreviewGroups(saved);
});

test('已有分类无需重判时，AI 整理仍可为新建空歌单批量补齐说明，失败不回写，取消时停止', async (t) => {
  const { service, lists } = await fixture(t);
  lists[1].ids = [1];
  for (let id = 5; id <= 18; id++) lists[id] = { name: '【AI】测试' + id, ids: [] };
  await service.db.saveSettings({ classifierMode: 'cloud', playlistGroups: { 4: 'exclusive' } });
  const batches = [];
  service.llmClient.describePlaylists = async (_profile, batch) => {
    batches.push(batch.length);
    if (batches.length === 2) throw new Error('测试故障');
    return new Map(batch.map((p) => [p.listId, '适合' + p.name]));
  };
  const snap = await service.scanAndPreview(null, null, { full: true });
  assert.deepEqual(batches, [12, 5]);
  assert.equal(snap.predictions.length, 0);
  assert.equal(Object.keys((await service.db.getSettings()).playlistRules).length, 12);
  service.llmClient.describePlaylists = async () => { throw new DOMException('中止', 'AbortError'); };
  await assert.rejects(service.scanAndPreview(null, null, { full: true }), { name: 'AbortError' });
});

test('删除接口返回成功但只移出一首时，按实读结果分别记录，重试只处理剩余项', async (t) => {
  const { service, ctx, lists } = await fixture(t);
  await service.db.saveSettings({ classifierMode: 'local', throttleMinMs: 0, throttleMaxMs: 0 });
  lists[2].ids = [1, 2, 3, 8, 9];
  const snap = await service.scanAndPreview();
  for (const p of snap.predictions) p.skipped = true;
  const calls = [];
  ctx.kugou.playlist.deletePlaylistTrack = (id, files) => {
    calls.push(files);
    lists[id].ids = lists[id].ids.filter((n) => n !== Number(files.split(',')[0]));
    return { status: 1 };
  };
  await assert.rejects(service.runConfirmedSync(), /仍有 1 首未移出/);
  const [run] = await service.db.getSyncRuns();
  assert.deepEqual([run.actualRemove, run.undoable, run.failed, run.status], [1, 1, 1, 'error']);
  const rows = await service.db.getSyncRunItems(run.runId);
  assert.deepEqual(rows.map((row) => [row.track.fileId, row.status]), [[8, 'ok'], [9, 'failed']]);
  assert.deepEqual(calls, ['8,9']);
  await service.retryFailed(run.runId);
  assert.deepEqual(calls, ['8,9', '9']);
  assert.deepEqual(lists[2].ids, [1, 2, 3]);
});

test('撤销实读发现仅部分成功时只标记已移出的条目，第二次只重试未撤销部分', async (t) => {
  const { service, ctx, lists, db, runId } = await historyFixture(t, [[1, 2, 'add', 'ok'], [2, 2, 'add', 'ok']]);
  const calls = [];
  ctx.kugou.playlist.deletePlaylistTrack = (id, files) => {
    calls.push(files);
    lists[id].ids = lists[id].ids.filter((n) => n !== Number(files.split(',')[0]));
    return { status: 1 };
  };
  await assert.rejects(service.rollbackRun(runId), /撤销未完成/);
  assert.deepEqual((await db.getSyncRunItems(runId)).map((r) => r.status), ['undone', 'ok']);
  await service.rollbackRun(runId);
  assert.deepEqual(calls, ['1,2', '2']);
});

test('云端红心清理时拦截重新点亮、宿主未加载、账号切换及同一文件编号被替换', async (t) => {
  const { service, ctx } = await fixture(t);
  await service.db.saveSettings({ classifierMode: 'local', throttleMinMs: 0, throttleMaxMs: 0 });
  let fav = false;
  let forgotten = 0;
  let deletes = 0;
  ctx.stores = { playlist: { favoritesLoaded: true, isFavoriteSong: () => fav, forgetPlaylistSongs: () => forgotten++ } };
  const snap = await service.scanAndPreview();
  const { track } = snap.predictions.find((p) => p.localUnhearted);
  const api = ctx.kugou.playlist;
  api.deletePlaylistTrack = () => { deletes++; return { status: 1 }; };
  fav = true;
  await assert.rejects(service.removeGhostLikedTrack(track), /重新点亮/);
  fav = false;
  ctx.stores.playlist.favoritesLoaded = false;
  await assert.rejects(service.removeGhostLikedTrack(track), /无法核对本地/);
  ctx.stores.playlist.favoritesLoaded = true;
  ctx.kugou.user.getUserDetail = () => ({ userid: 8 });
  await assert.rejects(service.removeGhostLikedTrack(track), /切换/);
  ctx.kugou.user.getUserDetail = () => ({ userid: 7 });
  const read = api.getPlaylistTracksNew;
  api.getPlaylistTracksNew = (id) => {
    const res = read(id);
    res.data.info.find((x) => x.fileid === track.fileId).hash = 'REPLACED';
    return res;
  };
  await assert.rejects(service.removeGhostLikedTrack(track), /已变化/);
  assert.equal(deletes, 0);
  api.getPlaylistTracksNew = read;
  await assert.rejects(service.removeGhostLikedTrack(track), /云端仍有/);
  assert.equal(deletes, 1);
  assert.equal(forgotten, 0);
  assert.ok(snap.predictions.some((p) => p.trackKey === track.trackKey));
});

test('预览后切换账号时不写入永久忽略和成功明细', async (t) => {
  const { service, ctx } = await fixture(t);
  await service.db.saveSettings({ classifierMode: 'local' });
  const snap = await service.scanAndPreview();
  snap.predictions[0].ignorePermanent = true;
  ctx.kugou.user.getUserDetail = () => ({ userid: 8 });
  await assert.rejects(service.runConfirmedSync(), /已切换/);
  assert.deepEqual(await service.db.getIgnoredTracks(), []);
  const [run] = await service.db.getSyncRuns();
  assert.deepEqual(await service.db.getSyncRunItems(run.runId), []);
});

test('删除后云端短暂延迟只重读一次，核对失败不计入成功', async (t) => {
  const { ctx, service, lists } = await fixture(t);
  service.kugou.updateSettings({ throttleMinMs: 0, throttleMaxMs: 0 });
  const api = ctx.kugou.playlist;
  const read = api.getPlaylistTracksNew;
  let deletes = 0;
  let reads = 0;
  api.deletePlaylistTrack = () => { deletes++; return { status: 1 }; };
  api.getPlaylistTracksNew = (id) => {
    if (++reads === 2) lists[2].ids = [1, 2];
    return read(id);
  };
  const result = await service.kugou.deleteTracksVerified('2', '工作', [3]);
  assert.equal(result.remaining, 0);
  assert.deepEqual([deletes, reads], [1, 2]);
  api.getPlaylistTracksNew = () => ({ status: 0, msg: '读取失败' });
  await assert.rejects(service.kugou.deleteTracksVerified('2', '工作', [1]), /读取失败/);
});

test('批量重判只更新所选有效歌曲，按设置分批，停止后保留未处理的原推荐', async (t) => {
  const { service, lists } = await fixture(t);
  lists[1].ids.push(5, 6, 7, 8, 9, 10);
  await service.db.saveSettings({
    classifierMode: 'local', llmBatchSize: 2,
    playlistRules: { 2: { description: '轻音乐' }, 3: { description: '年代' }, 4: { description: '专题' } },
  });
  const { predictions } = await service.scanAndPreview();
  assert.equal(predictions.length, 8);
  predictions[4].skipped = true;
  predictions[5].localUnhearted = true;
  predictions[6].ignorePermanent = true;
  const calls = [];
  const controller = new AbortController();
  service.llmClient.classifyBatch = async (_profile, items) => {
    calls.push(items.map((p) => p.trackKey));
    return { results: items.map((p) => ({ id: p.trackKey, playlists: ['2', '3'], confidence: 0.9 })) };
  };
  const original = structuredClone(predictions.slice(2));
  const result = await service.reclassifyItemsWithLlm(predictions.slice(0, 7), {
    signal: controller.signal, onProgress: (done) => { if (done === 2) controller.abort(); },
  });
  assert.equal(result.stopped, true);
  assert.equal(result.updated, 2);
  assert.deepEqual(calls, [predictions.slice(0, 2).map((p) => p.trackKey)]);
  assert.deepEqual(predictions.slice(2), original);
  assert.equal(predictions[0].source, 'cloud-llm');
  assert.equal(predictions[1].source, 'cloud-llm');
  const next = await service.reclassifyItemsWithLlm(predictions.slice(1));
  assert.equal(next.updated, 4);
  assert.deepEqual(calls.map((c) => c.length), [2, 2, 2]);
  assert.deepEqual(predictions.slice(4, 7), original.slice(2, 5));
});

test('批量重判后续批次错误时保留进度，普通扫描漏答保持原本地推荐', async (t) => {
  const { service } = await fixture(t);
  await service.db.saveSettings({ classifierMode: 'cloud', llmBatchSize: 1 });
  service.llmClient.classifyBatch = async () => ({ results: [] });
  const { predictions, warnings } = await service.scanAndPreview();
  assert.equal(warnings.length, 0);
  assert.ok(predictions.every((p) => p.source === p.localPrediction.source));
  const original = structuredClone(predictions[1]);
  let calls = 0;
  service.llmClient.classifyBatch = async (_profile, items) => {
    if (++calls === 2) throw new Error('模拟第二批失败');
    return { results: [{ id: items[0].trackKey, playlists: ['2', '3'], confidence: 0.9 }] };
  };
  const result = await service.reclassifyItemsWithLlm(predictions);
  assert.equal(result.updated, 1);
  assert.match(result.failure, /后续批次/);
  assert.deepEqual(predictions[1], original);
  assert.equal(service.syncBusy, false);
});

async function auditFixture(t) {
  const f = await fixture(t);
  const { ctx, lists, service } = f;
  const settings = {
    throttleMinMs: 0, throttleMaxMs: 0, classifierMode: 'local',
    playlistGroups: { 2: 'scene', 3: 'era', 4: 'exclusive', 5: 'scene' },
  };
  lists[5] = { name: '【AI】运动', ids: [] };
  await service.db.saveSettings(settings);
  const [profile] = await service.db.getLlmProfiles();
  await service.db.saveLlmProfile({ ...profile, apiKey: crypto.randomUUID() });
  const writes = [];
  const calls = [];
  service.llmClient.describePlaylists = async () => new Map();
  service.llmClient.classifyBatch = async (_profile, items, profiles) => {
    calls.push(items.map((x) => x.track.fileId));
    const prompt = buildClassificationMessages({ items, profiles });
    assert.match(prompt[0].content, /复查旧歌/);
    return { results: items.map((p) => ({
      id: p.trackKey, playlists: p.track.fileId === 1 ? ['【AI】专题'] : ['【AI】运动', '【AI】90后'],
      reason: '更符合当前分组',
    })) };
  };
  service.kugou.addTracksRaw = async (id, tracks) => {
    writes.push(['add', id, ...tracks.map((x) => x.fileId)]);
    lists[id].ids.push(...tracks.map((x) => x.fileId));
  };
  ctx.kugou.playlist.deletePlaylistTrack = (id, files) => {
    const ids = files.split(',').map(Number);
    writes.push(['remove', id, ...ids]);
    lists[id].ids = lists[id].ids.filter((x) => !ids.includes(x));
    return { status: 1 };
  };
  return { ...f, writes, calls, settings };
}

test('体检不调用模型，按歌单区分重复、漏维、独占冲突与已取消红心，跳过重复及永久忽略项', async (t) => {
  const { service, lists, ctx, calls, writes } = await auditFixture(t);
  lists[2].ids.push(7);
  const api = ctx.kugou.playlist;
  const read = api.getPlaylistTracksNew;
  api.getPlaylistTracksNew = (id) => {
    const res = read(id);
    if (id === '2') {
      res.data.info.push({ ...rawTrack(2), fileid: 23 });
      res.data.count++;
    }
    return res;
  };
  await service.db.addIgnoredTrack(normalizeRemoteTrack(rawTrack(3)), '测试');
  const report = await service.checkHealth();
  assert.deepEqual(report.issues.duplicates.map((p) => p.track.fileId), [23]);
  assert.deepEqual(report.issues.missing.map((p) => p.track.fileId), [4]);
  assert.deepEqual(report.issues.unliked.map((p) => p.track.fileId), [7]);
  assert.deepEqual(report.issues.conflicts.map((p) => p.track.fileId), [1]);
  assert.deepEqual(calls, []);
  assert.deepEqual(writes, []);
  assert.equal(report.total, 1);
  await service.auditSongs();
  assert.deepEqual(calls, [[1]]);
  assert.deepEqual(writes, []);
});

test('旧歌复查按范围生成建议，勾选后才写入，先新增再移出且可整批撤销', async (t) => {
  const { service, lists, writes, calls } = await auditFixture(t);
  const report = await service.checkHealth();
  assert.equal(report.total, 3);
  const result = await service.auditSongs('3');
  assert.deepEqual(calls, [[1, 2]]);
  assert.equal(result.answered, 2);
  assert.deepEqual(writes, []);
  const row = result.changes.find((r) => r.title.endsWith('2'));
  assert.deepEqual(row.remove, ['【AI】工作']);
  assert.deepEqual(row.add, ['【AI】运动']);
  await assert.rejects(service.applyAudit([]), /核对/);
  await assert.rejects(service.applyAudit(['unknown']), /核对/);
  const sync = await service.applyAudit([row.key]);
  assert.deepEqual(writes, [['add', '5', 2], ['remove', '2', 2]]);
  assert.equal((await service.db.getSyncRuns())[0].summary.audit, true);
  assert.equal(sync.actualRemove, 1);
  assert.equal(sync.actualAdd, 1);
  await service.rollbackRun(sync.runId);
  assert.ok(lists[2].ids.includes(2));
  assert.deepEqual(lists[5].ids, []);
});

test('复查建议的新目标未接收时不删除原歌单，错误明细可追溯', async (t) => {
  const { service, lists, writes } = await auditFixture(t);
  await service.checkHealth();
  const result = await service.auditSongs('3');
  service.kugou.addTracksRaw = async () => {};
  await assert.rejects(service.applyAudit(result.changes.map((r) => r.key)), /已保留原歌单/);
  assert.deepEqual(writes, []);
  assert.deepEqual(lists[2].ids, [1, 2, 3]);
  const [run] = await service.db.getSyncRuns();
  assert.equal(run.failed, 1);
  assert.equal(run.actualRemove, 0);
});

test('复查跳过漏答、无效目标和维度缺失，执行前歌单或手动分组变化时停止', async (t) => {
  const { service, lists, writes, settings } = await auditFixture(t);
  await service.checkHealth();
  const classify = service.llmClient.classifyBatch;
  service.llmClient.classifyBatch = async (_profile, items) => ({ results: [
    { id: items[0].trackKey, playlists: ['3'] },
    { id: items[1].trackKey, playlists: ['2', '3', '未知'] },
  ] });
  assert.equal((await service.auditSongs()).answered, 0);
  service.llmClient.classifyBatch = classify;
  const result = await service.auditSongs();
  const keys = result.changes.map((r) => r.key);
  lists[5].ids.push(2);
  await assert.rejects(service.applyAudit(keys), /红心状态已变化/);
  await service.db.saveSettings({ playlistGroups: { ...settings.playlistGroups, 2: 'era' } });
  await assert.rejects(service.applyAudit(keys), /分组或说明已变化/);
  assert.deepEqual(writes, []);
});

async function batchFixture(t, concurrency = 1) {
  const f = await fixture(t);
  f.lists[1].ids.push(5, 6, 7, 8);
  await f.service.db.saveSettings({
    classifierMode: 'cloud', llmBatchSize: 1, llmConcurrency: concurrency,
    playlistGroups: { 2: 'scene', 3: 'era', 4: 'exclusive' },
    playlistRules: { 2: { description: '工作' }, 3: { description: '年代' }, 4: { description: '专题' } },
  });
  return f;
}

const successfulBatch = (items) => ({
  results: items.map((p) => ({ id: p.trackKey, playlists: ['2', '3'], confidence: 0.9 })),
});

test('分类与重判遵循并发上限，乱序返回不串歌，缓存写入覆盖全部成功批次', async (t) => {
  const { service } = await batchFixture(t, 2);
  let active = 0;
  let peak = 0;
  const seen = [];
  service.llmClient.classifyBatch = async (_profile, items) => {
    peak = Math.max(++active, peak);
    const id = items[0].track.fileId;
    seen.push(id);
    await new Promise((resolve) => setTimeout(resolve, id % 2 ? 10 : 1));
    active--;
    const result = successfulBatch(items);
    result.results[0].reason = '曲目' + id;
    return result;
  };
  const { predictions } = await service.scanAndPreview();
  assert.equal(peak, 2);
  assert.deepEqual(seen, [3, 4, 5, 6, 7, 8]);
  for (const item of predictions) assert.deepEqual(item.reasons, ['曲目' + item.track.fileId]);
  const second = await service.scanAndPreview();
  assert.equal(second.cachedPredictionCount, 6);
  assert.equal(seen.length, 6);
  peak = 0;
  await service.reclassifyItemsWithLlm(second.predictions);
  assert.equal(peak, 2);
  assert.equal(active, 0);
});

test('完整扫描中断后可跨服务重启续跑，只有已经有效回答的歌曲被复用', async (t) => {
  const { service, ctx } = await batchFixture(t);
  const controller = new AbortController();
  const calls = [];
  service.llmClient.classifyBatch = async (_profile, items) => {
    calls.push(items[0].track.fileId);
    if (calls.length === 2) return { results: [] };
    if (calls.length === 3) {
      controller.abort();
      throw new DOMException('已停止', 'AbortError');
    }
    return successfulBatch(items);
  };
  await assert.rejects(service.scanAndPreview(null, controller.signal, { full: true }), { name: 'AbortError' });
  assert.equal(service.lastSnapshot, null);
  assert.equal(service.syncBusy, false);
  const other = new AiPlaylistSyncService(ctx);
  await other.init();
  other.llmClient.classifyBatch = service.llmClient.classifyBatch;
  const result = await other.scanAndPreview();
  assert.equal(result.cachedPredictionCount, 1);
  assert.deepEqual(calls, [3, 4, 5, 4, 5, 6, 7, 8]);
  assert.equal(result.predictions.length, 6);
  assert.equal((await other.scanAndPreview()).cachedPredictionCount, 6);
});

test('模型请求失败可单独重试，漏答仍静默保留本地推荐，统计包含真实请求与重判', async (t) => {
  const { service, ctx } = await batchFixture(t);
  let requests = 0;
  ctx.net.request = async ({ body }) => {
    const n = ++requests;
    if (n === 1) return { status: 401, data: {} };
    const items = JSON.parse(JSON.parse(body).messages[1].content.split('\n').at(-1));
    const results = n === 2 ? [] : items.map(({ id }) => ({ id, playlists: ['2', '3'] }));
    return { status: 200, data: {
      usage: n === 2 ? null : { prompt_tokens: 7, completion_tokens: 5 },
      choices: [{ message: { content: JSON.stringify({ results }) } }],
    } };
  };
  const snap = await service.scanAndPreview();
  assert.deepEqual(snap.usage, { calls: 6, tokens: 48, reported: 4 });
  const failed = snap.predictions.filter((p) => p.requestFailed);
  assert.equal(failed.length, 1);
  assert.equal(snap.warnings.length, 1);
  assert.equal(failed[0].track.fileId, 3);
  const missed = snap.predictions.find((p) => p.track.fileId === 4);
  assert.equal(missed.source, missed.localPrediction.source);
  assert.equal(missed.needsReview, missed.localPrediction.needsReview);
  await service.reclassifyItemsWithLlm(failed);
  assert.equal(failed[0].requestFailed, false);
  assert.deepEqual(snap.usage, { calls: 7, tokens: 60, reported: 5 });
  assert.equal((await service.db.getLlmProfiles())[0].meter, undefined);
});

test('中断的旧歌复查仅复用通过校验的归属，完成后再次复查重新请求', async (t) => {
  const { service, calls, writes } = await auditFixture(t);
  await service.db.saveSettings({ llmBatchSize: 1 });
  await service.checkHealth();
  const controller = new AbortController();
  const first = await service.auditSongs('', {
    signal: controller.signal, onProgress: (n) => { if (n === 1) controller.abort(); },
  });
  assert.equal(first.stopped, true);
  assert.equal(first.answered, 1);
  assert.deepEqual(calls, [[1]]);
  await service.checkHealth();
  const next = await service.auditSongs();
  assert.equal(next.cachedCount, 1);
  assert.equal(next.answered, 3);
  assert.deepEqual(calls, [[1], [2], [3]]);
  assert.deepEqual(next.changes.map((c) => c.title), ['歌手 - 曲目1', '歌手 - 曲目2', '歌手 - 曲目3']);
  assert.equal((await service.auditSongs()).cachedCount, 0);
  assert.deepEqual(calls, [[1], [2], [3], [1], [2], [3]]);
  assert.deepEqual(writes, []);
});

test('清理过期缓存分时限执行，保留设置、忽略清单和整理记录', async (t) => {
  const f = await batchFixture(t);
  const { service } = f;
  const { db } = service;
  service.llmClient.classifyBatch = async (_p, items) => successfulBatch(items);
  await service.scanAndPreview();
  const settings = await db.getSettings();
  await db.setKv('remote_models:test', ['test']);
  await db.upsertAlbumCacheBatch([{ albumId: '1', albumName: '测试', intro: '简介' }]);
  const args = addPlan(f, [4]);
  service.kugou.addTracksRaw = async () => f.lists[2].ids.push(4);
  await executeSyncPlan(args);
  await db.addIgnoredTrack(normalizeRemoteTrack(rawTrack(11)));
  const ignored = await db.getIgnoredTracks();
  await db.setKv('scan:v1:7:audit', ['progress']);
  const day = 86400000;
  const now = Date.now();
  await db.pruneExpiredCaches(now + day * 2);
  assert.equal(await db.getKv('scan:v1:7:audit'), null);
  assert.deepEqual(await db.getKv('remote_models:test'), ['test']);
  await db.pruneExpiredCaches(now + 8 * day);
  assert.equal(await db.getKv('remote_models:test'), null);
  assert.equal((await db.getAlbumCacheMap()).size, 1);
  await db.pruneExpiredCaches(now + 31 * day);
  assert.equal((await db.getAlbumCacheMap()).size, 0);
  assert.ok((await db.getAllTrackFeatures()).size);
  await db.pruneExpiredCaches(now + 91 * day);
  assert.equal((await db.getAllTrackFeatures()).size, 0);
  assert.deepEqual(await db.getSettings(), settings);
  assert.deepEqual(await db.getIgnoredTracks(), ignored);
  assert.equal((await db.getSyncRuns()).length, 1);
});

async function exclusiveFixture(t) {
  const f = await auditFixture(t);
  const snap = await f.service.scanAndPreview();
  for (const row of snap.diff.allRemovals) row.selected = false;
  for (const item of snap.predictions) item.skipped = true;
  const song = snap.predictions.find((p) => p.track.fileId === 3);
  applyManualSelection(song, ['4'], snap.profiles);
  return { ...f, song, snap };
}

test('普通分类转入独占歌单时，先核对新归属再移出原歌单，整批可撤销', async (t) => {
  const { service, lists, snap, song, writes } = await exclusiveFixture(t);
  const pending = () => previewRemovals(snap).filter((r) => r.selected);
  assert.equal(pending().length, 1);
  assert.equal(song.needsReview, false);
  applyManualSelection(song, [], snap.profiles);
  assert.equal(song.needsReview, true);
  assert.equal(pending().length, 0);
  applyManualSelection(song, ['4'], snap.profiles);
  const result = await service.runConfirmedSync();
  assert.deepEqual(writes, [['add', '4', 3], ['remove', '2', 3]]);
  await service.rollbackRun(result.runId);
  assert.ok(lists[2].ids.includes(3));
  assert.deepEqual(lists[4].ids, [1]);
});

test('专题写入未生效时保留原记录，取消勾选移出后只新增', async (t) => {
  const { service, lists, writes, snap } = await exclusiveFixture(t);
  const add = service.kugou.addTracksRaw;
  service.kugou.addTracksRaw = async () => {};
  await assert.rejects(service.runConfirmedSync(), /保留原歌单/);
  assert.ok(lists[2].ids.includes(3));
  assert.deepEqual(writes, []);
  service.kugou.addTracksRaw = add;
  previewRemovals(snap).find((r) => r.reasonType === 'exclusive_move').selected = false;
  await service.runConfirmedSync();
  assert.deepEqual(writes, [['add', '4', 3]]);
});

test('仅有独占歌单时仍预览未归类歌曲，不强制分配，空目录不产生候选', async (t) => {
  const { service, lists } = await fixture(t);
  delete lists[2];
  delete lists[3];
  await service.db.saveSettings({ classifierMode: 'local', playlistGroups: { 4: 'exclusive' } });
  const snap = await service.scanAndPreview();
  assert.equal(snap.predictions.length, 3);
  assert.ok(snap.predictions.every((p) => p.needsReview && !p.selectedListIds.length));
  delete lists[4];
  assert.equal((await service.scanAndPreview()).predictions.length, 0);
});

test('批量调整仅编辑可处理的推荐，独占与普通互斥，已有、忽略和跳过的歌曲保持原状', async (t) => {
  const { service } = await fixture(t);
  await service.db.saveSettings({ classifierMode: 'local', playlistGroups: { 2: 'scene', 3: 'era', 4: 'exclusive' } });
  const { profiles, predictions } = await service.scanAndPreview();
  const target = (id) => profiles.find((p) => p.listId === id);
  const song = predictions.find((p) => p.track.fileId === 3);
  const excluded = [{ skipped: true }, { ignorePermanent: true }, { localUnhearted: true }].map((v) => ({ ...song, ...v }));
  const before = structuredClone(excluded);
  assert.equal(editTargets([song, ...excluded], target('4'), profiles, 'add'), 1);
  assert.deepEqual(song.selectedListIds, ['4']);
  assert.equal(editTargets([song], target('2'), profiles, 'remove'), 0);
  assert.equal(editTargets([song], target('3'), profiles, 'add'), 1);
  assert.deepEqual(song.selectedListIds, ['3']);
  assert.equal(editTargets([song], target('3'), profiles, 'remove'), 1);
  assert.deepEqual(song.selectedListIds, []);
  assert.deepEqual(excluded, before);
});

test('预览草稿跨重启恢复手动目标、跳过与清理选择，仅存本机，确认执行后清空', async (t) => {
  const { service, snap, song, ctx } = await exclusiveFixture(t);
  const move = previewRemovals(snap).find((r) => r.reasonType === 'exclusive_move');
  move.selected = false;
  assert.ok(await service.drafts.save(snap));
  const other = new AiPlaylistSyncService(ctx);
  await other.init();
  assert.equal(await other.drafts.available(), true);
  assert.equal(await other.drafts.read(55), null);
  const draft = await other.drafts.read(snap.userId);
  assert.ok(!JSON.stringify(draft).includes(song.track.name));
  const restored = await other.scanAndPreview(null, null, { restore: true });
  assert.equal(restored.restored.skipped, 0);
  assert.deepEqual(restored.predictions.find((p) => p.trackKey === song.trackKey).selectedListIds, ['4']);
  assert.ok(restored.predictions.find((p) => p.track.fileId === 4).skipped);
  assert.ok(previewRemovals(restored).every((r) => !r.selected));
  other.kugou.addTracksRaw = service.kugou.addTracksRaw;
  await other.runConfirmedSync();
  assert.equal(await other.drafts.available(), false);
});

test('草稿不会覆盖变化后的归属、红心状态或分组，过期自动失效', async (t) => {
  const { service, snap, ctx } = await exclusiveFixture(t);
  await service.drafts.save(snap);
  ctx.stores = { playlist: { favoritesLoaded: true, isFavoriteSong: () => false } };
  const next = await service.scanAndPreview(null, null, { restore: true });
  assert.ok(next.restored.skipped > 0);
  assert.ok(next.predictions.every((p) => p.skipped && !p.manuallyEdited));
  await service.db.saveSettings({ playlistGroups: { 2: 'era', 3: 'era', 4: 'exclusive', 5: 'scene' } });
  await assert.rejects(service.scanAndPreview(null, null, { restore: true }), /歌单或分组/);
  await service.db.pruneExpiredCaches(Date.now() + 2 * 86400000);
  assert.equal(await service.drafts.read(snap.userId), null);
});

test('输出截断或上下文超限时缩小批次，写入实际用量，正常漏答不重试', async (t) => {
  const { service, ctx } = await batchFixture(t);
  await service.db.saveSettings({ llmBatchSize: 6 });
  const sizes = [];
  ctx.net.request = async ({ body }) => {
    const rows = JSON.parse(JSON.parse(body).messages[1].content.split('\n').at(-1));
    sizes.push(rows.length);
    if (rows.length > 3) return { status: 400, data: { error: { message: 'maximum context length exceeded' } } };
    const results = sizes.length === 4 ? [] : rows.map(({ id }) => ({ id, playlists: ['2', '3'] }));
    return { status: 200, data: {
      choices: [{ finish_reason: rows.length > 2 ? 'length' : 'stop', message: { content: JSON.stringify({ results }) } }],
      usage: { total_tokens: 31 },
    } };
  };
  const snap = await service.scanAndPreview();
  assert.deepEqual(sizes, [6, 3, 1, 1, 1, 1, 1, 1]);
  assert.equal(snap.llmUsedCount, 5);
  assert.equal(snap.warnings.length, 0);
  assert.deepEqual(snap.usage, { calls: 8, tokens: 217, reported: 7 });
  assert.deepEqual((await service.db.getUsage()).today, snap.usage);
  const rerun = await service.scanAndPreview();
  assert.equal(rerun.cachedPredictionCount, 5);
  assert.equal(sizes.length, 9);
});

test('本机按自然日和月累计模型请求，未返回用量与零 Token 分开记录', async (t) => {
  const { service } = await fixture(t);
  const { db } = service;
  const today = new Date(2020, 1, 4, 0, 1);
  const yesterday = new Date(2020, 1, 3, 23, 59);
  await db.recordUsage({ tokens: 50, reported: 1 }, new Date(2020, 0, 31));
  await db.recordUsage({ tokens: 3, reported: 1 }, yesterday);
  await Promise.all([0, 1, 2].map((n) => db.recordUsage({ tokens: n, reported: n === 0 ? 0 : 1 }, today)));
  const stats = await db.getUsage(today);
  assert.deepEqual(stats.today, { calls: 3, reported: 2, tokens: 3 });
  assert.deepEqual(stats.month, { calls: 4, reported: 3, tokens: 6 });
});

async function automationFixture(t, mode = 'add') {
  const f = await auditFixture(t);
  const { service, lists, ctx } = f;
  lists[3].ids.push(3);
  lists[4].ids = [];
  const notices = [];
  ctx.toast = { info: (s) => notices.push(s), warning: (s) => notices.push(s) };
  const cfg = automationOptions({ enabled: true, owner: String(await service.kugou.getCurrentUserId()), mode });
  await service.db.saveSettings({ automation: cfg, classifierMode: 'cloud' });
  service.llmClient.classifyBatch = async (_, rows) => successfulBatch(rows);
  service.automation.configure(cfg);
  t.after(() => service.automation.stop());
  return { ...f, cfg, notices, auto: service.automation };
}

test('自动整理默认关闭，试运行和仅预览模式只生成预览，需确认才写入', async (t) => {
  assert.equal(automationOptions().enabled, false);
  const { service, notices, writes, auto, cfg } = await automationFixture(t, 'preview');
  await auto.run('启动检查');
  assert.ok(auto.state.value.pending);
  assert.deepEqual(writes, []);
  assert.deepEqual(notices, []);
  assert.equal(service.lastSnapshot, null);
  const notify = { ...cfg, mode: 'notify' };
  await service.db.saveSettings({ automation: notify });
  auto.configure(notify);
  await auto.run('定时检查');
  assert.equal(notices.length, 1);
  const enabled = { ...cfg, mode: 'add' };
  await service.db.saveSettings({ automation: enabled });
  auto.configure(enabled);
  await auto.run('试运行', true);
  assert.equal(notices.length, 2);
  assert.deepEqual(writes, []);
  const snap = await auto.openPreview();
  assert.equal(snap.predictions.length, 1);
  assert.equal(service.lastSnapshot, snap);
  assert.equal(auto.pending, null);
  await service.runConfirmedSync();
  assert.deepEqual(writes, [['add', '2', 4], ['add', '3', 4]]);
});

test('自动新增仅写入全新且已通过校验的歌曲，历史可撤销，不重复添加', async (t) => {
  const { service, auto, writes, lists } = await automationFixture(t);
  await auto.run('新增红心');
  assert.equal(auto.state.value.written, true);
  assert.deepEqual(writes, [['add', '2', 4], ['add', '3', 4]]);
  const [run] = await service.db.getSyncRuns();
  assert.ok(run.summary.automatic);
  await auto.run('定时检查');
  assert.equal(writes.length, 2);
  await service.rollbackRun(run.runId);
  assert.deepEqual(lists[2].ids, [1, 2, 3]);
  assert.deepEqual(lists[3].ids, [1, 2, 3]);
});

test('有清理、待确认、漏答或已有部分归属时只给预览，自动计划不能夹带删除', async (t) => {
  const { auto, service, writes, lists, ctx } = await automationFixture(t);
  lists[2].ids.push(9);
  await auto.run('启动检查');
  assert.ok(auto.pending.diff.nonHeartRemovals.length);
  lists[2].ids.pop();
  lists[3].ids.pop();
  await auto.run('新增红心');
  assert.ok(auto.pending.predictions.some((p) => !p.isCompletelyNew));
  lists[3].ids.push(3);
  await service.db.setKv('scan:v1:7:answers', []);
  service.llmClient.classifyBatch = async (_, rows) => ({
    results: successfulBatch(rows).results.map((r) => ({ ...r, needsReview: true })),
  });
  await auto.run('定时检查');
  assert.ok(auto.pending.predictions[0].needsReview);
  await service.db.setKv('scan:v1:7:answers', []);
  service.llmClient.classifyBatch = async () => ({ results: [] });
  await auto.run('新增红心');
  assert.equal(auto.pending.warnings.length, 0);
  assert.deepEqual(writes, []);
  await assert.rejects(executeSyncPlan({
    ctx, plan: { automatic: true, removals: [{ selected: true }] },
  }), /仅允许新增/);
});

test('自动整理尊重已打开的预览和本机草稿，换号后禁止读取预览及写入', async (t) => {
  const { ctx, auto, service, writes, cfg } = await automationFixture(t, 'notify');
  auto.frontOpen = true;
  await auto.run('启动检查');
  assert.equal(auto.state.value, null);
  auto.frontOpen = false;
  await service.db.setKv('preview:v1:' + cfg.owner, { at: Date.now() });
  await auto.run('启动检查');
  assert.match(auto.state.value.message, /草稿/);
  await service.discardCurrentDraft();
  await auto.run('新增红心');
  assert.ok(auto.pending);
  ctx.kugou.user.getUserDetail = () => ({ userid: 8 });
  await assert.rejects(auto.openPreview(), /账号已切换/);
  await auto.run('定时检查');
  assert.match(auto.state.value.message, /账号/);
  assert.deepEqual(writes, []);
});

test('关闭自动整理会取消进行中的分类，之后不再写入或提醒', async (t) => {
  const { service, auto, writes, notices } = await automationFixture(t);
  let resolveStarted;
  const started = new Promise((resolve) => { resolveStarted = resolve; });
  service.llmClient.classifyBatch = async (_, rows, _profiles, signal) => {
    resolveStarted();
    await new Promise((resolve) => signal.addEventListener('abort', resolve, { once: true }));
    return successfulBatch(rows);
  };
  const pending = auto.run('启动检查');
  await started;
  auto.configure({ enabled: false });
  await pending;
  assert.equal(auto.state.value, null);
  assert.equal(auto.running, null);
  assert.equal(service.syncBusy, false);
  assert.deepEqual(writes, []);
  assert.deepEqual(notices, []);
});

test('启动、每天定时和新增红心可独立触发，连续红心合并，停用后清理监听和定时器', async (t) => {
  const { auto, cfg, ctx } = await automationFixture(t);
  const now = new Date(2020, 6, 10, 19, 59, 30);
  assert.equal(nextDailyDelay('20:00', now), 30000);
  assert.equal(nextDailyDelay('19:59', now), 86400000 - 30000);
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: now.getTime() });
  const calls = [];
  auto.run = (reason) => calls.push(reason);
  ctx.stores = { playlist: { favoritesLoaded: false, favorites: [] } };
  let notify;
  ctx.vue = { watch: (get, onChange) => {
    notify = () => onChange(get());
    return () => { notify = null; };
  } };
  auto.configure({ ...cfg, daily: true, time: '20:00' }, true);
  const playlist = ctx.stores.playlist;
  playlist.favoritesLoaded = true;
  playlist.favorites = [{ mixSongId: 1 }];
  notify();
  t.mock.timers.tick(12000);
  assert.deepEqual(calls, ['启动检查']);
  playlist.favorites.push({ mixSongId: 2 });
  notify();
  t.mock.timers.tick(3000);
  playlist.favorites.push({ mixSongId: 3 });
  notify();
  t.mock.timers.tick(6000);
  assert.equal(calls.length, 1);
  t.mock.timers.tick(2000);
  assert.deepEqual(calls, ['启动检查', '新增红心']);
  playlist.favorites.pop();
  notify();
  t.mock.timers.tick(7100);
  assert.deepEqual(calls, ['启动检查', '新增红心', '定时检查']);
  auto.stop();
  assert.equal(notify, null);
  t.mock.timers.tick(86400000);
  assert.equal(calls.length, 3);
});
