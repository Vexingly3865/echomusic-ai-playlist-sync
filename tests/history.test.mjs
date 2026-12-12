import test from 'node:test';
import assert from 'node:assert/strict';
import { createRunDetails } from '../src/ui/RunDetails.js';

function mountDetails(getSyncRunItems, run = { runId: 'first' }) {
  let mounted;
  const vue = {
    defineComponent: (c) => c,
    ref: (value) => ({ value }),
    computed: (get) => ({ get value() { return get(); } }),
    onMounted: (callback) => { mounted = callback; },
    h: (tag, props, children) => ({ tag, props, children }),
  };
  const render = createRunDetails({ vue }, { getSyncRunItems }).setup({ run });
  return { render, mounted };
}

function nodes(tree) {
  if (!tree) return [];
  if (Array.isArray(tree)) return tree.flatMap(nodes);
  return [tree, ...nodes(tree.children)];
}

function text(tree) {
  return nodes(tree).filter((x) => typeof x === 'string').join(' ');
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
