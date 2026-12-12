import { getTrackMatchKeys } from '../kugou/client.js';
import { enforcePlaylistConstraints, evaluateKeywordRules } from './rules.js';

function gaussianScore(value, mean, std) {
  if (!value || !mean) return 0;
  const s = Math.max(std || 18, 12);
  const z = (value - mean) / s;
  return Math.exp(-0.5 * z * z);
}

function buildTokenFreqMap(tokens) {
  const m = new Map();
  for (const t of tokens || []) {
    m.set(t, (m.get(t) || 0) + 1);
  }
  return m;
}

function cosineSim(vecA, normA, vecB, normB) {
  if (!normA || !normB) return 0;
  let dot = 0;
  const [smaller, larger] = vecA.size <= vecB.size ? [vecA, vecB] : [vecB, vecA];
  for (const [k, v] of smaller) {
    const bv = larger.get(k);
    if (bv) dot += v * bv;
  }
  return dot / (normA * normB);
}

/**
 * Tier 1 纯本地多特征分类器 + 个性化 Few-shot 相似曲目检索器
 */
export class LocalPlaylistModel {
  constructor() {
    this.profiles = [];
    this.profileById = new Map();
    this.samples = []; // 已分类历史样本（含特征与所属歌单 listIds）
    this.idf = new Map();
    this.playlistStats = new Map(); // listId -> { count, bpmMean, bpmStd, yearMean, yearStd, genreCounts, versionCounts, centroid, centroidNorm }
    this.artistCounts = new Map(); // singerLower -> { total, byPlaylist: Map<listId, count> }
    this.genreTotals = new Map(); // genre0 -> total
    this.versionTotals = new Map(); // versionTag -> total
  }

  /**
   * 用用户现有的已分类歌单 + 历史用户纠偏反馈训练本地画像
   * @param {Array} trainingItems - [{ feature, listIds: string[] }]
   * @param {Array} profiles - 启用的歌单画像
   */
  fit(trainingItems, profiles) {
    this.corrections = new Map();
    this.profiles = (profiles || []).filter((p) => p.enabled !== false);
    this.profileById = new Map(this.profiles.map((p) => [String(p.listId), p]));
    this.samples = [];
    this.idf = new Map();
    this.playlistStats = new Map();
    this.artistCounts = new Map();
    this.genreTotals = new Map();
    this.versionTotals = new Map();

    const N = Math.max(1, trainingItems.length);
    const docFreq = new Map();

    for (const item of trainingItems) {
      const uniqueTokens = new Set(item.feature.tokens || []);
      for (const tok of uniqueTokens) {
        docFreq.set(tok, (docFreq.get(tok) || 0) + 1);
      }
    }

    for (const [tok, df] of docFreq) {
      this.idf.set(tok, Math.log((N + 1) / (df + 1)) + 1);
    }

    // 为每条训练样本预计算 TF-IDF 向量
    for (const item of trainingItems) {
      const { vec, norm } = this._toTfIdfVector(item.feature.tokens);
      const validIds = (item.listIds || []).map(String).filter((id) => this.profileById.has(id));
      if (validIds.length === 0) continue;
      if (item.manual) this.corrections.set(item.feature.trackKey, validIds);
      this.samples.push({
        manual: !!item.manual,
        feature: item.feature,
        listIds: validIds,
        vec,
        norm,
      });

      // 歌手统计
      for (const singer of item.feature.singers || []) {
        const key = singer.toLowerCase();
        if (!this.artistCounts.has(key)) {
          this.artistCounts.set(key, { total: 0, byPlaylist: new Map() });
        }
        const entry = this.artistCounts.get(key);
        entry.total += 1;
        for (const id of validIds) {
          entry.byPlaylist.set(id, (entry.byPlaylist.get(id) || 0) + 1);
        }
      }

      // 曲风统计
      if (item.feature.genre0) {
        this.genreTotals.set(item.feature.genre0, (this.genreTotals.get(item.feature.genre0) || 0) + 1);
      }

      // 版本统计
      for (const vt of item.feature.versionTags || []) {
        this.versionTotals.set(vt, (this.versionTotals.get(vt) || 0) + 1);
      }
    }

    // 构建每个歌单的统计画像
    for (const prof of this.profiles) {
      const id = String(prof.listId);
      const members = this.samples.filter((s) => s.listIds.includes(id));
      const bpms = members.map((m) => m.feature.bpm).filter((b) => b > 30 && b < 260);
      const years = members
        .filter((m) => !m.feature.isRerecordSuspect && m.feature.publishYear > 1950)
        .map((m) => m.feature.publishYear);

      const bpmMean = bpms.length ? bpms.reduce((a, b) => a + b, 0) / bpms.length : 0;
      const bpmStd =
        bpms.length > 1
          ? Math.sqrt(bpms.reduce((acc, b) => acc + (b - bpmMean) ** 2, 0) / bpms.length)
          : 20;

      const yearMean = years.length ? years.reduce((a, b) => a + b, 0) / years.length : 0;
      const yearStd =
        years.length > 1
          ? Math.sqrt(years.reduce((acc, y) => acc + (y - yearMean) ** 2, 0) / years.length)
          : 6;

      const genreCounts = new Map();
      const versionCounts = new Map();
      const centroid = new Map();

      for (const m of members) {
        if (m.feature.genre0) {
          genreCounts.set(m.feature.genre0, (genreCounts.get(m.feature.genre0) || 0) + 1);
        }
        for (const vt of m.feature.versionTags || []) {
          versionCounts.set(vt, (versionCounts.get(vt) || 0) + 1);
        }
        for (const [tok, w] of m.vec) {
          centroid.set(tok, (centroid.get(tok) || 0) + w / Math.max(1, members.length));
        }
      }

      let centroidNormSq = 0;
      for (const w of centroid.values()) centroidNormSq += w * w;

      this.playlistStats.set(id, {
        count: members.length,
        prior: members.length / Math.max(1, this.samples.length),
        bpmMean,
        bpmStd,
        yearMean,
        yearStd,
        genreCounts,
        versionCounts,
        centroid,
        centroidNorm: Math.sqrt(centroidNormSq),
      });
    }
  }

