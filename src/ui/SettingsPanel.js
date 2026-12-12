import { DEFAULT_LLM_PROFILE, DEFAULT_SETTINGS, PLAYLIST_GROUPS } from '../constants.js';
import { concurrencyLimit, usageLabel } from '../classifier/batches.js';
import { splitArtistAndTitle } from '../classifier/features.js';
import { automationOptions } from '../sync/automation.js';
import { renderAutomationPanel } from './AutomationPanel.js';
import { createCloudSync } from './CloudSync.js';

const PROVIDERS = {
  OpenAI: { baseUrl: 'https://api.openai.com/v1', model: 'gpt-4o-mini' },
  DeepSeek: { baseUrl: 'https://api.deepseek.com/v1', model: 'deepseek-chat' },
  Gemini: { baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai', model: 'gemini-2.5-flash' },
  Ollama: { baseUrl: 'http://127.0.0.1:11434/v1', model: 'qwen2.5:7b' },
};

const ICONS = {
  sliders: 'M4 7h7m4 0h5M4 17h3m4 0h9M15 7a2 2 0 1 1-4 0 2 2 0 0 1 4 0ZM11 17a2 2 0 1 1-4 0 2 2 0 0 1 4 0Z',
  refresh: 'M20 10a8 8 0 0 0-14-3L4 10m0-5v5h5M4 14a8 8 0 0 0 14 3l2-3m0 5v-5h-5',
  check: 'm5 12 4 4L19 6',
  scene: 'M4 10v4m4-8v12m4-15v18m4-14v10m4-7v4',
  era: 'M21 12a9 9 0 1 1-18 0 9 9 0 0 1 18 0ZM14 12a2 2 0 1 1-4 0 2 2 0 0 1 4 0ZM6 12a6 6 0 0 1 6-6m6 6a6 6 0 0 1-6 6',
  exclusive: 'm12 3 2.8 5.8 6.3.9-4.6 4.5 1.1 6.3L12 17.6l-5.6 2.9 1.1-6.3L3 9.7l6.2-.9Z',
  music: 'M9 17V6l11-2v11M9 17a3 3 0 1 1-6 0 3 3 0 0 1 6 0Zm11-2a3 3 0 1 1-6 0 3 3 0 0 1 6 0Z',
  cloud: 'M10 4c1 5 2 6 7 7-5 1-6 2-7 7-1-5-2-6-7-7 5-1 6-2 7-7ZM19 3v4m2-2h-4m1 10v6m-3-3h6',
  local: 'M5 4h14q2 0 2 2v9q0 2-2 2H5q-2 0-2-2V6q0-2 2-2ZM9 21h6m-3-4v4',
  webdav: 'M7 18a5 5 0 0 1-.6-10A6 6 0 0 1 18 9a4.5 4.5 0 1 1 0 9H7Z',
  upload: 'M12 16V3m-5 5 5-5 5 5M4 15v4a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-4',
  download: 'M12 3v13m-5-5 5 5 5-5M4 15v4a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-4',
  info: 'M21 12a9 9 0 1 1-18 0 9 9 0 0 1 18 0ZM12 11v5m0-9v.25',
  plus: 'M5 12h14M12 5v14',
  trash: 'M4 6h16M9 6V3h6v3m3 0-1 15H7L6 6m4 4v7m4-7v7',
  eye: 'M2 12q10-16 20 0-10 16-20 0ZM15 12a3 3 0 1 1-6 0 3 3 0 0 1 6 0Z',
  hidden: 'm3 3 18 18M9 5q7-2 13 7l-3 4M5 8l-3 4q6 9 14 7M10 10a3 3 0 0 0 4 4',
};

export function createSettingsPanel(ctx, service) {
  const { defineComponent, ref, reactive, computed, onMounted, h } = ctx.vue;
  const icon = (name, size = 16) => h('svg', {
    viewBox: '0 0 24 24', width: size, height: size, fill: 'none', stroke: 'currentColor',
    'stroke-width': 1.8, 'stroke-linecap': 'round', 'stroke-linejoin': 'round', 'aria-hidden': 'true',
  }, [h('path', { d: ICONS[name] })]);
  const button = (label, onClick, opts = {}) => h('button', {
    type: 'button', class: ['aips-btn', opts.class], onClick, disabled: !!opts.disabled,
    title: opts.title, 'aria-label': opts.title,
  }, [opts.icon ? icon(opts.icon) : null, label]);
  const hint = (text) => h('div', { class: 'aips-setting-hint' }, [icon('info'), h('span', null, text)]);

  return defineComponent({
    name: 'AiPlaylistSyncSettings',
    setup() {
      const loading = ref(true);
      const loadError = ref('');
      const saving = ref(false);
      const tab = ref('groups');
      const settings = reactive({ ...DEFAULT_SETTINGS, playlistGroups: {}, playlistRules: {}, automation: automationOptions() });
      const playlists = ref([]);
      const editingDescription = ref(null);
      const fetchingPlaylists = ref(false);
      const ignoredTracks = ref([]);
      const ignoredQuery = ref('');
      const profiles = ref([]);
      const active = computed(() => profiles.value.find((p) => p.id === settings.activeLlmProfileId));
      const savedProfiles = reactive(new Map());
      const savedOptions = ref('');
      const options = () => ({
        classifierMode: settings.classifierMode,
        llmConcurrency: concurrencyLimit(settings.llmConcurrency),
        automation: automationOptions(settings.automation),
        playlistGroups: { ...settings.playlistGroups },
        playlistRules: JSON.parse(JSON.stringify(settings.playlistRules)),
        activeLlmProfileId: settings.activeLlmProfileId,
      });
      const hasChanges = computed(() =>
        JSON.stringify(options()) !== savedOptions.value || profiles.value.length !== savedProfiles.size ||
        profiles.value.some((p) => JSON.stringify(p) !== savedProfiles.get(p.id))
      );
      const markSaved = () => {
        savedProfiles.clear();
        for (const p of profiles.value) savedProfiles.set(p.id, JSON.stringify(p));
        savedOptions.value = JSON.stringify(options());
      };

      const showApiKey = ref(false);
      const testing = ref(false);
      const testResult = ref(null);
      const totals = ref(null);
      const refreshUsage = async () => {
        try { totals.value = await service.db.getUsage?.(); }
        catch { totals.value = null; }
      };
      const fetchingModels = ref(false);
      const remoteModels = ref([]);
      const modelFilter = ref('');
      const filteredModels = computed(() => {
        const q = modelFilter.value.trim().toLowerCase();
        return remoteModels.value.filter((m) => m.toLowerCase().includes(q));
      });

      const resetConnection = () => {
        showApiKey.value = false;
        testResult.value = null;
        modelFilter.value = '';
        remoteModels.value = [];
      };

      const selectProfile = async (id) => {
        resetConnection();
        settings.activeLlmProfileId = id;
        const cached = await service.db.getKv(`remote_models:${id}`, []);
        if (id === active.value?.id && Array.isArray(cached)) remoteModels.value = cached;
      };

      const loadAll = async () => {
        loading.value = true;
        loadError.value = '';
        try {
          const s = await service.db.getSettings();
          Object.assign(settings, s, { automation: automationOptions(s.automation), playlistGroups: { ...s.playlistGroups }, playlistRules: { ...s.playlistRules } });
          if (settings.classifierMode !== 'local') settings.classifierMode = 'cloud';
          profiles.value = await service.db.getLlmProfiles();
          if (!profiles.value.length) profiles.value = [{ ...DEFAULT_LLM_PROFILE }];
          await selectProfile(active.value?.id || profiles.value[0].id);
          ignoredTracks.value = await service.db.getIgnoredTracks();
          await refreshUsage();
          playlists.value = await service.getPlaylistGroupOptions();
          if (tab.value === 'groups' && !playlists.value.length && settings.classifierMode === 'cloud') tab.value = 'engine';
          markSaved();
        } catch (err) {
          loadError.value = err?.message || String(err);
        } finally {
          loading.value = false;
        }
      };
      onMounted(loadAll);
      const cloud = createCloudSync(ctx, service, { button, icon, hint, hasChanges, reload: loadAll });

      const save = async () => {
        saving.value = true;
        try {
          const cfg = settings.automation;
          if (cfg.enabled) {
            if (!cfg.startup && !cfg.favorites && !cfg.daily) throw new Error('请至少选择一种自动检查时间');
            if (cfg.daily && !cfg.time) throw new Error('请设置每日检查时间');
            if (!cfg.owner) cfg.owner = String(await service.kugou.getCurrentUserId());
          } else cfg.owner = '';
          for (const p of profiles.value) {
            if (savedProfiles.get(p.id) !== JSON.stringify(p)) await service.db.saveLlmProfile({ ...p });
          }
          const updated = await service.db.saveSettings(options(), JSON.parse(savedOptions.value).playlistRules);
          settings.playlistRules = { ...updated.playlistRules };
          service.kugou.updateSettings(updated);
          service.automation?.configure(updated.automation);
          for (const id of savedProfiles.keys()) {
            if (!profiles.value.some((p) => p.id === id)) await service.db.deleteLlmProfile(id);
          }
          markSaved();
          ctx.toast.success('设置已保存，下次整理时生效');
          await cloud.afterSave();
        } catch (err) {
          ctx.toast.danger(`保存失败：${err?.message || String(err)}`);
        } finally {
          saving.value = false;
        }
      };

      const refreshPlaylists = async () => {
        fetchingPlaylists.value = true;
        try {
          playlists.value = await service.getPlaylistGroupOptions(true);
          if (!playlists.value.length) ctx.toast.info(`没有找到以「${settings.prefix}」开头的自建歌单`);
        } catch (err) {
          ctx.toast.danger(`刷新歌单失败：${err?.message || String(err)}`);
        } finally {
          fetchingPlaylists.value = false;
        }
      };

      const createProfile = () => {
        const id = `llm-${Date.now()}`;
        profiles.value.push({
          ...DEFAULT_LLM_PROFILE, ...PROVIDERS.DeepSeek, id, name: `自定义模型 ${profiles.value.length + 1}`,
        });
        resetConnection();
        settings.activeLlmProfileId = id;
      };

      const removeProfile = () => {
        if (profiles.value.length < 2) return;
        profiles.value = profiles.value.filter((p) => p.id !== settings.activeLlmProfileId);
        return selectProfile(profiles.value[0].id);
      };

      const setModelAddress = (profile, address) => {
        const normalized = (s) => s.trim().replace(/\/+$/, '');
        if (normalized(profile.baseUrl) !== normalized(address)) {
          resetConnection();
          if (profile.apiKey) {
            profile.apiKey = '';
            ctx.toast.info('API 地址已更改，已清空旧密钥。请按需填写新密钥。');
          }
        }
        profile.baseUrl = address;
      };

      const applyPreset = (name) => {
        const preset = PROVIDERS[name];
        setModelAddress(active.value, preset.baseUrl);
        active.value.model = preset.model;
        active.value.providerType = name === 'Ollama' ? 'ollama' : 'openai-compatible';
        testResult.value = null;
      };

      const fetchModels = async () => {
        const profile = { ...active.value };
        if (!profile.baseUrl.trim()) return ctx.toast.warning('请先填写 API 地址');
        fetchingModels.value = true;
        try {
          const res = await service.llmClient.fetchModels(profile);
          remoteModels.value = res.models;
          modelFilter.value = '';
          if (!active.value.model && res.models.length) active.value.model = res.models[0];
          await service.db.setKv(`remote_models:${profile.id}`, res.models);
          ctx.toast.success(`已获取 ${res.models.length} 个模型`);
        } catch (err) {
          ctx.toast.danger(`获取模型失败：${err?.message || String(err)}`);
        } finally {
          fetchingModels.value = false;
        }
      };

      const testConnection = async () => {
        testing.value = true;
        testResult.value = null;
        try {
          const res = await service.llmClient.testConnection({ ...active.value });
          testResult.value = { ok: true, text: `连接成功 · ${res.latencyMs} ms` };
        } catch (err) {
          testResult.value = { ok: false, text: err?.message || String(err) };
        } finally {
          testing.value = false;
          await refreshUsage();
        }
      };

      const removeIgnored = async (trackKey) => {
        try {
          await service.db.removeIgnoredTrack(trackKey);
          ignoredTracks.value = ignoredTracks.value.filter((t) => t.trackKey !== trackKey);
          ctx.toast.success('已恢复分类，下次整理时生效');
        } catch (err) {
          ctx.toast.danger(`恢复失败：${err?.message || String(err)}`);
        }
      };

      const renderDescription = (p) => {
        const id = p.listId;
        const value = settings.playlistRules[id]?.description || '';
        const groupChanged = settings.playlistGroups[id] !== JSON.parse(savedOptions.value || '{}').playlistGroups?.[id];
        return h('div', { class: 'aips-rule-fields' }, [
          groupChanged && value.trim()
            ? hint('分组已变更，请核对原说明。可直接修改，或清空后保存，让下次 AI 分类重新填写。')
            : null,
          h('label', { class: 'aips-field' }, [
            '分组说明',
            h('textarea', {
              class: 'aips-input', 'aria-label': p.name + '的分组说明',
              placeholder: '留空即可，AI 分类时会自动填写', maxlength: 500, rows: 3, value,
              onInput: (e) => {
                const description = e.target.value;
                if (description) settings.playlistRules[id] = { description };
                else delete settings.playlistRules[id];
              },
            }),
          ]),
          h('div', { class: 'aips-description-actions' }, [
            h('span', { class: 'aips-muted aips-text-xs' }, '说明会提供给分类模型，请勿填写隐私信息。'),
            value.trim() ? button('清空说明', () => { delete settings.playlistRules[id]; }, {
              class: 'aips-btn-xs', title: '清空说明，保存后下次 AI 分类时重新生成',
            }) : null,
          ]),
        ]);
      };

      const renderGroups = () => {
        const count = playlists.value.length;
        const manual = playlists.value.filter((p) => settings.playlistGroups[p.listId]).length;
        return h('section', { class: 'aips-settings-pane' }, [
          h('div', { class: 'aips-settings-tools' }, [
            h('span', null, count ? `${count} 张歌单 · ${manual} 张手动分组` : '读取自建歌单后即可设置分组'),
            button(fetchingPlaylists.value ? '读取中…' : '刷新歌单', refreshPlaylists, {
              icon: 'refresh', disabled: fetchingPlaylists.value,
            }),
          ]),
          count ? hint('AI 分类时会根据歌单名、分组和代表曲目补齐空白说明。已有说明会保留，点「编辑」即可微调。') : null,
          count ? h('div', { class: 'aips-settings-list' }, [
            h('div', { class: 'aips-playlist-row aips-list-head' }, [
              h('span', null, '歌单'), h('span', null, '上次分组'), h('span', null, '分组方式'), h('span', null, '说明'),
            ]),
            ...playlists.value.map((p) => {
              const description = settings.playlistRules[p.listId]?.description?.trim();
              const manualGroup = settings.playlistGroups[p.listId];
              const group = manualGroup || p.lastGroup;
              const title = p.name.startsWith(settings.prefix) ? p.name.slice(settings.prefix.length).trim() : p.name;
              return h('div', { class: 'aips-playlist-row', key: p.listId }, [
                h('div', { class: 'aips-setting-name', title: p.name }, [
                  h('span', { class: ['aips-group-icon', `is-${group || 'auto'}`] }, [icon(ICONS[group] ? group : 'music', 18)]),
                  h('strong', null, title || p.name),
                  h('span', { class: 'aips-muted aips-text-xs' }, `${p.count} 首`),
                ]),
                h('span', { class: 'aips-last-group' }, PLAYLIST_GROUPS[p.lastGroup] || '未扫描'),
                h('select', {
                  class: ['aips-input', manualGroup ? 'is-manual' : ''],
                  'aria-label': `${p.name}的分组`,
                  value: manualGroup || 'auto',
                  onChange: (e) => {
                    if (e.target.value === 'auto') delete settings.playlistGroups[p.listId];
                    else settings.playlistGroups[p.listId] = e.target.value;
                    if (description) editingDescription.value = p.listId;
                  },
                }, [
                  h('option', { value: 'auto' }, '自动识别'),
                  ...Object.entries(PLAYLIST_GROUPS).map(([id, label]) => h('option', { value: id }, label)),
                ]),
                h('button', {
                  type: 'button', class: ['aips-chip', description ? 'is-active' : ''],
                  'aria-label': '编辑' + p.name + '的分组说明', 'aria-expanded': editingDescription.value === p.listId,
                  title: description || '下次 AI 分类时自动填写',
                  onClick: () => { editingDescription.value = editingDescription.value === p.listId ? null : p.listId; },
                }, editingDescription.value === p.listId ? '收起' : description ? '编辑' : '待补'),
                editingDescription.value === p.listId ? renderDescription(p) : null,
              ]);
            }),
          ]) : h('div', { class: 'aips-settings-empty' }, [
            icon('music', 30), h('strong', null, '暂无分类歌单'),
            h('span', null, `在酷狗创建以「${settings.prefix}」开头的歌单，再点「刷新歌单」。`),
          ]),
          hint('一首歌可同时归入场景和年代。独占专题（如 FF14）里的歌会在预览确认后从普通歌单移出。'),
        ]);
      };

      const renderConnection = () => {
        const profile = active.value;
        const field = (key, label, placeholder, extra = {}) => h('input', {
          class: 'aips-input', 'aria-label': label, value: profile[key], placeholder, spellcheck: false,
          onInput: (e) => {
            if (key === 'baseUrl') return setModelAddress(profile, e.target.value);
            profile[key] = e.target.value;
            if (key !== 'name') testResult.value = null;
          },
          ...extra,
        });
        return h('fieldset', { class: 'aips-connection', disabled: testing.value || fetchingModels.value }, [
          h('div', { class: 'aips-profile-row' }, [
            h('select', {
              class: 'aips-input', 'aria-label': '当前方案', value: profile.id,
              onChange: (e) => selectProfile(e.target.value),
            }, profiles.value.map((p) => h('option', { value: p.id, key: p.id }, p.name || '未命名方案'))),
            button('新增方案', createProfile, { icon: 'plus' }),
            button('', removeProfile, { icon: 'trash', title: '删除当前方案', disabled: profiles.value.length < 2 }),
          ]),
          h('div', { class: 'aips-provider-row' }, [
            h('span', { class: 'aips-label' }, '快捷填入'),
            ...Object.entries(PROVIDERS).map(([name, preset]) => h('button', {
              type: 'button', class: ['aips-chip', profile.baseUrl === preset.baseUrl ? 'is-active' : ''],
              onClick: () => applyPreset(name),
            }, name)),
          ]),
          h('div', { class: 'aips-connection-fields' }, [
            h('label', { class: 'aips-field' }, ['方案名称', field('name', '方案名称', '自定义方案名称')]),
            h('label', { class: 'aips-field' }, ['API 地址', field('baseUrl', 'API 地址', 'https://api.example.com/v1')]),
          ]),
          h('div', { class: 'aips-field' }, [
            h('span', null, 'API Key'),
            h('div', { class: 'aips-key-field' }, [
              field('apiKey', 'API Key', '密钥默认保存在本机，Ollama 可留空', {
                type: showApiKey.value ? 'text' : 'password', autocomplete: 'off',
              }),
              button('', () => { showApiKey.value = !showApiKey.value; }, {
                icon: showApiKey.value ? 'hidden' : 'eye', title: showApiKey.value ? '隐藏密钥' : '显示密钥',
              }),
            ]),
          ]),
          h('div', { class: 'aips-field' }, [
            h('span', null, '模型 ID'),
            h('div', { class: 'aips-model-row' }, [
              field('model', '模型 ID', '输入模型 ID 或获取模型列表'),
              button(fetchingModels.value ? '获取中…' : '获取模型', fetchModels, { icon: 'refresh' }),
            ]),
            remoteModels.value.length ? h('div', { class: 'aips-model-row' }, [
              remoteModels.value.length > 8 ? h('input', {
                class: 'aips-input', type: 'search', placeholder: '筛选模型', 'aria-label': '筛选模型',
                value: modelFilter.value, onInput: (e) => { modelFilter.value = e.target.value; },
              }) : null,
              h('select', {
                class: 'aips-input', 'aria-label': '选择远端模型',
                value: filteredModels.value.includes(profile.model) ? profile.model : '',
                onChange: (e) => { profile.model = e.target.value; testResult.value = null; },
              }, [
                h('option', { value: '', disabled: true }, `选择模型（${filteredModels.value.length}）`),
                ...filteredModels.value.map((m) => h('option', { value: m }, m)),
              ]),
            ]) : null,
          ]),
          h('label', { class: 'aips-field' }, [
            'AI 并发请求数',
            h('select', {
              class: 'aips-input', 'aria-label': 'AI 并发请求数', value: String(concurrencyLimit(settings.llmConcurrency)),
              onChange: (e) => { settings.llmConcurrency = concurrencyLimit(e.target.value); },
            }, [1, 2, 3, 4].map((n) => h('option', { value: String(n) }, n === 1 ? '1（默认）' : String(n)))),
            h('span', { class: 'aips-muted aips-text-xs' }, '仅在本机生效。提高并发可加快多批次分类，遇到限流时请调低。'),
          ]),
          h('div', { class: 'aips-connection-test' }, [
            button(testing.value ? '测试中…' : '测试连接', testConnection),
            testResult.value ? h('span', {
              class: testResult.value.ok ? 'aips-text-primary' : 'aips-text-danger', role: 'status',
            }, testResult.value.text) : null,
          ]),
        ]);
      };

      const renderEngine = () => h('section', { class: 'aips-settings-pane' }, [
        h('div', { class: 'aips-mode-grid' }, [
          { id: 'cloud', title: '大模型 AI', desc: '使用云端或本机大模型，参考历史归类。' },
          { id: 'local', title: '本地分类', desc: '根据曲风、速度和听歌偏好分类，无需密钥。' },
        ].map((mode) => {
          const selected = settings.classifierMode === mode.id;
          return h('button', {
            type: 'button', class: 'aips-mode-option', 'aria-pressed': selected,
            onClick: () => { settings.classifierMode = mode.id; showApiKey.value = false; },
          }, [
            h('span', { class: 'aips-mode-title' }, [
              icon(mode.id, 19), mode.title, h('span', { class: 'aips-mode-radio' }),
            ]),
            h('span', { class: 'aips-mode-desc' }, mode.desc),
          ]);
        })),
        totals.value ? h('div', { class: 'aips-usage' }, [
          h('strong', null, '本机模型用量'),
          ...[['today', '今日'], ['month', '本月']].map(([key, label]) =>
            h('span', null, label + '　' + (usageLabel(totals.value[key]) || '暂无请求'))),
          h('small', { class: 'aips-muted' }, '含分类、复查、重试与连接测试。仅统计接口返回的 Token。'),
        ]) : null,
        settings.classifierMode === 'cloud' ? renderConnection()
          : hint('自动分类不会调用大模型。读取和同步歌单仍需连接酷狗，已保存的模型方案会保留。'),
      ]);

      const renderIgnored = () => {
        const q = ignoredQuery.value.trim().toLowerCase();
        const results = ignoredTracks.value.filter((t) => t.name.toLowerCase().includes(q));
        return h('section', { class: 'aips-settings-pane' }, [
          h('div', { class: 'aips-settings-tools' }, [
            h('span', null, '整理时会跳过这些歌曲'),
            ignoredTracks.value.length ? h('input', {
              class: 'aips-input', type: 'search', placeholder: '搜索歌名或歌手', 'aria-label': '搜索歌名或歌手',
              value: ignoredQuery.value, onInput: (e) => { ignoredQuery.value = e.target.value; },
            }) : null,
          ]),
          results.length ? h('div', { class: 'aips-settings-list' }, results.map((t) => {
            const { title, artistText } = splitArtistAndTitle(t.name);
            return h('div', { class: 'aips-ignored-row', key: t.trackKey }, [
              h('div', { class: 'aips-setting-name', title: t.name }, [
                h('span', { class: 'aips-group-icon' }, [icon('music')]),
                h('div', null, [
                  h('strong', null, title),
                  h('div', { class: 'aips-muted aips-text-xs' }, [artistText, t.reason].filter(Boolean).join(' · ')),
                ]),
              ]),
              button('恢复分类', () => removeIgnored(t.trackKey)),
            ]);
          })) : h('div', { class: 'aips-settings-empty' }, [
            icon('music', 30), h('strong', null, q ? '没有匹配的歌曲' : '还没有忽略的歌曲'),
            q ? null : h('span', null, '在整理预览中选择「永久忽略」，歌曲就会出现在这里。'),
          ]),
        ]);
      };

      return () => {
        if (loading.value) return h('div', { class: 'aips-muted' }, '正在加载设置…');
        if (loadError.value) return h('div', { class: 'aips-row-gap' }, [
          h('span', null, `读取设置失败：${loadError.value}`), button('重试', loadAll),
        ]);
        const tabs = [
          { id: 'groups', title: '歌单分组', render: renderGroups },
          { id: 'engine', title: '分类引擎', render: renderEngine },
          { id: 'auto', title: '自动整理', render: () => renderAutomationPanel(ctx, service, settings, hint, !hasChanges.value) },
          { id: 'ignored', title: '忽略清单', render: renderIgnored },
          { id: 'sync', title: '云同步', render: cloud.render },
        ];
        return h('div', { class: 'aips-settings-root' }, [
          h('div', { class: 'aips-settings-topbar' }, [
            h('div', { class: 'aips-settings-heading' }, [
              h('h2', null, [icon('sliders', 21), '歌单整理设置']),
              hasChanges.value ? h('span', { class: 'aips-pending' }, '未保存') : null,
              tab.value !== 'sync' || hasChanges.value ? button(saving.value ? '保存中…' : '保存设置', save, {
                class: 'aips-btn-primary', icon: 'check', disabled: saving.value || !!cloud.busy.value,
              }) : null,
            ]),
            h('div', { class: 'aips-setting-tabs' }, tabs.map((t) =>
              h('button', {
                type: 'button', key: t.id, 'aria-pressed': tab.value === t.id,
                disabled: !!cloud.busy.value,
                onClick: () => {
                  if (tab.value === 'sync' && t.id !== 'sync') cloud.resetPreview();
                  tab.value = t.id;
                  if (t.id === 'engine') refreshUsage();
                  showApiKey.value = false;
                },
              }, t.title)
            )),
          ]),
          h('fieldset', { class: 'aips-setting-body', disabled: saving.value || !!cloud.busy.value }, [
            tabs.find((t) => t.id === tab.value).render(),
          ]),
        ]);
      };
    },
  });
}
