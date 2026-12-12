import { DIMENSION_LABELS } from '../constants.js';
import { createRunDetails } from './RunDetails.js';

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
  if (source === 'cloud-llm') return '云端 AI';
  if (source === 'local-llm') return '本机 AI';
  if (source === 'local-rule') return '规则';
  return '本地';
}

export function createMainPage(ctx, service, { openSettings }) {
  const { defineComponent, ref, computed, onMounted, h } = ctx.vue;
  const RunDetails = createRunDetails(ctx, service.db);

  return defineComponent({
    name: 'AiPlaylistSyncMainPage',
    setup() {
      // 主视图默认极简「一键整理」，历史记录独立轻量切换
      const viewMode = ref('home'); // 'home' | 'history'

      const busy = ref(false);
      const statusText = ref('');
      const currentMode = ref('cloud');
      const snapshot = ref(null);
      const previewOpen = ref(false);
      const previewSubTab = ref('classify'); // 'classify' | 'cleanup'
      const organizeReport = ref(null);
      const historyRuns = ref([]);
      const expandedRunId = ref(null);
      const historyRevision = ref(0);
      const reclassifyingKey = ref('');

      const refreshHistory = async () => {
        try {
          historyRuns.value = await service.db.getSyncRuns(20);
          historyRevision.value++;
        } catch (err) {
          ctx.toast.danger(`读取整理记录失败：${err?.message || String(err)}`);
        }
      };

      const loadInitial = async () => {
        try {
          const s = await service.db.getSettings();
          currentMode.value = s.classifierMode || 'cloud';
          await refreshHistory();
          if (service.lastSnapshot) {
            snapshot.value = service.lastSnapshot;
          }
        } catch {
          // ignore
        }
      };

      onMounted(loadInitial);

      // ---------- 核心：一键整理（扫描差异 → 展示预览 → 确认后后台执行） ----------
      const handleScanPreview = async () => {
        busy.value = true;
        organizeReport.value = null;
        previewOpen.value = false;
        statusText.value = '正在扫描红心变化并智能分类...';
        try {
          const s = await service.db.getSettings();
          currentMode.value = s.classifierMode || 'cloud';
          const res = await service.scanAndPreview((msg) => {
            statusText.value = msg;
          });
          snapshot.value = res;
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

      const handleDeleteGhostHeart = async (item) => {
        reclassifyingKey.value = item.trackKey;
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
          const res = await service.runConfirmedSync();
          // 完成页和整理记录使用相同的执行结果，排除失败项和复核后跳过的曲目。
          const removedDetails = [];
          const additions = new Map();
          for (const change of res.items) {
            if (change.status !== 'ok') continue;
            if (change.action === 'remove') {
              removedDetails.push({ name: change.track.name, listName: change.listName });
            } else if (change.action === 'add') {
              if (!additions.has(change.trackKey)) additions.set(change.trackKey, []);
              additions.get(change.trackKey).push(profileById.get(change.listId));
            }
          }
          const addedDetails = snap.predictions.filter((item) => additions.has(item.trackKey)).map((item) => {
            const newlyAdded = additions.get(item.trackKey).filter(Boolean);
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
          if (res.failedAdds.length) ctx.toast.warning(`有 ${res.failedAdds.length} 条新增失败，请查看整理记录`);
          else ctx.toast.success(`同步完成：清理 ${res.actualRemove} 条，新增 ${res.actualAdd} 条`);
        } catch (err) {
          ctx.toast.danger(`同步失败：${err?.message || String(err)}`);
        } finally {
          busy.value = false;
          statusText.value = '';
          await refreshHistory();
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
          await refreshHistory();
        } catch (err) {
          ctx.toast.danger(`撤销失败：${err?.message || String(err)}`);
        } finally {
          busy.value = false;
          statusText.value = '';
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
              '自动扫描取消红心与新增红心并智能归类，预览确认后在后台安全同步，同时保护年代歌单开头顺序'
            ),
            h('div', { class: 'aips-hero-actions' }, [
              h(
                'button',
                {
                  class: 'aips-btn aips-btn-primary aips-btn-hero',
                  disabled: busy.value,
                  onClick: handleScanPreview,
                },
                busy.value ? '正在扫描与分类...' : '一键整理歌单'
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
              h('h3', { class: 'aips-title' }, rep.failedCount ? `部分完成 · ${rep.failedCount} 条新增失败` : '✅ 整理完成'),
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
                              item.localUnhearted
                                ? h('span', { class: 'aips-badge aips-badge-danger' }, '本地已取消红心（云端残留）')
                                : h('span', { class: 'aips-badge' }, sourceBadgeLabel(item.source)),
                              ...f.versionTags.map((vt) => h('span', { class: 'aips-badge aips-badge-warn' }, vt)),
                            ]),
                            h('div', { class: 'aips-text-xs aips-reason aips-mt-4' }, (item.reasons || []).join('；')),
                          ]),
                          h('div', { class: 'aips-row-gap aips-shrink-0' }, [
                            item.localUnhearted
                              ? h(
                                  'button',
                                  {
                                    class: 'aips-btn aips-btn-xs aips-btn-danger',
                                    disabled: reclassifyingKey.value === item.trackKey,
                                    onClick: () => handleDeleteGhostHeart(item),
                                  },
                                  reclassifyingKey.value === item.trackKey ? '删除中...' : '同步删除云端红心'
                                )
                              : null,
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

      // ---------- 整理记录与一键撤销视图 ----------
      const renderHistoryRun = (run) => {
        const expanded = expandedRunId.value === run.runId;
        const badge = run.status === 'completed' ? 'new' : run.status === 'error' ? 'danger' : 'warn';
        return h('tbody', { key: run.runId }, [
          h('tr', { class: expanded ? 'aips-history-selected' : '' }, [
            h('td', { class: 'aips-text-xs' }, formatTime(run.startedAt)),
            h('td', null, h('span', { class: ['aips-badge', `aips-badge-${badge}`] }, RUN_STATUS[run.status] || run.status)),
            h('td', null, String(run.likedCountAfter || run.likedCountBefore)),
            h('td', null, `移出 ${run.actualRemove} / 新增 ${run.actualAdd}`),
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
                  disabled: busy.value || (run.actualAdd === 0 && run.actualRemove === 0),
                  onClick: () => handleRollback(run.runId),
                }, '撤销此批次'),
              ]),
            ]),
          ]),
          expanded
            ? h('tr', null, [
                h('td', { colspan: 5, class: 'aips-history-detail' }, [
                  h(RunDetails, { key: historyRevision.value, run }),
                ]),
              ])
            : null,
        ]);
      };

      const renderHistoryView = () =>
        h('div', { class: 'aips-home-wrap aips-history-wrap' }, [
          h('section', { class: 'aips-card' }, [
            h('div', { class: 'aips-card-header' }, [
              h('h3', { class: 'aips-title' }, '历史整理记录'),
              h(
                'button',
                {
                  class: 'aips-btn aips-btn-sm',
                  onClick: refreshHistory,
                },
                '刷新'
              ),
            ]),
            historyRuns.value.length === 0
              ? h('p', { class: 'aips-muted aips-text-sm' }, '尚无整理记录。')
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
