import { getTrackMatchKeys } from './client.js';

export function buildMatchKeySet(tracks) {
  const set = new Set();
  for (const t of tracks || []) {
    for (const k of getTrackMatchKeys(t)) {
      set.add(k);
    }
  }
  return set;
}

export function hasTrackMatch(track, keySet) {
  const keys = getTrackMatchKeys(track);
  return keys.some((k) => keySet.has(k));
}

export function checkCircuitBreaker(likedCount, lastLikedCount, dropRatioThreshold = 0.2) {
  if (likedCount === 0) {
    return {
      tripped: true,
      reason: '拉取到的『我喜欢』歌单为空（0 首），已触发熔断并禁止批量清理。',
    };
  }
  if (typeof lastLikedCount === 'number' && lastLikedCount > 20) {
    const drop = (lastLikedCount - likedCount) / lastLikedCount;
    if (drop > dropRatioThreshold) {
      return {
        tripped: true,
        reason: `『我喜欢』总数从上次 ${lastLikedCount} 首骤降至 ${likedCount} 首（降幅 ${(drop * 100).toFixed(1)}% > 阈值 ${(dropRatioThreshold * 100).toFixed(0)}%），已触发防误清空熔断。`,
      };
    }
  }
  return { tripped: false, reason: '' };
}

/**
 * 计算完整多维度 + 独占互斥 + 永久忽略 Diff
 * @param {object} params
 * @param {Array} params.likedTracks - 『我喜欢』全量曲目
 * @param {Array} params.aiPlaylists - 实读的【AI】歌单列表（每个含 listId, name, tracks）
 * @param {Array} params.profiles - 本地歌单画像（dimensionGroup, isExclusive, enabled）
 * @param {Array} params.ignoredTracks - 永久忽略清单
 * @param {number|null} params.lastLikedCount - 上次记录的红心总数
 * @param {object} params.settings - 插件设置
 */
export function computeSyncDiff({
  likedTracks,
  aiPlaylists,
  profiles,
  ignoredTracks = [],
  lastLikedCount = null,
  settings = {},
}) {
  const profileById = new Map((profiles || []).map((p) => [String(p.listId), p]));
  const activePlaylists = aiPlaylists.filter((p) => {
    const prof = profileById.get(String(p.listId));
    return prof ? prof.enabled !== false : true;
  });

  const likedKeySet = buildMatchKeySet(likedTracks);
  const ignoredKeySet = buildMatchKeySet(ignoredTracks);

  // 分离独占歌单与普通维度分组
  const exclusivePlaylists = [];
  const normalDimensionMap = new Map(); // dimensionGroup -> playlist[]
  const playlistKeySets = new Map(); // listId -> Set

  for (const pl of activePlaylists) {
    const prof = profileById.get(String(pl.listId));
    const keySet = buildMatchKeySet(pl.tracks);
    playlistKeySets.set(String(pl.listId), keySet);

    if (prof?.isExclusive) {
      exclusivePlaylists.push(pl);
    } else {
      const dim = prof?.dimensionGroup || 'scene';
      if (!normalDimensionMap.has(dim)) normalDimensionMap.set(dim, []);
      normalDimensionMap.get(dim).push(pl);
    }
  }

  const exclusiveUnionKeys = new Set();
  for (const ep of exclusivePlaylists) {
    for (const k of playlistKeySets.get(String(ep.listId))) {
      exclusiveUnionKeys.add(k);
    }
  }

  // 1. 待清理非红心曲目（D_i = P_i \ L） & 独占互斥冲突（X_i = P_i ∩ E ∩ L）
  const nonHeartRemovals = [];
  const exclusiveConflicts = [];

  for (const pl of activePlaylists) {
    const prof = profileById.get(String(pl.listId));
    const isExclusivePl = Boolean(prof?.isExclusive);

    for (const track of pl.tracks) {
      if (!hasTrackMatch(track, likedKeySet)) {
        nonHeartRemovals.push({
          id: `rm:${pl.listId}:${track.fileId}`,
          reasonType: 'unliked',
          reasonText: '已取消红心',
          listId: String(pl.listId),
          listName: pl.name,
          fileId: track.fileId,
          track,
          selected: true,
        });
      } else if (!isExclusivePl && hasTrackMatch(track, exclusiveUnionKeys)) {
        const ownerExclusive = exclusivePlaylists
          .filter((ep) => hasTrackMatch(track, playlistKeySets.get(String(ep.listId))))
          .map((ep) => ep.name);
        exclusiveConflicts.push({
          id: `cf:${pl.listId}:${track.fileId}`,
          reasonType: 'exclusive_conflict',
          reasonText: `属于独占歌单（${ownerExclusive.join(' / ')}）`,
          listId: String(pl.listId),
          listName: pl.name,
          fileId: track.fileId,
          track,
          selected: true,
        });
      }
    }
  }

  // 2. 待分类 / 漏维红心曲目
  const normalDimensions = [...normalDimensionMap.keys()];
  const toClassify = [];
  let ignoredCount = 0;

  for (const track of likedTracks) {
    if (hasTrackMatch(track, ignoredKeySet)) {
      ignoredCount++;
      continue;
    }

    const existingPlaylists = activePlaylists
      .filter((pl) => hasTrackMatch(track, playlistKeySets.get(String(pl.listId))))
      .map((pl) => ({ listId: String(pl.listId), name: pl.name }));

    // 若已归入任意独占歌单，不再分配普通维度
    if (hasTrackMatch(track, exclusiveUnionKeys)) {
      continue;
    }

    const missingDimensions = [];
    for (const dim of normalDimensions) {
      const dimPlaylists = normalDimensionMap.get(dim);
      const covered = dimPlaylists.some((pl) => hasTrackMatch(track, playlistKeySets.get(String(pl.listId))));
      if (!covered) missingDimensions.push(dim);
    }

    // 只有专题时也要让未归类的红心参与判断，允许模型不选择任何专题。
    if (missingDimensions.length > 0 || (!normalDimensions.length && exclusivePlaylists.length)) {
      toClassify.push({
        track,
        existingPlaylists,
        missingDimensions,
        isCompletelyNew: existingPlaylists.length === 0,
      });
    }
  }

  const circuitBreaker = checkCircuitBreaker(
    likedTracks.length,
    lastLikedCount,
    settings.circuitBreakerDropRatio ?? 0.2
  );

  return {
    likedCount: likedTracks.length,
    activePlaylistCount: activePlaylists.length,
    normalDimensions,
    exclusivePlaylistNames: exclusivePlaylists.map((p) => p.name),
    ignoredCount,
    circuitBreaker,
    nonHeartRemovals,
    exclusiveConflicts,
    allRemovals: [...nonHeartRemovals, ...exclusiveConflicts],
    toClassify,
    newTrackCount: toClassify.filter((x) => x.isCompletelyNew).length,
    partialTrackCount: toClassify.filter((x) => !x.isCompletelyNew).length,
  };
}
