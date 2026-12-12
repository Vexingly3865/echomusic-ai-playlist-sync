import test from 'node:test';
import assert from 'node:assert/strict';
import { createMainPage } from '../src/ui/MainPage.js';
import { mount, nodes, text } from './ui-fixture.mjs';

test('歌单选项卡按新目标计数，搜索和待确认可以叠加，勾选范围不改变提交总数', async () => {
  const profiles = ['工作', '90后', 'FF14'].map((name, i) => ({ listId: String(i + 1), name: '【AI】' + name }));
  const predictions = ['Rain', '回声', '临风', '雪夜'].map((title, i) => ({
    feature: { title, artistText: i > 1 ? '小舟' : '乐队', versionTags: [] }, trackKey: 't' + i,
    track: { name: title }, needsReview: i !== 2, existingPlaylists: i === 2 ? [profiles[0]] : [],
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
