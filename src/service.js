import { DEFAULT_LLM_PROFILE } from './constants.js';
import { outputBatchLimit, runBatches, usageMeter } from './classifier/batches.js';
import { PreviewDrafts } from './storage/drafts.js';
import { ScanCache } from './storage/scanCache.js';
import { PluginDatabase } from './storage/db.js';
import { KugouClient } from './kugou/client.js';
import { computeSyncDiff } from './kugou/diff.js';
import { extractTrackFeature } from './classifier/features.js';
import { buildTrainingDataset, LocalPlaylistModel } from './classifier/localModel.js';
import { ClassificationOrchestrator } from './classifier/index.js';
import { LlmClient } from './classifier/llmClient.js';
import { prepareMoves, previewRemovals } from './sync/preview.js';
import { executeSyncPlan, rollbackSyncRun } from './sync/runner.js';
import { auditSuggestions, buildAuditPlan, inspectLibrary } from './sync/health.js';
import { buildRetryPlan } from './sync/retry.js';
import { AutomaticOrganizer } from './sync/automation.js';
import { ConfigSync } from './sync/config.js';

export class AiPlaylistSyncService {
  constructor(ctx) {
    this.ctx = ctx;
    this.db = new PluginDatabase(ctx);
    this.drafts = new PreviewDrafts(this.db);
    this.automation = new AutomaticOrganizer(this);
    this.configSync = new ConfigSync(ctx, this.db);
    this.kugou = new KugouClient(ctx);
    this.llmClient = new LlmClient(ctx, (usage) => this.db.recordUsage(usage));
    this.localModel = new LocalPlaylistModel();
    this.orchestrator = new ClassificationOrchestrator(ctx, this.localModel, this.llmClient);
    this.lastSnapshot = null; // 缓存最近一次只读扫描快照，供盲测/工具箱/重判复用
  }

  async init() {
    await this.db.open();
    await this.db.pruneExpiredCaches().catch(() => {});
    const settings = await this.db.getSettings();
    this.kugou.updateSettings(settings);
    this.automation.configure(settings.automation, true);
    const sync = await this.configSync.status().catch(() => ({}));
    if (sync.auto) this.ctx.toast.info('云同步待解锁，请在设置中输入同步口令以检查更新');
  }

  async dispose() {
    this.automation.stop();
    await this.automation.running;
    this.configSync.lock();
    await this.drafts.writes;
    await this.db.close();
  }

  async hasCurrentDraft() {
    if (!await this.drafts.available()) return false;
    return !!await this.drafts.read(await this.kugou.getCurrentUserId());
  }

  async discardCurrentDraft() {
    const userId = await this.kugou.getCurrentUserId();
    await this.drafts.write(userId, null);
  }

  async getActiveLlmProfile(settings) {
    const profiles = await this.db.getLlmProfiles();
    const activeId = settings?.activeLlmProfileId;
    return profiles.find((p) => p.id === activeId) || profiles[0] || DEFAULT_LLM_PROFILE;
  }

  // 设置页只需要歌单目录，不加载曲目或调用分类引擎。
  async getPlaylistCatalog(prefix, signal = null) {
    const userId = await this.kugou.getCurrentUserId(signal);
    const catalog = await this.kugou.getAllUserPlaylists(signal);
    const owned = this.kugou.classifyOwnedPlaylists(catalog, userId, prefix);
    // 只刷新目录、还没有执行过扫描时，重新打开设置也能看到这些歌单。
    await this.db.setKv('playlist_catalog', owned.aiPlaylists.map(({ listId, name, count }) => ({ listId, name, count })));
    return { userId, ...owned };
  }

  async getPlaylistGroupOptions(refresh = false) {
    const profiles = this.lastSnapshot?.profiles ?? await this.db.getPlaylistProfiles();
    const lastGroups = new Map(profiles.map((p) => [p.listId, p.dimensionGroup]));
    let catalog;
    if (refresh) {
      const { prefix } = await this.db.getSettings();
      catalog = (await this.getPlaylistCatalog(prefix)).aiPlaylists;
    } else {
      catalog = await this.db.getKv('playlist_catalog', profiles);
    }
    return catalog.map((p) => ({
      listId: p.listId, name: p.name, count: p.count ?? p.lastCount, lastGroup: lastGroups.get(p.listId),
    }));
  }

