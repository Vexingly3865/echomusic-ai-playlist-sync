import test from 'node:test';
import assert from 'node:assert/strict';
import { extractTrackFeature } from '../src/classifier/features.js';
import { LocalPlaylistModel, buildTrainingDataset } from '../src/classifier/localModel.js';
import { enforcePlaylistConstraints } from '../src/classifier/rules.js';
import { buildClassificationMessages, parseLlmClassificationJson } from '../src/classifier/promptBuilder.js';
import { buildModelsUrl, LlmClient, parseModelsResponse } from '../src/classifier/llmClient.js';
import { ClassificationOrchestrator } from '../src/classifier/index.js';
import { normalizeRemoteTrack } from '../src/kugou/client.js';

const PROFILES = [
  { listId: '1', name: '【AI】工作', dimensionGroup: 'scene', isExclusive: false, enabled: true, description: '安静专注背景音' },
  { listId: '2', name: '【AI】运动', dimensionGroup: 'scene', isExclusive: false, enabled: true, description: '高能量强鼓点' },
  { listId: '3', name: '【AI】游戏', dimensionGroup: 'scene', isExclusive: false, enabled: true, description: '游戏音乐与适合对局的燃向歌曲' },
  { listId: '4', name: '【AI】放松', dimensionGroup: 'scene', isExclusive: false, enabled: true, description: '舒缓治愈放松' },
  { listId: '5', name: '【AI】80后', dimensionGroup: 'era', isExclusive: false, enabled: true, description: '80后经典' },
  { listId: '6', name: '【AI】90后', dimensionGroup: 'era', isExclusive: false, enabled: true, description: '90后青春回忆' },
  { listId: '7', name: '【AI】00后', dimensionGroup: 'era', isExclusive: false, enabled: true, description: '00后热歌与翻红经典' },
  { listId: '8', name: '【AI】FF14', dimensionGroup: 'exclusive', isExclusive: true, enabled: true, keywords: ['ff14', 'final fantasy xiv', 'endwalker'] },
];

function mkFeat(overrides, albumMap = new Map()) {
  const t = normalizeRemoteTrack({
    fileid: overrides.fileid ?? 1,
    hash: overrides.hash ?? 'H1',
    mixsongid: overrides.mixsongid ?? 100,
    album_id: overrides.album_id ?? 1,
    name: overrides.name ?? '歌手 - 歌名',
    album_name: overrides.album_name ?? '专辑',
    bpm: overrides.bpm ?? 90,
    publish_date: overrides.publish_date ?? '2006-01-01',
    singerinfo: overrides.singerinfo ?? [{ name: '周杰伦' }],
    ...overrides,
  });
  return { track: t, feature: extractTrackFeature(t, albumMap) };
}

test('特征提取识别版本标记、重录版疑点与游戏专辑线索', () => {
  const albumMap = new Map([['99', { albumId: '99', albumName: 'OST', intro: '英雄联盟全球总决赛主题曲' }]]);
  const { feature: f1 } = mkFeat({ name: '邓紫棋 - 画 (钢琴现场版)', publish_date: '2022-01-01', bpm: 78 });
  assert.ok(f1.versionTags.includes('piano'));
  assert.ok(f1.versionTags.includes('live'));
  assert.equal(f1.isVersionSensitive, true);
  assert.equal(f1.isRerecordSuspect, true);

  const { feature: f2 } = mkFeat({ name: 'The Glitch Mob - RISE', album_id: '99', bpm: 138 }, albumMap);
  assert.equal(f2.isGameAlbumHint, true);
});

test('旧关键词不自动选中歌单，模型选中独占专题时仍保留互斥约束', () => {
  const model = new LocalPlaylistModel();
  model.fit([], PROFILES);
  const { feature } = mkFeat({ name: '祖坚正庆 - Endwalker (FF14)', bpm: 135 });
  const pred = model.predict(feature);
  assert.ok(!pred.listIds.includes('8'));
  assert.equal(pred.source, 'local');
  const messages = buildClassificationMessages({ items: [{ feature }], profiles: PROFILES });
  assert.doesNotMatch(messages[0].content, /关键词|排除词|endwalker/i);

  // 如果大模型同时误选了独占歌单和普通歌单，约束函数应自动保留独占并剔除其余
  const checked = enforcePlaylistConstraints(['【AI】FF14', '【AI】游戏', '【AI】00后'], PROFILES);
  assert.deepEqual(checked.listIds, ['8']);
  assert.equal(checked.isExclusiveResult, true);
});

