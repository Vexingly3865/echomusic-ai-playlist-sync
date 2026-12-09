import { DEFAULT_LLM_PROFILE } from './constants.js';
import { PluginDatabase } from './storage/db.js';
import { KugouClient } from './kugou/client.js';
import { computeSyncDiff } from './kugou/diff.js';
import { extractTrackFeature } from './classifier/features.js';
import { buildTrainingDataset, LocalPlaylistModel } from './classifier/localModel.js';
import { ClassificationOrchestrator } from './classifier/index.js';
import { LlmClient } from './classifier/llmClient.js';
import { executeSyncPlan, rollbackSyncRun } from './sync/runner.js';
import { detectDuplicateTracks } from './toolbox/dedup.js';
import {
  executeHeartBackfill,
  executeInboxPrune,
  planHeartBackfill,
  planInboxPrune,
} from './toolbox/inboxSync.js';

export class AiPlaylistSyncService {
  constructor(ctx) {
    this.ctx = ctx;
    this.db = new PluginDatabase(ctx);
    this.kugou = new KugouClient(ctx);
    this.llmClient = new LlmClient(ctx);
    this.localModel = new LocalPlaylistModel();
    this.orchestrator = new ClassificationOrchestrator(ctx, this.localModel, this.llmClient);
    this.lastSnapshot = null; // 缓存最近一次只读扫描快照，供盲测/工具箱/重判复用
  }

  async init() {
    await this.db.open();
    const settings = await this.db.getSettings();
    this.kugou.updateSettings(settings);
  }

  async dispose() {
    await this.db.close();
  }

  async getActiveLlmProfile(settings) {
    const profiles = await this.db.getLlmProfiles();
    const activeId = settings?.activeLlmProfileId;
    return profiles.find((p) => p.id === activeId) || profiles[0] || DEFAULT_LLM_PROFILE;
  }

