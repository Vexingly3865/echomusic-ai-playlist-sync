import { usageLabel } from '../classifier/batches.js';

const ISSUES = [
  ['duplicates', '同单重复'], ['missing', '遗漏分类'], ['conflicts', '独占冲突'], ['unliked', '已取消红心'],
];

export function createHealthPanel(ctx, service, { busy, statusText, resetHome, finish, refreshHistory }) {
  const { ref, computed, h } = ctx.vue;
  const report = ref(null);
  const issue = ref('missing');
  const scope = ref('');
  const result = ref(null);
  const picks = ref(new Set());
  const checking = ref(false);
  const confirming = ref(false);
  const page = ref(0);
  const auditPage = ref(0);
  let controller;
  const selected = computed(() => (result.value?.changes || []).filter((row) => picks.value.has(row.key)));
  const reset = () => {
    if (report.value && service.automation) service.automation.frontOpen = false;
    report.value = null;
    result.value = null;
    confirming.value = false;
    picks.value.clear();
    page.value = 0;
    scope.value = '';
    auditPage.value = 0;
  };
  const run = async (action) => {
    if (busy.value) return;
    busy.value = true;
    checking.value = true;
    controller = new AbortController();
    try {
      await action(controller.signal);
    } catch (err) {
      if (err?.name === 'AbortError') ctx.toast.info('已停止检查');
      else ctx.toast.danger(err?.message || '检查失败，请稍后重试');
    } finally {
      busy.value = false;
      checking.value = false;
      statusText.value = '';
      controller = null;
    }
  };
  const start = () => run(async (signal) => {
    resetHome();
    reset();
    service.automation?.clear();
    if (service.automation) service.automation.frontOpen = false;
    report.value = await service.checkHealth((msg) => { statusText.value = msg; }, signal);
    if (service.automation) service.automation.frontOpen = true;
    issue.value = ISSUES.find(([id]) => report.value.issues[id].length)?.[0] || 'missing';
  });
  const audit = () => run(async (signal) => {
    result.value = null;
    confirming.value = false;
    auditPage.value = 0;
    picks.value.clear();
    statusText.value = '正在准备 AI 复查…';
    result.value = await service.auditSongs(scope.value, {
      signal, onProgress: (n, total) => { statusText.value = `AI 复查已处理 ${n} / ${total} 首`; },
    });
  });
  const apply = async () => {
    if (busy.value || !selected.value.length) return;
    if (!confirming.value) { confirming.value = true; return; }
    busy.value = true;
    statusText.value = '正在核对最新歌单并应用建议…';
    try {
      const res = await service.applyAudit([...picks.value]);
      finish(res, report.value.liked, []);
      reset();
    } catch (err) {
      ctx.toast.danger(err?.message || '未能应用建议，请核对整理记录');
      if (!service.health) reset();
    } finally {
      confirming.value = false;
      await refreshHistory();
      busy.value = false;
      statusText.value = '';
    }
  };
  const button = (label, onClick, disabled = false, primary = false) => h('button', {
    type: 'button', class: ['aips-btn aips-btn-sm', primary ? 'aips-btn-primary' : ''], disabled: busy.value || disabled, onClick,
  }, label);
  const pager = (rows, index, renderRow) => {
    const pages = Math.ceil(rows.length / 10);
    return [
      ...rows.slice(index.value * 10, index.value * 10 + 10).map(renderRow),
      pages > 1 ? h('div', { class: 'aips-row-gap aips-change-pages' }, [
        button('上一页', () => index.value--, index.value === 0),
        h('span', { class: 'aips-muted' }, `${index.value + 1} / ${pages}`),
        button('下一页', () => index.value++, index.value + 1 >= pages),
      ]) : null,
    ];
  };
  const renderResults = () => {
    const { answered, changes, total, stopped, cachedCount, usage } = result.value;
    const usageText = [cachedCount ? '复用 ' + cachedCount + ' 首' : '', usageLabel(usage)].filter(Boolean).join(' · ');
    const count = selected.value.length;
    const sum = (key) => selected.value.reduce((n, row) => n + row[key].length, 0);
    return h('div', { class: 'aips-audit-list' }, [
      h('strong', null, `${stopped ? '复查中断 · ' : ''}有效结果 ${answered} / ${total} 首 · 建议调整 ${changes.length} 首`),
      usageText ? h('div', { class: 'aips-muted aips-text-xs' }, usageText) : null,
      answered < total && answered ? h('div', { class: 'aips-muted' }, '继续复查时，24 小时内条件相同的有效结果可直接复用。') : null,
      answered < total ? h('div', { class: 'aips-muted' }, '其余歌曲没有完整结果，保留原归属。') : null,
      ...pager(changes, auditPage, (row) => h('label', { class: 'aips-health-row aips-pick', key: row.key }, [
        h('input', {
          type: 'checkbox', checked: picks.value.has(row.key), disabled: busy.value,
          onChange: (e) => {
            confirming.value = false;
            if (e.target.checked) picks.value.add(row.key);
            else picks.value.delete(row.key);
          },
        }),
        h('div', { class: 'aips-audit-info' }, [
          h('strong', null, row.title),
          h('span', { class: 'aips-muted' }, '当前　' + row.from.join('、')),
          row.add.length ? h('span', { class: 'aips-text-primary' }, '新增　' + row.add.join('、')) : null,
          row.remove.length ? h('span', { class: 'aips-text-danger' }, '移出　' + row.remove.join('、')) : null,
          h('span', { class: 'aips-muted' }, row.reason),
        ]),
      ])),
      changes.length ? h('div', { class: 'aips-row-gap' }, [
        h('span', null, `已选 ${count} 首 · 新增 ${sum('add')} 条 · 移出 ${sum('remove')} 条`),
        button(confirming.value ? '确认写入歌单' : '应用所选建议', apply, !count, true),
        confirming.value ? button('取消', () => { confirming.value = false; }) : null,
      ]) : null,
    ]);
  };
  const render = () => {
    if (!report.value) return null;
    const { issues, liked, scopes, total, warning } = report.value;
    const rows = issues[issue.value];
    const n = scopes.find((s) => s.listId === scope.value)?.count ?? total;
    return h('section', { class: 'aips-card aips-health' }, [
      h('div', { class: 'aips-card-header' }, [
        h('h3', { class: 'aips-title' }, `歌单体检 · 红心 ${liked} 首 · AI 歌单 ${scopes.length} 张`),
        button('关闭体检', reset),
      ]),
      h('div', { class: 'aips-target-tabs', 'aria-label': '检查结果' },
        ISSUES.map(([id, name]) => h('button', {
          type: 'button', class: 'aips-target-tab', 'aria-pressed': issue.value === id,
          onClick: () => { issue.value = id; page.value = 0; },
        }, [h('span', null, name), h('span', { class: 'aips-tab-count' }, String(issues[id].length))]))),
      h('div', { class: 'aips-health-rows' }, rows.length ? pager(rows, page, (row) =>
        h('div', { class: 'aips-health-row' }, [
          h('strong', null, row.track.name), h('span', { class: 'aips-muted' }, row.detail),
        ])) : '没有发现这类问题。'),
      h('div', { class: 'aips-muted aips-text-xs' }, '体检不修改歌单。遗漏分类、非红心及普通歌单中的独占冲突可用「一键整理歌单」处理，重复项请在原歌单核对。'),
      warning ? h('div', { class: 'aips-text-danger' }, warning) : null,
      h('div', { class: 'aips-audit-controls' }, [
        h('strong', null, 'AI 复查已有分类'),
        h('div', { class: 'aips-row-gap' }, [
          h('select', {
            class: 'aips-input aips-input-sm', disabled: busy.value, value: scope.value, 'aria-label': '复查范围',
            onChange: (e) => { scope.value = e.target.value; result.value = null; picks.value.clear(); },
          }, [
            h('option', { value: '' }, '全部已分类歌曲'),
            ...scopes.map((s) => h('option', { value: s.listId }, s.name + ' · ' + s.count + ' 首')),
          ]),
          button(result.value?.answered && result.value.answered < n ? '继续复查' : `AI 复查 ${n} 首`, audit, !n, true),
        ]),
        h('span', { class: 'aips-muted aips-text-xs' }, '点击后会向所选模型发送曲目信息和歌单资料，可能消耗额度。每首会复查所有归属，只应用你勾选并确认的建议。'),
      ]),
      result.value ? renderResults() : null,
    ]);
  };
  return { start, reset, render, checking, stop: () => controller?.abort() };
}
