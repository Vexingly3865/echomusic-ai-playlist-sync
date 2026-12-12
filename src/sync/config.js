import { PLAYLIST_GROUPS } from '../constants.js';
import { SyncError, decryptConfig, encryptConfig, webdavClient } from './webdav.js';

const CONNECTION_KEY = 'webdav_connection_v1';
const SECTIONS = ['models', 'playlistGroups', 'ignoredTracks'];

function check(ok) {
  if (!ok) throw new SyncError('配置内容不完整或格式不受支持，已停止同步');
}

function string(value, max = 1024) {
  check(typeof value === 'string' && value.length <= max);
  return value;
}

function profile(p) {
  check(p && typeof p === 'object' && /^[\w-]+$/.test(string(p.id, 128)));
  const baseUrl = string(p.baseUrl, 4096);
  if (baseUrl) {
    let url;
    try { url = new URL(baseUrl); } catch { throw new SyncError('模型方案中有无效的接口地址'); }
    check(['http:', 'https:'].includes(url.protocol) && !url.username && !url.password);
  }
  check(Number.isFinite(p.temperature) && Number.isSafeInteger(p.maxTokens) && Number.isSafeInteger(p.timeoutMs));
  return {
    id: p.id, name: string(p.name), providerType: string(p.providerType, 128),
    baseUrl, apiKey: string(p.apiKey, 16384), model: string(p.model),
    temperature: p.temperature, maxTokens: p.maxTokens, timeoutMs: p.timeoutMs,
    extraSystemPrompt: string(p.extraSystemPrompt, 65536),
  };
}

// 同步范围采用字段白名单。数据库其他设置、WebDAV 凭据、扫描缓存、历史记录均不能进入快照。
function sections(data) {
  check(data && typeof data === 'object' && !Array.isArray(data));
  const result = {};
  if (Object.hasOwn(data, 'models')) {
    const models = data.models;
    check(models && ['local', 'cloud'].includes(models.classifierMode));
    check(Array.isArray(models.profiles) && models.profiles.length > 0 && models.profiles.length <= 100);
    const profiles = models.profiles.map(profile);
    const ids = new Set(profiles.map((p) => p.id));
    check(ids.size === profiles.length && ids.has(models.activeLlmProfileId));
    result.models = { classifierMode: models.classifierMode, activeLlmProfileId: models.activeLlmProfileId, profiles };
  }
  if (Object.hasOwn(data, 'playlistGroups')) {
    const groups = data.playlistGroups;
    check(groups && typeof groups === 'object' && !Array.isArray(groups));
    for (const [id, group] of Object.entries(groups)) {
      check(/^[a-zA-Z0-9][\w-]{0,127}$/.test(id) && typeof group === 'string' && Object.hasOwn(PLAYLIST_GROUPS, group));
    }
    result.playlistGroups = { ...groups };
  }
  if (Object.hasOwn(data, 'ignoredTracks')) {
    check(Array.isArray(data.ignoredTracks) && data.ignoredTracks.length <= 2000);
    const keys = new Set();
    result.ignoredTracks = data.ignoredTracks.map((t) => {
      check(t && string(t.trackKey) && !keys.has(t.trackKey) && Number.isSafeInteger(t.createdAt));
      keys.add(t.trackKey);
      return {
        trackKey: t.trackKey, hash: string(t.hash), mixId: string(t.mixId), name: string(t.name, 4096),
        reason: string(t.reason, 4096), createdAt: t.createdAt,
      };
    });
  }
  check(Object.keys(result).length);
  return result;
}

async function readLocal(db) {
  const { classifierMode, activeLlmProfileId, playlistGroups } = await db.getSettings(true);
  const profiles = await db.getLlmProfiles(true);
  const ignoredTracks = await db.getIgnoredTracks(true);
  return { models: { classifierMode, activeLlmProfileId, profiles }, playlistGroups, ignoredTracks };
}

function summary(config) {
  const { models, playlistGroups, ignoredTracks } = config;
  return {
    models: models?.profiles.length > 100 ? '超过 100 个'
      : models ? models.profiles.length + ' 个 · ' + (models.classifierMode === 'cloud' ? '大模型' : '本地') : null,
    playlistGroups: playlistGroups ? Object.keys(playlistGroups).length + ' 张' : null,
    ignoredTracks: ignoredTracks?.length > 2000 ? '超过 2000 首' : ignoredTracks ? ignoredTracks.length + ' 首' : null,
  };
}

