import { DIMENSION_LABELS } from '../constants.js';

/**
 * 组装发送给云端/本机大模型的 System Prompt 与 User Prompt：
 * - 注入当前全部启用【AI】歌单的名称、维度分组、独占约束、语义定义；
 * - 为每首待分类歌曲注入脱敏后的公开元数据 + 本地检索出的 Top-K 个人历史 Few-shot 样例；
 * - 绝不包含酷狗账号 Token / Cookie / UserID 等任何私密信息。
 */
export function buildClassificationMessages({
  items,
  profiles,
  extraSystemPrompt = '',
}) {
  const enabledProfiles = (profiles || []).filter((p) => p.enabled !== false);
  const byDim = new Map();
  for (const p of enabledProfiles) {
    const dim = p.isExclusive ? 'exclusive' : p.dimensionGroup || 'scene';
    if (!byDim.has(dim)) byDim.set(dim, []);
    byDim.get(dim).push(p);
  }

  const playlistLines = [];
  for (const [dim, list] of byDim) {
    const dimLabel = DIMENSION_LABELS[dim] || dim;
    playlistLines.push(`### ${dimLabel}${dim === 'exclusive' ? '（互斥独占：命中后不得再选其他任何歌单）' : '（普通维度：同维度可多选；非独占歌曲必须覆盖每个普通维度）'}`);
    for (const p of list) {
      playlistLines.push(`- **${p.name}**：${p.description || '按歌单名称语义归类'}`);
    }
  }

  const allowedNames = enabledProfiles.map((p) => p.name);

  const systemPrompt = [
    '你是一个专业的私人音乐歌单分类助手。请严格根据用户的个人歌单体系、语义定义以及用户历史已分类参考样例，为待分类歌曲分配最合适的歌单。',
    '',
    '## 目标歌单体系',
    ...playlistLines,
    '',
    '## 强制分类规则',
    `1. 返回的每个歌单名必须严格出自以下白名单：${JSON.stringify(allowedNames)}。`,
    '2. **独占互斥规则**：若某首歌属于独占歌单，只返回该独占歌单，禁止同时返回任何场景或年代歌单。',
    '3. **多维度覆盖规则**：对于非独占歌曲，必须覆盖其缺失的每一个普通维度（例如同时给出至少 1 个场景歌单 + 至少 1 个年代歌单）；同一维度内允许跨类多选。',
    '4. **年代判定规则**：80后/90后/00后按「原曲走红与传唱/翻红年代及受众熟悉度」判断，切勿被重录版/精选集/Live 版的新发行年份误导；跨代流行或近年翻红的老歌可同时选多个年代。',
    '5. **版本感知规则**：同曲不同版本（如氛围版 vs 戏腔版、钢琴现场版 vs 原版、DJ/Remix 版）必须按该具体版本的实际编曲、节奏与氛围判断场景。',
    '6. **对齐用户口味**：每首歌附带的 `similarHistory` 是用户本人曲库里最相似的历史歌曲及其实际归属，请高度参考用户的个人习惯。',
    '7. 若存在某首已有部分歌单（`existingPlaylists`），只需重点补齐其 `missingDimensions`（也可以补充确认）。',
    extraSystemPrompt ? `\n## 用户补充说明\n${extraSystemPrompt}` : '',
    '',
    '## 输出格式（严格 JSON，禁止输出多余解释文字）',
    '返回 JSON 对象：',
    '{"results":[{"id":"曲目id","playlists":["歌单名1","歌单名2"],"confidence":0.88,"reason":"简短中文理由(<=40字)","needsReview":false}]}',
  ]
    .filter((x) => x !== null && x !== undefined)
    .join('\n');

  // 严格脱敏：仅包含公开曲目元数据与相似历史样例
  const payloadItems = items.map((entry, idx) => {
    const f = entry.feature;
    return {
      id: entry.trackKey || String(idx + 1),
      title: f.title || f.name,
      artists: f.singers,
      album: f.albumName,
      bpm: f.bpm > 0 ? Math.round(f.bpm) : null,
      publishDate: f.publishDate || null,
      lang: f.detectedLang,
      versionTags: f.versionTags,
      rerecordSuspect: Boolean(f.isRerecordSuspect),
      gameHint: Boolean(f.isGameAlbumHint),
      albumIntro: f.albumIntro ? f.albumIntro.slice(0, 180) : '',
      existingPlaylists: (entry.existingPlaylists || []).map((p) => p.name),
      missingDimensions: entry.missingDimensions || [],
      similarHistory: (entry.fewShotNeighbors || []).slice(0, 4).map((nb) => ({
        name: nb.sample.feature.name,
        bpm: nb.sample.feature.bpm > 0 ? Math.round(nb.sample.feature.bpm) : null,
        playlists: nb.playlistNames,
      })),
    };
  });

  const userPrompt = `请对以下 ${payloadItems.length} 首歌曲进行精准分类，并严格按 JSON 格式返回结果：\n${JSON.stringify(payloadItems)}`;

  return [
    { role: 'system', content: systemPrompt },
    { role: 'user', content: userPrompt },
  ];
}

/**
 * 鲁棒解析大模型返回的 JSON 文本（兼容 ```json 代码块或前后杂文字）
 */
export function parseLlmClassificationJson(rawContent) {
  const text = String(rawContent || '').trim();
  if (!text) throw new Error('大模型返回内容为空');

  const candidates = [text];
  const fenceMatch = text.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fenceMatch) candidates.unshift(fenceMatch[1].trim());

  const firstBrace = text.indexOf('{');
  const lastBrace = text.lastIndexOf('}');
  if (firstBrace !== -1 && lastBrace > firstBrace) {
    candidates.push(text.slice(firstBrace, lastBrace + 1));
  }

  let parsed = null;
  for (const cand of candidates) {
    try {
      parsed = JSON.parse(cand);
      break;
    } catch {
      // try next
    }
  }
  if (!parsed || typeof parsed !== 'object') {
    throw new Error('无法解析大模型返回的 JSON 分类结果');
  }

  const list = Array.isArray(parsed) ? parsed : parsed.results || parsed.items || parsed.tracks;
  if (!Array.isArray(list)) {
    throw new Error('大模型返回 JSON 缺少 results 数组');
  }

  return list.map((item) => ({
    id: String(item.id ?? item.trackKey ?? '').trim(),
    playlists: Array.isArray(item.playlists) ? item.playlists.map((p) => String(p).trim()).filter(Boolean) : [],
    confidence: Number.isFinite(Number(item.confidence))
      ? Math.max(0, Math.min(1, Number(item.confidence)))
      : 0.8,
    reason: String(item.reason || '').trim().slice(0, 120),
    needsReview: Boolean(item.needsReview),
  }));
}