  async readLibrary(settings, { full = false, signal = null, report = () => {}, expectedUser = null } = {}) {
    report('正在验证酷狗登录态并拉取歌单目录...');
    const { userId, liked, aiPlaylists, otherOwned } = await this.getPlaylistCatalog(settings.prefix, signal);

    if (expectedUser && String(expectedUser) !== String(userId)) throw new Error('请切回整理时的酷狗账号');
    report(`正在分页读取『我喜欢』(${liked.count} 首) 与 ${aiPlaylists.length} 张【AI】歌单...`);
    const cache = new ScanCache(this.db, userId, full);
    const likedData = await cache.playlist(this.kugou, liked, signal);
    const aiLoaded = [];
    for (let i = 0; i < aiPlaylists.length; i++) {
      const p = aiPlaylists[i];
      report(`正在读取歌单 (${i + 1}/${aiPlaylists.length})：${p.name}...`);
      const snap = await cache.playlist(this.kugou, p, signal);
      aiLoaded.push({
        ...p,
        listVer: snap.listVer,
        tracks: snap.tracks,
      });
    }

    // 同步本地歌单画像
    const profiles = await this.db.syncPlaylistProfilesFromRemote(
      aiLoaded,
      settings.defaultPinCountForEra ?? 3,
      settings.playlistGroups,
      settings.playlistRules
    );
    const ignoredTracks = await this.db.getIgnoredTracks(true);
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

    return { userId, liked, otherOwned, likedData, aiLoaded, profiles, ignoredTracks, diff, cache };
  }

  // 分类前批量补齐说明，单曲重判与常规分类共用。生成失败不影响歌曲分类。
  async completeDescriptions(settings, profiles, llmProfile, report, signal, quiet = false) {
    const toast = quiet ? null : this.ctx.toast;
    if (!llmProfile?.baseUrl || !llmProfile.model) return;
    const missing = profiles.filter((p) => p.enabled !== false && !p.description?.trim());
    if (!missing.length) return;
    report?.(`正在为 ${missing.length} 张歌单编写分组说明…`);
    const generated = new Map();
    for (let i = 0; i < missing.length; i += 12) {
      if (signal?.aborted) throw new DOMException('任务已中止', 'AbortError');
      const batch = missing.slice(i, i + 12);
      try {
        const descriptions = await this.llmClient.describePlaylists(llmProfile, batch, signal);
        for (const profile of batch) {
          const text = descriptions.get(profile.listId);
          if (text) generated.set(profile.listId, text);
        }
      } catch (err) {
        if (err?.name === 'AbortError') throw err;
        break;
      }
    }
    if (signal?.aborted) throw new DOMException('任务已中止', 'AbortError');
    let count = 0;
    try {
      const result = await this.db.fillMissingDescriptions(generated, settings);
      settings.playlistRules = result.rules;
      count = result.count;
      for (const p of profiles) p.description = result.rules[p.listId]?.description || '';
    } catch {
      toast?.warning?.('分组说明未能保存，将按原有设置继续分类');
      return;
    }
    const remaining = missing.filter((p) => !p.description).length;
    if (remaining) toast?.warning?.(`还有 ${remaining} 张歌单缺少说明，下次 AI 分类时会重新尝试`);
    else if (count) toast?.success?.(`已补齐 ${count} 张歌单的分组说明，可在设置中微调`);
    if (count) {
      try {
        await this.configSync.afterSave('playlistRules');
      } catch {
        toast?.warning?.('分组说明已保存在本机，请到云同步中核对上传状态');
      }
    }
  }

