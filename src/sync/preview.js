import { enforcePlaylistConstraints } from '../classifier/rules.js';

// 为可能转入独占专题的歌曲保存原歌单中的精确记录。别名匹配或重复记录留待下次体检。
export function prepareMoves(predictions, lists) {
  const originals = new Map();
  for (const list of lists) {
    const rows = new Map();
    for (const track of list.tracks) {
      rows.set(track.trackKey, rows.has(track.trackKey) ? null : track);
    }
    originals.set(list.listId, rows);
  }
  for (const item of predictions) {
    item.moveRows = [];
    for (const { listId, name } of item.existingPlaylists) {
      const track = originals.get(listId)?.get(item.trackKey);
      if (!track?.fileId) continue;
      item.moveRows.push({
        id: `move:${listId}:${track.fileId}`, listId, listName: name, fileId: track.fileId, track,
        reasonType: 'exclusive_move', reasonText: '转入独占专题后移出', selected: true,
      });
    }
  }
}

export function previewRemovals(snap, forExecution = false) {
  const rows = [...snap.diff.allRemovals];
  const exclusive = new Set(snap.profiles.filter((p) => p.isExclusive && p.enabled !== false).map((p) => p.listId));
  for (const item of snap.predictions) {
    if (item.skipped || item.ignorePermanent || item.localUnhearted || !item.moveRows?.length) continue;
    const target = item.selectedListIds.find((id) => exclusive.has(id));
    if (!target) continue;
    for (const row of item.moveRows) {
      rows.push(forExecution ? { ...row, requiredLists: [target] } : row);
    }
  }
  return rows;
}

export function applyManualSelection(item, listIds, profiles) {
  item.selectedListIds = [...new Set(listIds)];
  const checked = enforcePlaylistConstraints(item.selectedListIds, profiles, item.missingDimensions);
  item.needsReview = item.localUnhearted || !checked.valid;
  item.manuallyEdited = true;
  item.source = 'manual';
  item.skipped = false;
  item.ignorePermanent = false;
}

// 批量操作与单曲点击共用独占约束，已有归属的取消交由清理或复查处理。
export function editTargets(items, target, profiles, operation) {
  const id = String(target.listId);
  const exclusive = new Set(profiles.filter((p) => p.isExclusive).map((p) => String(p.listId)));
  let changed = 0;
  for (const item of items) {
    if (item.localUnhearted || item.skipped || item.ignorePermanent ||
        item.existingPlaylists.some((p) => String(p.listId) === id)) continue;
    const ids = new Set(item.selectedListIds.map(String));
    const remove = operation === 'remove' || (operation === 'toggle' && ids.has(id));
    if (remove !== ids.has(id)) continue;
    if (remove) ids.delete(id);
    else {
      if (target.isExclusive) ids.clear();
      else for (const other of exclusive) ids.delete(other);
      ids.add(id);
    }
    applyManualSelection(item, [...ids], profiles);
    changed++;
  }
  return changed;
}
