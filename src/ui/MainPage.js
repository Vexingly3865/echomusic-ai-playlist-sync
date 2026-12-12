import { editTargets, previewRemovals } from '../sync/preview.js';
import { DIMENSION_LABELS, VERSION_LABELS } from '../constants.js';
import { usageLabel } from '../classifier/batches.js';
import { createVirtualList } from './VirtualList.js';
import { createHealthPanel } from './HealthPanel.js';
import { createRunDetails, groupByTrack } from './RunDetails.js';

const RUN_STATUS = {
  completed: '已完成',
  partial: '部分完成',
  running: '整理中',
  aborted: '已中止',
  error: '失败',
};

function formatTime(ts) {
  if (!ts) return '-';
  const d = new Date(ts);
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function sourceBadgeLabel(source) {
  if (source === 'manual-memory') return '历史偏好';
  if (source === 'manual') return '手动调整';
  if (source === 'llm-cache') return 'AI 缓存';
  if (source === 'cloud-llm') return '云端 AI';
  if (source === 'local-llm') return '本机 AI';
  return '本地';
}

export function createMainPage(ctx, service, { openSettings }) {
  const { defineComponent, ref, computed, onMounted, h } = ctx.vue;
  const VirtualList = createVirtualList(ctx);
  const RunDetails = createRunDetails(ctx, service.db);

  return defineComponent({
    name: 'AiPlaylistSyncMainPage',
    setup() {
      // 主视图默认极简「一键整理」，历史记录独立轻量切换
      const viewMode = ref('home'); // 'home' | 'history'

      const auto = service.automation;
      const autoStatus = computed(() => auto?.state.value);
      const frontOpen = (value) => { if (auto) auto.frontOpen = value; };
      ctx.vue.onUnmounted?.(() => { frontOpen(false); });
      const busy = ref(false);
      const scanning = ref(false);
      const stopping = ref(false);
      const canResume = ref(false);
      let scanController;
      const statusText = ref('');
      const currentMode = ref('cloud');
      const snapshot = ref(null);
      const previewOpen = ref(false);
      const previewSubTab = ref('classify'); // 'classify' | 'cleanup'
      const organizeReport = ref(null);
      const historyRuns = ref([]);
      const latestRun = ref(null);
      const historyQuery = ref('');
      const onlyFailed = ref(false);
      const cursors = ref([]);
      const hasNextPage = ref(false);
      const historyLoading = ref(false);
      const pageSize = 20;
      let requestId = 0;
      let searchTimer;
      const expandedRunId = ref(null);
      const historyRevision = ref(0);
      const deletingKey = ref('');
      const reviewOnly = ref(false);
      const picked = ref(new Set());
      const batchTarget = ref('');
      const draftAvailable = ref(false);
      const discardPending = ref(false);
      const discardDraft = async () => {
        if (!discardPending.value) { discardPending.value = true; return; }
        busy.value = true;
        try {
          await service.discardCurrentDraft();
          draftAvailable.value = false;
          ctx.toast.info('已清除本机草稿');
        } catch {
          ctx.toast.danger('草稿未清除，请确认登录状态');
        } finally {
          busy.value = false;
          discardPending.value = false;
        }
      };
      const draftStatus = ref('');
      let draftChange = 0;
      const saveDraft = () => {
        const snap = snapshot.value;
        if (!snap || !service.drafts) return;
        const change = ++draftChange;
        draftStatus.value = '正在保存…';
        service.drafts.save(snap).then((saved) => {
          if (change !== draftChange) return;
          draftAvailable.value = saved;
          draftStatus.value = saved ? '草稿已保存在本机' : '';
        }).catch(() => { draftStatus.value = '草稿保存失败，请勿关闭预览'; });
      };
      const rejudging = ref(false);
      let rejudgeController;
      const canRejudge = (item) => !item.localUnhearted && !item.skipped && !item.ignorePermanent;
      const failedTracks = computed(() => (snapshot.value?.predictions || [])
        .filter((p) => p.requestFailed && !p.manuallyEdited && canRejudge(p)));
      const pendingReview = computed(() => (snapshot.value?.predictions || []).filter((p) => p.needsReview));
      const targetTab = ref('');
      const songQuery = ref('');
      const filteredSongs = computed(() => {
        const query = songQuery.value.trim().toLowerCase();
        const songs = reviewOnly.value ? pendingReview.value : snapshot.value?.predictions || [];
        if (!query) return songs;
        return songs.filter((item) => [item.feature.title, item.feature.artistText, item.track.name,
          ...(item.feature.singers || [])].some((value) => value?.toLowerCase().includes(query)));
      });
      const targets = computed(() => {
        const lists = new Map();
        for (const p of snapshot.value?.profiles || []) {
          if (p.enabled !== false) lists.set(String(p.listId), []);
        }
        for (const item of filteredSongs.value) {
          const existing = new Set(item.existingPlaylists.map((p) => String(p.listId)));
          for (const id of new Set(item.selectedListIds.map(String))) {
            if (!existing.has(id)) lists.get(id)?.push(item);
          }
        }
        return lists;
      });
      const visibleTracks = computed(() => targets.value.get(targetTab.value) || filteredSongs.value);
      const changeTarget = (id) => {
        if (targetTab.value === id) return;
        picked.value.clear();
        targetTab.value = id;
      };
      const selectable = computed(() => visibleTracks.value.filter(canRejudge));
      const selectedTracks = computed(() => selectable.value.filter((item) => picked.value.has(item.trackKey)));

      const refreshHistory = async () => {
        clearTimeout(searchTimer);
        const request = ++requestId;
        historyLoading.value = true;
        try {
          const filters = {
            query: historyQuery.value, failedOnly: onlyFailed.value,
            before: cursors.value[cursors.value.length - 1],
          };
          const runs = await service.db.getSyncRuns(pageSize + 1, filters);
          if (request !== requestId) return;
          historyRuns.value = runs.slice(0, pageSize);
          hasNextPage.value = runs.length > pageSize;
          if (!filters.before && !filters.query && !filters.failedOnly) latestRun.value = runs[0] || null;
          historyRevision.value++;
        } catch (err) {
          if (request === requestId) ctx.toast.danger(`读取整理记录失败：${err?.message || String(err)}`);
        } finally {
          if (request === requestId) historyLoading.value = false;
        }
      };

      const searchHistory = (delayed = false) => {
        clearTimeout(searchTimer);
        requestId++;
        expandedRunId.value = null;
        cursors.value = [];
        if (!delayed) return refreshHistory();
        historyLoading.value = true;
        searchTimer = setTimeout(refreshHistory, 220);
      };

      const turnPage = (forward) => {
        expandedRunId.value = null;
        if (forward) {
          const { startedAt, runId } = historyRuns.value[historyRuns.value.length - 1];
          cursors.value.push({ startedAt, runId });
        } else cursors.value.pop();
        return refreshHistory();
      };

      const loadInitial = async () => {
        try {
          const s = await service.db.getSettings();
          currentMode.value = s.classifierMode || 'cloud';
          await refreshHistory();
          if (service.hasCurrentDraft) draftAvailable.value = await service.hasCurrentDraft().catch(() => false);
          if (service.lastSnapshot) {
            snapshot.value = service.lastSnapshot;
          }
        } catch {
          // ignore
        }
      };

      onMounted(loadInitial);

      // ---------- 核心：一键整理（扫描差异 → 展示预览 → 确认后后台执行） ----------
      const handleScanPreview = async (full = false, restore = false, automatic = false) => {
        if (busy.value) return;
        busy.value = true;
        health.reset();
        frontOpen(false);
        batchTarget.value = '';
        discardPending.value = false;
        draftStatus.value = '';
        scanning.value = true;
        stopping.value = false;
        canResume.value = false;
        scanController = new AbortController();
        reviewOnly.value = false;
        targetTab.value = '';
        songQuery.value = '';
        picked.value.clear();
        organizeReport.value = null;
        previewOpen.value = false;
        statusText.value = '正在扫描红心变化并智能分类...';
        try {
          const s = await service.db.getSettings();
          currentMode.value = s.classifierMode || 'cloud';
          const res = automatic ? await auto.openPreview() : await service.scanAndPreview((msg) => {
            if (!stopping.value) statusText.value = msg;
          }, scanController.signal, { full, restore });
          snapshot.value = res;
          if (res.restored) {
            const { count, skipped } = res.restored;
            draftStatus.value = `已恢复 ${count} 项` + (skipped ? `，${skipped} 项已变化，未恢复` : '');
            ctx.toast.info(draftStatus.value);
          }
          if (res.diff.allRemovals.length === 0 && res.predictions.length === 0) {
            previewOpen.value = false;
            organizeReport.value = {
              status: 'noop',
              likedCount: res.liked.tracks.length,
              playlistCount: res.aiPlaylists.length,
            };
            ctx.toast.success('歌单已是最新状态，无需整理');
          } else {
            previewOpen.value = true;
            frontOpen(true);
            previewSubTab.value = res.predictions.length > 0 ? 'classify' : 'cleanup';
          }
        } catch (err) {
          if (err?.name === 'AbortError') {
            canResume.value = true;
            ctx.toast.info('已停止扫描，未修改歌单');
          } else ctx.toast.danger(`扫描失败：${err?.message || String(err)}`);
        } finally {
          scanning.value = false;
          stopping.value = false;
          scanController = null;
          busy.value = false;
          statusText.value = '';
        }
      };

      const togglePlaylistForPrediction = (item, prof) => {
        if (editTargets([item], prof, snapshot.value.profiles, 'toggle')) {
          picked.value.delete(item.trackKey);
          saveDraft();
        }
      };

      const batchEdit = (operation) => {
        const profiles = snapshot.value.profiles;
        const target = profiles.find((p) => p.listId === batchTarget.value);
        if (!target || busy.value) return;
        const count = editTargets([...selectedTracks.value], target, profiles, operation);
        if (count) {
          picked.value.clear();
          saveDraft();
          ctx.toast.info(`已调整 ${count} 首的推荐，请核对后确认执行`);
        } else ctx.toast.info('没有可调整的推荐，已有歌单归属保持不变');
      };

      const handleRejudge = async (items) => {
        if (busy.value || !items.length) return;
        busy.value = true;
        rejudging.value = true;
        rejudgeController = new AbortController();
        statusText.value = '正在准备重判…';
        try {
          const result = await service.reclassifyItemsWithLlm(items, {
            signal: rejudgeController.signal,
            onProgress: (done, total) => { statusText.value = `正在重判，已处理 ${done} / ${total} 首`; },
          });
          for (const key of result.updatedKeys) picked.value.delete(key);
          if (result.updated) saveDraft();
          const prefix = result.stopped ? '已停止，' : result.failure ? result.failure + '，' : '';
          const message = prefix + `已重判 ${result.updated} / ${items.length} 首`;
          if (result.updated === items.length) ctx.toast.success(message);
          else ctx.toast.warning(message + '，其余保留原推荐');
        } catch (err) {
          if (err?.name === 'AbortError') ctx.toast.info('已停止重判');
          else ctx.toast.danger(`重判失败：${err?.message || String(err)}`);
        } finally {
          busy.value = false;
          rejudging.value = false;
          rejudgeController = null;
          statusText.value = '';
        }
      };

      const handleDeleteGhostHeart = async (item) => {
        if (busy.value) return;
        busy.value = true;
        deletingKey.value = item.trackKey;
        try {
          await service.removeGhostLikedTrack(item.track);
          if (snapshot.value) {
            snapshot.value.predictions = snapshot.value.predictions.filter(
              (p) => p.trackKey !== item.trackKey
            );
          }
          ctx.toast.success(`已从云端『我喜欢』彻底移除《${item.feature.title}》`);
        } catch (err) {
          ctx.toast.danger(`云端取消红心失败：${err?.message || String(err)}`);
        } finally {
          deletingKey.value = '';
          busy.value = false;
        }
      };

      const removals = computed(() => snapshot.value ? previewRemovals(snapshot.value) : []);
      const pendingActionCounts = computed(() => {
        if (!snapshot.value) return { removals: 0, addEntries: 0, ignores: 0 };
        const removeCount = snapshot.value.diff.circuitBreaker.tripped
          ? 0
          : removals.value.filter((r) => r.selected).length;
        let addEntries = 0;
        let ignores = 0;
        for (const p of snapshot.value.predictions) {
          if (p.ignorePermanent) {
            ignores++;
            continue;
          }
          if (p.skipped || !p.selectedListIds.length) continue;
          const existingIds = new Set(p.existingPlaylists.map((e) => String(e.listId)));
          addEntries += p.selectedListIds.filter((id) => !existingIds.has(String(id))).length;
        }
        return { removals: removeCount, addEntries, ignores };
      });

      const finish = (res, likedCount, warnings) => {
        const songs = groupByTrack(res.items);
        const updatedPlaylists = new Set(
          res.items.filter((i) => i.status === 'ok' && (i.action === 'add' || i.action === 'remove'))
            .map((i) => String(i.listId))
        );
        // 只统计成功的实际变动。同一首歌写入多张歌单时，分别展示歌曲数与操作数。
        const added = songs.filter((s) => s.added.length).length;
        const removed = songs.filter((s) => s.removed.length).length;
        const ignored = songs.filter((s) => s.ignored).length;
        const failed = res.failedAdds.length;
        previewOpen.value = false;
        frontOpen(false);
        organizeReport.value = {
          runId: res.runId,
          status: failed ? 'partial' : 'completed',
          likedCount,
          playlistCount: updatedPlaylists.size,
          added, removed, ignored, failed,
          actualAdd: res.actualAdd,
          actualRemove: res.actualRemove,
          songs,
          expanded: false,
          warnings,
        };
        if (failed) ctx.toast.warning(`${failed} 条新增失败，请查看明细`);
        else ctx.toast.success('整理完成');
      };

      const health = createHealthPanel(ctx, service, {
        busy, statusText, refreshHistory, finish,
        resetHome: () => {
          previewOpen.value = false;
          organizeReport.value = null;
          snapshot.value = null;
          canResume.value = false;
          picked.value.clear();
        },
      });

      const handleConfirmPreviewExecute = async () => {
        if (!snapshot.value || busy.value) return;
        busy.value = true;
        statusText.value = '正在后台执行同步...';
        try {
          const snap = snapshot.value;
          const res = await service.runConfirmedSync();
          draftAvailable.value = false;
          draftStatus.value = '';
          finish(res, snap.liked.tracks.length, snap.warnings || []);
        } catch (err) {
          ctx.toast.danger(`同步失败：${err?.message || String(err)}`);
        } finally {
          busy.value = false;
          statusText.value = '';
          await refreshHistory();
        }
      };

      const handleHistoryAction = async (runId, action, key = null) => {
        if (busy.value) return;
        const retry = action === 'retry';
        busy.value = true;
        statusText.value = retry ? '正在核对最新歌单并重试失败项…' : '正在撤销歌单改动…';
        try {
          if (retry) {
            const res = await service.retryFailed(runId, key);
            const changed = res.actualAdd + res.actualRemove;
            const message = (changed ? `重试成功 ${changed} 条` : '本次没有写入改动') +
              (res.skipped ? `，已跳过 ${res.skipped} 条` : '') +
              (res.failedAdds.length ? `，仍失败 ${res.failedAdds.length} 条` : '');
            if (res.ok) ctx.toast.success(message);
            else ctx.toast.warning(message);
          } else {
            const res = await service.rollbackRun(runId, key);
            ctx.toast.success(`已撤销，恢复 ${res.restoredAdd} 条，移出 ${res.revertedRemove} 条`);
          }
        } catch (err) {
          ctx.toast.danger(`${retry ? '重试' : '撤销'}未完成：${err?.message || String(err)}`);
        } finally {
          // 部分完成也会改变可撤销的范围，丢弃旧预览并从数据库刷新状态。
          if (organizeReport.value?.runId === runId) organizeReport.value = null;
          health.reset();
          frontOpen(false);
          auto?.clear();
          snapshot.value = null;
          previewOpen.value = false;
          await refreshHistory();
          busy.value = false;
          statusText.value = '';
        }
      };

      const handleRollback = (runId, key = null) => handleHistoryAction(runId, 'undo', key);

      // ---------- 极简主视图渲染 ----------
      const renderHomeView = () => {
        const lastRun = latestRun.value;
        const rep = organizeReport.value;
        const snap = snapshot.value;
        const hasPreview = previewOpen.value || rep?.status === 'noop';
        const activity = [
          canResume.value ? '继续扫描可复用 24 小时内条件相同的有效推荐' : '',
          hasPreview && (snap?.cachedPlaylistCount || snap?.cachedPredictionCount)
            ? `本次复用 ${snap.cachedPlaylistCount} 张歌单 · ${snap.cachedPredictionCount} 首 AI 推荐` : '',
          usageLabel(canResume.value ? service.lastScanUsage : hasPreview ? snap?.usage : null),
        ].filter(Boolean).join(' · ');

        return h('div', { class: 'aips-home-wrap' }, [
          autoStatus.value ? h('div', { class: 'aips-auto-status', role: 'status' }, [
            h('span', null, autoStatus.value.message),
            autoStatus.value.pending ? h('button', {
              class: 'aips-btn aips-btn-sm aips-btn-primary', disabled: busy.value,
              onClick: () => handleScanPreview(false, false, true),
            }, '查看自动预览') : null,
            autoStatus.value.written ? h('button', {
              class: 'aips-btn aips-btn-sm', disabled: busy.value,
              onClick: () => { viewMode.value = 'history'; searchHistory(); },
            }, '查看记录') : null,
            h('button', {
              class: 'aips-btn aips-btn-sm', disabled: busy.value,
              onClick: () => autoStatus.value.busy ? auto.controller?.abort() : auto.clear(),
            }, autoStatus.value.busy ? '停止自动检查' : '关闭'),
          ]) : null,
          // 核心一键操作卡片
          h('section', { class: ['aips-hero-card', hasPreview || rep ? 'is-compact' : ''] }, [
            h('div', { class: 'aips-hero-title' }, '一键整理『我喜欢』分类歌单'),
            h(
              'p',
              { class: 'aips-hero-desc' },
              '自动扫描取消红心与新增红心并智能归类，预览确认后在后台安全同步，同时保护年代歌单开头顺序'
            ),
            h('div', { class: 'aips-hero-actions' }, [
              h(
                'button',
                {
                  type: 'button', class: 'aips-btn aips-btn-primary aips-btn-hero',
                  disabled: !!autoStatus.value?.busy || stopping.value || (busy.value && !scanning.value),
                  onClick: () => {
                    if (!scanning.value) return handleScanPreview(false);
                    stopping.value = true;
                    statusText.value = '正在停止扫描…';
                    scanController?.abort();
                  },
                },
                stopping.value ? '正在停止…' : scanning.value ? '停止扫描' : canResume.value ? '继续扫描' : '一键整理歌单'
              ),
              h('button', {
                class: 'aips-btn aips-btn-hero-sub', disabled: busy.value || !!autoStatus.value?.busy,
                title: '重新读取全部歌单，为待分类曲目重新生成推荐',
                onClick: () => handleScanPreview(true),
              }, '完整扫描'),
              draftAvailable.value && !previewOpen.value ? h('button', {
                class: 'aips-btn aips-btn-hero-sub', disabled: busy.value || !!autoStatus.value?.busy,
                title: '重新核对歌单后恢复最近 24 小时内的手动调整，可能重新请求模型',
                onClick: () => handleScanPreview(false, true),
              }, '恢复草稿') : null,
              draftAvailable.value && !previewOpen.value ? h('button', {
                class: 'aips-btn aips-btn-hero-sub', disabled: busy.value, onClick: discardDraft,
                onBlur: () => { discardPending.value = false; },
              }, discardPending.value ? '确认丢弃' : '丢弃草稿') : null,
              h('button', {
                class: 'aips-btn aips-btn-hero-sub', disabled: !!autoStatus.value?.busy || (busy.value && !health.checking.value),
                onClick: health.checking.value ? health.stop : health.start,
              }, health.checking.value ? '停止检查' : '歌单体检'),
            ]),
            !busy.value && activity ? h('div', { class: 'aips-text-xs aips-muted aips-mt-12' }, activity) : null,
            statusText.value
              ? h('div', { class: 'aips-status-line aips-mt-12' }, statusText.value)
              : lastRun && !rep && !previewOpen.value
                ? h(
                    'div',
                    { class: 'aips-text-xs aips-muted aips-mt-12' },
                    `上次整理：${formatTime(lastRun.startedAt)} · 红心 ${lastRun.likedCountAfter || lastRun.likedCountBefore} 首 · 清理 ${lastRun.actualRemove} / 新增 ${lastRun.actualAdd}`
                  )
                : null,
          ]),

          health.render(),
          rep ? renderOrganizeReport(rep) : null,

          // 按需展开的简洁预览确认区
          previewOpen.value && snapshot.value ? renderSimplePreview() : null,
        ]);
      };

      const reportIcon = (path, size = 16) => h('svg', {
        viewBox: '0 0 24 24', width: size, height: size, fill: 'none', stroke: 'currentColor',
        'stroke-width': 2, 'stroke-linecap': 'round', 'stroke-linejoin': 'round', 'aria-hidden': 'true',
      }, [h('path', { d: path })]);

      const renderOrganizeReport = (rep) => {
        const noChanges = rep.status === 'noop' || !rep.songs?.length;
        const partial = rep.status === 'partial';
        const canUndo = rep.actualAdd > 0 || rep.actualRemove > 0;
        let title = noChanges ? '无需整理' : '整理完成';
        if (partial) title = canUndo || rep.ignored ? '部分完成' : '新增失败';
        const subtitle = [
          `「我喜欢」${rep.likedCount.toLocaleString('zh-CN')} 首`,
          rep.status === 'noop' ? `已核对 ${rep.playlistCount} 张歌单` : null,
          canUndo ? `已更新 ${rep.playlistCount} 张歌单` : null,
        ].filter(Boolean).join(' · ');

        const stat = (label, count, tone, entries = count) => count
          ? h('span', { class: ['aips-report-stat', `is-${tone}`] }, [
              label, h('strong', null, String(count)), tone === 'failed' ? '条' : '首',
              entries !== count ? h('span', { class: 'aips-muted aips-text-xs' }, `（共 ${entries} 条记录）`) : null,
            ])
          : null;

        return h('section', { class: 'aips-card aips-report', key: rep.runId || 'noop' }, [
          h('div', { class: 'aips-report-header' }, [
            h('div', { class: 'aips-report-heading', role: 'status' }, [
              h('span', { class: ['aips-report-mark', partial ? 'is-partial' : ''] }, [
                reportIcon(partial ? 'M12 6v7m0 4v.1' : 'm5 12 4 4L19 6', 21),
              ]),
              h('div', null, [
                h('h3', { class: 'aips-title' }, title),
                h('div', { class: 'aips-text-xs aips-muted aips-mt-2' }, subtitle),
              ]),
            ]),
            !noChanges ? h('button', {
              type: 'button', class: 'aips-btn aips-report-toggle', 'aria-expanded': rep.expanded,
              onClick: () => { rep.expanded = !rep.expanded; },
            }, [rep.expanded ? '收起明细' : '查看明细', reportIcon('m6 9 6 6 6-6')]) : null,
          ]),
          !noChanges ? h('div', { class: 'aips-report-summary' }, [
            h('div', { class: 'aips-report-stats' }, [
              stat('新增', rep.added, 'added', rep.actualAdd),
              stat('移出', rep.removed, 'removed', rep.actualRemove),
              stat('永久忽略', rep.ignored, 'ignored'),
              stat('新增失败', rep.failed, 'failed'),
            ]),
            canUndo ? h('button', {
              type: 'button', class: 'aips-btn aips-report-undo', disabled: busy.value,
              onClick: () => handleRollback(rep.runId),
            }, [reportIcon('M9 5 4 10l5 5M4 10h10a6 6 0 0 1 6 6v3'), '撤销本次整理']) : null,
          ]) : null,
          rep.warnings?.length ? h('details', { class: 'aips-report-warnings' }, [
            h('summary', null, `${rep.warnings.length} 条分类提示`),
            ...rep.warnings.map((w) => h('div', { class: 'aips-mt-6' }, w)),
          ]) : null,
          rep.expanded ? h(RunDetails, { run: rep }) : null,
        ]);
      };

      const renderTargetTabs = () => {
        const tabs = [{ id: '', name: '全部', count: filteredSongs.value.length }];
        for (const p of snapshot.value.profiles) {
          const id = String(p.listId);
          if (!targets.value.has(id)) continue;
          tabs.push({ id, name: p.name.replace(/^【AI】\s*/, '') || p.name, count: targets.value.get(id).length });
        }
        const switchByKey = (event, index) => {
          const next = { ArrowLeft: index - 1, ArrowRight: index + 1, Home: 0, End: tabs.length - 1 }[event.key];
          if (!Number.isInteger(next)) return;
          event.preventDefault();
          const position = (next + tabs.length) % tabs.length;
          changeTarget(tabs[position].id);
          event.currentTarget.parentElement.children[position].focus();
        };
        return h('div', { class: 'aips-target-tabs', role: 'tablist', 'aria-label': '按推荐歌单查看' },
          tabs.map(({ id, name, count }, index) => h('button', {
            type: 'button', role: 'tab', class: 'aips-target-tab', key: id, title: name,
            'aria-selected': targetTab.value === id, tabindex: targetTab.value === id ? 0 : -1,
            disabled: busy.value, onClick: () => changeTarget(id), onKeydown: (e) => switchByKey(e, index),
          }, [h('span', null, name), h('span', { class: 'aips-tab-count' }, String(count))])));
      };

      const renderReviewBar = () => {
        const count = selectedTracks.value.length;
        const all = count > 0 && count === selectable.value.length;
        return h('div', { class: 'aips-review-bar' }, [
          renderTargetTabs(),
          h('div', { class: 'aips-row-gap' }, [
            h('input', {
              class: 'aips-input aips-input-sm aips-song-query', type: 'search',
              'aria-label': '搜索歌名或歌手', placeholder: '搜索歌名或歌手', value: songQuery.value,
              disabled: busy.value,
              onInput: (e) => { picked.value.clear(); songQuery.value = e.target.value; },
            }),
            h('button', {
              class: ['aips-btn aips-btn-sm', reviewOnly.value ? 'aips-btn-primary' : ''],
              'aria-pressed': reviewOnly.value, disabled: busy.value,
              onClick: () => { picked.value.clear(); reviewOnly.value = !reviewOnly.value; },
            }, reviewOnly.value ? '查看全部' : `只看待确认（${pendingReview.value.length}）`),
            h('label', { class: 'aips-row-gap aips-pick' }, [
              h('input', {
                type: 'checkbox', checked: all, indeterminate: count > 0 && !all,
                disabled: busy.value || !selectable.value.length,
                onChange: (e) => {
                  picked.value = new Set(e.target.checked ? selectable.value.map((p) => p.trackKey) : []);
                },
              }),
              '全选可调整歌曲',
            ]),
            rejudging.value
              ? h('button', { class: 'aips-btn aips-btn-sm', onClick: () => rejudgeController?.abort() }, '停止重判')
              : h('button', {
                  class: 'aips-btn aips-btn-sm', disabled: busy.value || !count,
                  onClick: () => handleRejudge(selectedTracks.value),
                }, `批量重判（${count}）`),
          ]),
          count && !rejudging.value ? h('div', { class: 'aips-row-gap aips-batch-edit' }, [
            h('select', {
              'aria-label': '批量调整目标歌单', class: 'aips-input aips-input-sm', value: batchTarget.value,
              disabled: busy.value, onChange: (e) => { batchTarget.value = e.target.value; },
            }, [
              h('option', { value: '', disabled: true }, '选择目标歌单'),
              ...snapshot.value.profiles.filter((p) => p.enabled !== false).map((p) =>
                h('option', { value: p.listId }, p.name + (p.isExclusive ? '（独占）' : ''))),
            ]),
            ...[['add', '添加推荐'], ['remove', '取消推荐']].map(([op, title]) => h('button', {
              type: 'button', class: 'aips-btn aips-btn-sm', disabled: busy.value || !batchTarget.value,
              onClick: () => batchEdit(op),
            }, title)),
            h('span', { class: 'aips-text-xs aips-muted' }, '独占与普通推荐互斥'),
          ]) : null,
          h('div', { class: 'aips-muted aips-text-xs', role: 'status' },
            rejudging.value ? statusText.value : '勾选用于批量调整或重判。确认执行包含所有选项卡中未跳过的改动。'),
        ]);
      };

      const renderRows = (items, kind, renderRow) => {
        if (items.length <= 60 || typeof ResizeObserver === 'undefined') {
          return h('div', {
            class: 'aips-stack', role: 'tabpanel', style: kind === 'cleanup' ? 'gap: 4px;' : null,
          }, items.map(renderRow));
        }
        // 切换选项卡或筛选词时从列表顶部开始，手动编辑或勾选时保持滚动位置。
        const key = JSON.stringify([kind, targetTab.value, songQuery.value, reviewOnly.value]);
        return h(VirtualList, { key, items, kind, renderRow });
      };

      const renderSimplePreview = () => {
        const snap = snapshot.value;
        const enabledProfiles = snap.profiles.filter((p) => p.enabled !== false);
        const dimOrder = ['scene', 'era', 'exclusive', 'other'];
        const groupedProfiles = dimOrder
          .map((dim) => ({
            dim,
            label: DIMENSION_LABELS[dim] || dim,
            list: enabledProfiles.filter((p) => (p.isExclusive ? 'exclusive' : p.dimensionGroup || 'scene') === dim),
          }))
          .filter((g) => g.list.length > 0);
        const counts = pendingActionCounts.value;

        return h('section', { class: 'aips-card aips-preview' }, [
          h('div', { class: 'aips-preview-tools' }, [
            h('div', { class: 'aips-card-header' }, [
              h('div', { class: 'aips-row-gap' }, [
                h(
                  'button',
                  {
                    class: ['aips-subtab', previewSubTab.value === 'classify' ? 'is-active' : ''],
                    onClick: () => (previewSubTab.value = 'classify'),
                  },
                  `待归类 (${snap.predictions.length})`
                ),
                h(
                  'button',
                  {
                    class: ['aips-subtab', previewSubTab.value === 'cleanup' ? 'is-active' : ''],
                    disabled: busy.value,
                    onClick: () => (previewSubTab.value = 'cleanup'),
                  },
                  `待清理 (${removals.value.length})`
                ),
              ]),
              h('div', { class: 'aips-row-gap' }, [
                draftStatus.value ? h('span', { class: 'aips-muted aips-text-xs' }, draftStatus.value) : null,
                h('button', { class: 'aips-btn aips-btn-sm', disabled: busy.value, onClick: () => { previewOpen.value = false; frontOpen(false); } }, '关闭预览'),
                h(
                  'button',
                  {
                    class: 'aips-btn aips-btn-sm aips-btn-primary',
                    disabled: busy.value || (counts.removals === 0 && counts.addEntries === 0 && counts.ignores === 0),
                    onClick: handleConfirmPreviewExecute,
                  },
                  `确认执行（删 ${counts.removals} / 加 ${counts.addEntries}）`
                ),
              ]),
            ]),

            previewSubTab.value === 'classify' && snap.predictions.length ? renderReviewBar() : null,
          ]),
          snap.diff.circuitBreaker.tripped
            ? h('div', { class: 'aips-alert aips-alert-danger aips-mb-8' }, `⚠️ ${snap.diff.circuitBreaker.reason}`)
            : null,
          snap.warnings?.length ? h('div', { class: 'aips-alert aips-alert-warn aips-mb-8' }, [
            h('details', null, [
              h('summary', null, `扫描时有 ${snap.warnings.length} 条分类提示`),
              ...snap.warnings.map((w) => h('div', { class: 'aips-mt-6' }, w)),
            ]),
            failedTracks.value.length ? h('button', {
              class: 'aips-btn aips-btn-sm aips-mt-6', disabled: busy.value,
              onClick: () => handleRejudge(failedTracks.value),
            }, `重试全部失败项（${failedTracks.value.length}）`) : null,
          ]) : null,

          previewSubTab.value === 'classify'
            ? visibleTracks.value.length === 0
              ? h('p', { class: 'aips-muted aips-text-sm', role: 'tabpanel' },
                  targetTab.value || songQuery.value.trim() ? '当前条件下没有匹配的歌曲。' :
                    reviewOnly.value ? '没有待确认的歌曲。' : '没有待归类的新增红心歌曲。')
              : renderRows(visibleTracks.value, 'classify', (item) => {
                    const f = item.feature;
                    return h(
                      'div',
                      {
                        key: item.trackKey,
                        class: ['aips-track-card', item.skipped || item.ignorePermanent ? 'is-dimmed' : '',
                          item.needsReview ? 'is-review' : '', picked.value.has(item.trackKey) ? 'is-picked' : ''],
                      },
                      [
                        h('div', { class: 'aips-track-top' }, [
                          h('div', { class: 'aips-track-title-row' }, [
                            h('input', {
                              type: 'checkbox', class: 'aips-track-pick', 'aria-label': '选择歌曲 ' + (f.title || item.track.name),
                              checked: picked.value.has(item.trackKey), disabled: busy.value || !canRejudge(item),
                              onChange: (e) => {
                                if (e.target.checked) picked.value.add(item.trackKey);
                                else picked.value.delete(item.trackKey);
                              },
                            }),
                            h('strong', { class: 'aips-track-name' }, f.title || item.track.name),
                            item.needsReview && !item.localUnhearted ? h('span', { class: 'aips-badge aips-badge-warn' }, '待确认') : null,
                            h('span', { class: 'aips-text-xs aips-muted' }, f.artistText),
                            item.localUnhearted
                              ? h('span', { class: 'aips-badge aips-badge-danger' }, '本地已取消红心（云端残留）')
                              : h('span', { class: 'aips-badge' }, sourceBadgeLabel(item.source)),
                            ...f.versionTags.map((vt) => h('span', { class: 'aips-badge aips-badge-warn' }, VERSION_LABELS[vt] || vt)),
                          ]),
                          h('div', { class: 'aips-row-gap aips-shrink-0' }, [
                            item.localUnhearted
                              ? h(
                                  'button',
                                  {
                                    class: 'aips-btn aips-btn-xs aips-btn-danger',
                                    disabled: busy.value,
                                    onClick: () => handleDeleteGhostHeart(item),
                                  },
                                  deletingKey.value === item.trackKey ? '删除中...' : '同步删除云端红心'
                                )
                              : null,
                            h(
                              'button',
                              {
                                class: 'aips-btn aips-btn-xs',
                                disabled: busy.value || !canRejudge(item),
                                onClick: () => handleRejudge([item]),
                              },
                              '重判'
                            ),
                            h(
                              'button',
                              {
                                class: ['aips-btn aips-btn-xs', item.skipped ? 'aips-btn-primary' : ''],
                                disabled: busy.value,
                                onClick: () => {
                                  picked.value.delete(item.trackKey);
                                  item.skipped = !item.skipped;
                                  if (item.skipped) item.ignorePermanent = false;
                                  saveDraft();
                                },
                              },
                              item.skipped ? '已跳过' : '跳过'
                            ),
                            h(
                              'button',
                              {
                                class: ['aips-btn aips-btn-xs', item.ignorePermanent ? 'aips-btn-danger' : ''],
                                disabled: busy.value,
                                onClick: () => {
                                  picked.value.delete(item.trackKey);
                                  item.ignorePermanent = !item.ignorePermanent;
                                  if (item.ignorePermanent) item.skipped = false;
                                  saveDraft();
                                },
                              },
                              item.ignorePermanent ? '已忽略' : '永久忽略'
                            ),
                          ]),
                        ]),
                        h(
                          'div',
                          { class: 'aips-dim-picker' },
                          groupedProfiles.map((group) =>
                            h('div', { class: 'aips-dim-row', key: group.dim }, [
                              h('span', { class: 'aips-dim-label' }, group.label),
                              h(
                                'div',
                                { class: 'aips-chip-wrap' },
                                group.list.map((prof) => {
                                  const selected = item.selectedListIds.includes(String(prof.listId));
                                  const alreadyIn = item.existingPlaylists.some((ep) => String(ep.listId) === String(prof.listId));
                                  return h(
                                    'button',
                                    {
                                      type: 'button',
                                      class: [
                                        'aips-tag-btn',
                                        selected ? 'is-selected' : '',
                                        alreadyIn ? 'is-existing' : '',
                                        prof.isExclusive ? 'is-exclusive' : '',
                                      ],
                                      disabled: busy.value || alreadyIn || !canRejudge(item),
                                      onClick: () => togglePlaylistForPrediction(item, prof),
                                    },
                                    `${prof.name.replace(/^【AI】/, '')}${alreadyIn ? '(已有)' : ''}`
                                  );
                                })
                              ),
                            ])
                          )
                        ),
                      ]
                    );
                  })
            : removals.value.length === 0
              ? h('p', { class: 'aips-muted aips-text-sm' }, '没有需要清理的曲目。')
              : renderRows(removals.value, 'cleanup', (rm) =>
                    h('label', { class: 'aips-inline-row aips-check-row', key: rm.id }, [
                      h('div', { class: 'aips-row-gap' }, [
                        h('input', {
                          type: 'checkbox',
                          checked: !snap.diff.circuitBreaker.tripped && rm.selected,
                          disabled: busy.value || snap.diff.circuitBreaker.tripped,
                          onChange: (e) => { rm.selected = e.target.checked; saveDraft(); },
                        }),
                        h('span', { class: 'aips-badge aips-badge-danger' }, rm.listName),
                        h('span', { class: 'aips-text-sm' }, rm.track.name),
                      ]),
                      h('span', { class: 'aips-text-xs aips-muted' }, rm.reasonText),
                    ])
                  ),
        ]);
      };

      // ---------- 整理记录与一键撤销视图 ----------
      const renderHistoryRun = (run) => {
        const expanded = expandedRunId.value === run.runId;
        const recovered = run.retried && !run.failed && run.status === 'partial';
        const badge = recovered || run.status === 'completed' ? 'new' : run.status === 'error' ? 'danger' : 'warn';
        const undoLabel = run.undone ? (run.undoable ? '部分撤销' : '已撤销') : '';
        const canEdit = run.status !== 'running';
        return h('tbody', { key: run.runId }, [
          h('tr', { class: expanded ? 'aips-history-selected' : '' }, [
            h('td', { class: 'aips-text-xs' }, formatTime(run.startedAt)),
            h('td', null, [
              h('span', { class: ['aips-badge', `aips-badge-${badge}`] }, recovered ? '已重试' : RUN_STATUS[run.status] || run.status),
              undoLabel ? h('div', { class: 'aips-muted aips-text-xs aips-mt-2' }, undoLabel) : null,
            ]),
            h('td', null, String(run.likedCountAfter || run.likedCountBefore)),
            h('td', null, [
              run.summary?.automatic ? h('span', { class: 'aips-muted aips-text-xs' }, '自动新增 · ') : null,
              run.summary?.audit ? h('span', { class: 'aips-muted aips-text-xs' }, 'AI 复查 · ') : null,
              run.summary?.retryOf ? h('span', { class: 'aips-muted aips-text-xs' }, '重试 · ') : null,
              `移出 ${run.actualRemove} / 新增 ${run.actualAdd}`,
              run.failed ? h('div', { class: 'aips-text-danger aips-text-xs' }, `失败 ${run.failed} 条`) : null,
              run.retried ? h('div', { class: 'aips-text-xs aips-muted' }, `重试成功 ${run.retried} 条`) : null,
            ]),
            h('td', null, [
              h('div', { class: 'aips-row-gap' }, [
                h('button', {
                  type: 'button',
                  class: 'aips-btn aips-btn-xs aips-history-toggle',
                  'aria-expanded': expanded,
                  onClick: () => { expandedRunId.value = expanded ? null : run.runId; },
                }, expanded ? '收起改动' : '查看改动'),
                h('button', {
                  type: 'button',
                  class: 'aips-btn aips-btn-xs',
                  disabled: busy.value || !canEdit || !run.undoable,
                  onClick: () => handleRollback(run.runId),
                }, run.undone ? (run.undoable ? '撤销剩余' : '已撤销') : '撤销此批次'),
              ]),
            ]),
          ]),
          expanded
            ? h('tr', null, [
                h('td', { colspan: 5, class: 'aips-history-detail' }, [
                  h(RunDetails, {
                    key: historyRevision.value, run, busy: busy.value,
                    undoTrack: canEdit ? (key) => handleRollback(run.runId, key) : undefined,
                    retry: canEdit ? (id) => handleHistoryAction(run.runId, 'retry', id) : undefined,
                  }),
                ]),
              ])
            : null,
        ]);
      };

      const renderHistoryView = () =>
        h('div', { class: 'aips-home-wrap' }, [
          h('section', { class: 'aips-card' }, [
            h('div', { class: 'aips-card-header' }, [
              h('h3', { class: 'aips-title' }, '历史整理记录'),
              h('button', {
                class: 'aips-btn aips-btn-sm', disabled: busy.value || historyLoading.value, onClick: refreshHistory,
              }, '刷新'),
            ]),
            h('div', { class: 'aips-row-gap aips-history-search' }, [
              h('input', {
                type: 'search', class: 'aips-input aips-input-sm', value: historyQuery.value,
                'aria-label': '搜索全部整理记录', placeholder: '搜索歌名、歌手、歌单或日期',
                onInput: (e) => { historyQuery.value = e.target.value; searchHistory(true); },
                onKeydown: (e) => { if (e.key === 'Enter' && !e.isComposing) searchHistory(); },
              }),
              h('button', {
                type: 'button', 'aria-pressed': onlyFailed.value,
                class: ['aips-btn aips-btn-sm', onlyFailed.value ? 'aips-btn-primary' : ''],
                onClick: () => { onlyFailed.value = !onlyFailed.value; return searchHistory(); },
              }, '仅有失败项'),
            ]),
            busy.value || historyLoading.value
              ? h('div', { class: 'aips-muted aips-text-xs', role: 'status' }, statusText.value || '正在读取记录…') : null,
            historyRuns.value.length === 0
              ? h('p', { class: 'aips-muted aips-text-sm' }, historyQuery.value || onlyFailed.value ? '没有匹配的记录。' : '尚无整理记录。')
              : h('table', { class: 'aips-table aips-history-table' }, [
                  h('thead', null, [
                    h('tr', null, [
                      h('th', null, '时间'),
                      h('th', null, '状态'),
                      h('th', null, '红心数'),
                      h('th', null, '歌单变动'),
                      h('th', null, '操作'),
                    ]),
                  ]),
                  ...historyRuns.value.map(renderHistoryRun),
                ]),
            cursors.value.length || hasNextPage.value ? h('div', { class: 'aips-row-gap aips-change-pages' }, [
              h('button', { class: 'aips-btn aips-btn-xs', disabled: busy.value || historyLoading.value || !cursors.value.length,
                onClick: () => turnPage(false) }, '较新记录'),
              h('span', { class: 'aips-muted aips-text-xs' }, `第 ${cursors.value.length + 1} 页`),
              h('button', { class: 'aips-btn aips-btn-xs', disabled: busy.value || historyLoading.value || !hasNextPage.value,
                onClick: () => turnPage(true) }, '更早记录'),
            ]) : null,
          ]),
        ]);

      return () => {
        const modeLabel = currentMode.value === 'local' ? '纯本地' : '大模型 AI';
        return h('div', { class: 'aips-page' }, [
          // 极简顶栏
          h('header', { class: 'aips-header' }, [
            h('div', { class: 'aips-row-gap' }, [
              h('h2', { class: 'aips-page-title' }, 'AI 歌单同步'),
              h('span', { class: 'aips-badge aips-badge-primary' }, modeLabel),
            ]),
            h('div', { class: 'aips-row-gap' }, [
              h(
                'button',
                {
                  class: 'aips-btn aips-btn-sm',
                  onClick: () => {
                    viewMode.value = viewMode.value === 'home' ? 'history' : 'home';
                    if (viewMode.value === 'history' && autoStatus.value?.written) searchHistory();
                    if (viewMode.value === 'home') {
                      historyQuery.value = '';
                      onlyFailed.value = false;
                      searchHistory();
                    }
                  },
                },
                viewMode.value === 'home' ? '整理记录' : '← 返回一键整理'
              ),
              h('button', { class: 'aips-btn aips-btn-sm', onClick: openSettings }, '设置'),
            ]),
          ]),

          h('main', { class: 'aips-body' }, [
            viewMode.value === 'home' ? renderHomeView() : renderHistoryView(),
          ]),
        ]);
      };
    },
  });
}