  /**
   * 只读扫描，完整模式跳过歌单与大模型推荐缓存：
   * 1. 拉取用户歌单与全部『我喜欢』/『【AI】』歌单曲目（校验 list_ver 一致性）
   * 2. 合并/初始化本地歌单画像（维度分组、独占开关、语义描述、置顶代表曲）
   * 3. 提取曲目特征（可选增量补齐专辑简介缓存）并用已分类歌曲训练本地模型
   * 4. 计算多维度 + 独占互斥 + 永久忽略 Diff
   * 5. 按所选模式（cloud / local）运行分类推荐
   */
  async scanAndPreview(onStatus = null, signal = null, { full = false, restore = false } = {}) {
    return this.withSyncLock(async () => {
      this.automation.clear();
      return this.buildPreview(onStatus, signal, full, restore);
    });
  }

  async buildPreview(onStatus, signal, full, restore, backgroundOwner = null) {
    const meter = usageMeter();
    if (!backgroundOwner) this.lastScanUsage = meter;
    const settings = await this.db.getSettings(true);
    this.kugou.updateSettings(settings);

    const report = (msg) => {
      if (onStatus) onStatus(msg);
    };

    const { userId, liked, otherOwned, likedData, aiLoaded, profiles, ignoredTracks, diff, cache } =
      await this.readLibrary(settings, { full: full || restore, signal, report, expectedUser: backgroundOwner });
    const draft = restore ? await this.drafts.read(userId) : null;
    if (restore && !draft) throw new Error('当前账号没有可恢复的草稿');
    cache.full = full;

    const aiMode = settings.classifierMode !== 'local';
    const llmProfile = aiMode ? { ...await this.getActiveLlmProfile(settings), meter } : null;
    if (full) await cache.saveAnswers();
    if (backgroundOwner) {
      if (String(await this.kugou.getCurrentUserId(signal)) !== backgroundOwner) throw new Error('账号已切换');
      if (aiMode && diff.toClassify.length && (!llmProfile.model || !llmProfile.baseUrl ||
          (llmProfile.baseUrl === DEFAULT_LLM_PROFILE.baseUrl && !llmProfile.apiKey))) {
        throw new Error('请先配置模型或使用纯本地模式');
      }
    }
    if (aiMode && (diff.toClassify.length || (!backgroundOwner &&
        (full || llmProfile.apiKey || llmProfile.baseUrl !== DEFAULT_LLM_PROFILE.baseUrl)))) {
      await this.completeDescriptions(settings, profiles, llmProfile, report, signal, !!backgroundOwner);
    }

    let classifyResult = { predictions: [], warnings: [], llmUsedCount: 0, effectiveMode: settings.classifierMode };
    const featureMap = new Map();
    let trainingDataset = [];
    if (diff.toClassify.length) {
      // 加载缓存特征与专辑简介
      const cachedFeatures = await this.db.getAllTrackFeatures();
      const albumCache = await this.db.getAlbumCacheMap();

      // 增量补齐待分类歌曲的专辑简介（仅请求缺失的，速度极快）
      if (settings.fetchAlbumIntro !== false) {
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
      const feedback = await this.db.getRecentFeedback();
      trainingDataset = buildTrainingDataset(likedData.tracks, aiLoaded, featureMap, feedback);
      this.localModel.fit(trainingDataset, profiles);

      // 分类推荐
      const classifyEntries = diff.toClassify.map((item) => ({
        ...item,
        feature: featureMap.get(item.track.trackKey),
      }));

      if (aiMode) await cache.loadAnswers();
      const modeLabel = settings.classifierMode === 'local' ? '纯本地离线模式' : '大模型 AI 模式';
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
        cache,
      });
    }

    if (signal?.aborted) throw new DOMException('已停止扫描', 'AbortError');

    // 检测 EchoMusic 宿主「刚点红心立刻取消导致本地变灰但云端残留」的残留曲目
    const playlistStore = this.ctx.stores?.playlist;
    const canCheckLocalFav =
      Boolean(playlistStore?.favoritesLoaded) && typeof playlistStore?.isFavoriteSong === 'function';