test('Prompt 构建脱敏检查 + JSON 解析鲁棒性 + 云端大模型调度', async () => {
  const samples = [];
  for (let i = 1; i <= 15; i++) {
    const isFast = i % 2 === 0;
    const { feature } = mkFeat({
      fileid: i,
      hash: `HASH${i}`,
      mixsongid: 100 + i,
      name: isFast ? `周杰伦 - 快歌${i}` : `陈奕迅 - 抒情${i}`,
      singerinfo: [{ name: isFast ? '周杰伦' : '陈奕迅' }],
      bpm: isFast ? 140 : 75,
      publish_date: isFast ? '2004-08-01' : '2008-05-01',
    });
    samples.push({ feature, listIds: isFast ? ['2', '3', '6'] : ['1', '4', '5', '6'] });
  }

  const model = new LocalPlaylistModel();
  model.fit(samples, PROFILES);

  // Mock 云端大模型客户端
  const { track, feature } = mkFeat({
    fileid: 99,
    hash: 'NEW99',
    mixsongid: 999,
    name: '周杰伦 - 双截棍',
    singerinfo: [{ name: '周杰伦' }],
    bpm: 144,
    publish_date: '2001-09-14',
  });
  const mockLlm = {
    async classifyBatch(_profile, items) {
      const messages = buildClassificationMessages({ items, profiles: PROFILES });
      const text = JSON.stringify(messages);
      assert.ok(!text.includes('token') && !text.includes('cookie'), 'Prompt 绝不能包含鉴权字段');
      assert.ok(text.includes('similarHistory'), 'Prompt 必须注入个性化 Few-shot 历史样例');
      const raw = '```json\n{"results":[{"id":"' + items[0].trackKey + '","playlists":["【AI】运动","【AI】游戏","【AI】80后","【AI】90后"],"confidence":0.94,"reason":"节奏强烈适合运动与对局，2001年经典跨代流行","needsReview":false}]}\n```';
      return { results: parseLlmClassificationJson(raw), usage: null, model: 'mock-gpt' };
    },
  };

  const orchestrator = new ClassificationOrchestrator({}, model, mockLlm);
  const res = await orchestrator.classifyTracks({
    entries: [{ track, feature, existingPlaylists: [], missingDimensions: ['scene', 'era'], isCompletelyNew: true }],
    profiles: PROFILES,
    mode: 'cloud',
    llmProfile: { baseUrl: 'https://api.example.com/v1', model: 'mock-gpt', providerType: 'openai-compatible' },
  });

  assert.equal(res.llmUsedCount, 1);
  assert.equal(res.predictions[0].source, 'cloud-llm');
  assert.deepEqual(res.predictions[0].selectedListIds.sort(), ['2', '3', '5', '6']);
});

test('远端模型列表 URL 拼接与多格式解析（OpenAI / Gemini / Ollama）', async () => {
  assert.equal(buildModelsUrl('https://api.openai.com/v1'), 'https://api.openai.com/v1/models');
  assert.equal(buildModelsUrl('https://api.openai.com/v1/chat/completions'), 'https://api.openai.com/v1/models');
  assert.equal(buildModelsUrl('https://generativelanguage.googleapis.com/v1beta/openai/'), 'https://generativelanguage.googleapis.com/v1beta/openai/models');

  // OpenAI & Gemini "models/" 前缀清理
  const parsed = parseModelsResponse(JSON.stringify({
    data: [{ id: 'models/gemini-2.5-flash' }, { id: 'gpt-4o-mini' }, { id: 'gpt-4o-mini' }],
  }));
  assert.deepEqual(parsed, ['gemini-2.5-flash', 'gpt-4o-mini']);

  // Ollama /api/tags 格式
  const ollamaParsed = parseModelsResponse(JSON.stringify({
    models: [{ name: 'qwen2.5:7b' }, { name: 'llama3.2:latest' }],
  }));
  assert.deepEqual(ollamaParsed, ['llama3.2:latest', 'qwen2.5:7b']);

  // 通过 ctx.net.request 拉取模型
  const mockCtx = {
    net: {
      request: async (opts) => {
        assert.equal(opts.method, 'GET');
        assert.equal(opts.url, 'https://api.deepseek.com/v1/models');
        assert.equal(opts.headers.Authorization, 'Bearer sk-test');
        return { status: 200, data: JSON.stringify({ data: [{ id: 'deepseek-chat' }, { id: 'deepseek-reasoner' }] }) };
      },
    },
  };
  const client = new LlmClient(mockCtx);
  const fetched = await client.fetchModels({
    baseUrl: 'https://api.deepseek.com/v1',
    apiKey: 'sk-test',
  });
  assert.deepEqual(fetched.models, ['deepseek-chat', 'deepseek-reasoner']);
});

