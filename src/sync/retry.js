import { evaluateKeywordRules } from '../classifier/rules.js';
import { extractTrackFeature } from '../classifier/features.js';

// 用最新差异与原失败明细取交集，绝不把本次发现的其他增删带入重试。
export function buildRetryPlan({ runId, rows, library, albumCache, playlistStore }) {
  const { userId, diff, profiles, likedData } = library;
  const byId = new Map(profiles.filter((p) => p.enabled !== false).map((p) => [p.listId, p]));
  const candidates = new Map(diff.toClassify.map((item) => [item.track.trackKey, item]));
  const cleanup = new Map(diff.allRemovals.map((rm) => [rm.listId + ':' + rm.track.trackKey, rm]));
  const removals = [];
  const additions = new Map();
  const retryItems = [];
  const seen = new Set();
  for (const row of rows) {
    const profile = byId.get(row.listId);
    const key = row.listId + ':' + row.trackKey;
    if (!profile || seen.has(key) || row.status !== 'failed') continue;
    if (row.action === 'remove') {
      const rm = cleanup.get(key);
      if (!rm || diff.circuitBreaker.tripped || !rm.fileId) continue;
      if (row.track.reasonType && row.track.reasonType !== rm.reasonType) continue;
      removals.push(rm);
    } else if (row.action === 'add') {
      const candidate = candidates.get(row.trackKey);
      if (!candidate || candidate.existingPlaylists.some((p) => p.listId === row.listId)) continue;
      if (profile.isExclusive ? !candidate.isCompletelyNew : !candidate.missingDimensions.includes(profile.dimensionGroup)) continue;
      const track = candidate.track;
      if (playlistStore?.favoritesLoaded && typeof playlistStore.isFavoriteSong === 'function' &&
          !playlistStore.isFavoriteSong({ mixSongId: track.mixId, hash: track.hash, id: track.mixId || track.hash })) continue;
      const rules = evaluateKeywordRules(extractTrackFeature(track, albumCache), profiles);
      if (rules.keywordBoosts.get(row.listId)?.excluded) continue;
      if (rules.matchedExclusive.length && rules.matchedExclusive[0].listId !== row.listId) continue;
      if (!additions.has(row.listId)) additions.set(row.listId, { listId: row.listId, listName: profile.name, tracks: [] });
      additions.get(row.listId).tracks.push(track);
    } else continue;
    seen.add(key);
    retryItems.push(row);
  }
  return {
    userId, retryOf: runId, retryItems, likedCountBefore: likedData.tracks.length,
    additions: [...additions.values()], removals,
  };
}
