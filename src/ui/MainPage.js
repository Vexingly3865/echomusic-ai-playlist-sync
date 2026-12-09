import { DIMENSION_LABELS } from '../constants.js';

function formatTime(ts) {
  if (!ts) return '-';
  const d = new Date(ts);
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function sourceBadgeLabel(source) {
  if (source === 'cloud-llm') return '云端 AI';
  if (source === 'local-llm') return '本机 AI';
  if (source === 'local-rule') return '规则';
  return '本地';
}

export function createMainPage(ctx, service, { openSettings }) {
  const { defineComponent, ref, reactive, computed, onMounted, h } = ctx.vue;

  return defineComponent({
    name: 'AiPlaylistSyncMainPage',
    setup() {
      // 主视图默认极简「一键整理」，低频能力收进「更多工具」
      const viewMode = ref('home'); // 'home' | 'tools'
      const activeTool = ref('history'); // 'history' | 'backfill' | 'dedup' | 'inbox'

      const busy = ref(false);
      const statusText = ref('');
      const currentMode = ref('cloud');
      const snapshot = ref(null);
      const previewOpen = ref(false);
      const previewSubTab = ref('classify'); // 'classify' | 'cleanup'
      const organizeReport = ref(null);
      const historyRuns = ref([]);
      const reclassifyingKey = ref('');

      // 更多工具状态
      const newPlForm = reactive({ name: '', dimensionGroup: 'scene', isExclusive: false, description: '' });
      const backfillTargetId = ref('');
      const backfillUseLlm = ref(false);
      const backfillResult = ref(null);
      const dupReport = ref(null);
      const inboxState = ref(null);
      const toolboxBusy = ref(false);

      const loadInitial = async () => {
        try {
          const s = await service.db.getSettings();
          currentMode.value = s.classifierMode || 'cloud';
          historyRuns.value = await service.db.getSyncRuns(20);
          if (service.lastSnapshot) {
            snapshot.value = service.lastSnapshot;
            if (!backfillTargetId.value && snapshot.value.aiPlaylists.length > 0) {
              backfillTargetId.value = snapshot.value.aiPlaylists[0].listId;
            }
          }
        } catch {
          // ignore
        }
      };

      onMounted(loadInitial);

      // ---------- 核心：一键整理 ----------
      const handleOneClickOrganize = async () => {
        busy.value = true;
        previewOpen.value = false;
        organizeReport.value = null;
        statusText.value = '正在检查红心与歌单变化...';
        try {
          const s = await service.db.getSettings();
          currentMode.value = s.classifierMode || 'cloud';
          const res = await service.oneClickOrganize((msg) => {
            statusText.value = msg;
          });
          snapshot.value = res.snapshot;
          organizeReport.value = res;
          if (!backfillTargetId.value && res.snapshot?.aiPlaylists?.length) {
            backfillTargetId.value = res.snapshot.aiPlaylists[0].listId;
          }
          historyRuns.value = await service.db.getSyncRuns(20);

          if (res.status === 'noop') {
            ctx.toast.success('歌单已是最新状态，无需整理');
          } else if (res.status === 'blocked') {
            ctx.toast.warning('触发防误清空安全保护，已暂停执行');
          } else {
            ctx.toast.success(`一键整理完成：清理 ${res.actualRemove} 条，新增 ${res.actualAdd} 条`);
          }
        } catch (err) {
          ctx.toast.danger(`整理失败：${err?.message || String(err)}`);
          historyRuns.value = await service.db.getSyncRuns(20);
        } finally {
          busy.value = false;
          statusText.value = '';
        }
      };

      // ---------- 可选：先预览再确认 ----------
      const handleScanPreview = async () => {
        busy.value = true;
        organizeReport.value = null;
        statusText.value = '正在只读扫描变更...';
        try {
          const s = await service.db.getSettings();
          currentMode.value = s.classifierMode || 'cloud';
          const res = await service.scanAndPreview((msg) => {
            statusText.value = msg;
          });
          snapshot.value = res;
          if (!backfillTargetId.value && res.aiPlaylists.length > 0) {
            backfillTargetId.value = res.aiPlaylists[0].listId;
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
            previewSubTab.value = res.predictions.length > 0 ? 'classify' : 'cleanup';
          }
        } catch (err) {
          ctx.toast.danger(`扫描失败：${err?.message || String(err)}`);
        } finally {
          busy.value = false;
          statusText.value = '';
        }
      };

      const togglePlaylistForPrediction = (item, prof) => {
        const id = String(prof.listId);
        const cur = new Set(item.selectedListIds.map(String));
        const profileById = new Map((snapshot.value?.profiles || []).map((p) => [String(p.listId), p]));

        if (cur.has(id)) {
          cur.delete(id);
        } else if (prof.isExclusive) {
          cur.clear();
          cur.add(id);
        } else {
          for (const existingId of [...cur]) {
            if (profileById.get(existingId)?.isExclusive) cur.delete(existingId);
          }
          cur.add(id);
        }
        item.selectedListIds = [...cur];
        item.skipped = false;
        item.ignorePermanent = false;
      };

      const handleReclassifyOne = async (item) => {
        reclassifyingKey.value = item.trackKey;
        try {
          const { updated } = await service.reclassifyItemsWithLlm([item]);
          if (updated > 0) ctx.toast.success(`已用大模型重新判定《${item.feature.title}》`);
        } catch (err) {
          ctx.toast.danger(`重判失败：${err?.message || String(err)}`);
        } finally {
          reclassifyingKey.value = '';
        }
      };

      const pendingActionCounts = computed(() => {
        if (!snapshot.value) return { removals: 0, addEntries: 0, ignores: 0 };
        const removals = snapshot.value.diff.circuitBreaker.tripped
          ? 0
          : snapshot.value.diff.allRemovals.filter((r) => r.selected).length;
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
        return { removals, addEntries, ignores };
      });

      const handleConfirmPreviewExecute = async () => {
        if (!snapshot.value) return;
        busy.value = true;
        statusText.value = '正在后台执行同步...';
        try {
          const snap = snapshot.value;
          const profileById = new Map(snap.profiles.map((p) => [String(p.listId), p]));
          const activePredictions = snap.predictions.filter(
            (p) => !p.skipped && !p.ignorePermanent && p.selectedListIds?.length > 0
          );
          const removedDetails = snap.diff.circuitBreaker.tripped
            ? []
            : snap.diff.allRemovals
                .filter((r) => r.selected)
                .map((r) => ({ name: r.track.name, listName: r.listName, reasonText: r.reasonText }));

          const res = await service.runConfirmedSync();
          const addedDetails = activePredictions.map((item) => {
            const existingIds = new Set(item.existingPlaylists.map((e) => String(e.listId)));
            const newlyAdded = item.selectedListIds
              .filter((id) => !existingIds.has(String(id)))
              .map((id) => profileById.get(String(id)))
              .filter(Boolean);
            return {
              trackKey: item.trackKey,
              title: item.feature.title || item.track.name,
              artist: item.feature.artistText || '',
              sceneNames: newlyAdded.filter((p) => !p.isExclusive && (p.dimensionGroup || 'scene') === 'scene').map((p) => p.name),
              eraNames: newlyAdded.filter((p) => !p.isExclusive && p.dimensionGroup === 'era').map((p) => p.name),
              otherNames: newlyAdded.filter((p) => p.isExclusive || !['scene', 'era'].includes(p.dimensionGroup || 'scene')).map((p) => p.name),
              source: item.source,
            };
          });

          previewOpen.value = false;
          organizeReport.value = {
            status: 'done',
            runId: res.runId,
            likedCount: snap.liked.tracks.length,
            actualRemove: res.actualRemove,
            actualAdd: res.actualAdd,
            failedCount: (res.failedAdds || []).length,
            addedDetails,
            removedDetails,
            warnings: snap.warnings || [],
            finishedAt: Date.now(),
          };
          historyRuns.value = await service.db.getSyncRuns(20);
          ctx.toast.success(`同步完成：清理 ${res.actualRemove} 条，新增 ${res.actualAdd} 条`);
        } catch (err) {
          ctx.toast.danger(`同步失败：${err?.message || String(err)}`);
        } finally {
          busy.value = false;
          statusText.value = '';
        }
      };

      const handleRollback = async (runId) => {
        busy.value = true;
        statusText.value = '正在撤销该批次操作...';
        try {
          const res = await service.rollbackRun(runId);
          ctx.toast.success(`已撤销：恢复 ${res.restoredAdd} 首，移回 ${res.revertedRemove} 首`);
          if (organizeReport.value?.runId === runId) {
            organizeReport.value = null;
          }
          historyRuns.value = await service.db.getSyncRuns(20);
        } catch (err) {
          ctx.toast.danger(`撤销失败：${err?.message || String(err)}`);
        } finally {
          busy.value = false;
          statusText.value = '';
        }
      };

      // ---------- 更多工具动作 ----------
      const handleCreatePlaylist = async () => {
        if (!newPlForm.name.trim()) {
          ctx.toast.warning('请输入歌单名称');
          return;
        }
        busy.value = true;
        try {
          const created = await service.createNewAiPlaylist({ ...newPlForm });
          ctx.toast.success(`已创建私密歌单『${created.name}』`);
          newPlForm.name = '';
          newPlForm.description = '';
          snapshot.value = await service.scanAndPreview();
          if (snapshot.value.aiPlaylists.length > 0) {
            backfillTargetId.value = created.listId || snapshot.value.aiPlaylists[0].listId;
          }
        } catch (err) {
          ctx.toast.danger(`创建失败：${err?.message || String(err)}`);
        } finally {
          busy.value = false;
        }
      };

      const handleBackfillScan = async () => {
        if (!backfillTargetId.value) {
          ctx.toast.warning('请先扫描一次歌单并选择目标歌单');
          return;
        }
        busy.value = true;
        statusText.value = '正在扫描历史红心候选曲目...';
        try {
          backfillResult.value = await service.scanBackfillForPlaylist(
            backfillTargetId.value,
            backfillUseLlm.value,
            (msg) => (statusText.value = msg)
          );
          ctx.toast.success(`命中 ${backfillResult.value.matched.length} 首历史候选歌曲`);
        } catch (err) {
          ctx.toast.danger(`回填扫描失败：${err?.message || String(err)}`);
        } finally {
          busy.value = false;
          statusText.value = '';
        }
      };

      const handleBackfillExecute = async () => {
        if (!backfillResult.value) return;
        busy.value = true;
        try {
          const res = await service.executeBackfill(
            backfillResult.value.targetPl.listId,
            backfillResult.value.targetPl.name,
            backfillResult.value.matched
          );
          ctx.toast.success(`已回填 ${res.actualAdd} 首歌曲`);
          backfillResult.value = null;
          historyRuns.value = await service.db.getSyncRuns(20);
        } catch (err) {
          ctx.toast.danger(`回填失败：${err?.message || String(err)}`);
        } finally {
          busy.value = false;
        }
      };

      const handleScanDup = async () => {
        toolboxBusy.value = true;
        statusText.value = '正在扫描『我喜欢』重复歌曲...';
        try {
          dupReport.value = await service.scanDuplicates(true, (msg) => (statusText.value = msg));
          ctx.toast.success(`共发现 ${dupReport.value.totalGroups} 组重复/变体歌曲`);
        } catch (err) {
          ctx.toast.danger(`查重失败：${err?.message || String(err)}`);
        } finally {
          toolboxBusy.value = false;
          statusText.value = '';
        }
      };

      const handleScanInbox = async () => {
        toolboxBusy.value = true;
        statusText.value = '正在扫描待听池与自建歌单...';
        try {
          inboxState.value = await service.scanInboxAndHeartBackfill((msg) => (statusText.value = msg));
          ctx.toast.success('扫描完成');
        } catch (err) {
          ctx.toast.danger(`扫描失败：${err?.message || String(err)}`);
        } finally {
          toolboxBusy.value = false;
          statusText.value = '';
        }
      };

      const handleExecInboxPrune = async () => {
        if (!inboxState.value?.inboxPlan?.found) return;
        toolboxBusy.value = true;
        try {
          const res = await service.runInboxPrune(inboxState.value.inboxPlan);
          ctx.toast.success(`已从待听池移出 ${res.removed} 首已红心曲目（红心保留）`);
          await handleScanInbox();
        } catch (err) {
          ctx.toast.danger(err?.message || String(err));
        } finally {
          toolboxBusy.value = false;
        }
      };

      const handleExecHeartBackfill = async () => {
        if (!inboxState.value) return;
        toolboxBusy.value = true;
        try {
          const res = await service.runHeartBackfill(
            inboxState.value.likedListId,
            inboxState.value.heartBackfillPlan.toAdd
          );
          ctx.toast.success(`已为 ${res.added} 首歌曲补点红心`);
          await handleScanInbox();
        } catch (err) {
          ctx.toast.danger(err?.message || String(err));
        } finally {
          toolboxBusy.value = false;
        }
      };

      // ---------- 极简主视图渲染 ----------
      const renderHomeView = () => {
        const lastRun = historyRuns.value[0] || null;
        const rep = organizeReport.value;

        return h('div', { class: 'aips-home-wrap' }, [
          // 核心一键操作卡片
          h('section', { class: 'aips-hero-card' }, [
            h('div', { class: 'aips-hero-title' }, '一键整理『我喜欢』分类歌单'),
            h(
              'p',
              { class: 'aips-hero-desc' },
              '自动移出取消红心的歌，将新增红心归入场景 / 年代 / 独占歌单，并保护年代歌单开头顺序'
            ),
            h('div', { class: 'aips-hero-actions' }, [
              h(
                'button',
                {
                  class: 'aips-btn aips-btn-primary aips-btn-hero',
                  disabled: busy.value,
                  onClick: handleOneClickOrganize,
                },
                busy.value ? '正在整理中...' : '一键整理歌单'
              ),
              h(
                'button',
                {
                  class: 'aips-btn aips-btn-hero-sub',
                  disabled: busy.value,
                  onClick: handleScanPreview,
                },
                '先预览再确认'
              ),
            ]),
            statusText.value
              ? h('div', { class: 'aips-status-line aips-mt-12' }, statusText.value)
              : lastRun
                ? h(
                    'div',
                    { class: 'aips-text-xs aips-muted aips-mt-12' },
                    `上次整理：${formatTime(lastRun.startedAt)} · 红心 ${lastRun.likedCountAfter || lastRun.likedCountBefore} 首 · 清理 ${lastRun.actualRemove} / 新增 ${lastRun.actualAdd}`
                  )
                : null,
          ]),

          // 一键整理完成战报
          rep ? renderOrganizeReport(rep) : null,

          // 按需展开的简洁预览确认区
          previewOpen.value && snapshot.value ? renderSimplePreview() : null,
        ]);
      };

      const renderOrganizeReport = (rep) => {
        if (rep.status === 'blocked') {
          return h('div', { class: 'aips-alert aips-alert-danger' }, `⚠️ ${rep.reason}`);
        }
        if (rep.status === 'noop') {
          return h('section', { class: 'aips-card aips-report-ok' }, [
            h('div', { class: 'aips-title' }, '✨ 全部歌单已是最新状态'),
            h(
              'p',
              { class: 'aips-text-sm aips-muted aips-mt-4', style: 'margin-bottom: 0;' },
              `『我喜欢』共 ${rep.likedCount} 首红心歌曲，${rep.playlistCount} 张【AI】歌单均已核对一致，没有需要清理或新增的曲目。`
            ),
          ]);
        }

        return h('section', { class: 'aips-card' }, [
          h('div', { class: 'aips-card-header' }, [
            h('div', null, [
              h('h3', { class: 'aips-title' }, '✅ 整理完成'),
              h(
                'div',
                { class: 'aips-text-xs aips-muted aips-mt-2' },
                `『我喜欢』现有 ${rep.likedCount} 首 · 移出 ${rep.actualRemove} 条 · 新增归类 ${rep.addedDetails.length} 首（写入 ${rep.actualAdd} 条）`
              ),
            ]),
            h(
              'button',
              {
                class: 'aips-btn aips-btn-sm aips-btn-danger-ghost',
                disabled: busy.value,
                onClick: () => handleRollback(rep.runId),
              },
              '一键撤销本次整理'
            ),
          ]),

          ...(rep.warnings || []).map((w) => h('div', { class: 'aips-alert aips-alert-warn aips-mb-8' }, `ℹ️ ${w}`)),

          rep.addedDetails.length > 0
            ? h('table', { class: 'aips-table' }, [
                h('thead', null, [
                  h('tr', null, [
                    h('th', null, '新增歌曲'),
                    h('th', null, '场景歌单'),
                    h('th', null, '年代 / 专题'),
                  ]),
                ]),
                h(
                  'tbody',
                  null,
                  rep.addedDetails.map((d) =>
                    h('tr', { key: d.trackKey }, [
                      h('td', null, [
                        h('strong', null, d.title),
                        d.artist ? h('span', { class: 'aips-text-xs aips-muted' }, ` · ${d.artist}`) : null,
                      ]),
                      h('td', { class: 'aips-text-sm' }, d.sceneNames.map((n) => n.replace(/^【AI】/, '')).join('、') || '-'),
                      h(
                        'td',
                        { class: 'aips-text-sm' },
                        [...d.eraNames, ...d.otherNames].map((n) => n.replace(/^【AI】/, '')).join('、') || '-'
                      ),
                    ])
                  )
                ),
              ])
            : null,

          rep.removedDetails.length > 0
            ? h('div', { class: 'aips-subcard aips-mt-12' }, [
                h('div', { class: 'aips-text-xs aips-muted aips-mb-4' }, `已从【AI】歌单移出（${rep.removedDetails.length} 条）：`),
                h(
                  'div',
                  { class: 'aips-text-xs' },
                  rep.removedDetails.map((r) => `「${r.listName}」${r.name}`).join('； ')
                ),
              ])
            : null,
        ]);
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

        return h('section', { class: 'aips-card' }, [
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
                  onClick: () => (previewSubTab.value = 'cleanup'),
                },
                `待清理 (${snap.diff.allRemovals.length})`
              ),
            ]),
            h('div', { class: 'aips-row-gap' }, [
              h('button', { class: 'aips-btn aips-btn-sm', onClick: () => (previewOpen.value = false) }, '取消'),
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

          snap.diff.circuitBreaker.tripped
            ? h('div', { class: 'aips-alert aips-alert-danger aips-mb-8' }, `⚠️ ${snap.diff.circuitBreaker.reason}`)
            : null,
          ...(snap.warnings || []).map((w) => h('div', { class: 'aips-alert aips-alert-warn aips-mb-8' }, `ℹ️ ${w}`)),

          previewSubTab.value === 'classify'
            ? snap.predictions.length === 0
              ? h('p', { class: 'aips-muted aips-text-sm' }, '没有待归类的新增红心歌曲。')
              : h(
                  'div',
                  { class: 'aips-stack' },
                  snap.predictions.map((item) => {
                    const f = item.feature;
                    return h(
                      'div',
                      {
                        key: item.trackKey,
                        class: ['aips-track-card', item.skipped || item.ignorePermanent ? 'is-dimmed' : ''],
                      },
                      [
                        h('div', { class: 'aips-track-top' }, [
                          h('div', { class: 'aips-track-info' }, [
                            h('div', { class: 'aips-track-title-row' }, [
                              h('strong', { class: 'aips-track-name' }, f.title || item.track.name),
                              h('span', { class: 'aips-text-xs aips-muted' }, f.artistText),
                              h('span', { class: 'aips-badge' }, sourceBadgeLabel(item.source)),
                              ...f.versionTags.map((vt) => h('span', { class: 'aips-badge aips-badge-warn' }, vt)),
                            ]),
                            h('div', { class: 'aips-text-xs aips-reason aips-mt-4' }, (item.reasons || []).join('；')),
                          ]),
                          h('div', { class: 'aips-row-gap aips-shrink-0' }, [
                            h(
                              'button',
                              {
                                class: 'aips-btn aips-btn-xs',
                                disabled: reclassifyingKey.value === item.trackKey,
                                onClick: () => handleReclassifyOne(item),
                              },
                              reclassifyingKey.value === item.trackKey ? '...' : '重判'
                            ),
                            h(
                              'button',
                              {
                                class: ['aips-btn aips-btn-xs', item.skipped ? 'aips-btn-primary' : ''],
                                onClick: () => {
                                  item.skipped = !item.skipped;
                                  if (item.skipped) item.ignorePermanent = false;
                                },
                              },
                              item.skipped ? '已跳过' : '跳过'
                            ),
                            h(
                              'button',
                              {
                                class: ['aips-btn aips-btn-xs', item.ignorePermanent ? 'aips-btn-danger' : ''],
                                onClick: () => {
                                  item.ignorePermanent = !item.ignorePermanent;
                                  if (item.ignorePermanent) item.skipped = false;
                                },
                              },
                              item.ignorePermanent ? '已忽略' : '永久忽略'
                            ),
                          ]),
                        ]),
                        h(
                          'div',
                          { class: 'aips-dim-picker aips-mt-8' },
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
                )
            : snap.diff.allRemovals.length === 0
              ? h('p', { class: 'aips-muted aips-text-sm' }, '没有需要清理的曲目。')
              : h(
                  'div',
                  { class: 'aips-stack', style: 'gap: 4px;' },
                  snap.diff.allRemovals.map((rm) =>
                    h('label', { class: 'aips-inline-row aips-check-row', key: rm.id }, [
                      h('div', { class: 'aips-row-gap' }, [
                        h('input', {
                          type: 'checkbox',
                          checked: rm.selected,
                          disabled: snap.diff.circuitBreaker.tripped,
                          onChange: (e) => (rm.selected = e.target.checked),
                        }),
                        h('span', { class: 'aips-badge aips-badge-danger' }, rm.listName),
                        h('span', { class: 'aips-text-sm' }, rm.track.name),
                      ]),
                      h('span', { class: 'aips-text-xs aips-muted' }, rm.reasonText),
                    ])
                  )
                ),
        ]);
      };

      // ---------- 二级「更多工具」视图（收纳全部低频扩展工具） ----------
      const renderToolsView = () => {
        return h('div', { class: 'aips-stack' }, [
          h('div', { class: 'aips-tabs' }, [
            ...[
              { id: 'history', label: '整理记录与撤销' },
              { id: 'dedup', label: '重复歌曲体检' },
              { id: 'inbox', label: '待听池与补红心' },
              { id: 'backfill', label: '新建歌单与回填' },
            ].map((t) =>
              h(
                'button',
                {
                  class: ['aips-tab', activeTool.value === t.id ? 'is-active' : ''],
                  onClick: () => (activeTool.value = t.id),
                },
                t.label
              )
            ),
          ]),

          activeTool.value === 'history'
            ? h('section', { class: 'aips-card' }, [
                h('div', { class: 'aips-card-header' }, [
                  h('h3', { class: 'aips-title' }, '历史整理记录'),
                  h('button', { class: 'aips-btn aips-btn-sm', onClick: async () => (historyRuns.value = await service.db.getSyncRuns(20)) }, '刷新'),
                ]),
                historyRuns.value.length === 0
                  ? h('p', { class: 'aips-muted aips-text-sm' }, '尚无整理记录。')
                  : h('table', { class: 'aips-table' }, [
                      h('thead', null, [
                        h('tr', null, [
                          h('th', null, '时间'),
                          h('th', null, '状态'),
                          h('th', null, '红心数'),
                          h('th', null, '清理 / 新增'),
                          h('th', null, '操作'),
                        ]),
                      ]),
                      h(
                        'tbody',
                        null,
                        historyRuns.value.map((r) =>
                          h('tr', { key: r.runId }, [
                            h('td', { class: 'aips-text-xs' }, formatTime(r.startedAt)),
                            h('td', null, h('span', { class: ['aips-badge', r.status === 'completed' ? 'aips-badge-new' : 'aips-badge-warn'] }, r.status)),
                            h('td', null, String(r.likedCountAfter || r.likedCountBefore)),
                            h('td', null, `清理 ${r.actualRemove} / 新增 ${r.actualAdd}`),
                            h(
                              'td',
                              null,
                              h(
                                'button',
                                {
                                  class: 'aips-btn aips-btn-xs',
                                  disabled: busy.value || (r.actualAdd === 0 && r.actualRemove === 0),
                                  onClick: () => handleRollback(r.runId),
                                },
                                '撤销此批次'
                              )
                            ),
                          ])
                        )
                      ),
                    ]),
              ])
            : null,

          activeTool.value === 'dedup'
            ? h('section', { class: 'aips-card' }, [
                h('div', { class: 'aips-card-header' }, [
                  h('h3', { class: 'aips-title' }, '『我喜欢』重复歌曲体检'),
                  h('button', { class: 'aips-btn aips-btn-sm aips-btn-primary', disabled: toolboxBusy.value, onClick: handleScanDup }, toolboxBusy.value ? '扫描中...' : '开始查重'),
                ]),
                !dupReport.value
                  ? h('p', { class: 'aips-muted aips-text-sm' }, '扫描『我喜欢』中的相同录音编号、同歌手同名及翻唱/Live 变体，列出精确序号。')
                  : h('div', { class: 'aips-stack' }, [
                      h('div', { class: 'aips-text-sm' }, `共发现 ${dupReport.value.totalGroups} 组（涉及 ${dupReport.value.totalInvolvedEntries} 条）`),
                      ...[
                        { title: '相同平台录音编号（纯重复）', groups: dupReport.value.tier1Groups },
                        { title: '同歌手同名不同录音', groups: dupReport.value.tier2Groups },
                        { title: '同曲不同版本 / 翻唱 / Live / 异名', groups: dupReport.value.tier3Groups },
                      ].map((sec) =>
                        sec.groups.length === 0
                          ? null
                          : h('div', { class: 'aips-subcard' }, [
                              h('strong', { class: 'aips-text-sm' }, `${sec.title} (${sec.groups.length} 组)`),
                              h(
                                'div',
                                { class: 'aips-scroll-list aips-mt-6' },
                                sec.groups.map((g) =>
                                  h('div', { class: 'aips-dup-row', key: g.key }, [
                                    h('span', { class: 'aips-badge' }, g.items.map((i) => `#${i.seq}`).join(' / ')),
                                    h('span', { class: 'aips-text-sm' }, g.label),
                                    h('span', { class: 'aips-text-xs aips-muted' }, g.items.map((i) => `#${i.seq} ${i.artistText}《${i.title}》`).join(' | ')),
                                  ])
                                )
                              ),
                            ])
                      ),
                    ]),
              ])
            : null,

          activeTool.value === 'inbox'
            ? h('section', { class: 'aips-card' }, [
                h('div', { class: 'aips-card-header' }, [
                  h('h3', { class: 'aips-title' }, '待听池清理 & 自建歌单补点红心'),
                  h('button', { class: 'aips-btn aips-btn-sm aips-btn-primary', disabled: toolboxBusy.value, onClick: handleScanInbox }, toolboxBusy.value ? '扫描中...' : '扫描歌单'),
                ]),
                !inboxState.value
                  ? h('p', { class: 'aips-muted aips-text-sm' }, '从设置的待听池歌单中移出已点红心的曲目（红心保留），或将其他自建歌单未点红心的歌补进『我喜欢』。')
                  : h('div', { class: 'aips-form-grid' }, [
                      h('div', { class: 'aips-subcard' }, [
                        h('strong', { class: 'aips-text-sm' }, `待听池：${inboxState.value.inboxPlan.inboxName || '未找到'}`),
                        inboxState.value.inboxPlan.found
                          ? h('div', { class: 'aips-mt-6' }, [
                              h('p', { class: 'aips-text-xs aips-muted' }, `共 ${inboxState.value.inboxPlan.totalCount} 首，可移出 ${inboxState.value.inboxPlan.toRemove.length} 首已红心（红心保留）`),
                              h('button', { class: 'aips-btn aips-btn-sm aips-btn-primary aips-mt-8', disabled: toolboxBusy.value || inboxState.value.inboxPlan.toRemove.length === 0, onClick: handleExecInboxPrune }, `移出 ${inboxState.value.inboxPlan.toRemove.length} 首`),
                            ])
                          : h('p', { class: 'aips-text-xs aips-muted aips-mt-6' }, '未找到该歌单，可在设置中修改名称。'),
                      ]),
                      h('div', { class: 'aips-subcard' }, [
                        h('strong', { class: 'aips-text-sm' }, '其余自建歌单补点红心'),
                        h('p', { class: 'aips-text-xs aips-muted aips-mt-6' }, `发现 ${inboxState.value.heartBackfillPlan.toAdd.length} 首尚未收藏进『我喜欢』的歌曲`),
                        h('button', { class: 'aips-btn aips-btn-sm aips-btn-primary aips-mt-8', disabled: toolboxBusy.value || inboxState.value.heartBackfillPlan.toAdd.length === 0, onClick: handleExecHeartBackfill }, `补点红心 (${inboxState.value.heartBackfillPlan.toAdd.length})`),
                      ]),
                    ]),
              ])
            : null,

          activeTool.value === 'backfill'
            ? h('div', { class: 'aips-stack' }, [
                h('section', { class: 'aips-card' }, [
                  h('h3', { class: 'aips-title aips-mb-8' }, '新建私密【AI】歌单'),
                  h('div', { class: 'aips-form-grid' }, [
                    h('input', { class: 'aips-input', placeholder: '歌单名（自动加【AI】前缀）', value: newPlForm.name, onInput: (e) => (newPlForm.name = e.target.value) }),
                    h(
                      'select',
                      {
                        class: 'aips-input',
                        value: newPlForm.isExclusive ? 'exclusive' : newPlForm.dimensionGroup,
                        onChange: (e) => {
                          newPlForm.dimensionGroup = e.target.value;
                          newPlForm.isExclusive = e.target.value === 'exclusive';
                        },
                      },
                      Object.entries(DIMENSION_LABELS).map(([k, label]) => h('option', { value: k }, label))
                    ),
                  ]),
                  h('input', { class: 'aips-input aips-mt-8', placeholder: '语义说明（告诉大模型这歌单收什么歌）', value: newPlForm.description, onInput: (e) => (newPlForm.description = e.target.value) }),
                  h('button', { class: 'aips-btn aips-btn-sm aips-btn-primary aips-mt-8', disabled: busy.value, onClick: handleCreatePlaylist }, '创建私密歌单'),
                ]),
                h('section', { class: 'aips-card' }, [
                  h('h3', { class: 'aips-title aips-mb-8' }, '给新歌单回填历史老歌'),
                  h('div', { class: 'aips-row-gap' }, [
                    h(
                      'select',
                      { class: 'aips-input', style: 'max-width: 260px;', value: backfillTargetId.value, onChange: (e) => (backfillTargetId.value = e.target.value) },
                      (snapshot.value?.aiPlaylists || []).map((p) => h('option', { value: p.listId }, `${p.name} (${p.tracks.length} 首)`))
                    ),
                    h('label', { class: 'aips-checkbox-inline' }, [
                      h('input', { type: 'checkbox', checked: backfillUseLlm.value, onChange: (e) => (backfillUseLlm.value = e.target.checked) }),
                      '用大模型扫描',
                    ]),
                    h('button', { class: 'aips-btn aips-btn-sm', disabled: busy.value, onClick: handleBackfillScan }, '扫描历史红心'),
                  ]),
                  backfillResult.value
                    ? h('div', { class: 'aips-mt-12' }, [
                        h('div', { class: 'aips-inline-row aips-mb-8' }, [
                          h('span', { class: 'aips-text-sm' }, `推荐加入 ${backfillResult.value.matched.filter((m) => m.selected).length}/${backfillResult.value.matched.length} 首`),
                          h('button', { class: 'aips-btn aips-btn-sm aips-btn-primary', disabled: busy.value, onClick: handleBackfillExecute }, '确认回填'),
                        ]),
                        h(
                          'div',
                          { class: 'aips-scroll-list' },
                          backfillResult.value.matched.map((m) =>
                            h('label', { class: 'aips-inline-row aips-check-row', key: m.trackKey }, [
                              h('div', { class: 'aips-row-gap' }, [
                                h('input', { type: 'checkbox', checked: m.selected, onChange: (e) => (m.selected = e.target.checked) }),
                                h('span', { class: 'aips-text-sm' }, m.track.name),
                              ]),
                              h('span', { class: 'aips-text-xs aips-muted' }, (m.reasons || []).join('；')),
                            ])
                          )
                        ),
                      ])
                    : null,
                ]),
              ])
            : null,
        ]);
      };

      return () => {
        const modeMap = { cloud: '云端 AI', hybrid: '混合模式', local: '纯本地' };
        return h('div', { class: 'aips-page' }, [
          // 极简顶栏
          h('header', { class: 'aips-header' }, [
            h('div', { class: 'aips-row-gap' }, [
              h('h2', { class: 'aips-page-title' }, 'AI 歌单同步'),
              h('span', { class: 'aips-badge aips-badge-primary' }, modeMap[currentMode.value] || currentMode.value),
            ]),
            h('div', { class: 'aips-row-gap' }, [
              h(
                'button',
                {
                  class: 'aips-btn aips-btn-sm',
                  onClick: () => {
                    viewMode.value = viewMode.value === 'home' ? 'tools' : 'home';
                  },
                },
                viewMode.value === 'home' ? '更多工具' : '← 返回一键整理'
              ),
              h('button', { class: 'aips-btn aips-btn-sm', onClick: openSettings }, '设置'),
            ]),
          ]),

          h('main', { class: 'aips-body' }, [
            viewMode.value === 'home' ? renderHomeView() : renderToolsView(),
          ]),
        ]);
      };
    },
  });
}
