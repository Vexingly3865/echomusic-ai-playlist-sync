import { previewRemovals } from './preview.js';
import { enforcePlaylistConstraints } from '../classifier/rules.js';
import { executeSyncPlan } from './runner.js';

export function automationOptions(input = {}) {
  return {
    enabled: input?.enabled === true,
    owner: String(input?.owner || ''),
    startup: input?.startup !== false,
    favorites: input?.favorites !== false,
    daily: input?.daily === true,
    time: /^([01]\d|2[0-3]):[0-5]\d$/.test(input?.time) ? input.time : '20:00',
    mode: ['preview', 'notify', 'add'].includes(input?.mode) ? input.mode : 'preview',
  };
}

export function nextDailyDelay(time, now = new Date()) {
  const [hour, minute] = time.split(':').map(Number);
  const next = new Date(now);
  next.setHours(hour, minute, 0, 0);
  if (next <= now) next.setDate(next.getDate() + 1);
  return next - now;
}

function favoritesOf(store) {
  if (!store?.favoritesLoaded || store.favoritesLoading || !Array.isArray(store.favorites)) return null;
  return new Set(store.favorites.map((song) => {
    const id = song?.mixSongId || song?.mixsongid || song?.mixId || song?.id || song?.hash;
    return String(id || song);
  }));
}

// 单独构造只增不删的计划，任何一首需要人工处理时整批留在预览中。
export function automaticAddPlan(snapshot) {
  const { diff, predictions, profiles, userId, liked } = snapshot;
  if (diff.circuitBreaker.tripped || previewRemovals(snapshot).length || snapshot.warnings.length) return null;
  const groups = new Map();
  for (const item of predictions) {
    if (item.skipped || item.localUnhearted || item.ignorePermanent || item.needsReview ||
        item.manuallyEdited || item.requestFailed || !item.isCompletelyNew) return null;
    if (snapshot.effectiveMode === 'cloud' &&
        !['cloud-llm', 'local-llm', 'llm-cache', 'manual-memory'].includes(item.source)) return null;
    const checked = enforcePlaylistConstraints(item.selectedListIds, profiles, item.missingDimensions);
    if (!checked.valid || checked.listIds.length !== item.selectedListIds.length) return null;
    for (const id of checked.listIds) {
      const target = profiles.find((p) => p.listId === id);
      if (!target) return null;
      if (!groups.has(id)) groups.set(id, { listId: id, listName: target.name, tracks: [] });
      groups.get(id).tracks.push(item.track);
    }
  }
  if (!groups.size) return null;
  return {
    automatic: true, userId, likedCountBefore: liked.tracks.length, additions: [...groups.values()], removals: [],
  };
}

export class AutomaticOrganizer {
  constructor(service) {
    this.service = service;
    this.state = service.ctx.vue?.ref?.(null) || { value: null };
    this.settings = automationOptions();
    this.pending = null;
    this.running = null;
    this.frontOpen = false;
  }

  configure(input, startup = false) {
    this.stop();
    this.settings = automationOptions(input);
    const cfg = this.settings;
    if (!cfg.enabled || !cfg.owner) return;
    if (startup && cfg.startup) this.schedule('启动检查', 12000);
    if (cfg.daily) {
      const arm = () => {
        this.dailyTimer = setTimeout(() => {
          this.schedule('定时检查', 0);
          arm();
        }, nextDailyDelay(cfg.time));
        this.dailyTimer.unref?.();
      };
      arm();
    }
    if (cfg.favorites && this.service.ctx.stores?.playlist) {
      const get = () => favoritesOf(this.service.ctx.stores?.playlist);
      let previous = get();
      const changed = (current) => {
        if (!current) {
          if (!this.service.ctx.stores?.playlist?.favoritesLoaded) previous = null;
          return;
        }
        if (previous && [...current].some((id) => !previous.has(id))) this.schedule('新增红心', 8000);
        previous = current;
      };
      if (this.service.ctx.vue?.watch) this.unwatch = this.service.ctx.vue.watch(get, changed);
      else {
        this.poll = setInterval(() => changed(get()), 10000);
        this.poll.unref?.();
      }
    }
  }

  schedule(reason, delay) {
    clearTimeout(this.timer);
    this.timer = setTimeout(() => this.run(reason), delay);
    this.timer.unref?.();
  }

  clear() {
    this.pending = null;
    this.state.value = null;
  }