  _toTfIdfVector(tokens) {
    const tf = buildTokenFreqMap(tokens);
    const vec = new Map();
    let normSq = 0;
    for (const [tok, cnt] of tf) {
      const idf = this.idf.get(tok) ?? 1.2;
      const w = (1 + Math.log(cnt)) * idf;
      vec.set(tok, w);
      normSq += w * w;
    }
    return { vec, norm: Math.sqrt(normSq) };
  }

  /**
   * 为给定歌曲检索最相似的 Top-K 已分类历史曲目（用于本地 kNN 打分 & 云端大模型个性化 Few-shot）
   */
  retrieveSimilarSamples(feature, topK = 5, excludeTrackKey = null) {
    const { vec, norm } = this._toTfIdfVector(feature.tokens);
    const singerSet = new Set((feature.singers || []).map((s) => s.toLowerCase()));
    const scored = [];

    for (const sample of this.samples) {
      if (excludeTrackKey && sample.feature.trackKey === excludeTrackKey) continue;
      let sim = 0;

      // 同歌手强加权
      const sampleSingers = sample.feature.singers || [];
      let singerOverlap = 0;
      for (const s of sampleSingers) {
        if (singerSet.has(s.toLowerCase())) singerOverlap++;
      }
      if (singerOverlap > 0) {
        sim += 0.55 * (singerOverlap / Math.max(singerSet.size, sampleSingers.length, 1));
      }

      // 文本 TF-IDF 余弦
      sim += 0.3 * cosineSim(vec, norm, sample.vec, sample.norm);

      // BPM 接近度
      if (feature.bpm > 30 && sample.feature.bpm > 30) {
        const bpmDiff = Math.abs(feature.bpm - sample.feature.bpm);
        sim += 0.1 * Math.exp(-(bpmDiff * bpmDiff) / (2 * 22 * 22));
      }

      // 同曲风加分
      if (feature.genre0 && feature.genre0 === sample.feature.genre0) {
        sim += 0.08;
      }

      // 版本一致度（若都是 Live / 氛围 / 戏腔 / 钢琴）
      if (feature.versionTags?.length && sample.feature.versionTags?.length) {
        const overlap = feature.versionTags.filter((v) => sample.feature.versionTags.includes(v)).length;
        if (overlap > 0) sim += 0.12;
      }

      if (sim > 0.05) {
        scored.push({
          sim: sample.manual ? Math.min(1, sim * 1.3) : sim,
          sample,
          playlistNames: sample.listIds.map((id) => this.profileById.get(id)?.name || id),
        });
      }
    }

    scored.sort((a, b) => b.sim - a.sim);
    return scored.slice(0, topK);
  }