    for (const item of classifyResult.predictions) {
      let localUnhearted = false;
      if (canCheckLocalFav) {
        try {
          const isFavLocally = playlistStore.isFavoriteSong({
            mixSongId: item.track.mixId,
            hash: item.track.hash,
            id: item.track.mixId || item.track.hash,
          });
          if (!isFavLocally) localUnhearted = true;
        } catch {
          // ignore
        }
      }
      item.localUnhearted = localUnhearted;
      if (localUnhearted) {
        item.skipped = true;
        item.needsReview = true;
        item.reasons = ['检测到本地已取消红心，但 EchoMusic 未能从云端删净（已默认跳过，可点右侧同步删除云端红心）'];
      }
    }

    // 把云端残留 / 低置信度曲目置顶排序
    classifyResult.predictions.sort((a, b) => {
      if (a.localUnhearted !== b.localUnhearted) return a.localUnhearted ? -1 : 1;
      if (a.needsReview !== b.needsReview) return a.needsReview ? -1 : 1;
      return a.confidence - b.confidence;
    });

    if (profiles.some((p) => p.isExclusive)) prepareMoves(classifyResult.predictions, aiLoaded);
    const snap = {
      scannedAt: Date.now(),
      full,
      usage: meter,
      cachedPlaylistCount: cache.hits,
      cachedPredictionCount: classifyResult.cachedCount || 0,
      userId,
      playlistGroups: { ...settings.playlistGroups },
      ruleVersion: JSON.stringify(settings.playlistRules || {}),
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

    if (draft) snap.restored = this.drafts.restore(snap, draft);
    if (!backgroundOwner) this.lastSnapshot = snap;
    return snap;
  }

  /**
   * 预览中对单首或勾选曲目重新调用大模型判定
   */
  async reclassifyItemsWithLlm(items, { onProgress, signal } = {}) {
    return this.withSyncLock(async () => {
      const snap = this.lastSnapshot;
      if (!snap) throw new Error('请先执行扫描');
      const settings = await this.db.getSettings();
      this.checkPreviewGroups(settings);
      const selected = items.filter((p) => !p.localUnhearted && !p.ignorePermanent && !p.skipped);
      if (!selected.length) throw new Error('没有可重判的曲目');
      const llmProfile = { ...await this.getActiveLlmProfile(settings), meter: snap.usage };
      await this.completeDescriptions(settings, snap.profiles, llmProfile, null, signal);
      snap.ruleVersion = JSON.stringify(settings.playlistRules || {});

      const limit = outputBatchLimit(settings.llmBatchSize, llmProfile);
      const updated = new Set();
      let stopped = false;
      let failure = '';
      try {
        await runBatches(selected, {
          size: limit, concurrency: settings.llmConcurrency, signal,
          onProgress: ({ done, total }) => onProgress?.(done, total),
        }, async (batch) => {
          if (snap !== this.lastSnapshot) throw new Error('预览已更新，请重新选择');
          const result = await this.orchestrator.reclassifySelectedWithLlm({
            items: batch, profiles: snap.profiles, llmProfile, signal,
          });
          for (const key of result.updatedKeys) updated.add(key);
        });
      } catch (err) {
        if (err?.name === 'AbortError') stopped = true;
        else if (!updated.size) throw err;
        else failure = '后续批次请求失败';
      }
      if (updated.size) {
        const cache = new ScanCache(this.db, snap.userId);
        await cache.loadAnswers();
        for (const [key, value] of cache.answers) if (updated.has(value.trackKey)) cache.answers.delete(key);
        await cache.saveAnswers();
      }
      return { updated: updated.size, updatedKeys: [...updated], stopped, failure };
    });
  }

  /**
   * 使用真实云端 fileId 彻底从『我喜欢』删除云端残留红心曲目
   */
  async removeGhostLikedTrack(track) {
    return this.withSyncLock(() => this.deleteGhostAfterCheck(track));
  }

