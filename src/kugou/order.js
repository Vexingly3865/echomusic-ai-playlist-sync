import { getTrackMatchKeys } from './client.js';

/**
 * 计算歌单内曲目的相对顺序指纹（用于校验写操作是否破坏既有曲目相对顺序）
 */
export function computeRelativeOrderSignature(tracks) {
  return (tracks || []).map((t) => String(t.fileId)).join(',');
}

/**
 * 校验写入前后，原有 fileId 集合的相对顺序是否完全保持一致
 */
export function verifyRelativeOrderPreserved(beforeTracks, afterTracks) {
  const beforeFileSet = new Set((beforeTracks || []).map((t) => String(t.fileId)));
  const beforeSig = computeRelativeOrderSignature(beforeTracks);
  const afterFiltered = (afterTracks || []).filter((t) => beforeFileSet.has(String(t.fileId)));
  const afterSig = computeRelativeOrderSignature(afterFiltered);
  return {
    preserved: beforeSig === afterSig,
    beforeCount: beforeTracks.length,
    remainingOriginalCount: afterFiltered.length,
  };
}

/**
 * 检查歌单开头的置顶曲目（pinnedTracks）是否因头插加歌而偏离顶部；
 * 若已偏离，构造 savePlaylistTrackOrder 所需的 { fileId, sort } 全量重排列表。
 */
export function buildPinRestoreOrder(currentTracks, pinnedTracks) {
  if (!Array.isArray(pinnedTracks) || pinnedTracks.length === 0 || !currentTracks?.length) {
    return { needsReorder: false, orderPairs: [], matchedPins: [] };
  }

  // 按 pinnedTracks 的目标顺序在 currentTracks 中找到实际条目
  const matchedPins = [];
  const usedFileIds = new Set();

  for (const pin of pinnedTracks) {
    const pinKeys = new Set(getTrackMatchKeys(pin));
    const found = currentTracks.find((t) => {
      if (usedFileIds.has(String(t.fileId))) return false;
      const tKeys = getTrackMatchKeys(t);
      return tKeys.some((k) => pinKeys.has(k));
    });
    if (found) {
      matchedPins.push(found);
      usedFileIds.add(String(found.fileId));
    }
  }

  if (matchedPins.length === 0) {
    return { needsReorder: false, orderPairs: [], matchedPins: [] };
  }

  // 检查这些置顶曲目是否已经严格按顺序位于歌单最前面
  let alreadyAtTop = true;
  for (let i = 0; i < matchedPins.length; i++) {
    if (String(currentTracks[i]?.fileId) !== String(matchedPins[i].fileId)) {
      alreadyAtTop = false;
      break;
    }
  }

  if (alreadyAtTop) {
    return { needsReorder: false, orderPairs: [], matchedPins };
  }

  // 构造新顺序：置顶曲目在前，其余曲目保持现有相对顺序
  const rest = currentTracks.filter((t) => !usedFileIds.has(String(t.fileId)));
  const reordered = [...matchedPins, ...rest];
  const orderPairs = reordered.map((t, idx) => ({
    fileId: t.fileId,
    sort: idx + 1,
  }));

  return {
    needsReorder: true,
    orderPairs,
    matchedPins,
  };
}
