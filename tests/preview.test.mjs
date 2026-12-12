import test from 'node:test';
import assert from 'node:assert/strict';
import { createVirtualList } from '../src/ui/VirtualList.js';
import { createMainPage } from '../src/ui/MainPage.js';
import { mount, nodes, text } from './ui-fixture.mjs';

test('歌单选项卡按新目标计数，搜索和待确认可以叠加，勾选范围不改变提交总数', async () => {
  const profiles = ['工作', '90后', 'FF14'].map((name, i) => ({ listId: String(i + 1), name: '【AI】' + name }));
  const predictions = ['Rain', '回声', '临风', '雪夜'].map((title, i) => ({
    feature: { title, artistText: i > 1 ? '小舟' : '乐队', versionTags: [] }, trackKey: 't' + i,
    track: { name: title }, reasons: ['不展示的推荐理由'], needsReview: i !== 2, existingPlaylists: i === 2 ? [profiles[0]] : [],
    selectedListIds: i === 3 ? ['3'] : ['1', '2'], skipped: i === 1,
  }));
  const requested = [];
  const service = {
    db: { getSettings: async () => ({}), getSyncRuns: async () => [] },
    scanAndPreview: async () => ({ profiles, predictions, diff: { circuitBreaker: {}, allRemovals: [] } }),
    reclassifyItemsWithLlm: async (items) => {
      requested.push(items.map((p) => p.trackKey));
      return { updatedKeys: requested[0], updated: items.length };
    },
  };
  const toast = { success() {}, danger: (msg) => assert.fail(msg) };
  const { render, mounted } = mount((vue) => createMainPage({ vue, toast }, service, {}).setup());
  await mounted();
  const buttons = () => nodes(render()).filter((n) => n.tag === 'button');
  const click = (prefix) => buttons().find((n) => text(n).startsWith(prefix)).props.onClick();
  const tabs = () => buttons().filter((n) => n.props.role === 'tab').map(text);
  const input = (value) => nodes(render()).find((n) => n.props?.type === 'search').props.onInput({ target: { value } });
  const pickAll = () => nodes(render()).find((n) => n.props?.type === 'checkbox').props.onChange({ target: { checked: true } });
  await click('一键整理歌单');
  assert.doesNotMatch(text(render()), /不展示的推荐理由/);
  assert.deepEqual(tabs(), ['全部 4', '工作 2', '90后 3', 'FF14 1']);
  const confirm = () => text(buttons().find((n) => text(n).includes('确认执行')));
  const original = confirm();
  click('工作 2');
  pickAll();
  assert.match(text(render()), /批量重判（1）/);
  click('90后 3');
  assert.match(text(render()), /批量重判（0）/);
  input('小舟');
  assert.deepEqual(tabs(), ['全部 2', '工作 0', '90后 1', 'FF14 1']);
  click('只看待确认');
  assert.match(text(render()), /没有匹配/);
  click('FF14 1');
  pickAll();
  await click('批量重判');
  assert.deepEqual(requested, [['t3']]);
  input('raIN');
  click('全部 1');
  assert.match(text(render()), /Rain/);
  assert.equal(confirm(), original);
});