  /**
   * 完整只读扫描：
   * 1. 拉取用户歌单与全部『我喜欢』/『【AI】』歌单曲目（校验 list_ver 一致性）
   * 2. 合并/初始化本地歌单画像（维度分组、独占开关、语义描述、置顶代表曲）
   * 3. 提取曲目特征（可选增量补齐专辑简介缓存）并用已分类歌曲训练本地模型
   * 4. 计算多维度 + 独占互斥 + 永久忽略 Diff
   * 5. 按所选模式（cloud / hybrid / local）运行分类推荐
   */
  async scanAndPreview(onStatus = null, signal = null) {
    const settings = await this.db.getSettings();
    this.kugou.updateSettings(settings);

    const report = (msg) => {
      if (onStatus) onStatus(msg);
    };

    report('正在验证酷狗登录态并拉取歌单目录...');
    const userId = await this.kugou.getCurrentUserId(signal);
    const catalog = await this.kugou.getAllUserPlaylists(signal);
    const { liked, aiPlaylists, otherOwned } = this.kugou.classifyOwnedPlaylists(
      catalog,
      userId,
      settings.prefix
    );

    report(`正在分页读取『我喜欢』(${liked.count} 首) 与 ${aiPlaylists.length} 张【AI】歌单...`);
    const likedData = await this.kugou.readPlaylistTracks(liked.listId, liked.name, signal);
    const aiLoaded = [];
    for (let i = 0; i < aiPlaylists.length; i++) {
      const p = aiPlaylists[i];
      report(`正在读取歌单 (${i + 1}/${aiPlaylists.length})：${p.name}...`);
      const snap = await this.kugou.readPlaylistTracks(p.listId, p.name, signal);
      aiLoaded.push({
        ...p,
        listVer: snap.listVer,
        tracks: snap.tracks,
      });
    }

    // 同步本地歌单画像
    const profiles = await this.db.syncPlaylistProfilesFromRemote(
      aiLoaded,
      settings.defaultPinCountForEra ?? 3
    );
    const ignoredTracks = await this.db.getIgnoredTracks();
    const lastLikedCount = await this.db.getLastLikedCount();

    // 精确 Diff
    report('正在计算多维度差异与独占互斥冲突...');
    const diff = computeSyncDiff({
      likedTracks: likedData.tracks,
      aiPlaylists: aiLoaded,
      profiles,
      ignoredTracks,
      lastLikedCount,
      settings,
    });

    // 加载缓存特征与专辑简介
    const cachedFeatures = await this.db.getAllTrackFeatures();
    const albumCache = await this.db.getAlbumCacheMap();

    // 增量补齐待分类歌曲的专辑简介（仅请求缺失的，速度极快）
    if (settings.fetchAlbumIntro !== false && diff.toClassify.length > 0) {
      const targetAlbumIds = diff.toClassify.map((x) => x.track.albumId).filter(Boolean);
      const missingCount = [...new Set(targetAlbumIds.filter((id) => id !== '0' && !albumCache.has(String(id))))].length;
      if (missingCount > 0) {
        report(`正在补齐 ${missingCount} 张新增曲目所属专辑简介...`);
        const fetched = await this.kugou.fetchAlbumIntros(targetAlbumIds, albumCache, null, signal);
        if (fetched.length > 0) {
          await this.db.upsertAlbumCacheBatch(fetched);
          for (const a of fetched) albumCache.set(String(a.albumId), a);
        }
      }
    }

    // 提取全量红心与 AI 歌单特征
    report('正在提取曲目特征并构建本地画像模型...');
    const featureMap = new Map();
    const featuresToSave = [];
    const allTracksMap = new Map();
    for (const t of likedData.tracks) allTracksMap.set(t.trackKey, t);
    for (const pl of aiLoaded) {
      for (const t of pl.tracks) {
        if (!allTracksMap.has(t.trackKey)) allTracksMap.set(t.trackKey, t);
      }
    }

    for (const t of allTracksMap.values()) {
      const feat = extractTrackFeature(t, albumCache, cachedFeatures.get(t.trackKey));
      featureMap.set(t.trackKey, feat);
      if (!cachedFeatures.has(t.trackKey)) featuresToSave.push(feat);
    }
    if (featuresToSave.length > 0) {
      await this.db.upsertTrackFeaturesBatch(featuresToSave);
    }

    // 训练本地模型（供本地分类与大模型 Few-shot 检索）
    const feedback = await this.db.getRecentFeedback(500);
    const trainingDataset = buildTrainingDataset(likedData.tracks, aiLoaded, featureMap, feedback);
    this.localModel.fit(trainingDataset, profiles);

    // 分类推荐
    const classifyEntries = diff.toClassify.map((item) => ({
      ...item,
      feature: featureMap.get(item.track.trackKey),
    }));

    const llmProfile = await this.getActiveLlmProfile(settings);
    let classifyResult = { predictions: [], warnings: [], llmUsedCount: 0, effectiveMode: settings.classifierMode };

    if (classifyEntries.length > 0) {
      const modeLabel =
        settings.classifierMode === 'cloud'
          ? '云端大模型主力模式'
          : settings.classifierMode === 'hybrid'
            ? '混合协同模式'
            : '纯本地模式';
      report(`正在为 ${classifyEntries.length} 首曲目生成分类推荐（${modeLabel}）...`);
      classifyResult = await this.orchestrator.classifyTracks({
        entries: classifyEntries,
        profiles,
        mode: settings.classifierMode,
        llmProfile,
        settings,
        onProgress: ({ batchNo, totalBatches }) => {
          report(`正在调用大模型分类：第 ${batchNo}/${totalBatches} 批...`);
        },
        signal,
      });
    }

    // 把低置信度 / 需人工确认曲目置顶排序
    classifyResult.predictions.sort((a, b) => {
      if (a.needsReview !== b.needsReview) return a.needsReview ? -1 : 1;
      return a.confidence - b.confidence;
    });

    this.lastSnapshot = {
      scannedAt: Date.now(),
      userId,
      liked: { ...liked, listVer: likedData.listVer, tracks: likedData.tracks },
      aiPlaylists: aiLoaded,
      otherOwned,
      profiles,
      ignoredTracks,
      featureMap,
      trainingDataset,
      diff,
      predictions: classifyResult.predictions,
      warnings: classifyResult.warnings,
      llmUsedCount: classifyResult.llmUsedCount,
      effectiveMode: classifyResult.effectiveMode,
    };

    return this.lastSnapshot;
  }