function checkPhrase(phrase, password) {
  if (typeof phrase !== 'string' || phrase.trim().length < 10) throw new SyncError('请设置至少 10 位的独立同步口令');
  if (phrase === password) throw new SyncError('同步口令不能与 WebDAV 密码相同');
}

export class ConfigSync {
  constructor(ctx, db) {
    this.ctx = ctx;
    this.db = db;
  }

  async hasConnection() {
    return !!(await this.db.getKv(CONNECTION_KEY, null, true));
  }

  async unlock(phrase) {
    const saved = await this.db.getKv(CONNECTION_KEY, null, true);
    const { address, username, password } = await decryptConfig(saved, phrase, 'connection');
    return { address, username, password };
  }

  async forget() {
    await this.db.setKv(CONNECTION_KEY, null);
  }

  async remember({ address, username, password }, phrase) {
    checkPhrase(phrase, password);
    const encrypted = await encryptConfig({ address, username, password }, phrase, 'connection');
    await this.db.setKv(CONNECTION_KEY, encrypted);
  }

  test(connection) {
    return webdavClient(this.ctx, connection).test();
  }

  // 预览只返回数量和提交操作，配置明文不放入界面状态或提示信息。
  async preview(direction, connection, phrase) {
    check(direction === 'upload' || direction === 'download');
    const upload = direction === 'upload';
    checkPhrase(phrase, connection.password);
    const dav = webdavClient(this.ctx, connection);
    const prior = await dav.read();
    if (!prior && !upload) throw new SyncError('此目录还没有云端配置，请先在原设备上传');
    const file = prior ? await decryptConfig(prior.text, phrase, 'settings') : null;
    if (prior) check(Number.isSafeInteger(file?.updatedAt) && file.updatedAt > 0 && file.updatedAt < 8640000000000000);
    const remote = prior ? sections(file.config) : {};
    const local = await readLocal(this.db);
    const source = upload ? local : remote;
    const target = upload ? remote : local;
    // 按方案 ID 比对，另一套方案有密钥并不能保护本方案。缺失的方案也会被整体替换掉。
    const incomingKeys = new Set(source.models?.profiles.filter((p) => p.apiKey.trim()).map((p) => p.id));
    const keysAtRisk = source.models && target.models
      ? target.models.profiles.filter((p) => p.apiKey.trim() && !incomingKeys.has(p.id)).length
      : 0;
    const wouldClearKeys = keysAtRisk > 0;
    const defaults = {
      models: !!source.models && !wouldClearKeys && local.models.profiles.length <= 100,
      // 新设备上的空分组不应默认清空另一端的手动设置。
      playlistGroups: !!source.playlistGroups &&
        (Object.keys(source.playlistGroups).length > 0 || !Object.keys(target.playlistGroups || {}).length),
      ignoredTracks: false,
    };
    return {
      upload, creating: !prior, updatedAt: file?.updatedAt, local: summary(local), remote: summary(remote),
      defaults, wouldClearKeys, keysAtRisk,
      apply: async (selection, confirmation) => {
        if (!prior && confirmation !== phrase) throw new SyncError('两次输入的同步口令不一致');
        const keys = SECTIONS.filter((key) => selection[key] && Object.hasOwn(source, key));
        if (!keys.length) throw new SyncError('请至少选择一项可同步的配置');
        if (keys.includes('models') && local.models.profiles.length > 100) throw new SyncError('模型方案超过 100 个，请取消勾选此项');
        if (keys.includes('ignoredTracks') && local.ignoredTracks.length > 2000) throw new SyncError('忽略清单超过 2000 首，请取消勾选此项');
        if (!upload && (await dav.read())?.text !== prior.text) throw new SyncError('云端配置已变化，请重新预览后再下载');
        const current = await readLocal(this.db);
        if (keys.some((key) => JSON.stringify(current[key]) !== JSON.stringify(local[key]))) {
          throw new SyncError('本机配置已变化，请重新预览');
        }
        const selected = sections(Object.fromEntries(keys.map((key) => [key, source[key]])));
        if (upload) {
          // 未选的云端部分原样保留，例如只更新分组时不能清空另一台设备保存的方案。
          const content = { updatedAt: Date.now(), config: { ...remote, ...selected } };
          await dav.write(await encryptConfig(content, phrase, 'settings'), prior);
          return;
        }
        return this.db.restoreConfig(selected);
      },
    };
  }
}
