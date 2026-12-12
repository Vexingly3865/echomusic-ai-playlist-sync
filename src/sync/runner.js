import { randomJitter, sleepAbortable } from '../kugou/client.js';
import { buildMatchKeySet, checkCircuitBreaker, hasTrackMatch } from '../kugou/diff.js';
import { buildPinRestoreOrder, verifyRelativeOrderPreserved } from '../kugou/order.js';

function makeRunId() {
  return `sync-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
}

/**
 * 写入单张歌单：带二次去重、写后实读核对（Read-after-write）、顺序指纹校验与二分降级重试
 */
export async function safeAddTracksToPlaylist({
  kugouClient,
  listId,
  listName,
  tracksToAdd,
  likedKeySet,
  settings,
  signal,
  onBatchProgress,
}) {
  let limit = Math.max(1, Math.floor(Number(settings.batchSizeAdd)) || 35);
  const minMs = Number(settings.throttleMinMs ?? 300);
  const maxMs = Number(settings.throttleMaxMs ?? 600);

  const succeeded = [];
  const failed = [];
  // 每轮要么缩小批量，要么将至少一首从待处理列表移出。降级为单首后也必须处理到末尾。
  let pending = tracksToAdd;
  while (pending.length) {
    if (signal?.aborted) throw new DOMException('任务已中止', 'AbortError');

    const beforeSnap = await kugouClient.readPlaylistTracks(listId, listName, signal);
    const existingSet = buildMatchKeySet(beforeSnap.tracks);

    pending = pending.filter((t) => !hasTrackMatch(t, existingSet) && (!likedKeySet || hasTrackMatch(t, likedKeySet)));
    if (!pending.length) break;

    const batch = pending.slice(0, limit);
    let reqError = '';
    try {
      await kugouClient.addTracksRaw(listId, batch, signal);
    } catch (err) {
      if (err?.name === 'AbortError') throw err;
      reqError = err?.message || String(err);
      if (/验证|429|取消/.test(reqError)) throw err;
    }

    await sleepAbortable(randomJitter(minMs, maxMs), signal);

    // 写后实读核对
    const afterSnap = await kugouClient.readPlaylistTracks(listId, listName, signal);
    const afterSet = buildMatchKeySet(afterSnap.tracks);
    const accepted = batch.filter((t) => hasTrackMatch(t, afterSet));
    const rejected = [];
    if (accepted.length) {
      succeeded.push(...accepted);
      pending = pending.filter((t) => !hasTrackMatch(t, afterSet));
    } else if (batch.length > 1) {
      limit = Math.floor(batch.length / 2);
    } else {
      const failure = { track: batch[0], error: reqError || '服务端未接收该曲目' };
      rejected.push(failure);
      failed.push(failure);
      pending = pending.slice(1);
    }

    // 即使本轮发现顺序异常或下一轮请求中止，也先保存已经实读确认的增量。
    if (accepted.length || rejected.length) {
      await onBatchProgress?.({ listName, addedSoFar: succeeded.length, total: tracksToAdd.length, accepted, rejected });
    }
    if (!verifyRelativeOrderPreserved(beforeSnap.tracks, afterSnap.tracks).preserved) {
      throw new Error(`歌单『${listName}』原有曲目相对顺序发生异常变化，已安全停止写入`);
    }
  }

  return { succeeded, failed };
}

/**
 * 在 EchoMusic 任务中心后台执行同步计划（先删后增 + 写后核对 + 置顶恢复 + 日志持久化）
 */
export async function executeSyncPlan({
  ctx,
  db,
  kugouClient,
  plan, // { removals: [...], additions: [{ listId, listName, tracks: [...] }], feedbackEntries: [...], ignoreEntries: [...] }
  profiles,
  settings,
  onNavigateDetail,
}) {
  const runId = makeRunId();
  const profileById = new Map((profiles || []).map((p) => [String(p.listId), p]));

  // 按歌单归组待删除与待新增
  const delByList = new Map();
  for (const item of plan.removals || []) {
    if (!item.selected) continue;
    const key = String(item.listId);
    if (!delByList.has(key)) delByList.set(key, { listId: key, listName: item.listName, items: [] });
    delByList.get(key).items.push(item);
  }

  const addByList = new Map();
  for (const group of plan.additions || []) {
    if (!group.tracks?.length) continue;
    const key = String(group.listId);
    addByList.set(key, { listId: key, listName: group.listName, tracks: group.tracks });
  }

  const plannedRemoveCount = [...delByList.values()].reduce((s, g) => s + g.items.length, 0);
  const plannedAddCount = [...addByList.values()].reduce((s, g) => s + g.tracks.length, 0);
  const totalOps = Math.max(1, plannedRemoveCount + plannedAddCount);

  // 构造任务中心明细行
  const involvedListIds = [...new Set([...delByList.keys(), ...addByList.keys()])];
  const taskItems = involvedListIds.map((id) => {
    const name = delByList.get(id)?.listName || addByList.get(id)?.listName || profileById.get(id)?.name || id;
    const dCnt = delByList.get(id)?.items.length || 0;
    const aCnt = addByList.get(id)?.tracks.length || 0;
    return {
      id: `pl:${id}`,
      label: name,
      status: 'pending',
      detail: `待清理 ${dCnt} · 待新增 ${aCnt}`,
    };
  });

  const taskHandle = ctx.tasks.register({
    id: `ai-sync:${runId}`,
    title: 'AI 分类歌单后台同步',
    subtitle: `计划清理 ${plannedRemoveCount} 条 · 新增 ${plannedAddCount} 条`,
    status: 'running',
    progress: 0,
    items: taskItems,
    retention: 'action-required',
    actions: [
      ...(onNavigateDetail
        ? [{ id: 'detail', label: '查看详情', variant: 'ghost', closePanel: true, onClick: onNavigateDetail }]
        : []),
      {
        id: 'abort',
        label: '中止',
        variant: 'ghost',
        onClick: () => taskHandle.cancel(),
      },
    ],
  });

  const signal = taskHandle.signal;
  const runItemsLog = [];
  let savedThrough = 0;
  let actualRemove = 0;
  let actualAdd = 0;
  let completedOps = 0;
  let likedCountBefore = 0;
  let likedCountAfter = 0;

  // 每次只提交未保存的明细，异常收尾时不会重复写入已经成功的批次。
  const saveProgress = async () => {
    // 数据库每 400 条语句分事务，留一条语句在同一事务中更新批次计数。
    const itemLimit = 399;
    while (savedThrough < runItemsLog.length) {
      const rows = runItemsLog.slice(savedThrough, savedThrough + itemLimit);
      await db.appendSyncRunItems(rows, { updateCounts: true });
      savedThrough += rows.length;
    }
  };

  const updateTaskItem = (listId, patch) => {
    const idx = taskItems.findIndex((i) => i.id === `pl:${listId}`);
    if (idx >= 0) Object.assign(taskItems[idx], patch);
    taskHandle.update({
      progress: Math.min(99, Math.round((completedOps / totalOps) * 100)),
      subtitle: `清理 ${actualRemove}/${plannedRemoveCount} · 新增 ${actualAdd}/${plannedAddCount}`,
      items: taskItems.map((x) => ({ ...x })),
    });
  };

  try {
    await db.createSyncRun({
      runId,
      startedAt: Date.now(),
      status: 'running',
      likedCountBefore: plan.likedCountBefore || 0,
      plannedRemove: plannedRemoveCount,
      plannedAdd: plannedAddCount,
      summary: { playlists: involvedListIds.length },
    });
    // 0. 写入永久忽略清单（立即本地持久化）
    for (const ign of plan.ignoreEntries || []) {
      await db.addIgnoredTrack(ign.track, ign.reason || '用户标记仅留我喜欢');
      runItemsLog.push({
        runId, action: 'ignore', listId: '', listName: '',
        trackKey: ign.track.trackKey, track: ign.track, status: 'ok',
      });
    }

    await saveProgress();

    // 1. 执行前快照漂移与熔断二次校验（TOCTOU 防护）
    const userId = await kugouClient.getCurrentUserId(signal);
    const catalog = await kugouClient.getAllUserPlaylists(signal);
    if (plan.userId && String(userId) !== String(plan.userId)) throw new Error('酷狗账号已切换，请重新扫描');
    const { liked, aiPlaylists } = kugouClient.classifyOwnedPlaylists(catalog, userId, settings.prefix);
    const owned = new Set(aiPlaylists.map((p) => p.listId));
    if (involvedListIds.some((id) => !owned.has(id))) throw new Error('目标歌单已变化，请重新扫描');
    const freshLiked = await kugouClient.readPlaylistTracks(liked.listId, liked.name, signal);
    likedCountBefore = freshLiked.tracks.length;
    const likedKeySet = buildMatchKeySet(freshLiked.tracks);

    if (plannedRemoveCount > 0) {
      const lastCount = await db.getLastLikedCount();
      const cb = checkCircuitBreaker(likedCountBefore, lastCount, settings.circuitBreakerDropRatio ?? 0.2);
      if (cb.tripped) {
        throw new Error(`执行前熔断拦截：${cb.reason}`);
      }
    }

    // 独占专题在预览后也可能发生变化。执行前按最新曲目复核冲突。
    const exclusiveTracks = [];
    if (plan.removals?.some((it) => it.selected && it.reasonType === 'exclusive_conflict')) {
      for (const list of aiPlaylists) {
        const profile = profileById.get(list.listId);
        if (profile?.isExclusive && profile.enabled !== false) {
          const live = await kugouClient.readPlaylistTracks(list.listId, list.name, signal);
          exclusiveTracks.push(...live.tracks);
        }
      }
    }
    const exclusiveSet = buildMatchKeySet(exclusiveTracks);
    await db.invalidatePlaylists?.(involvedListIds);

    // 2. 阶段 A：先清理非红心 & 独占冲突
    const delBatchSize = Math.max(1, Number(settings.batchSizeDel || 40));
    const minMs = Number(settings.throttleMinMs ?? 300);
    const maxMs = Number(settings.throttleMaxMs ?? 600);

    for (const [listId, group] of delByList) {
      if (signal.aborted) throw new DOMException('任务已中止', 'AbortError');
      updateTaskItem(listId, { status: 'running', detail: `正在清理 ${group.items.length} 首...` });

      // 二次复核：仅删除仍在该歌单且确实应删的条目
      const livePl = await kugouClient.readPlaylistTracks(listId, group.listName, signal);
      const liveByFileId = new Map(livePl.tracks.map((t) => [String(t.fileId), t]));

      const validItems = group.items.filter((it) => {
        const liveTrack = liveByFileId.get(String(it.fileId));
        if (!liveTrack || liveTrack.trackKey !== it.track.trackKey) return false;
        if (it.reasonType === 'exclusive_conflict' && !hasTrackMatch(liveTrack, exclusiveSet)) return false;
        if (it.reasonType === 'unliked' && hasTrackMatch(liveTrack, likedKeySet)) {
          // 用户在预览后又补点了红心 -> 跳过删除！
          return false;
        }
        return true;
      });

      for (let i = 0; i < validItems.length; i += delBatchSize) {
        if (signal.aborted) throw new DOMException('任务已中止', 'AbortError');
        const chunk = validItems.slice(i, i + delBatchSize);
        const fileIds = chunk.map((c) => c.fileId);

        try {
          await kugouClient.deleteTracksRaw(listId, fileIds, signal);
          actualRemove += chunk.length;
          completedOps += chunk.length;
          for (const c of chunk) {
            runItemsLog.push({
              runId,
              action: 'remove',
              listId,
              listName: group.listName,
              trackKey: c.track.trackKey,
              track: c.track,
              status: 'ok',
              error: '',
            });
          }
        } catch (err) {
          if (err?.name === 'AbortError') throw err;
          for (const c of chunk) {
            runItemsLog.push({
              runId,
              action: 'remove',
              listId,
              listName: group.listName,
              trackKey: c.track.trackKey,
              track: c.track,
              status: 'failed',
              error: err?.message || String(err),
            });
          }
          throw err;
        }

        await saveProgress();
        updateTaskItem(listId, { status: 'running', detail: `已清理 ${Math.min(i + chunk.length, validItems.length)}/${validItems.length}` });
        if (i + delBatchSize < validItems.length) {
          await sleepAbortable(randomJitter(minMs, maxMs), signal);
        }
      }

      if (!addByList.has(listId)) {
        updateTaskItem(listId, { status: 'completed', detail: `已清理 ${validItems.length} 首` });
      }
    }

    // 3. 阶段 B：新增分类歌曲（带写后实读核对 + 二分降级 + 置顶代表曲顺序保护）
    const failedAdds = [];
    for (const [listId, group] of addByList) {
      if (signal.aborted) throw new DOMException('任务已中止', 'AbortError');
      updateTaskItem(listId, { status: 'running', detail: `正在新增 ${group.tracks.length} 首...` });

      const { succeeded, failed } = await safeAddTracksToPlaylist({
        kugouClient,
        listId,
        listName: group.listName,
        tracksToAdd: group.tracks,
        likedKeySet,
        settings,
        signal,
        onBatchProgress: async ({ accepted, rejected, addedSoFar, total }) => {
          actualAdd += accepted.length;
          completedOps += accepted.length + rejected.length;
          const base = { runId, action: 'add', listId, listName: group.listName };
          for (const track of accepted) {
            runItemsLog.push({ ...base, trackKey: track.trackKey, track, status: 'ok', error: '' });
          }
          for (const { track, error } of rejected) {
            failedAdds.push({ listName: group.listName, track, error });
            runItemsLog.push({ ...base, trackKey: track.trackKey, track, status: 'failed', error });
          }
          await saveProgress();
          updateTaskItem(listId, { status: 'running', detail: `新增入库 ${addedSoFar}/${total}` });
        },
      });

      // 置顶曲目顺序保护（如年代歌单开头代表曲）
      const prof = profileById.get(listId);
      let pinMsg = '';
      if (settings.autoProtectPinned !== false && prof?.pinnedTracks?.length > 0 && succeeded.length > 0) {
        try {
          const postPl = await kugouClient.readPlaylistTracks(listId, group.listName, signal);
          const pinPlan = buildPinRestoreOrder(postPl.tracks, prof.pinnedTracks);
          if (pinPlan.needsReorder) {
            updateTaskItem(listId, { status: 'running', detail: `恢复开头 ${pinPlan.matchedPins.length} 首置顶曲目顺序...` });
            await kugouClient.saveTrackOrderRaw(listId, postPl.listVer, pinPlan.orderPairs, 0, signal);
            pinMsg = ` · 已恢复前 ${pinPlan.matchedPins.length} 首置顶`;
          }
        } catch (pinErr) {
          pinMsg = ` · 置顶顺序恢复失败(${pinErr?.message || '未知错误'})`;
        }
      }

      updateTaskItem(listId, {
        status: failed.length > 0 ? 'error' : 'completed',
        detail: `新增 ${succeeded.length}/${group.tracks.length}${failed.length ? `（失败 ${failed.length}）` : ''}${pinMsg}`,
      });
    }

    // 4. 记录用户人工确认反馈 + 同步日志 + 更新红心总数基准
    if (plan.feedbackEntries?.length) {
      await db.recordUserFeedbackBatch(plan.feedbackEntries);
    }

    likedCountAfter = likedCountBefore;
    await db.setLastLikedCount(likedCountAfter);

    const finalStatus = failedAdds.length > 0 ? 'partial' : 'completed';
    const summary = {
      actualRemove,
      actualAdd,
      failedAddCount: failedAdds.length,
      ignoredAdded: (plan.ignoreEntries || []).length,
    };
    await db.finishSyncRun(runId, {
      status: finalStatus,
      likedCountAfter,
      actualRemove,
      actualAdd,
      summary,
      error: failedAdds.length ? `${failedAdds.length} 条新增失败` : '',
    });

    taskHandle.finish(failedAdds.length ? 'error' : 'completed', {
      progress: 100,
      subtitle: `${failedAdds.length ? '部分完成' : '同步完成'}：清理 ${actualRemove} 条，新增 ${actualAdd} 条${failedAdds.length ? `，失败 ${failedAdds.length} 条` : ''}`,
      items: taskItems,
      actions: onNavigateDetail
        ? [{ id: 'detail', label: '查看结果', variant: 'ghost', closePanel: true, onClick: onNavigateDetail }]
        : [],
    });

    return { ok: !failedAdds.length, runId, actualRemove, actualAdd, failedAdds, items: runItemsLog };
  } catch (err) {
    const isAborted = err?.name === 'AbortError' || signal.aborted;
    await saveProgress().catch(() => {});
    await db.finishSyncRun(runId, {
      status: isAborted ? 'aborted' : 'error',
      likedCountAfter: likedCountBefore,
      actualRemove,
      actualAdd,
      summary: { actualRemove, actualAdd },
      error: err?.message || String(err),
    }).catch(() => {});

    taskHandle.finish(isAborted ? 'aborted' : 'error', {
      subtitle: isAborted ? `已中止（已清理 ${actualRemove}，已新增 ${actualAdd}）` : `同步失败：${err?.message || String(err)}`,
      items: taskItems,
    });
    throw err;
  }
}

/**
 * 按批次一键恢复误操作（反向执行：把该批次 remove 的加回去、add 的移除掉）
 */
export async function rollbackSyncRun({ ctx, db, kugouClient, runId, settings }) {
  const items = await db.getSyncRunItems(runId);
  const okItems = items.filter((i) => i.status === 'ok' && (i.action === 'add' || i.action === 'remove'));
  if (okItems.length === 0) {
    throw new Error('该同步批次没有可回滚的成功记录');
  }

  const taskHandle = ctx.tasks.register({
    id: `ai-rollback:${runId}:${Date.now()}`,
    title: '回滚历史同步批次',
    subtitle: `准备反向处理 ${okItems.length} 条记录...`,
    status: 'running',
    progress: 0,
    retention: 'action-required',
    actions: [{ id: 'abort', label: '中止', variant: 'ghost', onClick: () => taskHandle.cancel() }],
  });
  const signal = taskHandle.signal;

  let restoredAdd = 0;
  let revertedRemove = 0;
  const minMs = Number(settings.throttleMinMs ?? 300);
  const maxMs = Number(settings.throttleMaxMs ?? 600);

  try {
    await db.invalidatePlaylists?.(okItems.map((item) => item.listId));
    // 1. 反向恢复原 remove -> 重新 add 回对应歌单
    const toRestoreByList = new Map();
    const toUndoAddByList = new Map();
    for (const it of okItems) {
      if (it.action === 'remove') {
        if (!toRestoreByList.has(it.listId)) toRestoreByList.set(it.listId, { listName: it.listName, tracks: [] });
        toRestoreByList.get(it.listId).tracks.push(it.track);
      } else if (it.action === 'add') {
        if (!toUndoAddByList.has(it.listId)) toUndoAddByList.set(it.listId, { listName: it.listName, tracks: [] });
        toUndoAddByList.get(it.listId).tracks.push(it.track);
      }
    }

    for (const [listId, group] of toRestoreByList) {
      if (signal.aborted) throw new DOMException('任务已中止', 'AbortError');
      const { succeeded, failed } = await safeAddTracksToPlaylist({
        kugouClient,
        listId,
        listName: group.listName,
        tracksToAdd: group.tracks,
        likedKeySet: null, // 回滚原被删曲目时不限制红心
        settings,
        signal,
      });
      restoredAdd += succeeded.length;
      if (failed.length) {
        throw new Error(`撤销未完成，已恢复 ${restoredAdd} 首。歌单『${group.listName}』有 ${failed.length} 首未能加回，已停止后续操作。${failed[0].error}`);
      }
    }

    // 2. 反向撤销原 add -> 从对应歌单删掉对应曲目
    for (const [listId, group] of toUndoAddByList) {
      if (signal.aborted) throw new DOMException('任务已中止', 'AbortError');
      const livePl = await kugouClient.readPlaylistTracks(listId, group.listName, signal);
      const targetKeySet = buildMatchKeySet(group.tracks);
      const fileIdsToDel = livePl.tracks
        .filter((t) => hasTrackMatch(t, targetKeySet))
        .map((t) => t.fileId);

      for (let i = 0; i < fileIdsToDel.length; i += 40) {
        const chunk = fileIdsToDel.slice(i, i + 40);
        await kugouClient.deleteTracksRaw(listId, chunk, signal);
        revertedRemove += chunk.length;
        if (i + 40 < fileIdsToDel.length) await sleepAbortable(randomJitter(minMs, maxMs), signal);
      }
    }

    taskHandle.finish('completed', {
      progress: 100,
      subtitle: `回滚完成：恢复加回 ${restoredAdd} 首，撤销新增 ${revertedRemove} 首`,
    });
    return { ok: true, restoredAdd, revertedRemove };
  } catch (err) {
    taskHandle.finish(signal.aborted ? 'aborted' : 'error', {
      subtitle: `回滚中断：${err?.message || String(err)}`,
    });
    throw err;
  }
}
