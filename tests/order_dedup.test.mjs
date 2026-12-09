import test from 'node:test';
import assert from 'node:assert/strict';
import { buildPinRestoreOrder, verifyRelativeOrderPreserved } from '../src/kugou/order.js';
import { detectDuplicateTracks } from '../src/toolbox/dedup.js';
import { planInboxPrune, planHeartBackfill } from '../src/toolbox/inboxSync.js';
import { normalizeRemoteTrack } from '../src/kugou/client.js';

function t(id, name, extra = {}) {
  return normalizeRemoteTrack({
    fileid: id,
    hash: extra.hash || `HASH_${id}`,
    mixsongid: extra.mixsongid || 1000 + id,
    audio_id: extra.audio_id || 5000 + id,
    name,
    album_name: extra.album_name || '默认专辑',
    ...extra,
  });
}

test('年代歌单开头置顶代表曲顺序保护', () => {
  const pin1 = t(1, 'BEYOND - 海阔天空');
  const pin2 = t(2, '陈慧娴 - 千千阕歌');
  const pin3 = t(3, '张学友 - 吻别');
  const newAdded = t(99, '凤凰传奇 - 奢香夫人');

  // 模拟酷狗头插把新歌顶到开头，原置顶 3 首被挤到 2..4 位
  const afterPrepend = [newAdded, pin1, pin2, pin3];
  assert.equal(verifyRelativeOrderPreserved([pin1, pin2, pin3], afterPrepend).preserved, true);

  const restore = buildPinRestoreOrder(afterPrepend, [pin1, pin2, pin3]);
  assert.equal(restore.needsReorder, true);
  assert.deepEqual(
    restore.orderPairs.map((x) => x.fileId),
    [1, 2, 3, 99]
  );

  // 已在顶部时无需重排
  const alreadyGood = buildPinRestoreOrder([pin1, pin2, pin3, newAdded], [pin1, pin2, pin3]);
  assert.equal(alreadyGood.needsReorder, false);
});

test('三层重复歌曲检测：同录音编号、同歌手同名、同曲不同版本/异名', () => {
  const tracks = [
    t(1, '林俊杰 - 江南', { audio_id: 777 }),
    t(2, '林俊杰 - 江南', { audio_id: 777 }), // Tier 1: 同 audio_id
    t(3, '陈奕迅 - 浮夸', { audio_id: 801 }),
    t(4, '陈奕迅 - 浮夸', { audio_id: 802 }), // Tier 2: 同歌手同名不同录音
    t(5, '五月天 - 知足', { audio_id: 901 }),
    t(6, '五月天 - 知足 (Live版)', { audio_id: 902 }), // Tier 3: 同曲不同版本
    t(7, '莫文蔚 - 他不爱我', { audio_id: 951, mixsongid: 3001 }),
    t(8, '张杰 - 她不爱我', { audio_id: 952, mixsongid: 3002 }), // Tier 3: via similarAudioId
  ];
  const metaMap = new Map([
    ['3001', { audioId: '951', similarAudioId: '66666' }],
    ['3002', { audioId: '952', similarAudioId: '66666' }],
  ]);

  const rep = detectDuplicateTracks(tracks, metaMap);
  assert.equal(rep.tier1Groups.length, 1);
  assert.equal(rep.tier2Groups.length, 1);
  assert.equal(rep.tier3Groups.length, 2);
  assert.equal(rep.totalGroups, 4);
});

test('待听池移出已红心 & 其余自建歌单补点红心计划', () => {
  const a = t(1, '歌手A - 歌1');
  const b = t(2, '歌手B - 歌2');
  const c = t(3, '歌手C - 歌3');
  const d = t(4, '歌手D - 歌4');

  const liked = [a, b];
  const inbox = { listId: '50', name: '待听池歌单', tracks: [a, c] };
  const other = { listId: '60', name: '随机听', tracks: [b, d] };

  const prune = planInboxPrune(inbox, liked);
  assert.equal(prune.toRemove.length, 1);
  assert.equal(prune.toRemove[0].fileId, 1);
  assert.equal(prune.remainingCount, 1);

  const backfill = planHeartBackfill([inbox, other], liked, '待听池歌单');
  assert.equal(backfill.toAdd.length, 1);
  assert.equal(backfill.toAdd[0].track.fileId, 4);
});