  /**
   * 预览中对单首或勾选曲目重新调用大模型判定
   */
  async reclassifyItemsWithLlm(items) {
    if (!this.lastSnapshot) throw new Error('请先执行扫描');
    const settings = await this.db.getSettings();
    const llmProfile = await this.getActiveLlmProfile(settings);
    return this.orchestrator.reclassifySelectedWithLlm({
      items,
      profiles: this.lastSnapshot.profiles,
      llmProfile,
    });
  }

  /**
   * 一键整理：自动扫描差异 → 分类 →（若无熔断）直接后台执行同步 → 返回简洁战报（支持一键撤销）
   */
  async oneClickOrganize(onStatus = null, signal = null) {
    const reportStatus = (msg) => {
      if (onStatus) onStatus(msg);
    };

    const snap = await this.scanAndPreview(reportStatus, signal);

    if (snap.diff.circuitBreaker.tripped) {
      return {
        status: 'blocked',
        reason: snap.diff.circuitBreaker.reason,
        snapshot: snap,
      };
    }

    const removalCount = snap.diff.allRemovals.filter((r) => r.selected).length;
    const activePredictions = snap.predictions.filter(
      (p) => !p.skipped && !p.ignorePermanent && p.selectedListIds?.length > 0
    );

    if (removalCount === 0 && activePredictions.length === 0) {
      return {
        status: 'noop',
        likedCount: snap.liked.tracks.length,
        playlistCount: snap.aiPlaylists.length,
        snapshot: snap,
      };
    }

    reportStatus(`发现 ${removalCount} 条待清理、${activePredictions.length} 首待归类，正在后台同步...`);
    const execRes = await this.runConfirmedSync();

    // 生成像对话战报一样清晰的整理结果明细
    const profileById = new Map(snap.profiles.map((p) => [String(p.listId), p]));
    const addedDetails = activePredictions.map((item) => {
      const existingIds = new Set(item.existingPlaylists.map((e) => String(e.listId)));
      const newlyAdded = item.selectedListIds
        .filter((id) => !existingIds.has(String(id)))
        .map((id) => profileById.get(String(id)))
        .filter(Boolean);
      const sceneNames = newlyAdded.filter((p) => !p.isExclusive && (p.dimensionGroup || 'scene') === 'scene').map((p) => p.name);
      const eraNames = newlyAdded.filter((p) => !p.isExclusive && p.dimensionGroup === 'era').map((p) => p.name);
      const otherNames = newlyAdded
        .filter((p) => p.isExclusive || !['scene', 'era'].includes(p.dimensionGroup || 'scene'))
        .map((p) => p.name);
      return {
        trackKey: item.trackKey,
        title: item.feature.title || item.track.name,
        artist: item.feature.artistText || '',
        sceneNames,
        eraNames,
        otherNames,
        source: item.source,
        reason: (item.reasons || [])[0] || '',
      };
    });

    const removedDetails = snap.diff.allRemovals
      .filter((r) => r.selected)
      .map((r) => ({
        name: r.track.name,
        listName: r.listName,
        reasonText: r.reasonText,
      }));

    return {
      status: 'done',
      runId: execRes.runId,
      likedCount: snap.liked.tracks.length,
      actualRemove: execRes.actualRemove,
      actualAdd: execRes.actualAdd,
      failedCount: (execRes.failedAdds || []).length,
      addedDetails,
      removedDetails,
      warnings: snap.warnings || [],
      finishedAt: Date.now(),
      snapshot: snap,
    };
  }

