import { GAME_ALBUM_KEYWORDS, VERSION_PATTERNS } from '../constants.js';

export function cleanFileExtension(name) {
  return String(name || '').replace(/\.(mp3|flac|m4a|ogg|wav|ape|aac)$/i, '').trim();
}

export function splitArtistAndTitle(fullName, singers = []) {
  const cleaned = cleanFileExtension(fullName);
  const sepIdx = cleaned.indexOf(' - ');
  if (sepIdx > 0) {
    const artistPart = cleaned.slice(0, sepIdx).trim();
    const titlePart = cleaned.slice(sepIdx + 3).trim();
    const parsedSingers =
      singers && singers.length > 0
        ? singers
        : artistPart
            .split(/[、/,&×xX]+/)
            .map((s) => s.trim())
            .filter(Boolean);
    return { artistText: artistPart, title: titlePart || cleaned, singers: parsedSingers };
  }
  return {
    artistText: (singers || []).join('、'),
    title: cleaned,
    singers: singers || [],
  };
}

export function detectVersionTags(fullName, albumName = '') {
  const text = `${fullName || ''} ${albumName || ''}`;
  const tags = [];
  for (const { tag, re } of VERSION_PATTERNS) {
    if (re.test(text)) tags.push(tag);
  }
  return tags;
}

// 仅剥离明确的版本后缀，保留歌名本身的括号。只用于比较样例，不用于合并、增删曲目。
export function songVersion(title, tags) {
  const base = title.normalize('NFKC').toLowerCase()
    .replace(/[(【\[]([^()【】\[\]]+)[)】\]]/g, (part, inner) => detectVersionTags(inner).length ? '' : part)
    .replace(/\s*[-·]\s*(?:live|remix|cover|现场版|翻唱版|钢琴版|混音版)$/i, '')
    .replace(/\s+/g, '').trim();
  const arrangement = tags.filter((tag) =>
    ['live', 'piano', 'ambient', 'opera', 'remix', 'instrumental', 'cover', 'rerecord'].includes(tag)
  ).sort().join('+');
  return { baseTitle: base, arrangement };
}

export function detectLanguageCalibrated(track, titleText = '', lyricText = '') {
  const raw = String(track.language || '').trim();
  const text = `${titleText} ${lyricText || ''}`;

  if (raw === '纯音乐' || /纯音乐|純音樂|instrumental|伴奏/i.test(text)) {
    return 'instrumental';
  }
  if (/[\u3040-\u30ff]/.test(text)) return 'ja';
  if (/[\uac00-\ud7af]/.test(text)) return 'ko';

  const hanMatches = text.match(/[\u3400-\u9fff]/g) || [];
  const latinWords = text.match(/[A-Za-z]{2,}/g) || [];

  if (hanMatches.length > 0) {
    if (raw === '粤语' || /嘅|咗|佢|喺|唔|乜|啲|點解|鍾意/.test(text)) return 'yue';
    return 'zh';
  }
  if (latinWords.length >= 2) {
    if (raw === '国语' || raw === '粤语') {
      // 平台常将中文歌手唱的英文歌标为国语，若无歌词且标题纯英文先保留参考
      return lyricText ? 'en' : raw === '粤语' ? 'yue' : 'zh';
    }
    return 'en';
  }

  if (raw === '国语') return 'zh';
  if (raw === '粤语') return 'yue';
  if (raw === '英语') return 'en';
  if (raw === '日语') return 'ja';
  if (raw === '韩语') return 'ko';
  return 'other';
}

export function tokenizeText(text) {
  const str = String(text || '').toLowerCase();
  const tokens = [];

  // 英文/数字词
  const words = str.match(/[a-z0-9]{2,}/g) || [];
  for (const w of words) tokens.push(w);

  // 中文连续片段做 2-gram（轻量高效，无需外部中文分词库）
  const hanRuns = str.match(/[\u3400-\u9fff]+/g) || [];
  for (const run of hanRuns) {
    if (run.length === 1) {
      tokens.push(run);
    } else {
      for (let i = 0; i < run.length - 1; i++) {
        tokens.push(run.slice(i, i + 2));
      }
    }
  }
  return tokens;
}

export function extractPublishYear(publishDate) {
  const m = String(publishDate || '').match(/(\d{4})/);
  if (!m) return 0;
  const y = Number(m[1]);
  return y >= 1950 && y <= 2035 ? y : 0;
}

export function extractTrackFeature(track, albumCacheMap = new Map(), cachedFeature = null) {
  const { artistText, title, singers } = splitArtistAndTitle(track.name, track.singers);
  const albumInfo = albumCacheMap.get(String(track.albumId || '')) || null;
  const albumIntro = albumInfo?.intro || '';
  const versionTags = detectVersionTags(title, track.albumName);
  const publishYear = extractPublishYear(track.publishDate);
  const isRerecordSuspect =
    versionTags.some((tag) => ['rerecord', 'remaster', 'collection', 'vinyl', 'alternate'].includes(tag)) ||
    (versionTags.includes('live') && publishYear >= 2015) ||
    /精选|精選|经典|經典|合辑|合輯|演唱会|演唱會/.test(track.albumName || '');
  const isVersionSensitive = versionTags.some((t) =>
    ['live', 'piano', 'ambient', 'opera', 'remix', 'instrumental', 'cover'].includes(t)
  );
  const isGameAlbumHint = GAME_ALBUM_KEYWORDS.test(`${track.name} ${track.albumName} ${albumIntro}`);
  const lyricSummary = cachedFeature?.lyricSummary || '';
  const detectedLang = detectLanguageCalibrated(track, title, lyricSummary);
  const genre0 = Number(track.genreTags?.genre0 ?? 0) || 0;

  const tokenText = [title, artistText, track.albumName, albumIntro.slice(0, 260), lyricSummary.slice(0, 200)]
    .filter(Boolean)
    .join(' ');
  const tokens = tokenizeText(tokenText);

  return {
    trackKey: track.trackKey,
    hash: track.hash,
    mixId: track.mixId,
    audioId: track.audioId || '',
    name: track.name,
    title,
    ...songVersion(title, versionTags),
    artistText,
    singers,
    albumId: track.albumId || '',
    albumName: track.albumName || '',
    albumIntro,
    bpm: Number(track.bpm || 0),
    bpmType: Number(track.bpmType || 0),
    timelen: Number(track.timelen || 0),
    publishDate: track.publishDate || '',
    publishYear,
    rawLang: track.language || '',
    detectedLang,
    genreTags: track.genreTags || {},
    genre0,
    versionTags,
    isRerecordSuspect,
    isVersionSensitive,
    isGameAlbumHint,
    lyricSummary,
    tokens,
  };
}