  async deleteGhostAfterCheck(track) {
    const snap = this.lastSnapshot;
    if (!snap?.liked?.listId || !snap.userId) throw new Error('请先执行扫描');
    if (!track?.fileId || !snap.predictions.some((p) => p.localUnhearted &&
        p.trackKey === track.trackKey && p.track.fileId === track.fileId)) {
      throw new Error('无法核对云端残留记录，请重新扫描');
    }
    const userId = await this.kugou.getCurrentUserId();
    if (String(snap.userId) !== userId) throw new Error('酷狗账号已切换，请重新扫描');
    const catalog = await this.kugou.getAllUserPlaylists();
    const { liked } = this.kugou.classifyOwnedPlaylists(catalog, userId);
    const likedListId = liked.listId;
    if (likedListId !== snap.liked.listId || (snap.liked.globalId && snap.liked.globalId !== liked.globalId)) {
      throw new Error('「我喜欢」歌单已变化，请重新扫描');
    }
    const live = await this.kugou.readPlaylistTracks(likedListId, liked.name);
    if (!live.tracks.some((t) => t.fileId === track.fileId && t.trackKey === track.trackKey)) {
      throw new Error('云端红心记录已变化，请重新扫描');
    }
    await this.db.invalidatePlaylists([likedListId]);
    if (this.lastSnapshot !== snap || await this.kugou.getCurrentUserId() !== userId) {
      throw new Error('账号或预览已变化，请重新扫描');
    }
    const store = this.ctx.stores?.playlist;
    const identity = { mixSongId: track.mixId, hash: track.hash, id: track.mixId || track.hash };
    const checkLocal = () => {
      if (!store?.favoritesLoaded || typeof store.isFavoriteSong !== 'function') {
        throw new Error('暂时无法核对本地红心，请在歌单加载完成后重试');
      }
      if (store.isFavoriteSong(identity) !== false) throw new Error('本地已重新点亮红心，已停止清理，请重新扫描');
    };
    checkLocal();
    const { remaining, tracks } = await this.kugou.deleteTracksVerified(likedListId, liked.name, [track.fileId]);
    if (remaining || tracks.some((t) => t.trackKey === track.trackKey)) {
      throw new Error('云端仍有这首歌的红心记录，请重新扫描');
    }
    if (this.lastSnapshot !== snap) throw new Error('预览已变化，请重新扫描核对结果');
    checkLocal();

    // 同步清理当前预览快照和宿主内存状态
    this.lastSnapshot.predictions = this.lastSnapshot.predictions.filter(
      (p) => p.trackKey !== track.trackKey
    );
    this.lastSnapshot.liked.tracks = this.lastSnapshot.liked.tracks.filter(
      (t) => String(t.fileId) !== String(track.fileId)
    );
    try {
      store.forgetPlaylistSongs?.(likedListId, [identity]);
    } catch {
      // ignore
    }
    return { ok: true };
  }

  /**
   * 确认并提交后台同步任务
   */
  async withSyncLock(operation) {
    if (this.syncBusy) throw new Error('已有歌单操作正在进行，请稍后再试');
    this.syncBusy = true;
    try {
      return await operation();
    } finally {
      this.syncBusy = false;
    }
  }

  async runConfirmedSync(onNavigateDetail = null) {
    return this.withSyncLock(async () => {
      const result = await this.executePreview(onNavigateDetail);
      await this.drafts.write(this.lastSnapshot.userId, null).catch(() => {});
      return result;
    });
  }

