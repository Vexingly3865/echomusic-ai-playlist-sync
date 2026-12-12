import test from 'node:test';
import assert from 'node:assert/strict';
import { createMainPage } from '../src/ui/MainPage.js';
import { createRunDetails } from '../src/ui/RunDetails.js';
import { mount, nodes, text } from './ui-fixture.mjs';

function mountDetails(getSyncRunItems, run = { runId: 'first' }) {
  return mount((vue) => createRunDetails({ vue }, { getSyncRunItems }).setup({ run }));
}

test('同曲不同歌单合并展示，失败原因单列，搜索跨页并重置页码', async () => {
  const rows = Array.from({ length: 11 }, (_, i) => ({
    trackKey: String(i), track: { name: '歌手 - 作品' + i + '.flac' },
    listName: '【AI】工作', action: 'add', status: 'ok',
  }));
  rows.push(
    { ...rows[0], listName: '【AI】90后' },
    { ...rows[0], listName: '【AI】游戏', action: 'remove' },
    { ...rows[0], listName: '【AI】运动', status: 'failed', error: '未接收曲目' },
    { ...rows[10], trackKey: 'live', track: { name: 'LIVE 版', singers: ['另一位歌手'] }, action: 'ignore' }
  );
  const { render, mounted } = mountDetails(async (runId) => {
    assert.equal(runId, 'first');
    return rows;
  });
  assert.match(text(render()), /正在读取/);
  await mounted();
  const entries = () => nodes(render()).filter((n) => n.tag === 'li');
  assert.equal(entries().length, 10);
  assert.match(text(entries()[0]), /作品0 歌手 新增 【AI】工作、【AI】90后 移出 【AI】游戏 新增失败 【AI】运动 · 未接收曲目/);
  nodes(render()).find((n) => n.children === '下一页').props.onClick();
  assert.equal(entries().length, 2);
  const search = (value) => nodes(render()).find((n) => n.tag === 'input').props.onInput({ target: { value } });
  for (const keyword of ['运动', '作品0', '另一位', 'live']) {
    search(keyword);
    assert.equal(entries().length, 1);
  }
  assert.match(text(entries()[0]), /永久忽略/);
  search('没有这首歌');
  assert.match(text(render()), /没有匹配/);
});

test('明细读取失败可重试，旧批次仅有忽略数量时显示数量', async () => {
  let calls = 0;
  const { render, mounted } = mountDetails(async () => {
    if (++calls === 1) throw new Error('数据库忙');
    return [];
  }, { runId: 'legacy', summary: { ignoredAdded: 2 } });
  await mounted();
  assert.match(text(render()), /数据库忙/);
  await nodes(render()).find((n) => n.children === '重试').props.onClick();
  assert.match(text(render()), /永久忽略 2 首/);
});

async function finishRun(items) {
  const service = {
    db: { getSettings: async () => ({}), getSyncRuns: async () => [] },
    scanAndPreview: async () => ({
      liked: { tracks: Array(1352) }, profiles: [], predictions: [],
      diff: { circuitBreaker: { tripped: false }, allRemovals: [
        { selected: true, track: { name: '预览曲目' } },
      ] },
    }),
    runConfirmedSync: async () => ({
      runId: 'current', items,
      actualAdd: items.filter((i) => i.status === 'ok' && i.action === 'add').length,
      actualRemove: items.filter((i) => i.status === 'ok' && i.action === 'remove').length,
      failedAdds: items.filter((i) => i.status === 'failed'),
    }),
    rollbackRun: async (id) => {
      assert.equal(id, 'current');
      return { restoredAdd: 1, revertedRemove: 0 };
    },
  };
  const toast = { success() {}, warning() {}, danger: (msg) => assert.fail(msg) };
  const { render, mounted } = mount((vue) => createMainPage({ vue, toast }, service, {}).setup());
  const click = (label) => nodes(render()).find((n) => n.tag === 'button' && text(n).includes(label)).props.onClick();
  await mounted();
  await click('一键整理歌单');
  await click('确认执行');
  return { render, click };
}

