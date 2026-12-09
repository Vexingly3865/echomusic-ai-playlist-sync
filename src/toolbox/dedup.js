import { splitArtistAndTitle } from '../classifier/features.js';

// 常见繁简高频音乐字映射，辅助发现《愛》/《爱》、《她不爱我》/《他不爱我》等同曲变体
const TRAD_TO_SIMP = {
  愛: '爱', 戀: '恋', 夢: '梦', 風: '风', 雲: '云', 紅: '红', 藍: '蓝', 聽: '听', 說: '说',
  誰: '谁', 還: '还', 過: '过', 時: '时', 間: '间', 燈: '灯', 煙: '烟', 淚: '泪', 傷: '伤',
  離: '离', 別: '别', 願: '愿', 緣: '缘', 華: '华', 國: '国', 語: '语', 粵: '粤', 經: '经',
  錄: '录', 製: '制', 選: '选', 聲: '声', 樂: '乐', 歌: '歌', 飛: '飞', 雙: '双', 獨: '独',
  無: '无', 盡: '尽', 終: '终', 遠: '远', 舊: '旧', 歲: '岁', 歡: '欢', 嘆: '叹', 問: '问',
  開: '开', 關: '关', 門: '门', 錯: '错', 對: '对', 寫: '写', 畫: '画', 詩: '诗', 劍: '剑',
  俠: '侠', 龍: '龙', 鳳: '凤', 蓮: '莲', 葉: '叶', 歸: '归', 陽: '阳', 陰: '阴', 魚: '鱼',
  鳥: '鸟', 鐘: '钟', 鏡: '镜', 鎖: '锁', 網: '网', 遊: '游', 戲: '戏', 戰: '战', 靈: '灵',
  塵: '尘', 銀: '银', 鐵: '铁', 鋼: '钢', 琴: '琴', 頭: '头', 臉: '脸', 眼: '眼', 覺: '觉',
  記: '记', 憶: '忆', 溫: '温', 滿: '满', 淺: '浅', 濃: '浓', 濕: '湿', 涼: '凉', 暖: '暖',
};

function toSimplified(str) {
  let out = '';
  for (const ch of String(str || '')) {
    out += TRAD_TO_SIMP[ch] || ch;
  }
  return out;
}

export function extractBaseTitle(rawTitle) {
  let s = toSimplified(rawTitle).normalize('NFKC').trim();
  // 去掉末尾括号里的版本说明与修饰词
  s = s.replace(/\s*[（(][^()（）]*(?:live|mix|remix|ver|version|edit|remaster|taylor|版|现场|翻唱|原唱|主题曲|插曲|片尾曲|片头曲|feat|concert|arrange|伴奏|纯音乐)[^()（）]*[)）]/gi, '');
  s = s.replace(/\s*\[[^\]]*\]/g, '');
  s = s.replace(/[·\-—–:：]\s*(?:20\d\d|live|remix|重制|重录|经典版|新版).*$/i, '');
  return s.trim();
}

export function canonicalizeKey(str) {
  return toSimplified(str)
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[\s\p{P}\p{S}]+/gu, '');
}

/**
 * 三层重复歌曲检测（参考 gpt.md 实战分级）：
 * - tier1_sameAudioId : 相同平台录音编号（audio_id 一致，纯重复）
 * - tier2_sameArtistTitle : 同歌手、同基础歌名、不同录音编号
 * - tier3_sameSongVariant : 同曲不同版本 / 翻唱 / Live / 异名变体（含 audio_group_id / similar_audio_id 或标题高度一致）
 */
