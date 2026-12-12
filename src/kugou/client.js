export function normalizeHash(hash) {
  return String(hash ?? '').trim().toUpperCase();
}

export function normalizeMixId(mix) {
  const s = String(mix ?? '').trim();
  return s && s !== '0' && /^\d+$/.test(s) ? s : '';
}

export function getCanonicalTrackKey(track) {
  const mix = normalizeMixId(track.mixId ?? track.mixsongid ?? track.album_audio_id);
  const hash = normalizeHash(track.hash);
  if (mix && hash) return `${mix}@${hash}`;
  if (mix) return `mx:${mix}`;
  if (hash) return `hash:${hash}`;
  return `file:${String(track.fileId ?? track.fileid ?? track.name ?? '')}`;
}

export function getTrackMatchKeys(track) {
  const keys = [];
  const mix = normalizeMixId(track.mixId ?? track.mixsongid ?? track.album_audio_id);
  const hash = normalizeHash(track.hash);
  if (mix) keys.push(`mx:${mix}`);
  if (hash) keys.push(`hash:${hash}`);
  return keys;
}

export function sanitizeAddTrackName(name) {
  return String(name ?? '')
    .replace(/[|,]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

export function encodeAddTrackData(tracks) {
  return tracks
    .map((t) => {
      const safeName = sanitizeAddTrackName(t.name);
      const hash = normalizeHash(t.hash);
      const albumId = Number(t.albumId || t.album_id || 0) || 0;
      const mixId = Number(normalizeMixId(t.mixId ?? t.mixsongid) || 0) || 0;
      return `${safeName}|${hash}|${albumId}|${mixId}`;
    })
    .join(',');
}

export function normalizeRemoteTrack(raw, index = 0) {
  const singers = Array.isArray(raw.singerinfo)
    ? raw.singerinfo.map((s) => String(s?.name || s?.singername || '').trim()).filter(Boolean)
    : [];
  const hash = normalizeHash(raw.hash);
  const mixId = normalizeMixId(raw.mixsongid ?? raw.album_audio_id);
  const track = {
    index: index + 1,
    fileId: Number(raw.fileid || 0),
    hash,
    mixId,
    audioId: String(raw.audio_id ?? '').trim(),
    albumId: String(raw.album_id ?? '').trim(),
    name: String(raw.name || '').trim(),
    albumName: String(raw.albuminfo?.name || raw.album_name || '').trim(),
    singers,
    bpm: Number(raw.bpm || 0),
    bpmType: Number(raw.bpm_type || 0),
    timelen: Number(raw.timelen || 0),
    publishDate: String(raw.publish_date || '').trim(),
    language: String(raw.language || '').trim(),
    genreTags: raw.tagmap && typeof raw.tagmap === 'object' ? raw.tagmap : {},
    sort: Number(raw.sort || 0),
    fsort: Number(raw.fsort || 0),
    collectTime: Number(raw.collecttime || 0),
    size: Number(raw.size || 0),
    bitrate: Number(raw.bitrate || 0),
  };
  track.trackKey = getCanonicalTrackKey(track);
  return track;
}

export function sleepAbortable(ms, signal) {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new DOMException('任务已中止', 'AbortError'));
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(new DOMException('任务已中止', 'AbortError'));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

export function randomJitter(minMs = 300, maxMs = 600) {
  const lo = Math.max(0, Number(minMs) || 0);
  const hi = Math.max(lo, Number(maxMs) || lo);
  return lo + Math.floor(Math.random() * (hi - lo + 1));
}

function extractVerificationEventId(errOrRes) {
  if (!errOrRes || typeof errOrRes !== 'object') return '';
  const body = errOrRes.response?.data || errOrRes.response?.body || errOrRes.body || errOrRes.data || errOrRes;
  const headers = errOrRes.response?.headers || errOrRes.headers || {};
  const ssa =
    headers['ssa-code'] ||
    headers['SSA-Code'] ||
    body?.ssaCode ||
    body?.ssa_code ||
    body?.data?.ssa_code ||
    body?.data?.event_id ||
    errOrRes.ssaCode ||
    errOrRes.eventId ||
    '';
  if (ssa) return String(ssa).trim();
  const code = Number(body?.error_code ?? body?.errcode ?? errOrRes.error_code ?? 0);
  if (code === 20028) {
    return String(body?.data?.event_id || body?.event_id || body?.data?.ssa_code || '20028').trim();
  }
  return '';
}

function isApiOk(res) {
  if (!res || typeof res !== 'object') return false;
  const status = Number(res.status ?? 1);
  const errCode = Number(res.error_code ?? res.errcode ?? 0);
  return status === 1 && errCode === 0;
}

export class KugouClient {
  constructor(ctx, settings = {}) {
    this.ctx = ctx;
    this.settings = settings;
  }

  updateSettings(settings) {
    this.settings = { ...this.settings, ...settings };
  }

  async _callWithVerify(fn, signal) {
    for (let attempt = 0; attempt < 3; attempt++) {
      if (signal?.aborted) throw new DOMException('任务已中止', 'AbortError');
      try {
        const res = await fn();
        const eventId = extractVerificationEventId(res);
        if (eventId) {
          const verify = await this.ctx.kugouVerification.request(eventId);
          if (!verify?.ok) {
            throw new Error(verify?.canceled ? '已取消酷狗安全验证' : verify?.error || '酷狗安全验证失败');
          }
          continue;
        }
        return res;
      } catch (err) {
        if (err?.name === 'AbortError') throw err;
        const eventId = extractVerificationEventId(err);
        if (eventId && attempt < 2) {
          const verify = await this.ctx.kugouVerification.request(eventId);
          if (!verify?.ok) {
            throw new Error(verify?.canceled ? '已取消酷狗安全验证' : verify?.error || '酷狗安全验证失败');
          }
          continue;
        }
        throw err;
      }
    }
    throw new Error('酷狗接口重试超过最大次数');
  }

  async getCurrentUserId(signal) {
    // 尝试多种方式获取当前登录 userid
    try {
      const info = await this._callWithVerify(() => this.ctx.kugou.user.getUserDetail(), signal);
      const uid = info?.data?.userid || info?.userid || info?.data?.user_id;
      if (uid) return String(uid);
    } catch {
      // fallback
    }
    try {
      const info = await this._callWithVerify(() => this.ctx.kugou.user.getUserInfo(), signal);
      const uid = info?.data?.userid || info?.userid;
      if (uid) return String(uid);
    } catch {
      // fallback
    }
    // 兜底：从 pinia user store 读取
    try {
      const stores = this.ctx.pinia?._s;
      if (stores && typeof stores.get === 'function') {
        const userStore = stores.get('user');
        const uid = userStore?.info?.userid || userStore?.userInfo?.userid;
        if (uid) return String(uid);
      }
    } catch {
      // ignore
    }
    throw new Error('无法获取当前登录的酷狗账号 ID，请确认已在 EchoMusic 登录账号');
  }

  async getAllUserPlaylists(signal) {
    const all = [];
    for (let page = 1; page <= 100; page++) {
      const res = await this._callWithVerify(
        () => this.ctx.kugou.playlist.getUserPlaylists(page, 100),
        signal
      );
      if (!isApiOk(res)) {
        throw new Error(res?.msg || `拉取用户歌单失败 (page=${page})`);
      }
      const batch = res?.data?.info || res?.info;
      if (!Array.isArray(batch)) {
        throw new Error('用户歌单响应格式异常');
      }
      all.push(...batch);
      if (batch.length < 100) return all;
    }
    throw new Error('用户歌单分页超出预期上限');
  }

  classifyOwnedPlaylists(catalog, userId, prefix = '【AI】') {
    const uid = String(userId);
    const owned = catalog.filter(
      (p) => String(p.list_create_userid) === uid && Number(p.source) !== 2
    );

    const likedCandidates = owned.filter((p) => Number(p.is_def) === 2 && p.name === '我喜欢');
    if (likedCandidates.length !== 1) {
      throw new Error(`无法唯一锁定『我喜欢』歌单（匹配到 ${likedCandidates.length} 个）`);
    }
    const liked = likedCandidates[0];

    const normalizedPrefix = String(prefix || '【AI】').trim();
    const aiPlaylists = owned.filter(
      (p) =>
        String(p.name || '').trim().startsWith(normalizedPrefix) &&
        Number(p.type) === 0 &&
        Number(p.is_edit) === 1 &&
        Number(p.is_def || 0) !== 2 &&
        Number(p.listid) > 0
    );

    const aiIds = new Set(aiPlaylists.map((p) => String(p.listid)));
    const otherOwned = owned.filter(
      (p) =>
        String(p.listid) !== String(liked.listid) &&
        !aiIds.has(String(p.listid)) &&
        Number(p.type) === 0 &&
        Number(p.listid) > 0
    );

    return {
      liked: {
        listId: String(liked.listid),
        globalId: String(liked.global_collection_id || ''),
        name: liked.name,
        count: Number(liked.count || 0),
        raw: liked,
      },
      aiPlaylists: aiPlaylists.map((p) => ({
        listId: String(p.listid),
        globalId: String(p.global_collection_id || ''),
        name: String(p.name),
        count: Number(p.count || 0),
        isPrivate: Number(p.is_pri) === 1,
        raw: p,
      })),
      otherOwned: otherOwned.map((p) => ({
        listId: String(p.listid),
        globalId: String(p.global_collection_id || ''),
        name: String(p.name),
        count: Number(p.count || 0),
        isPrivate: Number(p.is_pri) === 1,
        raw: p,
      })),
    };
  }

  async readPlaylistTracks(listId, listName = '', signal, cached = null) {
    const idStr = String(listId);
    for (let retry = 0; retry < 3; retry++) {
      const rows = [];
      let expectedCount = null;
      let listVer = null;
      let drifted = false;

      for (let page = 1; page <= 100; page++) {
        const res = await this._callWithVerify(
          () => this.ctx.kugou.playlist.getPlaylistTracksNew(idStr, page, 300),
          signal
        );
        if (!isApiOk(res)) {
          throw new Error(res?.msg || `拉取歌单『${listName || idStr}』曲目失败`);
        }
        const data = res.data;
        if (!data || String(data.listid) !== idStr) {
          throw new Error(`歌单『${listName || idStr}』返回身份不匹配`);
        }

        // 兼容空歌单（count === 0 && info === null）
        if (page === 1 && Number(data.count) === 0 && (data.info === null || (Array.isArray(data.info) && data.info.length === 0))) {
          return {
            listId: idStr,
            name: listName,
            listVer: data.list_ver ?? 0,
            count: 0,
            tracks: [],
          };
        }

        if (!Array.isArray(data.info)) {
          throw new Error(`歌单『${listName || idStr}』曲目数据异常`);
        }

        if (page === 1) {
          expectedCount = Number(data.count);
          listVer = data.list_ver;
          if (cached && expectedCount === cached.tracks.length && String(listVer) === String(cached.listVer) &&
              data.info.length > 0 && data.info.length < expectedCount && data.info.every((raw, i) => {
                const track = cached.tracks[i];
                return Number(raw.fileid) === track.fileId && normalizeHash(raw.hash) === track.hash &&
                  normalizeMixId(raw.mixsongid ?? raw.album_audio_id) === track.mixId;
              })) return cached;
        } else if (Number(data.count) !== expectedCount || data.list_ver !== listVer) {
          drifted = true;
          break;
        }

        rows.push(...data.info);
        if (rows.length === expectedCount) break;
        if (rows.length > expectedCount || data.info.length === 0) {
          drifted = true;
          break;
        }
      }

      if (drifted) {
        if (retry < 2) {
          await sleepAbortable(350, signal);
          continue;
        }
        throw new Error(`歌单『${listName || idStr}』在拉取期间发生变化，请稍后重试`);
      }

      const uniqueFiles = new Set(rows.map((r) => String(r.fileid)));
      if (rows.length !== expectedCount || uniqueFiles.size !== expectedCount) {
        if (retry < 2) {
          await sleepAbortable(350, signal);
          continue;
        }
        throw new Error(`歌单『${listName || idStr}』分页曲目数量校验不一致 (${rows.length}/${expectedCount})`);
      }

      rows.sort((a, b) => Number(a.sort || 0) - Number(b.sort || 0));
      return {
        listId: idStr,
        name: listName,
        listVer,
        count: rows.length,
        tracks: rows.map((r, idx) => normalizeRemoteTrack(r, idx)),
      };
    }

    throw new Error(`拉取歌单『${listName || idStr}』失败`);
  }

  async addTracksRaw(listId, tracks, signal) {
    if (!tracks.length) return { status: 1 };
    const packed = encodeAddTrackData(tracks);
    return this._callWithVerify(
      () => this.ctx.kugou.playlist.addPlaylistTrack(String(listId), packed),
      signal
    );
  }

  async deleteTracksRaw(listId, fileIds, signal) {
    if (!fileIds.length) return { status: 1 };
    const joined = fileIds.map((id) => String(id)).join(',');
    const res = await this._callWithVerify(
      () => this.ctx.kugou.playlist.deletePlaylistTrack(String(listId), joined),
      signal
    );
    // 酷狗的业务错误也可能正常返回。只有明确成功才能更新本地红心、计数和撤销记录。
    const replies = [res, res?.data].filter((r) => r && typeof r === 'object');
    const failed = replies.find((r) => !isApiOk(r) || r.ok === false || r.success === false);
    const confirmed = replies.some((r) =>
      r.status != null || r.error_code != null || r.errcode != null || r.ok === true || r.success === true
    );
    if (failed || !confirmed) {
      const code = failed?.error_code ?? failed?.errcode;
      const reason = failed?.msg || failed?.message || failed?.error || res?.msg || '酷狗未确认删除成功';
      throw new Error(Number(code) ? `${reason}（错误码 ${code}）` : reason);
    }
    return res;
  }

  // 删除接口的整体成功不代表所有曲目都已移出。只重读，不重复发送删除请求。
  async deleteTracksVerified(listId, name, fileIds, signal) {
    const ids = [...new Set(fileIds.map(Number))];
    if (!ids.length || ids.some((id) => !Number.isSafeInteger(id) || id <= 0)) {
      throw new Error('无法确认云端曲目编号，已停止删除');
    }
    await this.deleteTracksRaw(listId, ids, signal);
    const read = async () => {
      const { tracks } = await this.readPlaylistTracks(listId, name, signal);
      if (tracks.some((t) => !t.fileId)) throw new Error('删除后无法核对曲目编号，请重新扫描');
      return tracks;
    };
    let tracks = await read();
    const requested = new Set(ids);
    if (tracks.some((t) => requested.has(t.fileId))) {
      await sleepAbortable(randomJitter(this.settings.throttleMinMs, this.settings.throttleMaxMs), signal);
      tracks = await read();
    }
    const present = new Set(tracks.map((t) => t.fileId));
    const removed = new Set(ids.filter((id) => !present.has(id)));
    return { removed, tracks, remaining: ids.length - removed.size };
  }

  async saveTrackOrderRaw(listId, listVer, orderPairs, type = 0, signal) {
    if (!orderPairs.length) return { status: 1 };
    const dataStr = orderPairs.map((p) => `${p.fileId}|${p.sort}`).join(',');
    return this._callWithVerify(
      () => this.ctx.kugou.playlist.savePlaylistTrackOrder(String(listId), listVer, dataStr, type),
      signal
    );
  }

  async createPrivatePlaylist(name, signal) {
    const res = await this._callWithVerify(
      () => this.ctx.kugou.playlist.addPlaylist(String(name).trim(), { is_pri: 1, type: 0, source: 1 }),
      signal
    );
    if (!isApiOk(res)) {
      throw new Error(res?.msg || `创建私密歌单『${name}』失败`);
    }
    return res;
  }

  async fetchAlbumIntros(albumIds, existingCacheMap = new Map(), onProgress, signal) {
    const missing = [...new Set(albumIds.map((id) => String(id || '').trim()).filter((id) => id && id !== '0' && !existingCacheMap.has(id)))];
    const fetched = [];
    for (let i = 0; i < missing.length; i++) {
      if (signal?.aborted) throw new DOMException('任务已中止', 'AbortError');
      const id = missing[i];
      try {
        const res = await this._callWithVerify(() => this.ctx.kugou.album.getAlbumDetail(id), signal);
        const list = Array.isArray(res?.data) ? res.data : res?.data ? [res.data] : [];
        const item = list[0]?.base || list[0]?.album_info || list[0] || null;
        if (item) {
          const intro = String(item.intro || '').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
          fetched.push({
            albumId: id,
            albumName: String(item.album_name || ''),
            intro: intro.slice(0, 600),
          });
        }
      } catch {
        // 单个专辑简介拉取失败不阻塞主流程
      }
      if (onProgress) onProgress(i + 1, missing.length);
      if (i < missing.length - 1) {
        await sleepAbortable(120, signal);
      }
    }
    return fetched;
  }

  async fetchSongAudioMetaBatch(mixIds, signal) {
    const unique = [...new Set(mixIds.map((m) => normalizeMixId(m)).filter(Boolean))];
    const result = new Map();
    for (let i = 0; i < unique.length; i += 25) {
      if (signal?.aborted) throw new DOMException('任务已中止', 'AbortError');
      const chunk = unique.slice(i, i + 25);
      try {
        const res = await this._callWithVerify(() => this.ctx.kugou.music.getSongMetadata(chunk), signal);
        for (const item of res?.data || []) {
          const base = item?.base;
          if (base?.album_audio_id) {
            result.set(String(base.album_audio_id), {
              title: String(base.songname || ''),
              artist: String(base.author_name || ''),
              version: String(base.version || ''),
              audioId: String(base.audio_id || ''),
              wideAudioId: String(base.wide_audio_id || ''),
              similarAudioId: String(base.similar_audio_id || ''),
              audioGroupId: String(base.audio_group_id || ''),
              albumName: String(base.album_name || ''),
            });
          }
        }
      } catch {
        // 降级跳过失败批次
      }
      if (i + 25 < unique.length) await sleepAbortable(120, signal);
    }
    return result;
  }
}
