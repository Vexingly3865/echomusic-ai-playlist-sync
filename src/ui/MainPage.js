import { DIMENSION_LABELS } from '../constants.js';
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
      const handleScanPreview = async (full = false) => {
        busy.value = true;
        organizeReport.value = null;
        previewOpen.value = false;
        statusText.value = '正在扫描红心变化并智能分类...';
        try {
          const s = await service.db.getSettings();
          currentMode.value = s.classifierMode || 'cloud';
          const res = await service.scanAndPreview((msg) => {
            statusText.value = msg;
          }, null, { full });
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
        item.manuallyEdited = true;
        item.source = 'manual';
        item.reasons = ['确认整理后会记住本次选择'];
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
          const res = await service.runConfirmedSync();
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
          if (failed) songs.sort((a, b) => b.failures.length - a.failures.length);
          previewOpen.value = false;
          organizeReport.value = {
            runId: res.runId,
            status: failed ? 'partial' : 'completed',
            likedCount: snap.liked.tracks.length,
            playlistCount: updatedPlaylists.size,
            added, removed, ignored, failed,
            actualAdd: res.actualAdd,
            actualRemove: res.actualRemove,
            songs,
            expanded: false,
            warnings: snap.warnings || [],
          };
          if (failed) ctx.toast.warning(`${failed} 条新增失败，请查看明细`);
          else ctx.toast.success('整理完成');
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
                  onClick: () => handleScanPreview(false),
                },
                busy.value ? '正在扫描与分类...' : '一键整理歌单'
              ),
              h('button', {
                class: 'aips-btn aips-btn-hero-sub', disabled: busy.value,
                title: '重新读取全部歌单，为待分类曲目重新生成推荐',
                onClick: () => handleScanPreview(true),
              }, '完整扫描'),
            ]),
            !busy.value && (previewOpen.value || rep?.status === 'noop') &&
              (snapshot.value?.cachedPlaylistCount || snapshot.value?.cachedPredictionCount)
              ? h('div', { class: 'aips-text-xs aips-muted aips-mt-12' },
                  `本次复用 ${snapshot.value.cachedPlaylistCount} 张歌单 · ${snapshot.value.cachedPredictionCount} 首 AI 推荐`)
              : null,
            statusText.value
              ? h('div', { class: 'aips-status-line aips-mt-12' }, statusText.value)
              : lastRun && !rep
                ? h(
                    'div',
                    { class: 'aips-text-xs aips-muted aips-mt-12' },
                    `上次整理：${formatTime(lastRun.startedAt)} · 红心 ${lastRun.likedCountAfter || lastRun.likedCountBefore} 首 · 清理 ${lastRun.actualRemove} / 新增 ${lastRun.actualAdd}`
                  )
                : null,
          ]),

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
                          checked: !snap.diff.circuitBreaker.tripped && rm.selected,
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
        h('div', { class: 'aips-home-wrap' }, [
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