  /**
   * 确认并提交后台同步任务
   */
  async runConfirmedSync(onNavigateDetail = null) {
    if (!this.lastSnapshot) throw new Error('请先执行扫描并预览');
    const snap = this.lastSnapshot;
    const settings = await this.db.getSettings();
    const profileById = new Map(snap.profiles.map((p) => [String(p.listId), p]));

    // 组装按目标歌单分组的待新增曲目 + 忽略清单 + 用户反馈
    const addMap = new Map();
    const feedbackEntries = [];
    const ignoreEntries = [];

    for (const item of snap.predictions) {
      if (item.ignorePermanent) {
        ignoreEntries.push({ track: item.track, reason: '预览页标记仅留我喜欢' });
        continue;
      }
      if (item.skipped) continue;
      if (!item.selectedListIds?.length) continue;

      feedbackEntries.push({
        trackKey: item.track.trackKey,
        hash: item.track.hash,
        mixId: item.track.mixId,
        name: item.track.name,
        singers: item.track.singers,
        assignedPlaylists: item.selectedListIds,
        source: item.source || 'manual',
      });

      for (const listId of item.selectedListIds) {
        const id = String(listId);
        // 避免重复添加已经存在于该歌单的曲目（针对补维场景）
        if (item.existingPlaylists.some((ep) => String(ep.listId) === id)) continue;
        if (!addMap.has(id)) {
          addMap.set(id, {
            listId: id,
            listName: profileById.get(id)?.name || id,
            tracks: [],
          });
        }
        addMap.get(id).tracks.push(item.track);
      }
    }

    const plan = {
      likedCountBefore: snap.liked.tracks.length,
      removals: snap.diff.circuitBreaker.tripped ? [] : snap.diff.allRemovals,
      additions: [...addMap.values()],
      feedbackEntries,
      ignoreEntries,
    };

    return executeSyncPlan({
      ctx: this.ctx,
      db: this.db,
      kugouClient: this.kugou,
      plan,
      profiles: snap.profiles,
      settings,
      onNavigateDetail,
    });
  }

  /**
   * 新建私密【AI】歌单
   */
  async createNewAiPlaylist({ name, dimensionGroup = 'scene', isExclusive = false, description = '' }) {
    const settings = await this.db.getSettings();
    const prefix = settings.prefix || '【AI】';
    const finalName = name.startsWith(prefix) ? name.trim() : `${prefix}${name.trim()}`;
    await this.kugou.createPrivatePlaylist(finalName);
    // 重新拉取目录找到新建歌单并写入画像
    const userId = await this.kugou.getCurrentUserId();
    const catalog = await this.kugou.getAllUserPlaylists();
    const { aiPlaylists } = this.kugou.classifyOwnedPlaylists(catalog, userId, prefix);
    const created = aiPlaylists.find((p) => p.name === finalName);
    if (created) {
      await this.db.upsertPlaylistProfile({
        listId: created.listId,
        globalId: created.globalId,
        name: created.name,
        dimensionGroup: isExclusive ? 'exclusive' : dimensionGroup,
        isExclusive,
        enabled: true,
        description,
        keywords: [],
        excludeKeywords: [],
        pinnedTracks: [],
        lastCount: 0,
      });
    }
    return created || { name: finalName };
  }

  /**
   * 针对指定【AI】歌单，对全部历史红心做候选回填扫描
   */
  async scanBackfillForPlaylist(targetListId, useLlm = false, onStatus = null) {
    if (!this.lastSnapshot) await this.scanAndPreview(onStatus);
    const snap = this.lastSnapshot;
    const settings = await this.db.getSettings();
    const targetPl = snap.aiPlaylists.find((p) => String(p.listId) === String(targetListId));
    const targetProf = snap.profiles.find((p) => String(p.listId) === String(targetListId));
    if (!targetPl || !targetProf) throw new Error('未找到目标歌单，请重新扫描');

    const existingKeys = new Set(targetPl.tracks.map((t) => t.trackKey));
    const candidates = snap.liked.tracks.filter((t) => !existingKeys.has(t.trackKey));
    const entries = candidates.map((t) => ({
      track: t,
      feature: snap.featureMap.get(t.trackKey),
      existingPlaylists: [],
      missingDimensions: [targetProf.isExclusive ? 'exclusive' : targetProf.dimensionGroup || 'scene'],
      isCompletelyNew: false,
    }));

    const llmProfile = useLlm ? await this.getActiveLlmProfile(settings) : null;
    const res = await this.orchestrator.classifyTracks({
      entries,
      profiles: snap.profiles,
      mode: useLlm ? 'cloud' : 'local',
      llmProfile,
      settings,
      onProgress: ({ batchNo, totalBatches }) => {
        if (onStatus) onStatus(`回填扫描中：第 ${batchNo}/${totalBatches} 批...`);
      },
    });

    const matched = res.predictions
      .filter((p) => p.selectedListIds.includes(String(targetListId)))
      .map((p) => ({
        ...p,
        selected: true,
      }));
    return { targetPl, targetProf, matched, totalScanned: candidates.length, warnings: res.warnings };
  }

