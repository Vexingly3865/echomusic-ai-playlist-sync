export function renderAutomationPanel(ctx, service, settings, hint, saved) {
  const { h } = ctx.vue;
  const cfg = settings.automation;
  const status = service.automation?.state.value;
  const checkbox = (key, label) => h('label', { class: 'aips-auto-check' }, [
    h('input', { type: 'checkbox', checked: cfg[key],
      onChange: (e) => { cfg[key] = e.target.checked; } }),
    label,
  ]);
  const modes = [
    ['preview', '仅生成预览', '有改动时，在插件首页显示预览入口。'],
    ['notify', '通知我确认', '发现改动时在 EchoMusic 内提醒，确认后才写入。'],
    ['add', '自动新增', '仅当整批都是全新歌曲、无需复核或清理时自动写入。其余情况都通知你确认。'],
  ];
  return h('section', { class: 'aips-settings-pane aips-automation' }, [
    checkbox('enabled', '启用自动整理'),
    hint('只在本机 EchoMusic 运行期间生效，首次启用时绑定当前酷狗账号。使用大模型时，自动检查会发送分类所需的歌曲和歌单资料，可能消耗额度。'),
    cfg.enabled ? h('div', { class: 'aips-auto-options' }, [
      h('strong', null, '何时检查'),
      checkbox('startup', '启动 EchoMusic 后'),
      checkbox('favorites', '新增红心后'),
      h('div', { class: 'aips-row-gap' }, [
        checkbox('daily', '每天定时'),
        h('input', {
          type: 'time', class: 'aips-input aips-input-sm', 'aria-label': '每日检查时间',
          value: cfg.time, disabled: !cfg.daily,
          onInput: (event) => { cfg.time = event.target.value; },
        }),
      ]),
      h('strong', null, '发现改动时'),
      ...modes.map(([id, title, desc]) => h('label', {
        class: ['aips-auto-mode', cfg.mode === id ? 'is-selected' : ''],
      }, [
        h('input', { type: 'radio', name: 'aips-automation-mode', checked: cfg.mode === id,
          onChange: () => { cfg.mode = id; } }),
        h('span', null, [h('strong', null, title), h('span', { class: 'aips-muted' }, desc)]),
      ])),
      hint('移出歌曲始终需要手动确认。有未处理的草稿、预览或体检时暂停自动整理。切换账号后需关闭并保存，再为新账号启用。'),
      h('div', { class: 'aips-row-gap' }, [
        h('button', {
          class: 'aips-btn aips-btn-sm', type: 'button', disabled: !saved || !!status?.busy,
          onClick: () => service.automation.run('试运行', true),
        }, '试运行（仅预览）'),
        h('span', { class: 'aips-muted aips-text-xs', role: 'status' },
          !saved ? '保存设置后可试运行' : status?.message || '等待下一次检查'),
      ]),
    ]) : null,
  ]);
}
