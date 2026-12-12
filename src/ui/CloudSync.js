import { ConfigSync } from '../sync/config.js';
import { SyncError } from '../sync/webdav.js';

const SECTIONS = [
  ['models', '分类引擎与模型方案'],
  ['playlistGroups', '手动歌单分组'],
  ['ignoredTracks', '忽略清单'],
];

export function createCloudSync(ctx, service, { button, hint, icon, hasChanges, reload }) {
  const { ref, reactive, h, onMounted } = ctx.vue;
  const sync = new ConfigSync(ctx, service.db);
  const empty = () => ({ address: '', username: '', password: '' });
  const connection = reactive(empty());
  const phrase = ref('');
  const confirmation = ref('');
  const remember = ref(false);
  const locked = ref(false);
  const saved = ref(false);
  const busy = ref('');
  const status = ref(null);
  const preview = ref(null);
  const selection = reactive({});

  const notify = (text, error = false) => { status.value = { text, error }; };
  const run = async (message, action) => {
    if (busy.value) return;
    busy.value = message;
    status.value = null;
    try {
      await action();
    } catch (err) {
      notify(err instanceof SyncError ? err.message : '操作未完成，请检查本机存储和加密环境后重试', true);
    } finally {
      busy.value = '';
    }
  };

  onMounted(() => run('读取中…', async () => {
    saved.value = locked.value = await sync.hasConnection();
  }));

  const resetPreview = () => {
    preview.value = null;
    confirmation.value = '';
    status.value = null;
  };
  const lock = () => {
    Object.assign(connection, empty());
    phrase.value = '';
    locked.value = saved.value;
  };
  const unlock = () => run('解锁中…', async () => {
    Object.assign(connection, await sync.unlock(phrase.value));
    locked.value = false;
    remember.value = true;
  });
  const forget = () => run('清除中…', async () => {
    await sync.forget();
    saved.value = remember.value = false;
    lock();
    notify('已清除本机保存的连接，云端文件保留');
  });
  const test = () => run('测试中…', async () => {
    await sync.test(connection);
    notify('连接成功，可以访问目录');
  });
  const prepare = (direction) => run('正在读取配置…', async () => {
    if (hasChanges.value) throw new SyncError('请先保存本机设置再同步');
    const plan = await sync.preview(direction, { ...connection }, phrase.value);
    Object.assign(selection, plan.defaults);
    preview.value = plan;
  });
  const confirm = () => run('同步中…', async () => {
    const plan = preview.value;
    if (hasChanges.value) throw new SyncError('请先保存本机设置再同步');
    if (plan.creating && confirmation.value !== phrase.value) throw new SyncError('两次输入的同步口令不一致');
    // 提交失败后重新获取云端版本，避免反复提交过期预览。
    const repeated = confirmation.value;
    resetPreview();
    const settings = await plan.apply(selection, repeated);
    if (settings) {
      service.kugou.updateSettings(settings);
      await reload();
    }
    const result = plan.upload ? '配置已加密上传并校验'
      : '已应用云端配置，下次整理时生效' + (selection.playlistGroups ? '。若缺少歌单，请在分组页刷新歌单' : '');
    if (remember.value) {
      try {
        await sync.remember(connection, phrase.value);
        saved.value = true;
      } catch {
        notify(result + '。本机未能保存连接', true);
        return;
      }
    }
    if (saved.value) lock();
    else phrase.value = '';
    notify(result);
  });

  const input = (label, placeholder, value, set, type = 'password') => h('label', { class: 'aips-field' }, [
    label, h('input', {
      class: 'aips-input', 'aria-label': label, type, value, placeholder,
      spellcheck: false, autocomplete: type === 'password' ? 'new-password' : 'off',
      onInput: (e) => { status.value = null; set(e.target.value); },
    }),
  ]);
  const phraseField = () => input('同步口令', locked.value ? '输入加密时使用的口令' : '独立设置，至少 10 位，换设备时使用相同口令',
    phrase.value, (v) => { phrase.value = v; });
  const renderForm = () => [
    h('div', { class: 'aips-settings-tools' }, [
      h('strong', { class: 'aips-cloud-title' }, [icon('webdav', 19), 'WebDAV']),
      saved.value ? button('忘记连接', forget) : button('测试连接', test),
    ]),
    locked.value ? hint('连接信息已在本机加密保存，输入同步口令即可解锁。') : null,
    ...(!locked.value ? [
      input('目录地址', '填写已创建的 HTTPS 目录地址', connection.address, (v) => {
        connection.address = v;
        connection.password = '';
      }, 'url'),
      h('div', { class: 'aips-connection-fields' }, [
        input('账号', 'WebDAV 账号', connection.username, (v) => { connection.username = v; }, 'text'),
        input('WebDAV 密码', '建议使用应用密码', connection.password, (v) => { connection.password = v; }),
      ]),
    ] : []),
    phraseField(),
    !locked.value && !saved.value ? h('label', { class: 'aips-cloud-option' }, [
      h('input', { type: 'checkbox', checked: remember.value, onChange: (e) => { remember.value = e.target.checked; } }),
      '同步成功后，在本机加密保存连接信息',
    ]) : null,
    !locked.value ? hint('模型方案含 API Key 和接口地址。配置在本机加密后上传，口令仅由你保管，遗忘后无法解密。') : null,
    !locked.value && hasChanges.value ? h('span', { class: 'aips-muted' }, '请先保存本机的设置改动。') : null,
    h('div', { class: 'aips-cloud-actions' }, locked.value
      ? [button('解锁连接', unlock, { class: 'aips-btn-primary' })]
      : [
          saved.value ? button('测试连接', test) : null,
          button('上传到云端', () => prepare('upload'), { icon: 'upload', disabled: hasChanges.value }),
          button('从云端下载', () => prepare('download'), { icon: 'download', disabled: hasChanges.value }),
        ]),
  ];

  const renderPreview = (plan) => {
    const { upload, creating, updatedAt, local, remote } = plan;
    return [
      h('div', { class: 'aips-settings-tools' }, [
        h('strong', { class: 'aips-cloud-title' }, [
          icon(upload ? 'upload' : 'download', 19), upload ? '本机 → 云端' : '云端 → 本机',
        ]),
        h('span', { class: 'aips-text-xs' }, creating ? '首次上传' : '云端更新于 ' + new Date(updatedAt).toLocaleString('zh-CN')),
      ]),
      h('div', { class: 'aips-settings-list' }, [
        h('div', { class: 'aips-cloud-row aips-list-head' }, [
          h('span', null, '同步内容'), h('span', null, '本机'), h('span', null, '云端'),
        ]),
        ...SECTIONS.map(([key, label]) => h('label', { class: 'aips-cloud-row', key }, [
          h('span', { class: 'aips-cloud-option' }, [
            h('input', {
              type: 'checkbox', 'aria-label': label, checked: selection[key], disabled: !upload && remote[key] === null,
              onChange: (e) => { selection[key] = e.target.checked; },
            }), label,
          ]),
          h('span', null, local[key]), h('span', null, remote[key] ?? '未上传'),
        ])),
      ]),
      plan.wouldClearKeys ? h('div', { class: 'aips-text-danger', role: 'alert' },
        '勾选模型方案会清除' + (upload ? '云端' : '本机') + ' ' + plan.keysAtRisk +
        ' 个方案的 API Key。来源中缺少对应方案或密钥，已默认取消勾选。') : null,
      hint((creating ? '只上传勾选的项目。' : '勾选的项目将整体替换' + (upload ? '云端' : '本机') + '对应配置，未选项目保留。') +
        (selection.models ? '模型方案含 API Key 和接口地址。' : '') +
        (selection.ignoredTracks ? '忽略清单包含歌曲名称。' : '')),
      creating ? input('再次输入同步口令', '请妥善保管，遗忘后无法找回', confirmation.value, (v) => { confirmation.value = v; }) : null,
      h('div', { class: 'aips-cloud-actions' }, [
        button('返回', resetPreview),
        button(upload ? '确认上传' : '确认应用到本机', confirm, {
          icon: 'check', class: 'aips-btn-primary', disabled: !Object.values(selection).some(Boolean),
        }),
      ]),
    ];
  };

  return {
    busy, resetPreview,
    render: () => h('section', { class: 'aips-settings-pane aips-connection aips-cloud-sync' }, [
      ...(preview.value ? renderPreview(preview.value) : renderForm()),
      busy.value || status.value ? h('div', {
        class: status.value?.error ? 'aips-text-danger' : 'aips-text-primary', role: 'status',
      }, busy.value || status.value.text) : null,
    ]),
  };
}