test('停止扫描后可继续，重试只请求失败且未手动调整、未跳过的歌曲', async () => {
  const predictions = ['失败', '已跳过', '已调整', '未回答', '成功'].map((title, i) => ({
    feature: { title, artistText: '歌手', versionTags: [] }, trackKey: 'song' + i, track: { name: title },
    selectedListIds: ['2'], existingPlaylists: [], requestFailed: i < 3, skipped: i === 1, manuallyEdited: i === 2,
  }));
  const requested = [];
  let attempts = 0;
  const service = {
    db: { getSettings: async () => ({}), getSyncRuns: async () => [] },
    scanAndPreview: async (_report, signal, { full }) => {
      if (!attempts++) {
        assert.equal(full, true);
        await new Promise((resolve) => signal.addEventListener('abort', resolve, { once: true }));
        throw new DOMException('已取消', 'AbortError');
      }
      assert.equal(full, false);
      return {
        profiles: [{ name: '【AI】工作', listId: '2' }], predictions, warnings: ['请求失败'],
        diff: { circuitBreaker: {}, allRemovals: [] }, usage: { calls: 2, reported: 1, tokens: 55 },
      };
    },
    reclassifyItemsWithLlm: async (items) => {
      const updatedKeys = items.map((item) => item.trackKey);
      requested.push(...updatedKeys);
      for (const item of items) item.requestFailed = false;
      return { updated: items.length, updatedKeys };
    },
  };
  const toast = { success() {}, info() {}, danger: (msg) => assert.fail(msg) };
  const { render, mounted } = mount((vue) => createMainPage({ vue, toast }, service, {}).setup());
  await mounted();
  const click = (prefix) => nodes(render()).find((n) => n.tag === 'button' && text(n).startsWith(prefix)).props.onClick();
  const first = click('完整扫描');
  await Promise.resolve();
  click('停止扫描');
  await first;
  assert.match(text(render()), /24 小时/);
  await click('继续扫描');
  assert.match(text(render()), /模型请求 2 次 · 55 Token/);
  await click('重试全部失败项（1）');
  assert.deepEqual(requested, ['song0']);
  assert.doesNotMatch(text(render()), /重试全部失败项/);
});

test('长列表只渲染当前窗口附近的曲目，动态行高变化后仍能到达末尾并释放观察器', async (t) => {
  const original = globalThis.ResizeObserver;
  t.after(() => {
    if (original) globalThis.ResizeObserver = original;
    else delete globalThis.ResizeObserver;
  });
  let change;
  let disconnected = false;
  globalThis.ResizeObserver = class {
    constructor(callback) { change = callback; }
    observe() {}
    disconnect() { disconnected = true; }
  };
  const items = Array.from({ length: 1500 }, (_, i) => ({ trackKey: 'song' + i }));
  const { render } = mount((vue) => createVirtualList({ vue }).setup({
    items, kind: 'classify', renderRow: (item) => item.trackKey,
  }));
  const first = render();
  const remaining = items.length - (first.children.length - 2);
  const estimate = parseFloat(first.children.at(-1).props.style.height) / remaining;
  let position = 0;
  const viewport = {
    clientHeight: 480, scrollHeight: estimate * items.length,
    get scrollTop() { return position; },
    set scrollTop(value) { position = Math.min(value, this.scrollHeight - this.clientHeight); },
  };
  first.props.onVnodeMounted({ el: viewport });
  change([{ target: viewport }, { target: { dataset: { index: '0' }, offsetHeight: 260 } }]);
  await Promise.resolve();
  const scroll = (offset) => {
    viewport.scrollTop = offset;
    render().props.onScroll({ currentTarget: viewport });
    const entries = render().children.slice(1, -1);
    assert.ok(entries.length > 1 && entries.length < 20);
    return entries.map((node) => node.props.key);
  };
  assert.equal(scroll(0)[0], 'song0');
  viewport.scrollHeight += 260 - estimate;
  assert.ok(scroll(viewport.scrollHeight / 2).includes('song750'));
  assert.equal(scroll(viewport.scrollHeight - viewport.clientHeight).at(-1), 'song1499');
  // 拖动到底部后，新渲染的卡片因标签换行而变高，最后一首仍应完整可见。
  viewport.scrollHeight += 235.5 - estimate;
  change([{ target: { dataset: { index: '1499' } }, borderBoxSize: [{ blockSize: 235.5 }] }]);
  await Promise.resolve();
  assert.equal(viewport.scrollTop + viewport.clientHeight, viewport.scrollHeight);
  assert.equal(scroll(0)[0], 'song0');
  change([{ target: { dataset: { index: '0' }, offsetHeight: 200 } }]);
  await Promise.resolve();
  assert.equal(viewport.scrollTop, 0);
  render().props.onVnodeUnmounted();
  assert.ok(disconnected);
});
