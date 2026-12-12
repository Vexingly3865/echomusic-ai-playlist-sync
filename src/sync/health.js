import { getTrackMatchKeys } from '../kugou/client.js';
import { buildMatchKeySet, hasTrackMatch } from '../kugou/diff.js';
import { enforcePlaylistConstraints } from '../classifier/rules.js';
import { PLAYLIST_GROUPS } from '../constants.js';

// 重复项只按同一歌单中相同的曲目标识判定。翻唱、现场版及跨维度的正常重合不合并。
export function inspectLibrary(library, store) {
  const { liked, likedData, aiLoaded, profiles, diff, ignoredTracks } = library;
  const ignored = buildMatchKeySet(ignoredTracks);
  const duplicates = [];
  const ambiguous = new Set();
  const owners = new Map();
  const byKey = new Map();
  const active = new Map(profiles.filter((p) => p.enabled !== false).map((p) => [p.listId, p]));
  for (const list of [{ ...liked, tracks: likedData.tracks }, ...aiLoaded]) {
    const seen = new Map();
    for (const track of list.tracks) {
      const key = track.trackKey;
      const aliases = getTrackMatchKeys(track);
      if (!aliases.length) continue;
      for (const alias of aliases) {
        const prior = owners.get(alias);
        if (prior && prior !== key) {
          ambiguous.add(prior);
          ambiguous.add(key);
        }
        owners.set(alias, key);
      }
      const count = (seen.get(key) || 0) + 1;
      seen.set(key, count);
      if (count > 1) {
        ambiguous.add(key);
        if (count === 2) duplicates.push({ track, detail: list.name + ' · 同一版本出现多次' });
        continue;
      }
      if (!active.has(list.listId)) continue;
      if (!byKey.has(key)) byKey.set(key, []);
      byKey.get(key).push({ listId: list.listId, name: list.name, fileId: track.fileId });
    }
  }
  const conflicts = [];
  const candidates = [];
  const visited = new Set();
  for (const track of likedData.tracks) {
    const key = track.trackKey;
    const existing = byKey.get(key) || [];
    if (!existing.length || visited.has(key)) continue;
    visited.add(key);
    if (existing.length > 1 && existing.some((p) => active.get(p.listId).isExclusive)) {
      conflicts.push({ track, detail: existing.map((p) => p.name).join('、') });
    }
    if (ambiguous.has(key) || hasTrackMatch(track, ignored) || existing.some((p) => !p.fileId)) continue;
    if (store?.favoritesLoaded && typeof store.isFavoriteSong === 'function' &&
        !store.isFavoriteSong({ mixSongId: track.mixId, hash: track.hash, id: track.mixId || track.hash })) continue;
    candidates.push({ trackKey: key, track, existing });
  }
  const missing = diff.toClassify.map(({ track, missingDimensions }) => ({
    track, detail: missingDimensions.length
      ? '缺少' + missingDimensions.map((dim) => PLAYLIST_GROUPS[dim] || dim).join('、') : '尚未归入专题',
  }));
  const unliked = diff.nonHeartRemovals.map((r) => ({ track: r.track, detail: r.listName }));
  return { duplicates, missing, conflicts, unliked, candidates };
}

export function auditSuggestions(items, results, profiles) {
  const byId = new Map();
  for (const result of results) byId.set(result.id, byId.has(result.id) ? null : result);
  const changes = [];
  const valid = [];
  for (const item of items) {
    const hit = byId.get(item.trackKey);
    if (!hit?.playlists?.length) continue;
    // 复查可能导致移出。目标未知、名称重名、多个互斥目标、维度不完整时均保留原状。
    const resolved = hit.playlists.map((name) => profiles.filter((p) => p.name === name || p.listId === name));
    if (resolved.some((matches) => matches.length !== 1)) continue;
    const targets = [...new Set(resolved.map(([p]) => p.listId))];
    const checked = enforcePlaylistConstraints(targets, profiles);
    if (!checked.valid || targets.length !== checked.listIds.length) continue;
    valid.push({ id: item.trackKey, playlists: targets, reason: hit.reason });
    const existing = new Set(item.existing.map((p) => p.listId));
    const add = profiles.filter((p) => targets.includes(p.listId) && !existing.has(p.listId));
    const remove = item.existing.filter((p) => !targets.includes(p.listId));
    if (!add.length && !remove.length) continue;
    changes.push({
      ...item, targets, add: add.map(({ listId, name }) => ({ listId, name })), remove,
      reason: hit.reason || '模型建议调整分类',
    });
  }
  return { answered: valid.length, changes, valid };
}

function membership(rows) {
  return JSON.stringify(rows.map((p) => [p.listId, p.fileId]).sort());
}

export function buildAuditPlan(library, candidates, changes) {
  const live = new Map(candidates.map((p) => [p.trackKey, p]));
  const additions = new Map();
  const removals = [];
  for (const change of changes) {
    const item = live.get(change.trackKey);
    if (!item || membership(item.existing) !== membership(change.existing) || item.track.fileId !== change.track.fileId) {
      throw new Error('歌曲归属或红心状态已变化，请重新体检');
    }
    for (const target of change.add) {
      if (!additions.has(target.listId)) additions.set(target.listId, {
        listId: target.listId, listName: target.name, tracks: [],
      });
      additions.get(target.listId).tracks.push(item.track);
    }
    for (const target of change.remove) {
      removals.push({
        listId: target.listId, listName: target.name, fileId: target.fileId, track: item.track,
        selected: true, reasonType: 'audit', requiredLists: change.targets,
      });
    }
  }
  if (removals.length && library.diff.circuitBreaker.tripped) throw new Error(library.diff.circuitBreaker.reason);
  return {
    audit: true, userId: library.userId, likedCountBefore: library.likedData.tracks.length,
    additions: [...additions.values()], removals,
  };
}

// 所有新归属确认写入且红心仍在之后，才允许移出旧归属。
export async function verifyAuditTargets(client, plan, profiles, signal) {
  if (!plan.removals.length) return;
  const userId = await client.getCurrentUserId(signal);
  if (String(userId) !== String(plan.userId)) throw new Error('账号已切换，已停止移出');
  const catalog = await client.getAllUserPlaylists(signal);
  const { liked, aiPlaylists } = client.classifyOwnedPlaylists(catalog, userId, plan.prefix);
  const current = new Map(aiPlaylists.map((p) => [p.listId, p]));
  if (profiles.some((p) => current.get(p.listId)?.name !== p.name)) throw new Error('歌单已变化，已停止移出');
  const ids = new Set(plan.removals.flatMap((r) => r.requiredLists));
  const keys = new Map();
  for (const id of ids) {
    const list = current.get(id);
    const snap = await client.readPlaylistTracks(id, list.name, signal);
    keys.set(id, new Set(snap.tracks.map((t) => t.trackKey)));
  }
  const hearts = await client.readPlaylistTracks(liked.listId, liked.name, signal);
  const likedKeys = new Set(hearts.tracks.map((t) => t.trackKey));
  for (const row of plan.removals) {
    if (!likedKeys.has(row.track.trackKey) || !row.requiredLists.every((id) => keys.get(id).has(row.track.trackKey))) {
      throw new Error('新归属或红心未能确认，已保留原歌单中的歌曲');
    }
  }
}