  async executePreview(onNavigateDetail) {
    if (!this.lastSnapshot) throw new Error('请先执行扫描并预览');
    const snap = this.lastSnapshot;
    const settings = await this.db.getSettings();
    this.checkPreviewGroups(settings);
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

      if (item.manuallyEdited) feedbackEntries.push({
        trackKey: item.track.trackKey,
        hash: item.track.hash,
        mixId: item.track.mixId,
        name: item.track.name,
        singers: item.track.singers,
        assignedPlaylists: item.selectedListIds,
        source: 'manual',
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
      userId: snap.userId,
      likedCountBefore: snap.liked.tracks.length,
      prefix: settings.prefix,
      removals: snap.diff.circuitBreaker.tripped ? [] : previewRemovals(snap, true),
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

  checkPreviewGroups(settings, snap = this.lastSnapshot) {
    if (snap.ruleVersion && snap.ruleVersion !== JSON.stringify(settings.playlistRules || {})) {
      throw new Error('分组说明已更改，请重新扫描并核对预览');
    }
    if (snap.profiles.some((p) => snap.playlistGroups?.[p.listId] !== settings.playlistGroups?.[p.listId])) {
      throw new Error('歌单分组已更改，请重新点击「一键整理歌单」并确认最新预览');
    }
  }

  // ---------- 歌单体检 ----------
  async checkHealth(report = () => {}, signal = null) {
    return this.withSyncLock(async () => {
      this.health = null;
      this.lastSnapshot = null;
      const settings = await this.db.getSettings(true);
      this.kugou.updateSettings(settings);
      const library = await this.readLibrary(settings, { full: true, report, signal });
      const { candidates, ...issues } = inspectLibrary(library, this.ctx.stores?.playlist);
      const { profiles, userId, diff } = library;
      this.health = {
        profiles, userId, candidates, changes: [], groups: JSON.stringify(settings.playlistGroups),
        rules: JSON.stringify(settings.playlistRules),
      };
      const scopes = profiles.map((p) => ({
        listId: p.listId, name: p.name, count: candidates.filter((c) => c.existing.some((l) => l.listId === p.listId)).length,
      }));
      return { issues, scopes, total: candidates.length, liked: diff.likedCount, warning: diff.circuitBreaker.reason };
    });
  }

  async auditSettings() {
    const health = this.health;
    if (!health) throw new Error('请先重新体检');
    const settings = await this.db.getSettings(true);
    if (health.groups !== JSON.stringify(settings.playlistGroups) || health.rules !== JSON.stringify(settings.playlistRules)) {
      throw new Error('歌单分组或说明已变化，请重新体检');
    }
    return settings;
  }

  async auditSongs(listId = '', { onProgress, signal } = {}) {
    return this.withSyncLock(async () => {
      const settings = await this.auditSettings();
      const health = this.health;
      health.changes = [];
      const chosen = health.candidates.filter((c) => !listId || c.existing.some((p) => p.listId === listId));
      if (!chosen.length) throw new Error('没有符合条件的旧歌');
      const meter = usageMeter();
      const llmProfile = { ...await this.getActiveLlmProfile(settings), meter };
      if (!llmProfile?.model || !llmProfile.baseUrl || (!llmProfile.apiKey && llmProfile.baseUrl === DEFAULT_LLM_PROFILE.baseUrl)) {
        throw new Error('请先在设置中配置可用的大模型');
      }
      if (String(await this.kugou.getCurrentUserId(signal)) !== String(health.userId)) throw new Error('账号已切换，请重新体检');
      await this.completeDescriptions(settings, health.profiles, llmProfile, null, signal);
      health.rules = JSON.stringify(settings.playlistRules);
      const albums = await this.db.getAlbumCacheMap();
      const cache = new ScanCache(this.db, health.userId, false, 'audit');
      await cache.loadAnswers();
      const keys = new Map();
      const pending = [];
      const accepted = [];
      for (const item of chosen) {
        if (signal?.aborted) throw new DOMException('已停止复查', 'AbortError');
        const input = {
          ...item, audit: true, feature: extractTrackFeature(item.track, albums), existingPlaylists: item.existing,
        };
        const key = await cache.signature(llmProfile, input, health.profiles).catch(() => null);
        if (key) keys.set(item.trackKey, key);
        const saved = cache.answers.get(key);
        if (saved && saved.trackKey === item.trackKey) {
          const row = { id: item.trackKey, playlists: saved.playlists, reason: '复用上次已完成的复查结果' };
          if (auditSuggestions([item], [row], health.profiles).answered) {
            accepted.push(row);
            continue;
          }
        }
        pending.push(input);
      }
      const cachedCount = accepted.length;
      let stopped = false;
      try {
        await runBatches(pending, {
          size: outputBatchLimit(settings.llmBatchSize, llmProfile, true), concurrency: settings.llmConcurrency, signal,
          onProgress: ({ done }) => onProgress?.(cachedCount + done, chosen.length),
        }, async (batch) => {
          const { results } = await this.llmClient.classifyBatch(llmProfile, batch, health.profiles, signal);
          const { valid } = auditSuggestions(batch, results, health.profiles);
          accepted.push(...valid);
          for (const row of valid) {
            const key = keys.get(row.id);
            if (key) cache.answers.set(key, { key, at: Date.now(), trackKey: row.id, playlists: row.playlists });
          }
          if (valid.length) await cache.saveAnswers();
        });
      } catch (err) {
        if (err?.name !== 'AbortError' && !accepted.length) throw err;
        stopped = true;
      }
      // 按原歌曲顺序汇总，重新校验所有目标。完整复查后再次点击会重新请求模型。
      const { answered, changes } = auditSuggestions(chosen, accepted, health.profiles);
      health.changes = changes;
      if (answered === chosen.length) {
        for (const key of keys.values()) cache.answers.delete(key);
        await cache.saveAnswers();
      }
      return {
        answered, total: chosen.length, stopped, cachedCount, usage: meter,
        changes: health.changes.map((p) => ({
          key: p.trackKey, title: p.track.name, from: p.existing.map((x) => x.name),
          add: p.add.map((x) => x.name), remove: p.remove.map((x) => x.name), reason: p.reason,
        })),
      };
    });
  }

  async applyAudit(keys) {
    return this.withSyncLock(async () => {
      const settings = await this.auditSettings();
      const health = this.health;
      const selected = new Set(keys);
      const changes = health.changes.filter((c) => selected.has(c.trackKey));
      if (!changes.length || changes.length !== selected.size) throw new Error('请重新核对复查建议');
      const live = await this.readLibrary(settings, { full: true, expectedUser: health.userId });
      const identity = (profiles) => JSON.stringify(profiles.map((p) => [p.listId, p.globalId, p.name, p.dimensionGroup]).sort());
      if (identity(live.profiles) !== identity(health.profiles)) throw new Error('歌单信息已变化，请重新体检');
      const { candidates } = inspectLibrary(live, this.ctx.stores?.playlist);
      const plan = buildAuditPlan(live, candidates, changes);
      plan.prefix = settings.prefix;
      await this.auditSettings();
      this.health = null;
      this.lastSnapshot = null;
      return executeSyncPlan({
        ctx: this.ctx, db: this.db, kugouClient: this.kugou, plan, profiles: live.profiles, settings,
      });
    });
  }

  // ---------- 整理记录 ----------
  async rollbackRun(runId, trackKey = null) {
    return this.withSyncLock(async () => {
      const settings = await this.db.getSettings();
      this.kugou.updateSettings(settings);
      this.lastSnapshot = null;
      return rollbackSyncRun({
        ctx: this.ctx, db: this.db, kugouClient: this.kugou, runId, settings, trackKey,
      });
    });
  }

  async retryFailed(runId, itemId = null) {
    return this.withSyncLock(async () => {
      const { summary, status } = await this.db.getSyncRunContext(runId);
      if (!status || status === 'running') throw new Error('请在整理结束后重试');
      const rows = (await this.db.getSyncRunItems(runId)).filter((row) =>
        row.status === 'failed' && (itemId === null || row.id === itemId));
      if (!rows.length) throw new Error('没有需要重试的失败记录');
      const settings = await this.db.getSettings(true);
      this.kugou.updateSettings(settings);
      const library = await this.readLibrary(settings, { full: true, expectedUser: summary.userId });
      const plan = buildRetryPlan({
        runId, rows, library, playlistStore: this.ctx.stores?.playlist,
      });
      if (!plan.retryItems.length) {
        throw new Error(library.diff.circuitBreaker.tripped && rows.some((row) => row.action === 'remove')
          ? library.diff.circuitBreaker.reason
          : '红心、歌单或分组已变化，没有仍需执行的操作。请重新扫描核对。');
      }
      this.lastSnapshot = null;
      const result = await executeSyncPlan({
        ctx: this.ctx, db: this.db, kugouClient: this.kugou, plan, profiles: library.profiles, settings,
      });
      const skipped = rows.length - result.items.length;
      return { ...result, skipped, ok: result.ok && !skipped };
    });
  }
}