  /**
   * 预测单首曲目的多维度推荐歌单、置信度与可解释理由
   */
  predict(feature, options = {}) {
    const threshold = Number(options.localThreshold ?? 0.42);
    const targetDimensions = options.missingDimensions || null;
    const { matchedExclusive, keywordBoosts } = evaluateKeywordRules(feature, this.profiles);

    // 1. 强独占规则命中（如 FF14）
    if (matchedExclusive.length > 0) {
      const topEx = matchedExclusive[0];
      return {
        listIds: [topEx.listId],
        playlistNames: [topEx.name],
        confidence: topEx.score,
        source: 'local-rule',
        reasons: [topEx.reason],
        needsReview: false,
        scoresByPlaylist: { [topEx.listId]: topEx.score },
        fewShotNeighbors: this.retrieveSimilarSamples(feature, options.fewShotPerTrack ?? 4, feature.trackKey),
      };
    }

    const { vec, norm } = this._toTfIdfVector(feature.tokens);
    const neighbors = this.retrieveSimilarSamples(feature, 8, feature.trackKey);
    const scores = new Map();
    const reasonsMap = new Map();

    // 检查是否全新歌手
    const hasKnownSinger = (feature.singers || []).some((s) => this.artistCounts.has(s.toLowerCase()));

    for (const prof of this.profiles) {
      const id = String(prof.listId);
      const kb = keywordBoosts.get(id);
      if (kb?.excluded) {
        scores.set(id, 0);
        reasonsMap.set(id, [kb.reason]);
        continue;
      }

      const stats = this.playlistStats.get(id);
      const reasons = [];
      let score = 0;

      // (1) 歌手先验（对版本敏感歌曲略降权，避免翻唱/氛围版被同歌手其他快歌带偏）
      const singerWeight = feature.isVersionSensitive ? 0.24 : 0.38;
      let bestArtistRatio = 0;
      let bestArtistDetail = '';
      for (const s of feature.singers || []) {
        const entry = this.artistCounts.get(s.toLowerCase());
        if (!entry || entry.total === 0) continue;
        const hits = entry.byPlaylist.get(id) || 0;
        const ratio = (hits + 0.3) / (entry.total + 1.2);
        if (ratio > bestArtistRatio) {
          bestArtistRatio = ratio;
          if (hits > 0) bestArtistDetail = `${s} 历史 ${hits}/${entry.total} 首属此歌单`;
        }
      }
      score += singerWeight * bestArtistRatio;
      if (bestArtistDetail) reasons.push(bestArtistDetail);

      // (2) kNN 相似历史曲目投票
      let knnWeightSum = 0;
      let knnHitSum = 0;
      for (const nb of neighbors) {
        knnWeightSum += nb.sim;
        if (nb.sample.listIds.includes(id)) knnHitSum += nb.sim;
      }
      const knnScore = knnWeightSum > 0 ? knnHitSum / knnWeightSum : 0;
      score += 0.28 * knnScore;
      if (knnScore >= 0.45 && neighbors.length > 0) {
        reasons.push(`相似历史曲目匹配 ${(knnScore * 100).toFixed(0)}%`);
      }

      // (3) BPM 匹配（对场景维度尤其重要）
      if (stats?.bpmMean > 0 && feature.bpm > 30 && prof.dimensionGroup === 'scene') {
        const bpmSim = gaussianScore(feature.bpm, stats.bpmMean, stats.bpmStd);
        score += 0.16 * bpmSim;
        if (bpmSim >= 0.72) reasons.push(`BPM ${Math.round(feature.bpm)} 贴合节奏分布`);
      }

      // (4) 发行年份匹配（年代维度使用，重录/精选版自动降权）
      if (prof.dimensionGroup === 'era' && stats?.yearMean > 0 && feature.publishYear > 1950) {
        const yearWeight = feature.isRerecordSuspect ? 0.04 : 0.2;
        const yearSim = gaussianScore(feature.publishYear, stats.yearMean, stats.yearStd);
        score += yearWeight * yearSim;
        if (yearSim >= 0.65 && !feature.isRerecordSuspect) {
          reasons.push(`发行年份 ${feature.publishYear} 贴合年代`);
        }
      }

      // (5) 曲风与版本特征
      if (feature.genre0 && stats?.genreCounts?.has(feature.genre0)) {
        const gTotal = this.genreTotals.get(feature.genre0) || 1;
        const gRatio = stats.genreCounts.get(feature.genre0) / gTotal;
        score += 0.1 * gRatio;
      }

      if (feature.versionTags?.length) {
        for (const vt of feature.versionTags) {
          const vTotal = this.versionTotals.get(vt) || 0;
          if (vTotal >= 3) {
            const vRatio = (stats?.versionCounts?.get(vt) || 0) / vTotal;
            score += 0.08 * vRatio;
          }
          // 启发式版本微调
          if (vt === 'piano' || vt === 'ambient') {
            if (/工作|放松/.test(prof.name)) score += 0.14;
            if (/运动/.test(prof.name)) score -= 0.18;
          }
          if (vt === 'remix' || vt === 'opera') {
            if (/运动|游戏/.test(prof.name)) score += 0.14;
            if (/工作/.test(prof.name)) score -= 0.12;
          }
        }
      }

      // (6) 游戏专辑线索
      if (feature.isGameAlbumHint && !prof.isExclusive && /游戏/.test(prof.name)) {
        score += 0.3;
        reasons.push('专辑/标题命中游戏原声线索');
      }

      // (7) TF-IDF 质心相似度
      if (stats?.centroidNorm > 0 && norm > 0) {
        const cos = cosineSim(vec, norm, stats.centroid, stats.centroidNorm);
        score += 0.14 * Math.min(1, cos * 2.2);
      }

      // (8) 关键词加权
      if (kb?.boost > 0) {
        score += kb.boost;
        reasons.push(kb.reason);
      }

      const clamped = Math.max(0, Math.min(1, score));
      scores.set(id, clamped);
      reasonsMap.set(id, reasons);
    }

    // 检查是否高分命中独占歌单（通过历史歌手/特征而非仅关键词）
    const exclusiveProfiles = this.profiles.filter((p) => p.isExclusive);
    for (const ep of exclusiveProfiles) {
      const s = scores.get(String(ep.listId)) || 0;
      if (s >= 0.72) {
        return {
          listIds: [String(ep.listId)],
          playlistNames: [ep.name],
          confidence: s,
          source: 'local',
          reasons: reasonsMap.get(String(ep.listId)) || ['历史特征高度匹配独占歌单'],
          needsReview: s < 0.82,
          scoresByPlaylist: Object.fromEntries(scores),
          fewShotNeighbors: neighbors.slice(0, options.fewShotPerTrack ?? 4),
        };
      }
    }

    // 按普通维度分别挑选推荐歌单（保证每个缺失维度都有保底候选）
    const normalProfiles = this.profiles.filter((p) => !p.isExclusive && !keywordBoosts.get(String(p.listId))?.excluded);
    const dimGroups = new Map();
    for (const p of normalProfiles) {
      const dim = p.dimensionGroup || 'scene';
      if (targetDimensions && !targetDimensions.includes(dim)) continue;
      if (!dimGroups.has(dim)) dimGroups.set(dim, []);
      dimGroups.get(dim).push(p);
    }

    const pickedIds = [];
    const pickedReasons = [];
    const dimTopScores = [];

    for (const [, groupProfiles] of dimGroups) {
      const ranked = groupProfiles
        .map((p) => ({ prof: p, score: scores.get(String(p.listId)) || 0 }))
        .sort((a, b) => b.score - a.score);

      if (ranked.length === 0) continue;
      dimTopScores.push(ranked[0].score);

      const above = ranked.filter((r) => r.score >= threshold);
      const chosen = above.length > 0 ? above : [ranked[0]];
      for (const c of chosen) {
        const id = String(c.prof.listId);
        pickedIds.push(id);
        const rList = reasonsMap.get(id) || [];
        if (rList.length) pickedReasons.push(`${c.prof.name}: ${rList[0]}`);
      }
    }

    const checked = enforcePlaylistConstraints(pickedIds, this.profiles, targetDimensions);
    const avgTopScore = dimTopScores.length
      ? dimTopScores.reduce((a, b) => a + b, 0) / dimTopScores.length
      : 0;

    // 计算是否需要人工确认 / 路由给大模型
    const needsReview =
      !hasKnownSinger ||
      feature.isRerecordSuspect ||
      feature.isVersionSensitive ||
      avgTopScore < 0.56 ||
      !checked.valid;

    const finalReasons = pickedReasons.slice(0, 3);
    if (!hasKnownSinger) finalReasons.push('全新歌手，建议确认或调用大模型');
    if (feature.isRerecordSuspect) finalReasons.push('疑似重录/精选版，年代需按原曲走红期确认');
    if (feature.isVersionSensitive) finalReasons.push(`特殊版本(${feature.versionTags.join('/')})`);

    return {
      listIds: checked.listIds,
      playlistNames: checked.listIds.map((id) => this.profileById.get(id)?.name || id),
      confidence: Number(avgTopScore.toFixed(3)),
      source: 'local',
      reasons: finalReasons.length ? finalReasons : ['基于本地曲风与节奏分布推荐'],
      needsReview,
      scoresByPlaylist: Object.fromEntries(scores),
      fewShotNeighbors: neighbors.slice(0, options.fewShotPerTrack ?? 4),
    };
  }
}

