import { DB_NAME, DEFAULT_LLM_PROFILE, DEFAULT_SETTINGS, KNOWN_PLAYLIST_PRESETS, PLAYLIST_GROUPS } from '../constants.js';

// 旧版设置仍可读取。只有分组说明参与分类、保存和同步。
function descriptionsOnly(rules) {
  const result = {};
  for (const [id, rule] of Object.entries(rules || {})) {
    const description = typeof rule?.description === 'string' ? rule.description.trim() : '';
    if (description && /^[a-zA-Z0-9][\w-]{0,127}$/.test(id)) result[id] = { description };
  }
  return result;
}

function localDay(date) {
  const pad = (n) => String(n).padStart(2, '0');
  return date.getFullYear() + '-' + pad(date.getMonth() + 1) + '-' + pad(date.getDate());
}

const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS model_usage (
  day TEXT PRIMARY KEY,
  calls INTEGER NOT NULL,
  tokens INTEGER NOT NULL,
  reported INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS kv_store (
  key TEXT PRIMARY KEY,
  value_json TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS playlist_profiles (
  list_id TEXT PRIMARY KEY,
  global_id TEXT DEFAULT '',
  name TEXT NOT NULL,
  dimension_group TEXT NOT NULL DEFAULT 'scene',
  is_exclusive INTEGER NOT NULL DEFAULT 0,
  enabled INTEGER NOT NULL DEFAULT 1,
  description TEXT DEFAULT '',
  keywords_json TEXT DEFAULT '[]',
  exclude_keywords_json TEXT DEFAULT '[]',
  pinned_tracks_json TEXT DEFAULT '[]',
  last_count INTEGER DEFAULT 0,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS track_features (
  track_key TEXT PRIMARY KEY,
  hash TEXT DEFAULT '',
  mix_id TEXT DEFAULT '',
  audio_id TEXT DEFAULT '',
  name TEXT NOT NULL,
  singers_json TEXT DEFAULT '[]',
  album_id TEXT DEFAULT '',
  album_name TEXT DEFAULT '',
  bpm REAL DEFAULT 0,
  bpm_type INTEGER DEFAULT 0,
  timelen INTEGER DEFAULT 0,
  publish_date TEXT DEFAULT '',
  raw_lang TEXT DEFAULT '',
  detected_lang TEXT DEFAULT '',
  genre_tags_json TEXT DEFAULT '{}',
  version_tags_json TEXT DEFAULT '[]',
  lyric_summary TEXT DEFAULT '',
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS album_cache (
  album_id TEXT PRIMARY KEY,
  album_name TEXT DEFAULT '',
  intro TEXT DEFAULT '',
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS ignored_tracks (
  track_key TEXT PRIMARY KEY,
  hash TEXT DEFAULT '',
  mix_id TEXT DEFAULT '',
  name TEXT NOT NULL,
  reason TEXT DEFAULT '',
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS llm_profiles (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  provider_type TEXT NOT NULL DEFAULT 'openai-compatible',
  base_url TEXT NOT NULL,
  api_key TEXT DEFAULT '',
  model TEXT NOT NULL,
  temperature REAL DEFAULT 0.2,
  max_tokens INTEGER DEFAULT 4096,
  timeout_ms INTEGER DEFAULT 60000,
  extra_system_prompt TEXT DEFAULT '',
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS user_feedback (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  track_key TEXT NOT NULL,
  hash TEXT DEFAULT '',
  mix_id TEXT DEFAULT '',
  name TEXT NOT NULL,
  singers_json TEXT DEFAULT '[]',
  assigned_playlists_json TEXT NOT NULL,
  source TEXT DEFAULT 'manual',
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS sync_runs (
  run_id TEXT PRIMARY KEY,
  started_at INTEGER NOT NULL,
  finished_at INTEGER DEFAULT 0,
  status TEXT NOT NULL,
  liked_count_before INTEGER DEFAULT 0,
  liked_count_after INTEGER DEFAULT 0,
  planned_remove INTEGER DEFAULT 0,
  actual_remove INTEGER DEFAULT 0,
  planned_add INTEGER DEFAULT 0,
  actual_add INTEGER DEFAULT 0,
  summary_json TEXT DEFAULT '{}',
  error TEXT DEFAULT ''
);

CREATE TABLE IF NOT EXISTS sync_run_items (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  run_id TEXT NOT NULL,
  action TEXT NOT NULL,
  list_id TEXT NOT NULL,
  list_name TEXT NOT NULL,
  track_key TEXT NOT NULL,
  track_json TEXT NOT NULL,
  status TEXT NOT NULL,
  error TEXT DEFAULT '',
  created_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_sync_runs_time ON sync_runs(started_at DESC, run_id DESC);
CREATE INDEX IF NOT EXISTS idx_sync_run_items_run_id ON sync_run_items(run_id);
CREATE INDEX IF NOT EXISTS idx_user_feedback_track_key ON user_feedback(track_key);
`;

function safeParse(str, fallback) {
  if (!str) return fallback;
  try {
    return JSON.parse(str);
  } catch {
    return fallback;
  }
}

export class PluginDatabase {
  constructor(ctx) {
    this.ctx = ctx;
    this.db = null;
  }

  async open() {
    if (this.db) return this.db;
    const handle = await this.ctx.sqlite.open({ name: DB_NAME });
    if (!handle?.ok) {
      throw new Error(handle?.error || '无法打开插件 SQLite 数据库');
    }
    this.db = handle;
    const execRes = await this.db.exec(SCHEMA_SQL);
    if (!execRes?.ok) {
      throw new Error(execRes?.error || '初始化插件数据库表结构失败');
    }
    await this._ensureDefaultLlmProfile();
    // 旧选项已不参与运行，清理失败时下次启动再试。
    await this._removeRetiredSettings().catch(() => {});
    return this.db;
  }

  async close() {
    if (!this.db) return;
    try {
      await this.db.close();
    } finally {
      this.db = null;
    }
  }

  async _ensureOpen() {
    if (!this.db) await this.open();
  }

  async _execTxChunked(statements, chunkSize = 400) {
    await this._ensureOpen();
    for (let i = 0; i < statements.length; i += chunkSize) {
      const slice = statements.slice(i, i + chunkSize);
      const res = await this.db.transaction(slice);
      if (!res?.ok) {
        throw new Error(res?.error || 'SQLite 事务写入失败');
      }
    }
  }

  async _ensureDefaultLlmProfile() {
    const res = await this.db.all('SELECT id FROM llm_profiles', [], { limit: 100 });
    if (res?.ok && res.rows.length === 0) {
      await this.saveLlmProfile(DEFAULT_LLM_PROFILE);
    }
  }

  // ---------- KV & Settings ----------

  async _removeRetiredSettings() {
    const result = await this.db.get('SELECT value_json FROM kv_store WHERE key = ?', ['settings']);
    if (!result?.ok) return;
    const raw = result.row?.value_json;
    const settings = safeParse(raw, null);
    if (!settings || typeof settings !== 'object' || !('automation' in settings || 'llmConcurrency' in settings)) return;
    delete settings.automation;
    delete settings.llmConcurrency;
    // 仅清理读到的旧版本，避免覆盖刚刚保存的分组或模型设置。
    await this.db.run('UPDATE kv_store SET value_json = ?, updated_at = ? WHERE key = ? AND value_json = ?',
      [JSON.stringify(settings), Date.now(), 'settings', raw]);
  }

  async getKv(key, fallback = null, strict = false) {
    await this._ensureOpen();
    const res = await this.db.get('SELECT value_json FROM kv_store WHERE key = ?', [key]);
    if (strict && !res?.ok) throw new Error('读取本机配置失败');
    if (!res?.ok || !res.row) return fallback;
    if (strict) return JSON.parse(res.row.value_json);
    return safeParse(res.row.value_json, fallback);
  }

  _kvStatement(key, value) {
    return {
      sql: `INSERT INTO kv_store (key, value_json, updated_at) VALUES (?, ?, ?)
            ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at`,
      params: [key, JSON.stringify(value), Date.now()],
    };
  }

  async setKv(key, value) {
    await this._ensureOpen();
    const { sql, params } = this._kvStatement(key, value);
    const res = await this.db.run(sql, params);
    if (!res?.ok) throw new Error(res?.error || `保存配置 ${key} 失败`);
  }

  async recordUsage({ tokens, reported }, date = new Date()) {
    await this._ensureOpen();
    const result = await this.db.run(
      `INSERT INTO model_usage (day, calls, tokens, reported) VALUES (?, 1, ?, ?)
       ON CONFLICT(day) DO UPDATE SET calls = calls + 1, tokens = tokens + excluded.tokens,
       reported = reported + excluded.reported`, [localDay(date), tokens, reported]);
    if (!result?.ok) throw new Error('模型用量保存失败');
  }

  async getUsage(date = new Date()) {
    await this._ensureOpen();
    const day = localDay(date);
    const result = await this.db.all('SELECT day, calls, tokens, reported FROM model_usage WHERE day BETWEEN ? AND ?',
      [day.slice(0, 7) + '-01', day], { limit: 31 });
    if (!result?.ok) throw new Error('模型用量读取失败');
    const today = { calls: 0, tokens: 0, reported: 0 };
    const month = { ...today };
    for (const row of result.rows) {
      for (const name of Object.keys(month)) {
        month[name] += row[name];
        if (row.day === day) today[name] = row[name];
      }
    }
    return { today, month };
  }

  async pruneExpiredCaches(now = Date.now()) {
    const day = 86400000;
    await this._execTxChunked([
      { sql: "DELETE FROM kv_store WHERE key GLOB 'preview:v1:*' AND updated_at < ?", params: [now - day] },
      { sql: "DELETE FROM kv_store WHERE key GLOB 'scan:v1:*' AND updated_at < ?", params: [now - day] },
      { sql: "DELETE FROM kv_store WHERE key GLOB 'remote_models:*' AND updated_at < ?", params: [now - 7 * day] },
      { sql: 'DELETE FROM album_cache WHERE updated_at < ?', params: [now - 30 * day] },
      { sql: 'DELETE FROM track_features WHERE updated_at < ?', params: [now - 90 * day] },
    ]);
  }

  async invalidatePlaylists(ids) {
    const uniqueIds = [...new Set(ids.map(String))].filter((id) => /^\d+$/.test(id));
    await this._execTxChunked(uniqueIds.map((id) => ({
      sql: 'DELETE FROM kv_store WHERE key GLOB ?', params: ['scan:v1:*:' + id],
    })));
  }

  async getSettings(strict = false) {
    const saved = await this.getKv('settings', {}, strict);
    return { ...DEFAULT_SETTINGS, ...(saved || {}), playlistRules: descriptionsOnly(saved?.playlistRules) };
  }

  async saveSettings(partial, originalRules = null) {
    const current = await this.getSettings(true);
    const next = { ...current, ...partial };
    next.playlistRules = descriptionsOnly(next.playlistRules);
    if (originalRules) {
      // 设置页打开期间扫描可能刚补齐说明，只提交用户实际编辑过的条目。
      const edited = next.playlistRules;
      next.playlistRules = { ...current.playlistRules };
      for (const id of Object.keys({ ...originalRules, ...edited })) {
        if (originalRules[id]?.description === edited[id]?.description) continue;
        if (edited[id]) next.playlistRules[id] = edited[id];
        else delete next.playlistRules[id];
      }
    }
    await this.setKv('settings', next);
    return next;
  }

  async fillMissingDescriptions(generated, original) {
    // 模型请求期间用户可能修改了分组、说明或其他选项。只向仍为空的项写入。
    const saved = await this.getKv('settings', {}, true);
    const rules = descriptionsOnly(saved.playlistRules);
    const filled = [];
    for (const [id, description] of generated) {
      if (rules[id] || saved.playlistGroups?.[id] !== original.playlistGroups?.[id]) continue;
      rules[id] = { description };
      filled.push(id);
    }
    if (filled.length) {
      const { sql, params } = this._kvStatement('settings', { ...saved, playlistRules: rules });
      const result = await this.db.run(sql + ' WHERE kv_store.value_json = ?', [...params, JSON.stringify(saved)]);
      if (!result?.ok) throw new Error('保存分组说明失败');
    }
    // 写入前若设置发生变化，条件更新会跳过。始终以实际保存的说明为准。
    const current = await this.getSettings(true);
    const added = filled.filter((id) => current.playlistRules[id]?.description === generated.get(id));
    return { rules: current.playlistRules, count: added.length };
  }

  async getLastLikedCount() {
    const val = await this.getKv('last_liked_count', null);
    return typeof val === 'number' ? val : null;
  }

  async setLastLikedCount(count) {
    await this.setKv('last_liked_count', Number(count) || 0);
  }

  // ---------- Playlist Profiles ----------

  async getPlaylistProfiles() {
    await this._ensureOpen();
    const { playlistRules } = await this.getSettings();
    const res = await this.db.all('SELECT * FROM playlist_profiles ORDER BY name ASC', [], { limit: 500 });
    if (!res?.ok) return [];
    return res.rows.map((r) => ({
      listId: String(r.list_id),
      globalId: String(r.global_id || ''),
      name: String(r.name),
      dimensionGroup: String(r.dimension_group || 'scene'),
      isExclusive: Boolean(r.is_exclusive),
      enabled: Boolean(r.enabled),
      description: playlistRules[r.list_id]?.description || '',
      pinnedTracks: safeParse(r.pinned_tracks_json, []),
      lastCount: Number(r.last_count || 0),
      updatedAt: Number(r.updated_at || 0),
    }));
  }

  async upsertPlaylistProfile(profile) {
    await this._ensureOpen();
    const now = Date.now();
    const res = await this.db.run(
      `INSERT INTO playlist_profiles (
        list_id, global_id, name, dimension_group, is_exclusive, enabled,
        description, pinned_tracks_json,
        last_count, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(list_id) DO UPDATE SET
        global_id = excluded.global_id,
        name = excluded.name,
        dimension_group = excluded.dimension_group,
        is_exclusive = excluded.is_exclusive,
        enabled = excluded.enabled,
        description = excluded.description,
        pinned_tracks_json = excluded.pinned_tracks_json,
        last_count = excluded.last_count,
        updated_at = excluded.updated_at`,
      [
        String(profile.listId),
        String(profile.globalId || ''),
        String(profile.name),
        String(profile.dimensionGroup || 'scene'),
        profile.isExclusive ? 1 : 0,
        profile.enabled === false ? 0 : 1,
        String(profile.description || ''),
        JSON.stringify(profile.pinnedTracks || []),
        Number(profile.lastCount || 0),
        now,
      ]
    );
    if (!res?.ok) throw new Error(res?.error || `保存歌单画像 ${profile.name} 失败`);
  }

  /**
   * 将云端实时拉取到的【AI】歌单与本地画像合并：
   * - 手动分组优先，未指定时从歌单名与歌单间曲目重合度自动推导；
   * - 若某歌单曲目数 >= 3 且与其他所有【AI】歌单的重合率 < 5%（例如独立专题歌单），自动识别为独占歌单；
   * - 若年代歌单尚未锁定置顶曲目，自动记录当前前 N 首（默认 3 首）为置顶代表曲。
   */
  async syncPlaylistProfilesFromRemote(remotePlaylists, defaultEraPinCount = 3, playlistGroups = {}, rules = {}) {
    const existingList = await this.getPlaylistProfiles();
    const byId = new Map(existingList.map((p) => [String(p.listId), p]));

    // 预计算每张歌单的曲目 key 集合，用于自动推断独占歌单
    const trackKeySets = new Map();
    for (const rp of remotePlaylists) {
      const set = new Set();
      for (const t of rp.tracks || []) {
        if (t.mixId) set.add(`mx:${t.mixId}`);
        if (t.hash) set.add(`hash:${t.hash}`);
      }
      trackKeySets.set(String(rp.listId), set);
    }

    const merged = [];

    for (const rp of remotePlaylists) {
      const id = String(rp.listId);
      const old = byId.get(id);
      const preset = KNOWN_PLAYLIST_PRESETS[rp.name] || null;
      const tracks = rp.tracks || [];

      // 自动推断独占性：曲目 >= 3 且在多歌单场景下与其他歌单几乎零重合（< 5%）
      let autoExclusive = false;
      if (remotePlaylists.length >= 2 && tracks.length >= 3) {
        let overlapped = 0;
        for (const t of tracks) {
          const hitOther = remotePlaylists.some((other) => {
            if (String(other.listId) === id) return false;
            const oSet = trackKeySets.get(String(other.listId));
            return (t.mixId && oSet.has(`mx:${t.mixId}`)) || (t.hash && oSet.has(`hash:${t.hash}`));
          });
          if (hitOther) overlapped++;
        }
        if (overlapped / tracks.length < 0.05) {
          autoExclusive = true;
        }
      }

      const inferredGroup = autoExclusive
        ? 'exclusive'
        : preset
          ? preset.dimensionGroup
          : /(?:80|90|00|10)后|年代|怀旧/.test(rp.name)
            ? 'era'
            : 'scene';

      const manualGroup = playlistGroups?.[id];
      const rule = rules[id] || {};
      const group = Object.hasOwn(PLAYLIST_GROUPS, manualGroup) ? manualGroup : inferredGroup;
      let pinnedTracks = group === 'era' ? old?.pinnedTracks || [] : [];
      const targetPinCount = group === 'era' ? (preset?.pinCount || defaultEraPinCount) : 0;
      if (pinnedTracks.length === 0 && targetPinCount > 0 && tracks.length > 0) {
        pinnedTracks = tracks.slice(0, targetPinCount).map((t) => ({
          trackKey: t.trackKey,
          hash: t.hash,
          mixId: t.mixId,
          name: t.name,
        }));
      }

      const bpms = tracks.map((t) => Number(t.bpm || 0)).filter((b) => b > 30 && b < 260);
      const avgBpm = bpms.length ? Math.round(bpms.reduce((a, b) => a + b, 0) / bpms.length) : 0;

      const profile = {
        listId: id,
        globalId: rp.globalId || old?.globalId || '',
        name: rp.name,
        dimensionGroup: group,
        isExclusive: group === 'exclusive',
        enabled: true,
        description: rule.description?.trim() || '',
        pinnedTracks,
        lastCount: tracks.length,
        avgBpm,
        sampleTracks: tracks.slice(0, 8).map((t) => t.name),
        isNewDiscovered: !old,
      };
      await this.upsertPlaylistProfile(profile);
      merged.push(profile);
    }

    return merged;
  }

  // ---------- Track Features & Album Cache ----------

  async getAllTrackFeatures() {
    await this._ensureOpen();
    const res = await this.db.all('SELECT * FROM track_features', [], { limit: 5000 });
    if (!res?.ok) return new Map();
    const map = new Map();
    for (const r of res.rows) {
      map.set(r.track_key, {
        trackKey: r.track_key,
        hash: r.hash || '',
        mixId: r.mix_id || '',
        audioId: r.audio_id || '',
        name: r.name,
        singers: safeParse(r.singers_json, []),
        albumId: r.album_id || '',
        albumName: r.album_name || '',
        bpm: Number(r.bpm || 0),
        bpmType: Number(r.bpm_type || 0),
        timelen: Number(r.timelen || 0),
        publishDate: r.publish_date || '',
        rawLang: r.raw_lang || '',
        detectedLang: r.detected_lang || '',
        genreTags: safeParse(r.genre_tags_json, {}),
        versionTags: safeParse(r.version_tags_json, []),
        lyricSummary: r.lyric_summary || '',
        updatedAt: Number(r.updated_at || 0),
      });
    }
    return map;
  }

  async upsertTrackFeaturesBatch(featuresList) {
    if (!featuresList.length) return;
    const now = Date.now();
    const stmts = featuresList.map((f) => ({
      sql: `INSERT INTO track_features (
        track_key, hash, mix_id, audio_id, name, singers_json, album_id, album_name,
        bpm, bpm_type, timelen, publish_date, raw_lang, detected_lang,
        genre_tags_json, version_tags_json, lyric_summary, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(track_key) DO UPDATE SET
        hash = excluded.hash,
        mix_id = excluded.mix_id,
        audio_id = excluded.audio_id,
        name = excluded.name,
        singers_json = excluded.singers_json,
        album_id = excluded.album_id,
        album_name = excluded.album_name,
        bpm = excluded.bpm,
        bpm_type = excluded.bpm_type,
        timelen = excluded.timelen,
        publish_date = excluded.publish_date,
        raw_lang = excluded.raw_lang,
        detected_lang = excluded.detected_lang,
        genre_tags_json = excluded.genre_tags_json,
        version_tags_json = excluded.version_tags_json,
        lyric_summary = CASE WHEN excluded.lyric_summary != '' THEN excluded.lyric_summary ELSE track_features.lyric_summary END,
        updated_at = excluded.updated_at`,
      params: [
        String(f.trackKey),
        String(f.hash || ''),
        String(f.mixId || ''),
        String(f.audioId || ''),
        String(f.name || ''),
        JSON.stringify(f.singers || []),
        String(f.albumId || ''),
        String(f.albumName || ''),
        Number(f.bpm || 0),
        Number(f.bpmType || 0),
        Number(f.timelen || 0),
        String(f.publishDate || ''),
        String(f.rawLang || ''),
        String(f.detectedLang || ''),
        JSON.stringify(f.genreTags || {}),
        JSON.stringify(f.versionTags || []),
        String(f.lyricSummary || ''),
        now,
      ],
    }));
    await this._execTxChunked(stmts);
  }

  async getAlbumCacheMap() {
    await this._ensureOpen();
    const res = await this.db.all('SELECT album_id, album_name, intro, updated_at FROM album_cache', [], { limit: 5000 });
    const map = new Map();
    if (!res?.ok) return map;
    for (const r of res.rows) {
      map.set(String(r.album_id), {
        albumId: String(r.album_id),
        albumName: String(r.album_name || ''),
        intro: String(r.intro || ''),
        updatedAt: Number(r.updated_at || 0),
      });
    }
    return map;
  }

  async upsertAlbumCacheBatch(albums) {
    if (!albums.length) return;
    const now = Date.now();
    const stmts = albums.map((a) => ({
      sql: `INSERT INTO album_cache (album_id, album_name, intro, updated_at) VALUES (?, ?, ?, ?)
            ON CONFLICT(album_id) DO UPDATE SET album_name = excluded.album_name, intro = excluded.intro, updated_at = excluded.updated_at`,
      params: [String(a.albumId), String(a.albumName || ''), String(a.intro || ''), now],
    }));
    await this._execTxChunked(stmts);
  }

  // ---------- Ignored Tracks ----------

  async getIgnoredTracks(strict = false) {
    await this._ensureOpen();
    const res = await this.db.all('SELECT * FROM ignored_tracks ORDER BY created_at DESC, track_key', [], { limit: strict ? 2001 : 2000 });
    if (strict && !res?.ok) throw new Error('无法读取忽略清单');
    if (!res?.ok) return [];
    return res.rows.map((r) => ({
      trackKey: r.track_key,
      hash: r.hash || '',
      mixId: r.mix_id || '',
      name: r.name,
      reason: r.reason || '',
      createdAt: Number(r.created_at || 0),
    }));
  }

  async addIgnoredTrack(track, reason = '用户标记仅留我喜欢') {
    await this._ensureOpen();
    const res = await this.db.run(
      `INSERT INTO ignored_tracks (track_key, hash, mix_id, name, reason, created_at) VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT(track_key) DO UPDATE SET name = excluded.name, reason = excluded.reason`,
      [String(track.trackKey), String(track.hash || ''), String(track.mixId || ''), String(track.name || ''), String(reason || ''), Date.now()]
    );
    if (!res?.ok) throw new Error(res?.error || '添加永久忽略失败');
  }

  async removeIgnoredTrack(trackKey) {
    await this._ensureOpen();
    const res = await this.db.run('DELETE FROM ignored_tracks WHERE track_key = ?', [String(trackKey)]);
    if (!res?.ok) throw new Error(res?.error || '移出忽略清单失败');
  }

  // ---------- LLM Profiles ----------

  async getLlmProfiles(strict = false) {
    await this._ensureOpen();
    const res = await this.db.all('SELECT * FROM llm_profiles ORDER BY updated_at DESC, id', [], { limit: strict ? 101 : 100 });
    if (strict && !res?.ok) throw new Error('无法读取模型方案');
    if (!res?.ok) return [];
    return res.rows.map((r) => ({
      id: r.id,
      name: r.name,
      providerType: r.provider_type || 'openai-compatible',
      baseUrl: r.base_url,
      apiKey: r.api_key || '',
      model: r.model,
      temperature: Number(r.temperature ?? 0.2),
      maxTokens: Number(r.max_tokens ?? 4096),
      timeoutMs: Number(r.timeout_ms ?? 60000),
      extraSystemPrompt: r.extra_system_prompt || '',
      updatedAt: Number(r.updated_at || 0),
    }));
  }

  _profileStatement(profile) {
    return {
      sql: `INSERT INTO llm_profiles (
        id, name, provider_type, base_url, api_key, model,
        temperature, max_tokens, timeout_ms, extra_system_prompt, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        name = excluded.name,
        provider_type = excluded.provider_type,
        base_url = excluded.base_url,
        api_key = excluded.api_key,
        model = excluded.model,
        temperature = excluded.temperature,
        max_tokens = excluded.max_tokens,
        timeout_ms = excluded.timeout_ms,
        extra_system_prompt = excluded.extra_system_prompt,
        updated_at = excluded.updated_at`,
      params: [
        String(profile.id),
        String(profile.name || profile.model || '未命名模型'),
        String(profile.providerType || 'openai-compatible'),
        String(profile.baseUrl || '').trim(),
        String(profile.apiKey || '').trim(),
        String(profile.model || '').trim(),
        Number(profile.temperature ?? 0.2),
        Number(profile.maxTokens ?? 4096),
        Number(profile.timeoutMs ?? 60000),
        String(profile.extraSystemPrompt || ''),
        Date.now(),
      ],
    };
  }

  async saveLlmProfile(profile) {
    await this._ensureOpen();
    const { sql, params } = this._profileStatement(profile);
    const res = await this.db.run(sql, params);
    if (!res?.ok) throw new Error(res?.error || '保存大模型配置失败');
  }

  // 仅替换明确选择的配置项。清空和重建必须在同一事务内，避免中途失败丢失密钥。
  async restoreConfig({ models, playlistGroups, playlistRules, ignoredTracks }) {
    const settings = await this.getSettings(true);
    const statements = [];
    if (models) {
      settings.classifierMode = models.classifierMode;
      settings.activeLlmProfileId = models.activeLlmProfileId;
      statements.push(
        { sql: 'DELETE FROM llm_profiles', params: [] },
        { sql: "DELETE FROM kv_store WHERE key GLOB 'remote_models:*'", params: [] },
        ...models.profiles.map((profile) => this._profileStatement(profile))
      );
    }
    if (playlistGroups) settings.playlistGroups = playlistGroups;
    if (playlistRules) settings.playlistRules = descriptionsOnly(playlistRules);
    if (models || playlistGroups || playlistRules) statements.push(this._kvStatement('settings', settings));
    if (ignoredTracks) {
      statements.push({ sql: 'DELETE FROM ignored_tracks', params: [] });
      // 合并多行以适应宿主的单次事务语句数量限制。
      for (let i = 0; i < ignoredTracks.length; i += 80) {
        const rows = ignoredTracks.slice(i, i + 80);
        statements.push({
          sql: 'INSERT INTO ignored_tracks (track_key, hash, mix_id, name, reason, created_at) VALUES ' +
            rows.map(() => '(?, ?, ?, ?, ?, ?)').join(', '),
          params: rows.flatMap((t) => [t.trackKey, t.hash, t.mixId, t.name, t.reason, t.createdAt]),
        });
      }
    }
    const result = await this.db.transaction(statements);
    if (!result?.ok) throw new Error('恢复配置失败');
    return settings;
  }

  async deleteLlmProfile(id) {
    await this._ensureOpen();
    const res = await this.db.run('DELETE FROM llm_profiles WHERE id = ?', [String(id)]);
    if (!res?.ok) throw new Error(res?.error || '删除模型方案失败');
  }

  // ---------- User Feedback & Sync Logs ----------

  async recordUserFeedbackBatch(entries) {
    if (!entries.length) return;
    const now = Date.now();
    const stmts = entries.map((e) => ({
      sql: `INSERT INTO user_feedback (track_key, hash, mix_id, name, singers_json, assigned_playlists_json, source, created_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      params: [
        String(e.trackKey),
        String(e.hash || ''),
        String(e.mixId || ''),
        String(e.name || ''),
        JSON.stringify(e.singers || []),
        JSON.stringify(e.assignedPlaylists || []),
        String(e.source || 'manual'),
        now,
      ],
    }));
    await this._execTxChunked(stmts);
  }

  async getRecentFeedback(limit = 5000) {
    await this._ensureOpen();
    const res = await this.db.all(
      "SELECT * FROM user_feedback WHERE id IN (SELECT MAX(id) FROM user_feedback WHERE source = 'manual' GROUP BY track_key) ORDER BY id DESC",
      [], { limit }
    );
    if (!res?.ok) return [];
    return res.rows.map((r) => ({
      id: r.id,
      trackKey: r.track_key,
      hash: r.hash || '',
      mixId: r.mix_id || '',
      name: r.name,
      singers: safeParse(r.singers_json, []),
      assignedPlaylists: safeParse(r.assigned_playlists_json, []),
      source: r.source || 'manual',
      createdAt: Number(r.created_at || 0),
    }));
  }

  async createSyncRun(run) {
    await this._ensureOpen();
    const result = await this.db.run(
      `INSERT INTO sync_runs (
        run_id, started_at, finished_at, status, liked_count_before, liked_count_after,
        planned_remove, actual_remove, planned_add, actual_add, summary_json, error
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        run.runId,
        run.startedAt,
        run.finishedAt || 0,
        run.status || 'running',
        Number(run.likedCountBefore || 0),
        Number(run.likedCountAfter || 0),
        Number(run.plannedRemove || 0),
        Number(run.actualRemove || 0),
        Number(run.plannedAdd || 0),
        Number(run.actualAdd || 0),
        JSON.stringify(run.summary || {}),
        String(run.error || ''),
      ]
    );
    if (!result?.ok) throw new Error('创建整理记录失败，已停止同步');
  }

  async finishSyncRun(runId, patch) {
    await this._ensureOpen();
    const result = await this.db.run(
      `UPDATE sync_runs SET
        finished_at = ?, status = ?, liked_count_after = ?,
        actual_remove = ?, actual_add = ?, summary_json = ?, error = ?
       WHERE run_id = ?`,
      [
        Date.now(),
        patch.status || 'completed',
        Number(patch.likedCountAfter || 0),
        Number(patch.actualRemove || 0),
        Number(patch.actualAdd || 0),
        JSON.stringify(patch.summary || {}),
        String(patch.error || ''),
        runId,
      ]
    );
    if (!result?.ok) throw new Error('保存整理结果失败，请检查本机存储');
  }

  async appendSyncRunItems(items, { updateCounts = false, retryOf = null } = {}) {
    if (!items.length) return;
    const now = Date.now();
    const stmts = items.map((item) => ({
      sql: `INSERT INTO sync_run_items (run_id, action, list_id, list_name, track_key, track_json, status, error, created_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      params: [
        String(item.runId),
        String(item.action),
        String(item.listId),
        String(item.listName),
        String(item.trackKey),
        JSON.stringify(item.track || {}),
        String(item.status || 'ok'),
        String(item.error || ''),
        now,
      ],
    }));
    // 新批次的实际成功明细和原批次的重试状态同事务提交。
    if (retryOf) {
      for (const item of items) {
        if (item.status !== 'ok' || !item.retryItemId) continue;
        stmts.push({
          sql: `UPDATE sync_run_items SET status = 'retried'
                WHERE id = ? AND run_id = ? AND status = 'failed' AND action = ? AND list_id = ? AND track_key = ?`,
          params: [item.retryItemId, retryOf, item.action, item.listId, item.trackKey],
        });
      }
    }
    if (updateCounts) {
      // 计数和变动明细一起提交，任务中途退出也能在历史页找到可撤销项。
      const count = (action) => items.filter((i) => i.action === action && i.status === 'ok').length;
      stmts.push({
        sql: 'UPDATE sync_runs SET actual_add = actual_add + ?, actual_remove = actual_remove + ? WHERE run_id = ?',
        params: [count('add'), count('remove'), items[0].runId],
      });
    }
    await this._execTxChunked(stmts);
  }

  async markUndone(runId, items) {
    await this._execTxChunked(items.map(({ id }) => ({
      sql: "UPDATE sync_run_items SET status = 'undone' WHERE run_id = ? AND id = ? AND status = 'ok' AND action IN ('add', 'remove')",
      params: [runId, id],
    })));
  }

  async getSyncRunContext(runId) {
    await this._ensureOpen();
    const res = await this.db.get('SELECT status, summary_json FROM sync_runs WHERE run_id = ?', [runId]);
    if (!res?.ok) throw new Error('无法核对整理批次');
    return { status: res.row?.status, summary: safeParse(res.row?.summary_json, {}) };
  }

  async getSyncRuns(limit = 30, { query = '', before = null, failedOnly = false } = {}) {
    await this._ensureOpen();
    const where = [];
    const params = [];
    if (before) {
      where.push('(r.started_at < ? OR (r.started_at = ? AND r.run_id < ?))');
      params.push(before.startedAt, before.startedAt, before.runId);
    }
    const term = query.trim().toLowerCase();
    if (term) {
      where.push(`(instr(lower(r.run_id), ?) > 0 OR instr(datetime(r.started_at / 1000, 'unixepoch', 'localtime'), ?) > 0
        OR EXISTS (SELECT 1 FROM sync_run_items x WHERE x.run_id = r.run_id AND
          (instr(lower(x.list_name), ?) > 0 OR instr(lower(x.track_json), ?) > 0)))`);
      params.push(term, term, term, term);
    }
    const res = await this.db.all(`SELECT r.*,
        COUNT(CASE WHEN i.status = 'ok' AND i.action IN ('add','remove') THEN 1 END) AS undoable,
        COUNT(CASE WHEN i.status = 'undone' THEN 1 END) AS undone,
        COUNT(CASE WHEN i.status = 'failed' THEN 1 END) AS failed,
        COUNT(CASE WHEN i.status = 'retried' THEN 1 END) AS retried
      FROM sync_runs r LEFT JOIN sync_run_items i ON i.run_id = r.run_id
      ${where.length ? 'WHERE ' + where.join(' AND ') : ''}
      GROUP BY r.run_id ${failedOnly ? 'HAVING failed > 0' : ''}
      ORDER BY r.started_at DESC, r.run_id DESC`, params, { limit });
    if (!res?.ok) throw new Error(res?.error || '无法读取整理记录');
    return res.rows.map((r) => ({
      runId: r.run_id,
      startedAt: Number(r.started_at),
      finishedAt: Number(r.finished_at),
      status: r.status,
      undoable: Number(r.undoable ?? (r.actual_add || 0) + (r.actual_remove || 0)),
      undone: Number(r.undone || 0),
      failed: Number(r.failed || 0),
      retried: Number(r.retried || 0),
      likedCountBefore: Number(r.liked_count_before),
      likedCountAfter: Number(r.liked_count_after),
      plannedRemove: Number(r.planned_remove),
      actualRemove: Number(r.actual_remove),
      plannedAdd: Number(r.planned_add),
      actualAdd: Number(r.actual_add),
      summary: safeParse(r.summary_json, {}),
      error: r.error || '',
    }));
  }

  async getSyncRunItems(runId) {
    await this._ensureOpen();
    // 大批次按主键顺序分段读取，避免详情与撤销只拿到前一页。
    const items = [];
    const limit = 1000;
    let lastId = 0;
    while (true) {
      const res = await this.db.all(
        'SELECT * FROM sync_run_items WHERE run_id = ? AND id > ? ORDER BY id ASC',
        [String(runId), lastId],
        { limit }
      );
      if (!res?.ok) throw new Error(res?.error || '无法读取本次整理明细');
      for (const r of res.rows) {
        items.push({
          id: r.id,
          runId: r.run_id,
          action: r.action,
          listId: r.list_id,
          listName: r.list_name,
          trackKey: r.track_key,
          track: safeParse(r.track_json, {}),
          status: r.status,
          error: r.error || '',
          createdAt: Number(r.created_at),
        });
      }
      if (res.rows.length < limit) return items;
      lastId = items[items.length - 1].id;
    }
  }
}
