import { buildMatchKeySet, hasTrackMatch } from '../kugou/diff.js';
import { safeAddTracksToPlaylist } from '../sync/runner.js';
import { randomJitter, sleepAbortable } from '../kugou/client.js';

function normName(name) {
  return String(name || '').normalize('NFKC').trim().toLowerCase();
}

/**
 * 扫描待听池歌单中已点红心的曲目（准备移出待听池、保留红心）
 */
export function planInboxPrune(inboxPlaylist, likedTracks) {
  if (!inboxPlaylist) {
    return { found: false, inboxName: '', toRemove: [], remainingCount: 0 };
  }
  const likedSet = buildMatchKeySet(likedTracks);
  const toRemove = [];
  let remainingCount = 0;
  for (const t of inboxPlaylist.tracks || []) {
    if (hasTrackMatch(t, likedSet)) {
      toRemove.push({
        fileId: t.fileId,
        track: t,
        selected: true,
      });
    } else {
      remainingCount++;
    }
  }
  return {
    found: true,
    listId: inboxPlaylist.listId,
    inboxName: inboxPlaylist.name,
    totalCount: (inboxPlaylist.tracks || []).length,
    toRemove,
    remainingCount,
  };
}

/**
 * 扫描除待听池外的所有自建歌单中未点红心的歌曲（准备去重补点红心）
 */
export function planHeartBackfill(ownedOtherPlaylists, likedTracks, inboxPlaylistName = '') {
  const excludedNorm = normName(inboxPlaylistName);
  const existingLikedSet = buildMatchKeySet(likedTracks);
  const projectedSet = new Set(existingLikedSet);
  const toAdd = [];
  const perPlaylistStats = [];

  for (const pl of ownedOtherPlaylists || []) {
    if (excludedNorm && normName(pl.name) === excludedNorm) continue;
    let addedHere = 0;
    for (const t of pl.tracks || []) {
      if (hasTrackMatch(t, projectedSet)) continue;
      toAdd.push({
        sourcePlaylist: pl.name,
        track: t,
        selected: true,
      });
      for (const k of buildMatchKeySet([t])) projectedSet.add(k);
      addedHere++;
    }
    perPlaylistStats.push({
      listId: pl.listId,
      name: pl.name,
      total: (pl.tracks || []).length,
      toHeartCount: addedHere,
    });
  }

  return {
    toAdd,
    perPlaylistStats,
  };
}

/**
 * 执行：从待听池移除已点红心的歌曲（红心保留）
 */
export async function executeInboxPrune({ ctx, kugouClient, listId, listName, items, settings }) {
  const chosen = (items || []).filter((i) => i.selected);
  if (chosen.length === 0) return { removed: 0 };

  const taskHandle = ctx.tasks.register({
    id: `ai-inbox-prune:${Date.now()}`,
    title: `清理待听池『${listName}』`,
    subtitle: `移出 ${chosen.length} 首已点红心曲目（保留红心）`,
    status: 'running',
    progress: 0,
    retention: 'action-required',
    actions: [{ id: 'abort', label: '中止', variant: 'ghost', onClick: () => taskHandle.cancel() }],
  });

  const signal = taskHandle.signal;
  let removed = 0;
  try {
    for (let i = 0; i < chosen.length; i += 40) {
      if (signal.aborted) throw new DOMException('任务已中止', 'AbortError');
      const chunk = chosen.slice(i, i + 40);
      await kugouClient.deleteTracksRaw(listId, chunk.map((c) => c.fileId), signal);
      removed += chunk.length;
      taskHandle.update({
        progress: Math.round((removed / chosen.length) * 100),
        subtitle: `已移出 ${removed}/${chosen.length}`,
      });
      if (i + 40 < chosen.length) {
        await sleepAbortable(randomJitter(settings.throttleMinMs ?? 300, settings.throttleMaxMs ?? 600), signal);
      }
    }
    taskHandle.finish('completed', { progress: 100, subtitle: `已从『${listName}』移出 ${removed} 首，红心全部保留` });
    return { removed };
  } catch (err) {
    taskHandle.finish(signal.aborted ? 'aborted' : 'error', { subtitle: err?.message || String(err) });
    throw err;
  }
}

/**
 * 执行：把其余自建歌单中未点红心的歌曲补加入『我喜欢』
 */
export async function executeHeartBackfill({ ctx, kugouClient, likedListId, items, settings }) {
  const chosen = (items || []).filter((i) => i.selected).map((i) => i.track);
  if (chosen.length === 0) return { added: 0, failed: [] };

  const taskHandle = ctx.tasks.register({
    id: `ai-heart-backfill:${Date.now()}`,
    title: '自建歌单补点红心',
    subtitle: `准备为 ${chosen.length} 首歌曲加入『我喜欢』`,
    status: 'running',
    progress: 0,
    retention: 'action-required',
    actions: [{ id: 'abort', label: '中止', variant: 'ghost', onClick: () => taskHandle.cancel() }],
  });

  try {
    const res = await safeAddTracksToPlaylist({
      kugouClient,
      listId: likedListId,
      listName: '我喜欢',
      tracksToAdd: chosen,
      likedKeySet: null,
      settings,
      signal: taskHandle.signal,
      onBatchProgress: ({ addedSoFar, total }) => {
        taskHandle.update({
          progress: Math.round((addedSoFar / Math.max(1, total)) * 100),
          subtitle: `已补点红心 ${addedSoFar}/${total}`,
        });
      },
    });
    taskHandle.finish('completed', {
      progress: 100,
      subtitle: `已补点红心 ${res.succeeded.length} 首${res.failed.length ? `（失败 ${res.failed.length} 首）` : ''}`,
    });
    return { added: res.succeeded.length, failed: res.failed };
  } catch (err) {
    taskHandle.finish(taskHandle.signal.aborted ? 'aborted' : 'error', { subtitle: err?.message || String(err) });
    throw err;
  }
}