/**
 * 从实读的『我喜欢』、全部【AI】歌单及用户历史反馈构造训练集
 */
export function buildTrainingDataset(likedTracks, aiPlaylists, featureMap, feedbackEntries = []) {
  const trackToPlaylists = new Map();
  const trackObjMap = new Map();

  for (const t of likedTracks || []) {
    trackObjMap.set(t.trackKey, t);
  }

  // 建立 matchKey -> trackKey 的反查表，兼容编号漂移
  const matchKeyToCanonical = new Map();
  for (const t of likedTracks || []) {
    for (const mk of getTrackMatchKeys(t)) {
      if (!matchKeyToCanonical.has(mk)) matchKeyToCanonical.set(mk, t.trackKey);
    }
  }

  for (const pl of aiPlaylists || []) {
    for (const t of pl.tracks || []) {
      const canonical =
        getTrackMatchKeys(t)
          .map((mk) => matchKeyToCanonical.get(mk))
          .find(Boolean) || t.trackKey;
      if (!trackToPlaylists.has(canonical)) trackToPlaylists.set(canonical, new Set());
      trackToPlaylists.get(canonical).add(String(pl.listId));
      if (!trackObjMap.has(canonical)) trackObjMap.set(canonical, t);
    }
  }

  // 最新一次手动选择优先，防止将旧建议反复作为人工样本。
  const corrected = new Set();
  for (const fb of feedbackEntries || []) {
    if (fb.source !== 'manual' || !fb.assignedPlaylists?.length || corrected.has(fb.trackKey)) continue;
    const ids = fb.assignedPlaylists.map(String).filter((id) => aiPlaylists.some((p) => String(p.listId) === id));
    if (!ids.length) continue;
    corrected.add(fb.trackKey);
    trackToPlaylists.set(fb.trackKey, new Set(ids));
  }

  const dataset = [];
  for (const [trackKey, listIdSet] of trackToPlaylists) {
    const feat = featureMap.get(trackKey);
    if (!feat) continue;
    dataset.push({
      feature: feat,
      manual: corrected.has(trackKey),
      listIds: [...listIdSet],
    });
  }
  return dataset;
}
