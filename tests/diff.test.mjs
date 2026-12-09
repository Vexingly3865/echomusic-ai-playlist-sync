import test from 'node:test';
import assert from 'node:assert/strict';
import { computeSyncDiff, checkCircuitBreaker } from '../src/kugou/diff.js';
import { normalizeRemoteTrack, encodeAddTrackData } from '../src/kugou/client.js';

function makeTrack(overrides) {
  return normalizeRemoteTrack({
    fileid: overrides.fileid ?? 1,
    hash: overrides.hash ?? 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',
    mixsongid: overrides.mixsongid ?? 1001,
    album_id: overrides.album_id ?? 501,
    name: overrides.name ?? '歌手 - 测试歌',
    bpm: overrides.bpm ?? 110,
    publish_date: overrides.publish_date ?? '2010-05-01',
    singerinfo: overrides.singerinfo ?? [{ name: '歌手' }],
    ...overrides,
  });
}

test('联合等效键兼容曲库编号漂移并精确区分同曲不同版本', () => {
  const liked = [
    // 原曲编号漂移：hash 相同、mixsongid 变化
    makeTrack({ fileid: 1, hash: '11111111111111111111111111111111', mixsongid: 2001, name: '林志炫 - 一个深爱的女孩' }),
    // 同曲不同版本：氛围版有红心，戏腔版无红心
    makeTrack({ fileid: 2, hash: '22222222222222222222222222222222', mixsongid: 2002, name: '泽国同学 - 八千里路明月照 (氛围版)' }),
  ];

  const aiPlaylists = [
    {
      listId: '10',
      name: '【AI】放松',
      tracks: [
        // 旧 mixsongid=9999 但 hash 一致 -> 应识别为仍在『我喜欢』中，不可误删
        makeTrack({ fileid: 101, hash: '11111111111111111111111111111111', mixsongid: 9999, name: '林志炫 - 一个深爱的女孩' }),
        // 戏腔版 hash/mix 都不同 -> 应识别为已取消红心待清理
        makeTrack({ fileid: 102, hash: '33333333333333333333333333333333', mixsongid: 2003, name: '泽国同学 - 八千里路明月照 (戏腔版)' }),
      ],
    },
    {
      listId: '20',
      name: '【AI】90后',
      tracks: [
        makeTrack({ fileid: 201, hash: '11111111111111111111111111111111', mixsongid: 2001, name: '林志炫 - 一个深爱的女孩' }),
      ],
    },
  ];

  const profiles = [
    { listId: '10', name: '【AI】放松', dimensionGroup: 'scene', isExclusive: false, enabled: true },
    { listId: '20', name: '【AI】90后', dimensionGroup: 'era', isExclusive: false, enabled: true },
  ];

  const diff = computeSyncDiff({ likedTracks: liked, aiPlaylists, profiles, lastLikedCount: 2 });

  assert.equal(diff.nonHeartRemovals.length, 1);
  assert.equal(diff.nonHeartRemovals[0].fileId, 102);
  assert.equal(diff.toClassify.length, 1);
  assert.equal(diff.toClassify[0].track.mixId, '2002');
  assert.deepEqual(diff.toClassify[0].missingDimensions.sort(), ['era', 'scene']);
});

test('独占歌单互斥冲突检测、漏维检测与永久忽略清单', () => {
  const ff14Track = makeTrack({ fileid: 1, hash: 'AAAA', mixsongid: 10, name: '祖坚正庆 - Endwalker' });
  const ignoredCover = makeTrack({ fileid: 2, hash: 'BBBB', mixsongid: 11, name: '翻唱歌手 - 示例曲目 (翻唱版)' });
  const missingEraTrack = makeTrack({ fileid: 3, hash: 'CCCC', mixsongid: 12, name: '许巍 - 蓝莲花' });

  const aiPlaylists = [
    { listId: '1', name: '【AI】工作', tracks: [missingEraTrack] },
    { listId: '2', name: '【AI】游戏', tracks: [ff14Track] }, // 违规：FF14 曲落在了普通歌单
    { listId: '3', name: '【AI】90后', tracks: [] },
    { listId: '4', name: '【AI】FF14', tracks: [ff14Track] },
  ];
  const profiles = [
    { listId: '1', name: '【AI】工作', dimensionGroup: 'scene', isExclusive: false, enabled: true },
    { listId: '2', name: '【AI】游戏', dimensionGroup: 'scene', isExclusive: false, enabled: true },
    { listId: '3', name: '【AI】90后', dimensionGroup: 'era', isExclusive: false, enabled: true },
    { listId: '4', name: '【AI】FF14', dimensionGroup: 'exclusive', isExclusive: true, enabled: true },
  ];

  const diff = computeSyncDiff({
    likedTracks: [ff14Track, ignoredCover, missingEraTrack],
    aiPlaylists,
    profiles,
    ignoredTracks: [ignoredCover],
  });

  // FF14 落在【AI】游戏里应被检出独占冲突，且不会被当成待分类新歌
  assert.equal(diff.exclusiveConflicts.length, 1);
  assert.equal(diff.exclusiveConflicts[0].listId, '2');
  // 忽略清单的 Dragonsong 翻唱版被跳过
  assert.equal(diff.ignoredCount, 1);
  // 蓝莲花已在工作（scene）但缺年代（era）-> 应被检出为补维项
  assert.equal(diff.toClassify.length, 1);
  assert.equal(diff.toClassify[0].track.mixId, '12');
  assert.equal(diff.toClassify[0].isCompletelyNew, false);
  assert.deepEqual(diff.toClassify[0].missingDimensions, ['era']);
});

test('防误清空熔断阈值校验', () => {
  assert.equal(checkCircuitBreaker(0, 1300, 0.2).tripped, true);
  assert.equal(checkCircuitBreaker(900, 1300, 0.2).tripped, true);
  assert.equal(checkCircuitBreaker(1250, 1300, 0.2).tripped, false);
});

test('addPlaylistTrack 歌名含 | 与 , 字符转义保护', () => {
  const t = makeTrack({
    name: 'A, B | Special, Song',
    hash: 'abcdef',
    album_id: 123,
    mixsongid: 456,
  });
  const encoded = encodeAddTrackData([t]);
  assert.equal(encoded.split(',').length, 1);
  const parts = encoded.split('|');
  assert.equal(parts.length, 4);
  assert.equal(parts[0], 'A B Special Song');
  assert.equal(parts[1], 'ABCDEF');
  assert.equal(parts[2], '123');
  assert.equal(parts[3], '456');
});