test('完成页默认只显示非零汇总，跨歌单去重，明细直接复用本次结果', async () => {
  const rows = ['工作', '放松', '90后'].map((name, index) => ({
    action: 'remove', status: 'ok', listName: '【AI】' + name, listId: String(index),
    trackKey: 'same', track: { name: '演唱者 - 同一首歌 (Live).mp3' },
  }));
  const { render, click } = await finishRun(rows);
  assert.match(text(render()), /已更新 3 张歌单.*移出 1 首.*共 3 条记录/);
  assert.doesNotMatch(text(render()), /同一首歌|新增 0|永久忽略|新增失败/);
  const details = () => nodes(render()).find((n) => n.tag?.name === 'AiPlaylistSyncRunDetails');
  assert.equal(details(), undefined);
  click('查看明细');
  const detail = mountDetails(() => assert.fail('本次明细不需要重复查询数据库'), details().props.run);
  assert.equal(nodes(detail.render()).filter((n) => n.tag === 'li').length, 1);
  assert.match(text(detail.render()), /同一首歌 \(Live\) 演唱者 移出 工作、放松、90后/);
  click('收起明细');
  assert.equal(details(), undefined);
  await click('撤销本次整理');
  assert.doesNotMatch(text(render()), /整理完成|查看明细/);
});

test('部分完成时失败项优先显示，忽略与失败均不计入成功的歌单改动', async () => {
  const track = { name: '测试歌曲' };
  const { render, click } = await finishRun([
    { action: 'add', status: 'ok', trackKey: 'A', track, listId: '1', listName: '工作' },
    { action: 'ignore', status: 'ok', trackKey: 'B', track },
    { action: 'add', status: 'failed', trackKey: 'C', track, listId: '2', listName: '游戏', error: '写入失败' },
  ]);
  assert.match(text(render()), /部分完成.*已更新 1 张歌单.*新增 1 首.*永久忽略 1 首.*新增失败 1 条/);
  click('查看明细');
  const details = nodes(render()).find((n) => n.tag?.name === 'AiPlaylistSyncRunDetails');
  assert.equal(details.props.run.songs[0].failures[0].error, '写入失败');

  const ignored = await finishRun([{ action: 'ignore', status: 'ok', trackKey: 'B', track }]);
  assert.match(text(ignored.render()), /永久忽略 1 首/);
  assert.doesNotMatch(text(ignored.render()), /撤销本次整理|已更新 0 张歌单/);
});

test('历史明细置顶失败，确认后才按明细编号重试或按歌曲撤销', async () => {
  const rows = [
    { id: 1, trackKey: 'A', action: 'add', status: 'ok' },
    { id: 2, trackKey: 'B', action: 'remove', status: 'failed', error: '服务端拒绝' },
    { id: 3, trackKey: 'C', action: 'add', status: 'retried' },
    { id: 4, trackKey: 'D', action: 'remove', status: 'undone' },
  ].map((row) => ({ ...row, track: { name: '歌曲' + row.trackKey }, listName: '歌单' + row.trackKey }));
  const actions = [];
  const { render, mounted } = mount((vue) =>
    createRunDetails({ vue }, { getSyncRunItems: async () => rows }).setup({
      run: { runId: 'test' },
      undoTrack: (key) => actions.push(['undo', key]),
      retry: (id) => actions.push(['retry', id]),
    }));
  await mounted();
  const click = (label) => nodes(render()).find((n) => n.tag === 'button' && text(n) === label).props.onClick();
  const songs = () => nodes(render()).filter((n) => n.tag === 'li');
  assert.match(text(songs()[0]), /歌曲B.*移出失败.*服务端拒绝/);
  assert.match(text(render()), /重试成功.*已撤销/);
  click('只看失败（1 条）');
  assert.equal(songs().length, 1);
  click('重试此项');
  click('取消');
  assert.equal(actions.length, 0);
  click('重试此项');
  click('确认重试');
  click('显示全部');
  click('撤销此曲');
  assert.deepEqual(actions, [['retry', 2]]);
  click('确认撤销 1 条');
  assert.deepEqual(actions, [['retry', 2], ['undo', 'A']]);
  assert.equal(nodes(render()).filter((n) => n.children === '撤销此曲').length, 1);
});
