import { enforcePlaylistConstraints, evaluateKeywordRules } from './rules.js';
import { LlmClient } from './llmClient.js';

// 先排除禁选项，再用人工选择替换对应维度。只有缺失的维度交给模型补齐。
function constrain(item, candidates, profiles, manual = []) {
  const { keywordBoosts, matchedExclusive } = evaluateKeywordRules(item.feature, profiles);
  const eligible = profiles.filter((p) => !keywordBoosts.get(String(p.listId))?.excluded);
  if (matchedExclusive.length) return enforcePlaylistConstraints([matchedExclusive[0].listId], eligible);
  const preferred = eligible.filter((p) => manual.includes(String(p.listId)) &&
    (p.isExclusive || !item.missingDimensions || item.missingDimensions.includes(p.dimensionGroup || 'scene')));
  const fixed = new Set(preferred.map((p) => p.dimensionGroup || 'scene'));
  const remaining = preferred.length ? eligible.filter((p) => !p.isExclusive && !fixed.has(p.dimensionGroup || 'scene')) : eligible;
  const added = enforcePlaylistConstraints(candidates, remaining, item.missingDimensions);
  return enforcePlaylistConstraints([...preferred.map((p) => p.listId), ...added.listIds], eligible, item.missingDimensions);
}

/**
 * 双模式分类调度器：
 * - 'cloud' : 大模型 AI 模式（本地提取特征与 Few-shot 样例，大模型统一判定）
 * - 'local' : 纯本地离线模式（不发起任何外部请求）
 */
export class ClassificationOrchestrator {
  constructor(ctx, localModel, llmClient = null) {
    this.ctx = ctx;
    this.localModel = localModel;
    this.llmClient = llmClient || new LlmClient(ctx);
  }

