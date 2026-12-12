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
  let limit = Math.max(1, Number(settings.batchSizeAdd || 35));
  const minMs = Number(settings.throttleMinMs ?? 300);
  const maxMs = Number(settings.throttleMaxMs ?? 600);

  const succeeded = [];
  const failed = [];
  const skippedKeys = new Set();
  const maxPasses = Math.ceil(tracksToAdd.length / 5) + 12;

  for (let pass = 0; pass < maxPasses; pass++) {
    if (signal?.aborted) throw new DOMException('任务已中止', 'AbortError');

    const beforeSnap = await kugouClient.readPlaylistTracks(listId, listName, signal);
    const existingSet = buildMatchKeySet(beforeSnap.tracks);

    const remaining = tracksToAdd.filter((t) => {
      if (skippedKeys.has(t.trackKey)) return false;
      if (hasTrackMatch(t, existingSet)) return false;
      // TOCTOU 防护：仅添加仍在最新『我喜欢』中的歌曲
      if (likedKeySet && !hasTrackMatch(t, likedKeySet)) {
        skippedKeys.add(t.trackKey);
        return false;
      }
      return true;
    });

    if (remaining.length === 0) break;

    const batch = remaining.slice(0, limit);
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
    const orderCheck = verifyRelativeOrderPreserved(beforeSnap.tracks, afterSnap.tracks);
    if (!orderCheck.preserved) {
      throw new Error(`歌单『${listName}』原有曲目相对顺序发生异常变化，已安全停止写入`);
    }

    const afterSet = buildMatchKeySet(afterSnap.tracks);
    const accepted = batch.filter((t) => hasTrackMatch(t, afterSet));
    for (const t of accepted) succeeded.push(t);

    if (onBatchProgress) {
      onBatchProgress({ listName, addedSoFar: succeeded.length, total: tracksToAdd.length });
    }

    if (accepted.length === 0) {
      if (batch.length > 1) {
        // 二分降级隔离坏曲
        limit = Math.max(1, Math.floor(batch.length / 2));
        continue;
      }
      // 单首仍失败：记录失败并跳过该首，不阻塞其余曲目
      const bad = batch[0];
      skippedKeys.add(bad.trackKey);
      failed.push({ track: bad, error: reqError || '服务端未接收该曲目' });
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
  let itemsSaved = false;
  let actualRemove = 0;
  let actualAdd = 0;
  let completedOps = 0;
  let likedCountBefore = 0;
  let likedCountAfter = 0;

  const updateTaskItem = (listId, patch) => {
    const idx = taskItems.findIndex((i) => i.id === `pl:${listId}`);
    if (idx >= 0) Object.assign(taskItems[idx], patch);
    taskHandle.update({
      progress: Math.min(99, Math.round((completedOps / totalOps) * 100)),
      subtitle: `清理 ${actualRemove}/${plannedRemoveCount} · 新增 ${actualAdd}/${plannedAddCount}`,
      items: taskItems.map((x) => ({ ...x })),
    });
  };

  await db.createSyncRun({
    runId,
    startedAt: Date.now(),
    status: 'running',
    likedCountBefore: plan.likedCountBefore || 0,
    plannedRemove: plannedRemoveCount,
    plannedAdd: plannedAddCount,
    summary: { playlists: involvedListIds.length },
  });

  try {
    // 0. 写入永久忽略清单（立即本地持久化）
    for (const ign of plan.ignoreEntries || []) {
      await db.addIgnoredTrack(ign.track, ign.reason || '用户标记仅留我喜欢');
      runItemsLog.push({
        runId, action: 'ignore', listId: '', listName: '',
        trackKey: ign.track.trackKey, track: ign.track, status: 'ok',
      });
    }

    // 1. 执行前快照漂移与熔断二次校验（TOCTOU 防护）
    const userId = await kugouClient.getCurrentUserId(signal);
    const catalog = await kugouClient.getAllUserPlaylists(signal);
    const { liked } = kugouClient.classifyOwnedPlaylists(catalog, userId, settings.prefix);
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
        if (!liveTrack) return false;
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
        onBatchProgress: ({ addedSoFar, total }) => {
          updateTaskItem(listId, { status: 'running', detail: `新增入库 ${addedSoFar}/${total}` });
        },
      });

      actualAdd += succeeded.length;
      completedOps += succeeded.length + failed.length;

      for (const t of succeeded) {
        runItemsLog.push({
          runId,
          action: 'add',
          listId,
          listName: group.listName,
          trackKey: t.trackKey,
          track: t,
          status: 'ok',
          error: '',
        });
      }
      for (const f of failed) {
        failedAdds.push({ listName: group.listName, ...f });
        runItemsLog.push({
          runId,
          action: 'add',
          listId,
          listName: group.listName,
          trackKey: f.track.trackKey,
          track: f.track,
          status: 'failed',
          error: f.error,
        });
      }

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
    await db.appendSyncRunItems(runItemsLog);
    itemsSaved = true;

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
      error: failedAdds.length ? `${failedAdds.length} 首曲目入库失败` : '',
    });

    taskHandle.finish('completed', {
      progress: 100,
      subtitle: `同步完成：清理 ${actualRemove} 条，新增 ${actualAdd} 条${failedAdds.length ? `，失败 ${failedAdds.length} 条` : ''}`,
      items: taskItems,
      actions: onNavigateDetail
        ? [{ id: 'detail', label: '查看结果', variant: 'ghost', closePanel: true, onClick: onNavigateDetail }]
        : [],
    });

    return { ok: true, runId, actualRemove, actualAdd, failedAdds, items: runItemsLog };
  } catch (err) {
    const isAborted = err?.name === 'AbortError' || signal.aborted;
    if (!itemsSaved) await db.appendSyncRunItems(runItemsLog).catch(() => {});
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
      const { succeeded } = await safeAddTracksToPlaylist({
        kugouClient,
        listId,
        listName: group.listName,
        tracksToAdd: group.tracks,
        likedKeySet: null, // 回滚原被删曲目时不限制红心
        settings,
        signal,
      });
      restoredAdd += succeeded.length;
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