test('chatCompletion 自动兼容 max_completion_tokens 与 temperature 参数限制', async () => {
  const seenPayloads = [];
  const mockCtx = {
    net: {
      request: async (opts) => {
        const body = JSON.parse(opts.body);
        seenPayloads.push(body);
        if ('max_tokens' in body) {
          return {
            status: 400,
            data: JSON.stringify({
              error: { message: "Unsupported parameter: 'max_tokens' is not supported with this model. Use 'max_completion_tokens' instead." },
            }),
          };
        }
        if ('temperature' in body) {
          return {
            status: 400,
            data: JSON.stringify({
              error: { message: "Unsupported value: 'temperature' does not support 0.2 with this model." },
            }),
          };
        }
        return {
          status: 200,
          data: JSON.stringify({
            model: body.model,
            choices: [{ message: { content: '{"ok":true}' } }],
          }),
        };
      },
    },
  };

  const client = new LlmClient(mockCtx);
  const res = await client.testConnection({
    baseUrl: 'https://api.example.com/v1',
    apiKey: 'sk-test',
    model: 'custom-reasoning-model',
    temperature: 0.2,
    maxTokens: 2048,
  });

  assert.equal(res.ok, true);
  assert.equal(seenPayloads.length, 3);
  assert.equal('max_tokens' in seenPayloads[2], false);
  assert.equal(seenPayloads[2].max_completion_tokens, 2048);
  assert.equal('temperature' in seenPayloads[2], false);
});

test('手动纠正优先于普通推荐，旧版排除词不再影响本地、云端或重判', async () => {
  const entry = { ...mkFeat({ name: '乐队 - FF14 Remix' }), missingDimensions: ['scene'] };
  const { track, feature } = entry;
  const profiles = [PROFILES[0], PROFILES[1], { ...PROFILES[7], excludeKeywords: ['remix'] }];
  const feedback = (id, source) => ({ trackKey: track.trackKey, assignedPlaylists: [id], source });
  const dataset = buildTrainingDataset([track], profiles.map((p) => ({ ...p, tracks: [] })),
    new Map([[track.trackKey, feature]]), [feedback('1', 'cloud-llm'), feedback('2', 'manual'), feedback('1', 'manual')]);
  const local = new LocalPlaylistModel();
  local.fit(dataset, profiles);
  let calls = 0;
  const engine = new ClassificationOrchestrator({}, local, { classifyBatch: async () => {
    calls++;
    return { results: [{ id: track.trackKey, playlists: ['8', '1'], confidence: 0.9 }] };
  } });
  const opts = { profiles, entries: [entry], llmProfile: { baseUrl: 'mock', model: 'mock' } };
  const remembered = (await engine.classifyTracks(opts)).predictions[0];
  assert.equal(remembered.source, 'manual-memory');
  assert.deepEqual(remembered.selectedListIds, ['2']);
  assert.equal(calls, 0);
  await engine.reclassifySelectedWithLlm({ ...opts, items: [remembered] });
  assert.deepEqual(remembered.selectedListIds, ['8']);
  local.fit([], profiles);
  const result = await engine.classifyTracks(opts);
  assert.deepEqual(result.predictions[0].selectedListIds, ['8']);
  local.fit([], [{ ...profiles[0], excludeKeywords: ['remix'] }]);
  assert.deepEqual(local.predict(feature).listIds, ['1']);
});

test('精选集、黑胶、重制和重录分别识别，均降低发行年份权重', () => {
  for (const [album_name, tag] of [['精选集', 'collection'], ['黑胶', 'vinyl'], ['Remastered', 'remaster'], ['重录', 'rerecord']]) {
    const { feature } = mkFeat({ album_name });
    assert.deepEqual(feature.versionTags, [tag]);
    assert.equal(feature.isRerecordSuspect, true);
  }
});

test('普通分类和重判无需理由或评分，复查保留建议依据', () => {
  const item = { ...mkFeat({}), trackKey: 'sample' };
  const ordinary = buildClassificationMessages({ items: [item], profiles: PROFILES })[0].content;
  const audit = buildClassificationMessages({ items: [{ ...item, audit: true }], profiles: PROFILES })[0].content;
  assert.doesNotMatch(ordinary, /"reason"|"confidence"|理由/);
  assert.match(ordinary, /needsReview/);
  assert.match(audit, /"reason"/);
  assert.doesNotMatch(audit, /"confidence"/);
});

test('原版、翻唱版和现场版的同曲历史不交叉示范，普通括号仍为曲名的一部分', () => {
  const model = new LocalPlaylistModel();
  const feature = (name, id) => mkFeat({ name: '示例歌手 - ' + name, mixsongid: id, hash: 'T' + id }).feature;
  const original = feature('春日', 1);
  const cover = feature('春日（翻唱版）', 2);
  const live = feature('春日 (Live)', 3);
  const acoustic = feature('春日【现场版】', 4);
  assert.equal(cover.baseTitle, original.baseTitle);
  assert.notEqual(feature('春日（下）', 5).baseTitle, original.baseTitle);
  model.fit([original, cover, live].map((f) => ({ feature: f, listIds: ['1'] })), PROFILES);
  assert.deepEqual(model.retrieveSimilarSamples(acoustic).map((r) => r.sample.feature.trackKey), [live.trackKey]);
});