  async classifyTracks({
    entries, // [{ track, feature, existingPlaylists, missingDimensions, isCompletelyNew }]
    profiles,
    mode = 'cloud',
    llmProfile = null,
    settings = {},
    onProgress = null,
    signal = null,
    cache = null,
  }) {
    const enabledProfiles = (profiles || []).filter((p) => p.enabled !== false);
    const profileById = new Map(enabledProfiles.map((p) => [String(p.listId), p]));
    const batchSize = Math.max(1, Number(settings.llmBatchSize || 18));

    // 第一步：全量跑 Tier 1 本地预测 + 检索 Few-shot 相似历史样例（毫秒级）
    const predictions = entries.map((entry) => {
      const localPred = this.localModel.predict(entry.feature, {
        localThreshold: settings.localThreshold ?? 0.42,
        missingDimensions: entry.missingDimensions,
        fewShotPerTrack: settings.fewShotPerTrack ?? 4,
      });
      const learned = this.localModel.corrections?.get(entry.track.trackKey) || [];
      const manual = constrain(entry, [], enabledProfiles, learned);
      const remembered = learned.length && manual.valid && localPred.source !== 'local-rule';
      const checked = constrain(entry, localPred.listIds, enabledProfiles, learned);
      return {
        ...entry,
        trackKey: entry.track.trackKey,
        fewShotNeighbors: localPred.fewShotNeighbors,
        localPrediction: localPred,
        selectedListIds: checked.listIds,
        confidence: localPred.confidence,
        source: remembered ? 'manual-memory' : localPred.source,
        reasons: remembered ? ['沿用上次手动确认的分类'] : [...localPred.reasons],
        needsReview: remembered ? false : localPred.needsReview || !checked.valid,
        skipped: false,
        ignorePermanent: false,
      };
    });

    const canUseLlm = Boolean(llmProfile && llmProfile.baseUrl && llmProfile.model);
    const normalizedMode = mode === 'local' ? 'local' : 'cloud';
    const effectiveMode = normalizedMode === 'local' || !canUseLlm ? 'local' : 'cloud';
    const warnings = [];

    if (normalizedMode !== 'local' && !canUseLlm) {
      warnings.push('当前未完成大模型 Base URL / Model 配置，本次已自动降级为纯本地分类引擎。');
    }

    if (effectiveMode === 'local') {
      return { predictions, warnings, llmUsedCount: 0, effectiveMode };
    }

    // 决定哪些条目发给大模型（强规则命中的独占曲目可直接确定，其余全部交由大模型）
    const toLlm = [];
    const keys = new Map();
    let cachedCount = 0;
    for (const item of predictions) {
      if (['local-rule', 'manual-memory'].includes(item.source)) continue;
      if (signal?.aborted) throw new DOMException('任务已中止', 'AbortError');
      const key = cache && await cache.signature(llmProfile, item, enabledProfiles).catch(() => null);
      const saved = key && cache.answers.get(key);
      if (saved && saved.trackKey === item.trackKey && Number.isFinite(saved.confidence)) {
        const checked = constrain(item, saved.playlists, enabledProfiles, this.localModel.corrections?.get(item.trackKey));
        if (checked.valid && checked.listIds.length) {
          item.selectedListIds = checked.listIds;
          item.confidence = saved.confidence;
          item.needsReview = Boolean(saved.needsReview);
          item.source = 'llm-cache';
          item.reasons = ['复用相同条件下的大模型分类'];
          cachedCount++;
          continue;
        }
      }
      if (key) keys.set(item, key);
      toLlm.push(item);
    }

    let llmUsedCount = 0;
    const totalBatches = Math.ceil(toLlm.length / batchSize);

    for (let b = 0; b < toLlm.length; b += batchSize) {
      if (signal?.aborted) throw new DOMException('任务已中止', 'AbortError');
      const chunk = toLlm.slice(b, b + batchSize);
      const batchNo = Math.floor(b / batchSize) + 1;
      if (onProgress) onProgress({ stage: 'llm', batchNo, totalBatches, done: b, total: toLlm.length });

      try {
        const { results } = await this.llmClient.classifyBatch(llmProfile, chunk, enabledProfiles, signal);
        const byId = new Map(results.map((r) => [r.id, r]));

        for (const item of chunk) {
          const hit = byId.get(item.trackKey);
          if (!hit || hit.playlists.length === 0) continue;

          // 如果原曲已有部分歌单且不是独占结果，合并已有 + 新增，并校验维度与独占互斥
          const checked = constrain(item, hit.playlists, enabledProfiles, this.localModel.corrections?.get(item.trackKey));
          if (checked.listIds.length > 0) {
            item.selectedListIds = checked.listIds;
            item.confidence = hit.confidence;
            item.source = llmProfile.providerType === 'ollama' ? 'local-llm' : 'cloud-llm';
            item.reasons = hit.reason ? [hit.reason] : ['大模型结合历史偏好推荐'];
            item.needsReview = hit.needsReview || (!checked.isExclusiveResult && checked.missingDimensions.length > 0);
            if (checked.valid && keys.has(item)) cache.remember(keys.get(item), item);
            llmUsedCount++;
          }
        }
      } catch (err) {
        if (err?.name === 'AbortError') throw err;
        warnings.push(`第 ${batchNo}/${totalBatches} 批大模型调用失败（${err.message}），该批已平滑回退至本地引擎并标黄待确认。`);
        for (const item of chunk) {
          item.needsReview = true;
          item.reasons = [`大模型回退(${err.message.slice(0, 30)})`, ...item.reasons];
        }
      }
    }

    // 补充歌单名称字段方便 UI 渲染
    for (const item of predictions) {
      item.selectedPlaylistNames = item.selectedListIds.map((id) => profileById.get(id)?.name || id);
    }

    return { predictions, warnings, llmUsedCount, cachedCount, effectiveMode };
  }

  /**
   * 预览界面中针对单首或勾选曲目一键调用大模型重新判定
   */
  async reclassifySelectedWithLlm({ items, profiles, llmProfile, signal = null }) {
    if (!llmProfile?.baseUrl || !llmProfile?.model) {
      throw new Error('请先在设置中配置云端或本机大模型（Base URL / Model）');
    }
    const enabledProfiles = (profiles || []).filter((p) => p.enabled !== false);
    const profileById = new Map(enabledProfiles.map((p) => [String(p.listId), p]));
    const { results } = await this.llmClient.classifyBatch(llmProfile, items, enabledProfiles, signal);
    const byId = new Map(results.map((r) => [r.id, r]));

    let updated = 0;
    for (const item of items) {
      const hit = byId.get(item.trackKey);
      if (!hit || hit.playlists.length === 0) continue;
      const checked = constrain(item, hit.playlists, enabledProfiles);
      if (checked.listIds.length > 0) {
        item.manuallyEdited = false;
        item.selectedListIds = checked.listIds;
        item.selectedPlaylistNames = checked.listIds.map((id) => profileById.get(id)?.name || id);
        item.confidence = hit.confidence;
        item.source = llmProfile.providerType === 'ollama' ? 'local-llm' : 'cloud-llm';
        item.reasons = hit.reason ? [hit.reason] : ['大模型重新判定'];
        item.needsReview = hit.needsReview || (!checked.isExclusiveResult && checked.missingDimensions.length > 0);
        updated++;
      }
    }
    return { updated };
  }
}
