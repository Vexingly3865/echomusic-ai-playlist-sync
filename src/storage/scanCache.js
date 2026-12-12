import { buildClassificationMessages } from '../classifier/promptBuilder.js';

const MAX_AGE = 24 * 60 * 60 * 1000;
const validVersion = (value) => /^[1-9]\d*$/.test(String(value));

function validSnapshot(snap, list) {
  if (!snap || Date.now() - snap.savedAt > MAX_AGE || !Number.isFinite(snap.savedAt)) return false;
  if (snap.listId !== list.listId || snap.globalId !== list.globalId || !validVersion(snap.listVer)) return false;
  if (!Array.isArray(snap.tracks) || snap.tracks.length !== list.count) return false;
  if (snap.tracks.some((track) => !track?.trackKey || !track.fileId)) return false;
  return new Set(snap.tracks.map((t) => t.fileId)).size === list.count;
}

// 只缓存规范化的歌单曲目，不缓存宿主原始响应。确认执行和撤销始终实读。
export class ScanCache {
  constructor(db, userId, full, kind = 'answers') {
    this.db = db;
    this.prefix = 'scan:v1:' + userId + ':';
    this.answerKey = this.prefix + kind;
    this.writes = Promise.resolve();
    this.full = full;
    this.hits = 0;
    this.answers = new Map();
  }

  async playlist(client, list, signal) {
    if (signal?.aborted) throw new DOMException('任务已中止', 'AbortError');
    const key = this.prefix + list.listId;
    const cached = this.full ? null : await this.db.getKv(key).catch(() => null);
    const usable = validSnapshot(cached, list);
    const version = list.raw?.list_ver;
    if (usable && validVersion(version) && String(cached.listVer) === String(version)) {
      this.hits++;
      return cached;
    }
    // 有的目录不返回版本号，此时第一分页的版本、数量和首批身份都一致才复用其余页。
    const result = await client.readPlaylistTracks(list.listId, list.name, signal, usable && !validVersion(version) ? cached : null);
    if (result === cached) {
      this.hits++;
      return result;
    }
    const entry = validVersion(result.listVer) ? {
      savedAt: Date.now(), listId: list.listId, globalId: list.globalId, listVer: result.listVer, tracks: result.tracks,
    } : null;
    await this.db.setKv(key, entry).catch(() => {});
    return result;
  }

  async loadAnswers() {
    if (this.full) return;
    const rows = await this.db.getKv(this.answerKey, []).catch(() => []);
    if (Array.isArray(rows)) {
      for (const row of rows) {
        if (row?.key && Array.isArray(row.playlists) && Date.now() - row.at < MAX_AGE) this.answers.set(row.key, row);
      }
    }
  }

  async signature(profile, item, profiles) {
    const { id, providerType, baseUrl, model, temperature, maxTokens, extraSystemPrompt } = profile;
    const input = buildClassificationMessages({ items: [item], profiles, extraSystemPrompt });
    const encoded = JSON.stringify([id, providerType, baseUrl, model, temperature, maxTokens, profiles.map((p) => p.listId), input]);
    const hash = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(encoded));
    return Array.from(new Uint8Array(hash), (n) => n.toString(16).padStart(2, '0')).join('');
  }

  remember(key, item) {
    this.answers.set(key, {
      key, at: Date.now(), trackKey: item.trackKey, playlists: [...item.selectedListIds],
      confidence: item.confidence, needsReview: item.needsReview,
    });
  }

  async saveAnswers() {
    // 各并发批次共用写入队列，较慢的旧快照不会覆盖较新的进度。
    this.writes = this.writes.then(() => {
      const recent = [...this.answers.values()].filter((row) => Date.now() - row.at < MAX_AGE);
      return this.db.setKv(this.answerKey, recent.slice(-2000));
    }).catch(() => {});
    await this.writes;
  }
}
