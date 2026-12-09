import { enforcePlaylistConstraints } from './rules.js';
import { LlmClient } from './llmClient.js';

/**
 * 三模式分类调度器：
 * - 'cloud'  : 云端/本机大模型主力模式（本地提供特征与 Few-shot，大模型统一判定）
 * - 'hybrid' : 混合协同模式（本地先跑，低置信度/版本敏感/重录存疑/新歌手路由大模型）
 * - 'local'  : 纯本地模式（不发起任何外部请求）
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
  }) {
    const enabledProfiles = (profiles || []).filter((p) => p.enabled !== false);
    const profileById = new Map(enabledProfiles.map((p) => [String(p.listId), p]));
    const batchSize = Math.max(1, Number(settings.llmBatchSize || 18));
    const hybridThreshold = Number(settings.hybridConfidenceThreshold ?? 0.65);

    // 第一步：全量跑 Tier 1 本地预测 + 检索 Few-shot 相似历史样例（毫秒级）
    const predictions = entries.map((entry) => {
      const localPred = this.localModel.predict(entry.feature, {
        localThreshold: settings.localThreshold ?? 0.42,
        missingDimensions: entry.missingDimensions,
        fewShotPerTrack: settings.fewShotPerTrack ?? 4,
      });
      return {
        ...entry,
        trackKey: entry.track.trackKey,
        fewShotNeighbors: localPred.fewShotNeighbors,
        localPrediction: localPred,
        selectedListIds: [...localPred.listIds],
        confidence: localPred.confidence,
        source: localPred.source,
        reasons: [...localPred.reasons],
        needsReview: localPred.needsReview,
        skipped: false,
        ignorePermanent: false,
      };
    });

    const canUseLlm = Boolean(llmProfile && llmProfile.baseUrl && llmProfile.model);
    const effectiveMode = mode === 'local' || !canUseLlm ? 'local' : mode;
    const warnings = [];

    if (mode !== 'local' && !canUseLlm) {
      warnings.push('当前未完成大模型 Base URL / Model 配置，本次已自动降级为纯本地分类引擎。');
    }

    if (effectiveMode === 'local') {
      return { predictions, warnings, llmUsedCount: 0, effectiveMode };
    }

    // 决定哪些条目发给大模型
    const toLlm = predictions.filter((p) => {
      if (effectiveMode === 'cloud') {
        // 强规则命中的独占曲目（如显式 FF14 关键词）可直接确定，其余全部交由云端大模型
        return p.localPrediction.source !== 'local-rule';
      }
      // hybrid 模式：低置信度或疑难曲目交由大模型兜底
      return p.localPrediction.needsReview || p.localPrediction.confidence < hybridThreshold;
    });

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
          const mergedRaw = [...hit.playlists];
          const checked = enforcePlaylistConstraints(mergedRaw, enabledProfiles, item.missingDimensions);
          if (checked.listIds.length > 0) {
            item.selectedListIds = checked.listIds;
            item.confidence = hit.confidence;
            item.source = llmProfile.providerType === 'ollama' ? 'local-llm' : 'cloud-llm';
            item.reasons = hit.reason ? [hit.reason] : ['大模型结合历史偏好推荐'];
            item.needsReview = hit.needsReview || (!checked.isExclusiveResult && checked.missingDimensions.length > 0);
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

    return { predictions, warnings, llmUsedCount, effectiveMode };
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
      const checked = enforcePlaylistConstraints(hit.playlists, enabledProfiles, item.missingDimensions);
      if (checked.listIds.length > 0) {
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
