import { applyManualSelection } from '../sync/preview.js';

const DAY = 86400000;
const keyFor = (userId) => 'preview:v1:' + userId;
const context = (snap) => JSON.stringify([
  snap.ruleVersion, snap.profiles.map((p) => [p.listId, p.globalId, p.name, p.dimensionGroup, p.isExclusive, p.enabled]).sort(),
]);
const membership = (item) => item.existingPlaylists.map((p) => p.listId).sort().join(',');
const rowKey = (row) => JSON.stringify([row.id, row.track.trackKey]);

export class PreviewDrafts {
  constructor(db) {
    this.db = db;
    this.writes = Promise.resolve();
  }

  async available() {
    await this.writes;
    const res = await this.db.db.get(
      "SELECT 1 AS found FROM kv_store WHERE key GLOB 'preview:v1:*' AND value_json != 'null' AND updated_at > ? LIMIT 1",
      [Date.now() - DAY]
    );
    return !!res?.row?.found;
  }

  async read(userId) {
    await this.writes;
    const draft = await this.db.getKv(keyFor(userId));
    return draft && Number.isFinite(draft.at) && Date.now() - draft.at < DAY ? draft : null;
  }

  write(userId, draft) {
    const saving = this.writes.then(() => this.db.setKv(keyFor(userId), draft));
    this.writes = saving.catch(() => {});
    return saving;
  }

  save(snap) {
    const edits = [];
    const exclusions = snap.diff.allRemovals.filter((r) => !r.selected).map(rowKey);
    for (const p of snap.predictions) {
      if (p.localUnhearted) continue;
      for (const row of p.moveRows || []) if (!row.selected) exclusions.push(rowKey(row));
      if (!p.manuallyEdited && !p.skipped && !p.ignorePermanent && !p.rejudged) continue;
      edits.push({
        key: p.trackKey, fileId: p.track.fileId, membership: membership(p),
        ids: p.manuallyEdited || p.rejudged ? [...p.selectedListIds] : null, manual: !!p.manuallyEdited,
        review: !!p.needsReview, skip: !!p.skipped, ignore: !!p.ignorePermanent,
      });
    }
    const draft = edits.length || exclusions.length ? { at: Date.now(), context: context(snap), edits, exclusions } : null;
    return this.write(snap.userId, draft).then(() => !!draft);
  }

  restore(snap, draft) {
    if (context(snap) !== draft.context) throw new Error('歌单或分组说明已更改，请重新扫描');
    const byKey = new Map(draft.edits.map((row) => [row.key, row]));
    const valid = new Set(snap.profiles.filter((p) => p.enabled !== false).map((p) => p.listId));
    const exclusions = new Set(draft.exclusions);
    let count = 0;
    const restoreRemoval = (row) => {
      if (exclusions.has(rowKey(row))) { row.selected = false; count++; }
    };
    snap.diff.allRemovals.forEach(restoreRemoval);
    for (const p of snap.predictions) {
      (p.moveRows || []).forEach(restoreRemoval);
      const edit = byKey.get(p.trackKey);
      if (!edit || p.localUnhearted || p.track.fileId !== edit.fileId || edit.membership !== membership(p)) continue;
      if (edit.ids) {
        if (!edit.ids.every((id) => valid.has(id))) continue;
        if (edit.manual) applyManualSelection(p, edit.ids, snap.profiles);
        else {
          p.selectedListIds = edit.ids;
          p.source = 'llm-cache';
          p.needsReview = edit.review;
          p.rejudged = true;
          p.requestFailed = false;
        }
      }
      p.skipped = edit.skip;
      p.ignorePermanent = edit.ignore;
      count++;
    }
    return { count, skipped: draft.edits.length + draft.exclusions.length - count };
  }
}
