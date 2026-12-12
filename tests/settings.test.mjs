import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { LlmClient } from '../src/classifier/llmClient.js';
import { DEFAULT_LLM_PROFILE } from '../src/constants.js';
import { createSettingsPanel } from '../src/ui/SettingsPanel.js';
import { mount, nodes, text } from './ui-fixture.mjs';

test('手动切换模型地址与切换预设均清除旧密钥，获取模型、测试连接和保存不复用旧凭据', async () => {
  const endpoint = () => 'https://' + randomUUID() + '.invalid/v1';
  const first = endpoint();
  const second = endpoint();
  const secret = randomUUID();
  const requests = [];
  let saved;
  const net = {
    request: async (req) => {
      requests.push(req);
      const data = req.method === 'GET' ? { data: [{ id: 'test' }] } : { choices: [{ message: { content: 'OK' } }] };
      return { status: 200, data: JSON.stringify(data) };
    },
  };
  const db = {
    getSettings: async () => ({}),
    getLlmProfiles: async () => [{ ...DEFAULT_LLM_PROFILE, baseUrl: first, apiKey: secret }],
    getKv: async (_, fallback) => fallback, setKv: async () => {},
    getIgnoredTracks: async () => [], saveSettings: async (s) => s,
    saveLlmProfile: async (p) => { saved = p; },
  };
  const service = { db, llmClient: new LlmClient({ net }), getPlaylistGroupOptions: async () => [], kugou: { updateSettings() {} } };
  const toast = { info() {}, success() {}, danger: () => assert.fail('设置页操作失败') };
  const { render, mounted } = mount((vue) => createSettingsPanel({ vue, toast }, service).setup());
  await mounted();
  const input = (label) => nodes(render()).find((n) => n.tag === 'input' && n.props['aria-label'] === label).props;
  const edit = (label, value) => input(label).onInput({ target: { value } });
  const click = (label) => nodes(render()).find((n) => n.tag === 'button' && text(n) === label).props.onClick();
  edit('API 地址', first + '/');
  await click('获取模型');
  assert.ok(requests[0].headers.Authorization === 'Bearer ' + secret);
  assert.equal(requests[0].maxRedirects, 0);
  edit('API 地址', second);
  assert.equal(input('API Key').value, '');
  await click('获取模型');
  await click('测试连接');
  assert.equal(requests.length, 3);
  for (const req of requests.slice(1)) {
    assert.ok(req.url.startsWith(second + '/'));
    assert.ok(!('Authorization' in req.headers));
  }
  await click('保存设置');
  assert.equal(saved.apiKey, '');
  edit('API Key', randomUUID());
  await click('Ollama');
  assert.equal(input('API Key').value, '');
});

test('分组说明可查看、微调或清空，设置页不提供关键词和排除词', async () => {
  const name = '【AI】FF14';
  const original = '自动生成的专题说明';
  let saved = { playlistRules: { 8: { description: original } } };
  const db = {
    getSettings: async () => saved,
    getLlmProfiles: async () => [], getKv: async (_, fallback) => fallback, getIgnoredTracks: async () => [],
    saveSettings: async (next) => { saved = next; return next; },
  };
  const service = { db, getPlaylistGroupOptions: async () => [{ name, listId: '8', count: 3 }], kugou: { updateSettings() {} } };
  const toast = { success() {}, danger: (msg) => assert.fail(msg) };
  const { render, mounted } = mount((vue) => createSettingsPanel({ vue, toast }, service).setup());
  await mounted();
  const click = (label) => nodes(render()).find((n) => n.tag === 'button' && text(n) === label).props.onClick();
  const field = () => nodes(render()).find((n) => n.tag === 'textarea').props;
  nodes(render()).find((n) => n.tag === 'select').props.onChange({ target: { value: 'exclusive' } });
  assert.match(text(render()), /分组已变更，请核对原说明/);
  assert.equal(field().value, original);
  assert.doesNotMatch(text(render()), /关键词|排除词/);
  field().onInput({ target: { value: '只收录主题曲与配乐' } });
  await click('保存设置');
  assert.deepEqual(saved.playlistRules, { 8: { description: '只收录主题曲与配乐' } });
  click('清空说明');
  await click('保存设置');
  assert.deepEqual(saved.playlistRules, {});
  assert.match(field().placeholder, /自动填写/);
});