  async executeBackfill(targetListId, targetListName, selectedItems) {
    const settings = await this.db.getSettings();
    const tracks = selectedItems.filter((i) => i.selected).map((i) => i.track);
    if (!tracks.length) return { actualAdd: 0 };
    return executeSyncPlan({
      ctx: this.ctx,
      db: this.db,
      kugouClient: this.kugou,
      plan: {
        likedCountBefore: this.lastSnapshot?.liked?.tracks?.length || 0,
        removals: [],
        additions: [{ listId: String(targetListId), listName: targetListName, tracks }],
        feedbackEntries: [],
        ignoreEntries: [],
      },
      profiles: this.lastSnapshot?.profiles || [],
      settings,
    });
  }

  // ---------- Phase 3 实用工具箱 ----------

  async scanDuplicates(deepFetchAudioMeta = true, onStatus = null) {
    if (!this.lastSnapshot) await this.scanAndPreview(onStatus);
    const likedTracks = this.lastSnapshot.liked.tracks;
    let audioMetaMap = new Map();
    if (deepFetchAudioMeta) {
      if (onStatus) onStatus(`正在补充查询 ${likedTracks.length} 首红心歌曲的录音编号元数据...`);
      audioMetaMap = await this.kugou.fetchSongAudioMetaBatch(likedTracks.map((t) => t.mixId));
    }
    return detectDuplicateTracks(likedTracks, audioMetaMap);
  }

  async scanInboxAndHeartBackfill(onStatus = null) {
    const settings = await this.db.getSettings();
    const userId = await this.kugou.getCurrentUserId();
    const catalog = await this.kugou.getAllUserPlaylists();
    const { liked, aiPlaylists, otherOwned } = this.kugou.classifyOwnedPlaylists(catalog, userId, settings.prefix);

    if (onStatus) onStatus('正在读取『我喜欢』与全部自建歌单...');
    const likedData = await this.kugou.readPlaylistTracks(liked.listId, liked.name);
    const allNonLiked = [...otherOwned, ...aiPlaylists];
    const loadedOthers = [];
    for (let i = 0; i < allNonLiked.length; i++) {
      const p = allNonLiked[i];
      if (onStatus) onStatus(`读取自建歌单 (${i + 1}/${allNonLiked.length})：${p.name}...`);
      const snap = await this.kugou.readPlaylistTracks(p.listId, p.name);
      loadedOthers.push({ ...p, tracks: snap.tracks });
    }

    const inboxNorm = String(settings.inboxPlaylistName || '').normalize('NFKC').trim().toLowerCase();
    const inboxPl = inboxNorm
      ? loadedOthers.find((p) => p.name.normalize('NFKC').trim().toLowerCase() === inboxNorm) || null
      : null;

    const inboxPlan = planInboxPrune(inboxPl, likedData.tracks);
    const heartBackfillPlan = planHeartBackfill(loadedOthers, likedData.tracks, settings.inboxPlaylistName);
    return {
      likedListId: liked.listId,
      likedCount: likedData.tracks.length,
      inboxPlan,
      heartBackfillPlan,
    };
  }

  async runInboxPrune(inboxPlan) {
    const settings = await this.db.getSettings();
    return executeInboxPrune({
      ctx: this.ctx,
      kugouClient: this.kugou,
      listId: inboxPlan.listId,
      listName: inboxPlan.inboxName,
      items: inboxPlan.toRemove,
      settings,
    });
  }

  async runHeartBackfill(likedListId, items) {
    const settings = await this.db.getSettings();
    return executeHeartBackfill({
      ctx: this.ctx,
      kugouClient: this.kugou,
      likedListId,
      items,
      settings,
    });
  }

  async rollbackRun(runId) {
    const settings = await this.db.getSettings();
    return rollbackSyncRun({
      ctx: this.ctx,
      db: this.db,
      kugouClient: this.kugou,
      runId,
      settings,
    });
  }
}
