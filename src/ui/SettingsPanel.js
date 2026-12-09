import { DEFAULT_LLM_PROFILE, DIMENSION_LABELS } from '../constants.js';

export function createSettingsPanel(ctx, service) {
  const { defineComponent, ref, reactive, computed, onMounted, h } = ctx.vue;

  return defineComponent({
    name: 'AiPlaylistSyncSettings',
    setup() {
      const loading = ref(true);
      const saving = ref(false);
      const testingLlm = ref(false);
      const testState = reactive({ status: '', message: '' }); // '' | 'ok' | 'err'
      const fetchingModels = ref(false);
      const fetchModelStatus = ref('');
      const remoteModels = ref([]);
      const modelFilter = ref('');
      const showApiKey = ref(false);

      const settings = reactive({
        prefix: '【AI】',
        classifierMode: 'cloud',
        circuitBreakerDropRatio: 0.2,
        batchSizeAdd: 35,
        batchSizeDel: 40,
        throttleMinMs: 300,
        throttleMaxMs: 600,
        localThreshold: 0.42,
        hybridConfidenceThreshold: 0.65,
        llmBatchSize: 18,
        fewShotPerTrack: 4,
        fetchAlbumIntro: true,
        autoProtectPinned: true,
        defaultPinCountForEra: 3,
        inboxPlaylistName: '',
        activeLlmProfileId: 'default-openai',
      });

      const llmProfiles = ref([]);
      const editingLlm = reactive({ ...DEFAULT_LLM_PROFILE });
      const playlistProfiles = ref([]);
      const ignoredTracks = ref([]);

      const loadCachedModels = async (profileId) => {
        const cached = await service.db.getKv(`remote_models:${profileId}`, []);
        remoteModels.value = Array.isArray(cached) ? cached : [];
        modelFilter.value = '';
        fetchModelStatus.value = remoteModels.value.length ? `已缓存 ${remoteModels.value.length} 个模型` : '';
      };

      const filteredRemoteModels = computed(() => {
        const q = modelFilter.value.trim().toLowerCase();
        const base = remoteModels.value;
        if (!q) return base;
        return base.filter((m) => m.toLowerCase().includes(q));
      });

      const loadAll = async () => {
        loading.value = true;
        try {
          const s = await service.db.getSettings();
          Object.assign(settings, s);
          llmProfiles.value = await service.db.getLlmProfiles();
          const active =
            llmProfiles.value.find((p) => p.id === settings.activeLlmProfileId) ||
            llmProfiles.value[0] ||
            DEFAULT_LLM_PROFILE;
          Object.assign(editingLlm, active);
          await loadCachedModels(editingLlm.id);
          playlistProfiles.value = await service.db.getPlaylistProfiles();
          ignoredTracks.value = await service.db.getIgnoredTracks();
        } finally {
          loading.value = false;
        }
      };

      onMounted(loadAll);

      const handleSelectLlm = async (id) => {
        settings.activeLlmProfileId = id;
        const hit = llmProfiles.value.find((p) => p.id === id);
        if (hit) Object.assign(editingLlm, hit);
        testState.status = '';
        testState.message = '';
        await loadCachedModels(editingLlm.id);
      };

      const handleCreateLlm = () => {
        const id = `llm-${Date.now()}`;
        const fresh = {
          ...DEFAULT_LLM_PROFILE,
          id,
          name: `自定义模型 ${llmProfiles.value.length + 1}`,
          baseUrl: 'https://api.deepseek.com/v1',
          model: 'deepseek-chat',
          apiKey: '',
        };
        llmProfiles.value = [...llmProfiles.value, fresh];
        settings.activeLlmProfileId = id;
        Object.assign(editingLlm, fresh);
        remoteModels.value = [];
        modelFilter.value = '';
        fetchModelStatus.value = '';
        testState.status = '';
        testState.message = '';
      };

      const handleFetchModels = async () => {
        if (!editingLlm.baseUrl?.trim()) {
          ctx.toast.warning('请先填写 API Base URL');
          return;
        }
        fetchingModels.value = true;
        fetchModelStatus.value = '正在拉取远端模型...';
        try {
          const res = await service.llmClient.fetchModels({ ...editingLlm });
          remoteModels.value = res.models;
          modelFilter.value = '';
          await service.db.setKv(`remote_models:${editingLlm.id}`, res.models);
          if (!editingLlm.model && res.models.length > 0) {
            editingLlm.model = res.models[0];
          }
          fetchModelStatus.value = `共 ${res.models.length} 个模型（${res.latencyMs}ms）`;
          ctx.toast.success(`成功拉取 ${res.models.length} 个远端模型`);
        } catch (err) {
          fetchModelStatus.value = err?.message || String(err);
          ctx.toast.danger(fetchModelStatus.value);
        } finally {
          fetchingModels.value = false;
        }
      };

      const handleDeleteLlm = async () => {
        if (llmProfiles.value.length <= 1) {
          ctx.toast.warning('至少保留一套模型配置');
          return;
        }
        await service.db.deleteLlmProfile(editingLlm.id);
        llmProfiles.value = llmProfiles.value.filter((p) => p.id !== editingLlm.id);
        await handleSelectLlm(llmProfiles.value[0].id);
        await service.db.saveSettings({ activeLlmProfileId: settings.activeLlmProfileId });
        ctx.toast.success('已删除模型配置');
      };

      const handleSaveAll = async () => {
        saving.value = true;
        try {
          await service.db.saveLlmProfile({ ...editingLlm, temperature: DEFAULT_LLM_PROFILE.temperature });
          await service.db.saveSettings({ ...settings });
          service.kugou.updateSettings({ ...settings });
          for (const pl of playlistProfiles.value) {
            await service.db.upsertPlaylistProfile(pl);
          }
          llmProfiles.value = await service.db.getLlmProfiles();
          ctx.toast.success('全部设置已保存');
        } catch (err) {
          ctx.toast.danger(`保存失败：${err?.message || String(err)}`);
        } finally {
          saving.value = false;
        }
      };

      const handleTestLlm = async () => {
        testingLlm.value = true;
        testState.status = '';
        testState.message = '正在测试连接...';
        try {
          await service.db.saveLlmProfile({ ...editingLlm, temperature: DEFAULT_LLM_PROFILE.temperature });
          const res = await service.llmClient.testConnection({ ...editingLlm, temperature: DEFAULT_LLM_PROFILE.temperature });
          testState.status = 'ok';
          testState.message = `连接成功 · ${res.model} (${res.latencyMs}ms)`;
          ctx.toast.success('大模型连通性测试成功');
        } catch (err) {
          testState.status = 'err';
          testState.message = `连接失败：${err?.message || String(err)}`;
          ctx.toast.danger(testState.message);
        } finally {
          testingLlm.value = false;
        }
      };

      const handleRemoveIgnored = async (trackKey) => {
        await service.db.removeIgnoredTrack(trackKey);
        ignoredTracks.value = ignoredTracks.value.filter((t) => t.trackKey !== trackKey);
        ctx.toast.success('已移出永久忽略清单');
      };

      const applyPresetProvider = (preset) => {
        remoteModels.value = [];
        modelFilter.value = '';
        fetchModelStatus.value = '';
        testState.status = '';
        testState.message = '';
        if (preset === 'deepseek') {
          editingLlm.providerType = 'openai-compatible';
          editingLlm.baseUrl = 'https://api.deepseek.com/v1';
          editingLlm.model = 'deepseek-chat';
        } else if (preset === 'openai') {
          editingLlm.providerType = 'openai-compatible';
          editingLlm.baseUrl = 'https://api.openai.com/v1';
          editingLlm.model = 'gpt-4o-mini';
        } else if (preset === 'gemini') {
          editingLlm.providerType = 'openai-compatible';
          editingLlm.baseUrl = 'https://generativelanguage.googleapis.com/v1beta/openai';
          editingLlm.model = 'gemini-2.5-flash';
        } else if (preset === 'ollama') {
          editingLlm.providerType = 'ollama';
          editingLlm.baseUrl = 'http://127.0.0.1:11434/v1';
          editingLlm.model = 'qwen2.5:7b';
          editingLlm.apiKey = '';
        }
      };

      return () => {
        if (loading.value) {
          return h('div', { class: 'aips-settings-root aips-muted' }, '正在加载插件配置...');
        }

        const hasRemoteModels = remoteModels.value.length > 0;
        const modelInRemote = remoteModels.value.includes(editingLlm.model);

        return h('div', { class: 'aips-settings-root' }, [
          // 顶部吸顶保存条
          h('div', { class: 'aips-settings-topbar' }, [
            h('div', null, [
              h('div', { class: 'aips-title' }, 'AI 分类歌单同步设置'),
              h('div', { class: 'aips-text-xs aips-muted aips-mt-2' }, '配置完成后点击右侧保存即可立即生效'),
            ]),
            h(
              'button',
              { class: 'aips-btn aips-btn-primary', disabled: saving.value, onClick: handleSaveAll },
              saving.value ? '保存中...' : '保存全部设置'
            ),
          ]),

          // 1. 分类引擎模式
          h('section', { class: 'aips-card' }, [
            h('div', { class: 'aips-section-head' }, [
              h('h3', { class: 'aips-title' }, '分类引擎模式'),
              h('span', { class: 'aips-text-xs aips-muted' }, '决定扫描新歌时如何调用本地与云端引擎'),
            ]),
            h('div', { class: 'aips-mode-grid' }, [
              ...[
                { id: 'cloud', badge: '推荐', title: '云端大模型主力', desc: '本地提取元数据 + 历史偏好样例，由大模型精准判定跨代翻红与版本氛围' },
                { id: 'hybrid', badge: '省流', title: '混合协同模式', desc: '本地先分类，仅将低置信度、版本敏感、重录版或新歌手交给大模型兜底' },
                { id: 'local', badge: '离线', title: '纯本地模式', desc: '零外部网络请求，仅使用本地 BPM / 曲风 / 歌手先验 / TF-IDF 引擎' },
              ].map((m) =>
                h(
                  'button',
                  {
                    type: 'button',
                    class: ['aips-mode-option', settings.classifierMode === m.id ? 'is-active' : ''],
                    onClick: () => {
                      settings.classifierMode = m.id;
                    },
                  },
                  [
                    h('div', { class: 'aips-inline-row aips-mb-4' }, [
                      h('span', { class: 'aips-mode-name', style: 'margin: 0;' }, m.title),
                      h('span', { class: ['aips-badge', settings.classifierMode === m.id ? 'aips-badge-primary' : 'aips-badge-muted'] }, m.badge),
                    ]),
                    h('div', { class: 'aips-mode-desc' }, m.desc),
                  ]
                )
              ),
            ]),
          ]),

          // 2. 大模型接口配置（整洁分区布局）
          h('section', { class: 'aips-card' }, [
            h('div', { class: 'aips-section-head' }, [
              h('h3', { class: 'aips-title' }, '大模型接口配置'),
              h('span', { class: 'aips-text-xs aips-muted' }, '支持 OpenAI 兼容协议与本机 Ollama，Key 仅存本地 SQLite'),
            ]),

            // 2.1 方案切换工具条
            h('div', { class: 'aips-toolbar-box' }, [
              h('div', { class: 'aips-toolbar-select' }, [
                h('span', { class: 'aips-label aips-shrink-0' }, '当前方案'),
                h(
                  'select',
                  {
                    class: 'aips-input',
                    value: settings.activeLlmProfileId,
                    onChange: (e) => handleSelectLlm(e.target.value),
                  },
                  llmProfiles.value.map((p) => h('option', { value: p.id }, `${p.name} · ${p.model || '未选模型'}`))
                ),
              ]),
              h('div', { class: 'aips-row-gap aips-shrink-0' }, [
                h('button', { type: 'button', class: 'aips-btn aips-btn-sm', onClick: handleCreateLlm }, '+ 新增方案'),
                h('button', { type: 'button', class: 'aips-btn aips-btn-sm aips-btn-danger-ghost', onClick: handleDeleteLlm }, '删除'),
              ]),
            ]),

            // 2.2 常用服务商快捷预设
            h('div', { class: 'aips-preset-bar' }, [
              h('span', { class: 'aips-text-xs aips-muted' }, '快捷预设：'),
              ...[
                { id: 'openai', label: 'OpenAI' },
                { id: 'deepseek', label: 'DeepSeek' },
                { id: 'gemini', label: 'Gemini' },
                { id: 'ollama', label: '本机 Ollama' },
              ].map((p) =>
                h('button', { type: 'button', class: 'aips-chip', onClick: () => applyPresetProvider(p.id) }, p.label)
              ),
            ]),

            // 2.3 连接信息（整齐两列）
            h('div', { class: 'aips-form-grid' }, [
              h('div', { class: 'aips-field' }, [
                h('label', { class: 'aips-label' }, '方案名称'),
                h('input', {
                  class: 'aips-input',
                  placeholder: '便于区分的备注名称',
                  value: editingLlm.name,
                  onInput: (e) => (editingLlm.name = e.target.value),
                }),
              ]),
              h('div', { class: 'aips-field' }, [
                h('label', { class: 'aips-label' }, 'API Base URL'),
                h('input', {
                  class: 'aips-input',
                  placeholder: 'https://api.openai.com/v1',
                  value: editingLlm.baseUrl,
                  onInput: (e) => (editingLlm.baseUrl = e.target.value),
                }),
              ]),
              h('div', { class: 'aips-field' }, [
                h('label', { class: 'aips-label' }, 'API Key（本机 Ollama 可留空）'),
                h('div', { class: 'aips-input-group' }, [
                  h('input', {
                    class: 'aips-input',
                    type: showApiKey.value ? 'text' : 'password',
                    placeholder: 'sk-...',
                    value: editingLlm.apiKey,
                    onInput: (e) => (editingLlm.apiKey = e.target.value),
                  }),
                  h(
                    'button',
                    {
                      type: 'button',
                      class: 'aips-btn aips-btn-sm aips-shrink-0',
                      onClick: () => (showApiKey.value = !showApiKey.value),
                    },
                    showApiKey.value ? '隐藏' : '显示'
                  ),
                ]),
              ]),
              h('div', { class: 'aips-field' }, [
                h('label', { class: 'aips-label' }, '单批处理曲目数（1–40，默认 18）'),
                h('input', {
                  class: 'aips-input',
                  type: 'number',
                  min: 1,
                  max: 40,
                  value: settings.llmBatchSize,
                  onInput: (e) => (settings.llmBatchSize = Number(e.target.value) || 18),
                }),
              ]),
            ]),

            // 2.4 独立整行：远端模型拉取与选择
            h('div', { class: 'aips-model-box' }, [
              h('div', { class: 'aips-inline-row' }, [
                h('div', { class: 'aips-row-gap' }, [
                  h('label', { class: 'aips-label', style: 'font-weight: 600; color: var(--aips-text);' }, '模型选择 (Model)'),
                  fetchModelStatus.value
                    ? h('span', { class: 'aips-text-xs aips-muted' }, fetchModelStatus.value)
                    : null,
                ]),
                h(
                  'button',
                  {
                    type: 'button',
                    class: 'aips-btn aips-btn-sm',
                    disabled: fetchingModels.value,
                    onClick: handleFetchModels,
                  },
                  fetchingModels.value ? '拉取中...' : '从远端拉取模型'
                ),
              ]),

              hasRemoteModels
                ? h('div', { class: 'aips-model-controls' }, [
                    remoteModels.value.length > 8
                      ? h('input', {
                          class: 'aips-input aips-model-search',
                          placeholder: '关键词筛选模型...',
                          value: modelFilter.value,
                          onInput: (e) => (modelFilter.value = e.target.value),
                        })
                      : null,
                    h(
                      'select',
                      {
                        class: 'aips-input aips-model-select',
                        value: modelInRemote ? editingLlm.model : '__custom__',
                        onChange: (e) => {
                          if (e.target.value !== '__custom__') {
                            editingLlm.model = e.target.value;
                          }
                        },
                      },
                      [
                        !modelInRemote
                          ? h(
                              'option',
                              { value: '__custom__' },
                              editingLlm.model ? `当前自定义：${editingLlm.model}` : '请选择一个远端模型...'
                            )
                          : null,
                        ...filteredRemoteModels.value.map((m) => h('option', { value: m }, m)),
                      ]
                    ),
                  ])
                : null,

              h('input', {
                class: 'aips-input',
                placeholder: hasRemoteModels
                  ? '当前模型 ID（已与上方下拉框联动，也可直接微调）'
                  : '请先点击右上角「从远端拉取模型」，或直接手动输入模型 ID',
                value: editingLlm.model,
                onInput: (e) => (editingLlm.model = e.target.value),
              }),
            ]),

            // 2.5 补充提示词
            h('div', { class: 'aips-field aips-mt-12' }, [
              h('label', { class: 'aips-label' }, '补充分类提示词（可选，追加到 System Prompt）'),
              h('textarea', {
                class: 'aips-textarea',
                rows: 2,
                placeholder: '例如：粤语老歌优先进 80/90 后；周杰伦快歌同时进运动和游戏...',
                value: editingLlm.extraSystemPrompt,
                onInput: (e) => (editingLlm.extraSystemPrompt = e.target.value),
              }),
            ]),

            // 2.6 底部测试栏
            h('div', { class: 'aips-card-footer' }, [
              h('div', { class: 'aips-row-gap' }, [
                h(
                  'button',
                  { type: 'button', class: 'aips-btn aips-btn-sm', disabled: testingLlm.value, onClick: handleTestLlm },
                  testingLlm.value ? '测试中...' : '测试连通性'
                ),
                testState.message
                  ? h(
                      'span',
                      {
                        class: [
                          'aips-text-xs',
                          testState.status === 'ok'
                            ? 'aips-text-primary'
                            : testState.status === 'err'
                              ? 'aips-text-danger'
                              : 'aips-muted',
                        ],
                      },
                      testState.message
                    )
                  : null,
              ]),
            ]),
          ]),

          // 3. 歌单维度、独占、置顶与语义定义
          h('section', { class: 'aips-card' }, [
            h('div', { class: 'aips-section-head' }, [
              h('h3', { class: 'aips-title' }, `【AI】歌单维度与语义配置（${playlistProfiles.value.length} 张）`),
              h('span', { class: 'aips-text-xs aips-muted' }, '控制多维度覆盖、独占互斥及大模型理解标准'),
            ]),
            playlistProfiles.value.length === 0
              ? h('p', { class: 'aips-muted aips-text-sm' }, '尚未扫描到歌单画像，请先在插件主页点击一次「扫描变更」。')
              : h(
                  'div',
                  { class: 'aips-stack' },
                  playlistProfiles.value.map((pl) =>
                    h('div', { class: 'aips-subcard', key: pl.listId }, [
                      h('div', { class: 'aips-subcard-top' }, [
                        h('div', { class: 'aips-row-gap' }, [
                          h('strong', { class: 'aips-text-sm' }, pl.name),
                          h('span', { class: 'aips-badge aips-badge-muted' }, `${pl.lastCount} 首`),
                        ]),
                        h('div', { class: 'aips-row-gap' }, [
                          h(
                            'select',
                            {
                              class: 'aips-input aips-input-sm',
                              value: pl.isExclusive ? 'exclusive' : pl.dimensionGroup,
                              onChange: (e) => {
                                const v = e.target.value;
                                pl.isExclusive = v === 'exclusive';
                                pl.dimensionGroup = v;
                              },
                            },
                            Object.entries(DIMENSION_LABELS).map(([k, label]) => h('option', { value: k }, label))
                          ),
                          h('label', { class: 'aips-checkbox-inline' }, [
                            h('input', {
                              type: 'checkbox',
                              checked: pl.enabled !== false,
                              onChange: (e) => (pl.enabled = e.target.checked),
                            }),
                            '参与同步',
                          ]),
                        ]),
                      ]),
                      h('input', {
                        class: 'aips-input aips-mt-8',
                        placeholder: '自然语言语义定义（供大模型理解此歌单收录标准）',
                        value: pl.description,
                        onInput: (e) => (pl.description = e.target.value),
                      }),
                      h('div', { class: 'aips-form-grid aips-mt-8' }, [
                        h('input', {
                          class: 'aips-input aips-input-sm',
                          style: 'width: 100%;',
                          placeholder: '强关键词（逗号分隔，命中即优先归入该歌单）',
                          value: (pl.keywords || []).join(', '),
                          onInput: (e) => {
                            pl.keywords = e.target.value
                              .split(/[,，]/)
                              .map((s) => s.trim())
                              .filter(Boolean);
                          },
                        }),
                        h(
                          'div',
                          { class: 'aips-text-xs aips-muted aips-flex-center' },
                          pl.pinnedTracks?.length
                            ? `已锁定开头置顶 ${pl.pinnedTracks.length} 首：${pl.pinnedTracks.map((t) => t.name).join(' / ')}`
                            : '未锁定置顶曲目'
                        ),
                      ]),
                    ])
                  )
                ),
          ]),

          // 4. 同步安全与基础参数
          h('section', { class: 'aips-card' }, [
            h('div', { class: 'aips-section-head' }, [
              h('h3', { class: 'aips-title' }, '同步安全与高级参数'),
            ]),
            h('div', { class: 'aips-form-grid' }, [
              h('div', { class: 'aips-field' }, [
                h('label', { class: 'aips-label' }, 'AI 歌单名称前缀'),
                h('input', { class: 'aips-input', value: settings.prefix, onInput: (e) => (settings.prefix = e.target.value) }),
              ]),
              h('div', { class: 'aips-field' }, [
                h('label', { class: 'aips-label' }, '待听池歌单名（工具箱使用）'),
                h('input', {
                  class: 'aips-input',
                  placeholder: '例如：待听歌单（留空则不启用待听池清理）',
                  value: settings.inboxPlaylistName,
                  onInput: (e) => (settings.inboxPlaylistName = e.target.value),
                }),
              ]),
              h('div', { class: 'aips-field' }, [
                h('label', { class: 'aips-label' }, '防误清空熔断阈值（0.05 ~ 0.8，默认 0.2）'),
                h('input', {
                  class: 'aips-input',
                  type: 'number',
                  step: '0.05',
                  min: 0.05,
                  max: 0.8,
                  value: settings.circuitBreakerDropRatio,
                  onInput: (e) => (settings.circuitBreakerDropRatio = Number(e.target.value) || 0.2),
                }),
              ]),
              h('div', { class: 'aips-field' }, [
                h('label', { class: 'aips-label' }, '本地引擎打分阈值（默认 0.42）'),
                h('input', {
                  class: 'aips-input',
                  type: 'number',
                  step: '0.02',
                  min: 0.1,
                  max: 0.9,
                  value: settings.localThreshold,
                  onInput: (e) => (settings.localThreshold = Number(e.target.value) || 0.42),
                }),
              ]),
            ]),
            h('div', { class: 'aips-stack aips-mt-12', style: 'gap: 8px;' }, [
              h('label', { class: 'aips-checkbox-inline' }, [
                h('input', {
                  type: 'checkbox',
                  checked: settings.autoProtectPinned !== false,
                  onChange: (e) => (settings.autoProtectPinned = e.target.checked),
                }),
                '自动保护置顶代表曲顺序（防止新增头插挤掉年代歌单开头）',
              ]),
              h('label', { class: 'aips-checkbox-inline' }, [
                h('input', {
                  type: 'checkbox',
                  checked: settings.fetchAlbumIntro !== false,
                  onChange: (e) => (settings.fetchAlbumIntro = e.target.checked),
                }),
                '自动补齐新歌专辑简介（提升游戏/原声识别准确度）',
              ]),
            ]),
          ]),

          // 5. 永久忽略清单
          h('section', { class: 'aips-card' }, [
            h('div', { class: 'aips-section-head' }, [
              h('h3', { class: 'aips-title' }, `永久忽略清单（${ignoredTracks.value.length} 首）`),
              h('span', { class: 'aips-text-xs aips-muted' }, '仅保留在『我喜欢』中，扫描时不再提醒归类'),
            ]),
            ignoredTracks.value.length === 0
              ? h('p', { class: 'aips-muted aips-text-sm', style: 'margin: 0;' }, '暂无永久忽略歌曲。')
              : h(
                  'div',
                  { class: 'aips-stack', style: 'gap: 6px;' },
                  ignoredTracks.value.map((item) =>
                    h('div', { class: 'aips-inline-row aips-subcard', key: item.trackKey }, [
                      h('span', { class: 'aips-text-sm' }, `${item.name}（${item.reason || '忽略'}）`),
                      h('button', { type: 'button', class: 'aips-btn aips-btn-xs', onClick: () => handleRemoveIgnored(item.trackKey) }, '移出忽略'),
                    ])
                  )
                ),
          ]),
        ]);
      };
    },
  });
}