  stop() {
    clearTimeout(this.timer);
    clearTimeout(this.dailyTimer);
    clearInterval(this.poll);
    this.unwatch?.();
    this.unwatch = null;
    this.controller?.abort();
    this.settings = automationOptions();
    this.clear();
  }

  run(reason, dryRun = false) {
    const cfg = this.settings;
    if (!cfg.enabled || !cfg.owner) return;
    if (this.running || this.service.syncBusy || this.frontOpen) {
      if (!dryRun && reason === '新增红心') this.schedule(reason, 60000);
      if (dryRun) this.service.ctx.toast?.info?.('请先关闭预览或体检，等待当前操作完成');
      return;
    }
    const controller = this.controller = new AbortController();
    this.clear();
    this.state.value = { busy: true, message: reason + '进行中…' };
    this.running = this.service.withSyncLock(() => this.check(cfg, reason, dryRun, controller.signal))
      .catch((err) => {
        if (cfg !== this.settings) return;
        const message = err?.name === 'AbortError' ? '自动整理已停止' : '自动检查未完成，请核对登录、设置或整理记录';
        this.state.value = { message };
        if (cfg.mode !== 'preview' || dryRun) this.service.ctx.toast?.warning?.(message);
      }).finally(() => {
        this.running = null;
        this.controller = null;
      });
    return this.running;
  }

  async check(cfg, reason, dryRun, signal) {
    const service = this.service;
    const publish = (message, state = {}) => {
      if (cfg !== this.settings) return;
      this.state.value = { message, ...state };
      if ((cfg.mode !== 'preview' && (state.pending || state.written)) || dryRun) service.ctx.toast?.info?.(message);
    };
    if (JSON.stringify(automationOptions((await service.db.getSettings(true)).automation)) !== JSON.stringify(cfg)) {
      return publish('自动整理设置已更改，请重新保存');
    }
    if (await service.drafts.read(cfg.owner)) return publish('有本机草稿，自动整理已暂停');
    if (String(await service.kugou.getCurrentUserId(signal)) !== cfg.owner) {
      return publish('当前账号与启用时不同，自动整理已暂停');
    }
    const snap = await service.buildPreview(null, signal, false, false, cfg.owner);
    if (signal.aborted) throw new DOMException('已停止', 'AbortError');
    const settings = await service.db.getSettings(true);
    if (JSON.stringify(automationOptions(settings.automation)) !== JSON.stringify(cfg) ||
        String(await service.kugou.getCurrentUserId(signal)) !== cfg.owner) {
      return publish('账号或设置发生变化，本次自动整理已停止');
    }
    const count = snap.predictions.length;
    const remove = previewRemovals(snap).length;
    if (!count && !remove) return publish(reason + '完成，暂无待整理歌曲');
    const plan = !dryRun && cfg.mode === 'add' && automaticAddPlan(snap);
    if (!plan) {
      this.pending = snap;
      return publish(`${reason} · 待归类 ${count} 首 · 待清理 ${remove} 条，请在插件中核对`, { pending: true });
    }
    service.checkPreviewGroups(settings, snap);
    if (this.frontOpen || await service.drafts.read(cfg.owner)) return publish('已有手动调整，自动整理已暂停');
    if (signal.aborted) throw new DOMException('已停止', 'AbortError');
    const result = await executeSyncPlan({
      ctx: service.ctx, db: service.db, kugouClient: service.kugou, plan, profiles: snap.profiles,
      settings, externalSignal: signal,
    });
    publish(`自动整理新增 ${result.actualAdd} 条` +
      (result.failedAdds.length ? '，部分失败，请查看整理记录' : '，可在整理记录中撤销'), { written: true });
  }

  async openPreview() {
    return this.service.withSyncLock(async () => {
      const snap = this.pending;
      if (!snap) throw new Error('请重新扫描');
      if (Date.now() - snap.scannedAt > 86400000 ||
          String(await this.service.kugou.getCurrentUserId()) !== String(snap.userId)) {
        this.clear();
        throw new Error('账号已切换或预览已过期，请重新扫描');
      }
      this.service.checkPreviewGroups(await this.service.db.getSettings(true), snap);
      if (this.pending !== snap) throw new Error('自动预览已变化，请重新扫描');
      this.clear();
      this.service.lastSnapshot = snap;
      return snap;
    });
  }
}