export function detectDuplicateTracks(likedTracks, audioMetaMap = new Map()) {
  const enriched = (likedTracks || []).map((t, idx) => {
    const { artistText, title, singers } = splitArtistAndTitle(t.name, t.singers);
    const meta = audioMetaMap.get(String(t.mixId)) || null;
    const audioId = String(meta?.audioId || t.audioId || '').trim();
    const similarId = String(meta?.similarAudioId || '').trim();
    const groupId = String(meta?.audioGroupId || '').trim();
    const baseTitle = extractBaseTitle(title);
    const canonTitle = canonicalizeKey(baseTitle);
    const canonArtist = canonicalizeKey(singers.length ? singers.join('') : artistText);

    return {
      seq: idx + 1,
      track: t,
      title,
      baseTitle,
      canonTitle,
      artistText: singers.length ? singers.join('、') : artistText,
      canonArtist,
      audioId: audioId && audioId !== '0' ? audioId : '',
      similarId: similarId && similarId !== '0' ? similarId : '',
      groupId: groupId && groupId !== '0' ? groupId : '',
    };
  });

  // 1. Tier 1: 同 audioId
  const tier1Groups = [];
  const byAudioId = new Map();
  for (const item of enriched) {
    if (!item.audioId) continue;
    if (!byAudioId.has(item.audioId)) byAudioId.set(item.audioId, []);
    byAudioId.get(item.audioId).push(item);
  }
  const tier1PairSet = new Set();
  for (const [audioId, items] of byAudioId) {
    if (items.length < 2) continue;
    tier1Groups.push({
      tier: 'tier1',
      label: items[0].baseTitle || items[0].title,
      key: `audio:${audioId}`,
      items,
    });
    for (let i = 0; i < items.length; i++) {
      for (let j = i + 1; j < items.length; j++) {
        tier1PairSet.add(`${items[i].seq}:${items[j].seq}`);
      }
    }
  }

  // 2. Tier 2 & Tier 3: 按基础歌名分组 + similarId/groupId 跨标题聚合
  const byCanonTitle = new Map();
  for (const item of enriched) {
    if (item.canonTitle.length < 1) continue;
    if (!byCanonTitle.has(item.canonTitle)) byCanonTitle.set(item.canonTitle, []);
    byCanonTitle.get(item.canonTitle).push(item);
  }

  const tier2Groups = [];
  const tier3Groups = [];
  const coveredSeqPairs = new Set(tier1PairSet);

  for (const [canonTitle, items] of byCanonTitle) {
    if (items.length < 2) continue;
    // 若组内全部对子已经在 Tier 1 报告过，跳过重复展示
    const allInTier1 = items.every((a, i) =>
      items.slice(i + 1).every((b) => tier1PairSet.has(`${a.seq}:${b.seq}`) || tier1PairSet.has(`${b.seq}:${a.seq}`))
    );
    if (allInTier1) continue;

    const uniqueArtists = new Set(items.map((x) => x.canonArtist).filter(Boolean));
    const uniqueRawTitles = new Set(items.map((x) => canonicalizeKey(x.title)));

    if (uniqueArtists.size === 1 && uniqueRawTitles.size === 1) {
      tier2Groups.push({
        tier: 'tier2',
        label: items[0].baseTitle || items[0].title,
        key: `same:${canonTitle}`,
        items,
      });
    } else {
      tier3Groups.push({
        tier: 'tier3',
        label: items[0].baseTitle || items[0].title,
        key: `variant:${canonTitle}`,
        items,
      });
    }
    for (let i = 0; i < items.length; i++) {
      for (let j = i + 1; j < items.length; j++) {
        coveredSeqPairs.add(`${items[i].seq}:${items[j].seq}`);
      }
    }
  }

  // 补充：不同歌名但同 similarId / groupId（如《他不爱我》/《她不爱我》、《画心》/《画心II》）
  for (const field of ['similarId', 'groupId']) {
    const byId = new Map();
    for (const item of enriched) {
      const val = item[field];
      if (!val) continue;
      if (!byId.has(val)) byId.set(val, []);
      byId.get(val).push(item);
    }
    for (const [val, items] of byId) {
      if (items.length < 2) continue;
      const hasUncovered = items.some((a, i) =>
        items.slice(i + 1).some((b) => !coveredSeqPairs.has(`${a.seq}:${b.seq}`) && !coveredSeqPairs.has(`${b.seq}:${a.seq}`))
      );
      if (!hasUncovered) continue;
      tier3Groups.push({
        tier: 'tier3',
        label: [...new Set(items.map((x) => x.baseTitle || x.title))].join(' / '),
        key: `${field}:${val}`,
        items,
      });
      for (let i = 0; i < items.length; i++) {
        for (let j = i + 1; j < items.length; j++) {
          coveredSeqPairs.add(`${items[i].seq}:${items[j].seq}`);
        }
      }
    }
  }

  const involvedSeqs = new Set();
  for (const g of [...tier1Groups, ...tier2Groups, ...tier3Groups]) {
    for (const it of g.items) involvedSeqs.add(it.seq);
  }

  return {
    totalLiked: enriched.length,
    totalGroups: tier1Groups.length + tier2Groups.length + tier3Groups.length,
    totalInvolvedEntries: involvedSeqs.size,
    tier1Groups,
    tier2Groups,
    tier3Groups,
  };
}
