import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { AiPlaylistSyncService } from '../src/service.js';
import { buildClassificationMessages } from '../src/classifier/promptBuilder.js';
import { normalizeRemoteTrack } from '../src/kugou/client.js';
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
  const { ctx, service } = await fixture(t);
  const track = normalizeRemoteTrack(rawTrack(1));
  const snap = service.lastSnapshot = {
    liked: { listId: '1', tracks: [track] },
    predictions: [{ trackKey: track.trackKey, track }],
  };
  let forgotten = 0;
  ctx.stores = { playlist: { forgetPlaylistSongs: () => forgotten++ } };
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

test('歌单规则按 ID 保存，改名后继续应用，过期预览不能执行', async (t) => {
  const { service, lists } = await fixture(t);
  const rule = { description: '只收录指定专题', keywords: '曲目4，主题曲, 曲目4', excludeKeywords: '翻唱' };
  await service.db.saveSettings({ classifierMode: 'local', playlistGroups: { 4: 'exclusive' }, playlistRules: { 4: rule } });
  lists[4].name = '【AI】已改名';
  const snap = await service.scanAndPreview();
  const profile = snap.profiles.find((p) => p.listId === '4');
  assert.deepEqual(profile.keywords, ['曲目4', '主题曲']);
  assert.deepEqual(profile.excludeKeywords, ['翻唱']);
  assert.equal(profile.description, rule.description);
  assert.deepEqual(snap.predictions.find((p) => p.track.fileId === 4).selectedListIds, ['4']);
  await service.db.saveSettings({ playlistRules: {} });
  await assert.rejects(service.runConfirmedSync(), /歌单规则已更改/);
});
