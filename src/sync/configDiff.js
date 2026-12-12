import { PLAYLIST_GROUPS } from '../constants.js';

// 连接地址与密钥仅比较是否变化，不把值返回给界面。
export function configDiff(local, remote, catalog) {
  const rows = [];
  const compare = (section, label, a, b, hidden = false) => {
    if (a === b) return;
    rows.push({ section, label, local: hidden ? '••••' : a || '—', remote: hidden ? '有变化' : b || '—' });
  };
  const left = local.models;
  const right = remote.models;
  const mode = (m) => m && (m.classifierMode === 'cloud' ? '大模型' : '本地');
  const current = (m) => m?.profiles.find((p) => p.id === m.activeLlmProfileId);
  compare('models', '分类引擎', mode(left), mode(right));
  compare('models', '当前方案', current(left)?.name, current(right)?.name);
  const map = (m) => new Map((m?.profiles || []).map((p) => [p.id, p]));
  const a = map(left);
  const b = map(right);
  for (const id of new Set([...a.keys(), ...b.keys()])) {
    const x = a.get(id);
    const y = b.get(id);
    const label = x?.name || y?.name || '未命名方案';
    compare('models', '方案名称', x?.name, y?.name);
    compare('models', label + ' · 模型', x?.model, y?.model);
    if (!x || !y) continue;
    for (const [key, name] of Object.entries({ apiKey: '密钥', baseUrl: '接口地址', extraSystemPrompt: '提示词' })) {
      compare('models', label + ' · ' + name, x[key], y[key], true);
    }
    for (const [key, name] of Object.entries({ temperature: '温度', maxTokens: '输出上限', timeoutMs: '超时', providerType: '服务类型' })) {
      compare('models', label + ' · ' + name, String(x[key]), String(y[key]));
    }
  }
  const names = new Map(catalog.map((p) => [String(p.listId), p.name]));
  const group = (config, id) => config.playlistGroups && (PLAYLIST_GROUPS[config.playlistGroups[id]] || '自动识别');
  for (const id of Object.keys({ ...local.playlistGroups, ...remote.playlistGroups })) {
    compare('playlistGroups', names.get(id) || '歌单 ' + id, group(local, id), group(remote, id));
  }
  for (const id of Object.keys({ ...local.playlistRules, ...remote.playlistRules })) {
    for (const [key, label] of Object.entries({ description: '说明', keywords: '关键词', excludeKeywords: '排除词' })) {
      compare('playlistRules', (names.get(id) || '歌单 ' + id) + ' · ' + label,
        local.playlistRules?.[id]?.[key], remote.playlistRules?.[id]?.[key]);
    }
  }
  if (remote.ignoredTracks) {
    const localKeys = new Set(local.ignoredTracks.map((t) => t.trackKey));
    const remoteKeys = new Set(remote.ignoredTracks.map((t) => t.trackKey));
    for (const t of local.ignoredTracks) {
      if (!remoteKeys.has(t.trackKey)) compare('ignoredTracks', '忽略清单', t.name, '');
    }
    for (const t of remote.ignoredTracks) {
      if (!localKeys.has(t.trackKey)) compare('ignoredTracks', '忽略清单', '', t.name);
    }
  }
  return rows;
}
