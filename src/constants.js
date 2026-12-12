export const PLUGIN_ID = 'ai-playlist-sync';
export const DB_NAME = 'sync-db';

export const DEFAULT_SETTINGS = {
  prefix: '【AI】',
  playlistGroups: {}, // 按歌单 ID 保存手动分组，未指定则自动识别
  playlistRules: {},
  classifierMode: 'cloud', // 'cloud' | 'local'
  circuitBreakerDropRatio: 0.2,
  batchSizeAdd: 35,
  batchSizeDel: 40,
  throttleMinMs: 300,
  throttleMaxMs: 600,
  localThreshold: 0.42,
  llmBatchSize: 18,
  llmConcurrency: 1,
  fewShotPerTrack: 4,
  fetchAlbumIntro: true,
  fetchLyrics: false,
  autoProtectPinned: true,
  defaultPinCountForEra: 3,
  activeLlmProfileId: 'default-openai',
};

/**
 * 常见分类歌单的自动分组预设。用户手动指定的分组优先。
 */
export const KNOWN_PLAYLIST_PRESETS = {
  '【AI】工作': {
    dimensionGroup: 'scene',
    isExclusive: false,
    description: '编曲平稳、不喧宾夺主、适合专注办公/学习/写代码时作背景音的歌曲（含抒情、轻流行、民谣、轻音乐、柔和现场版）。',
    pinCount: 0,
  },
  '【AI】运动': {
    dimensionGroup: 'scene',
    isExclusive: false,
    description: '鼓点持续、律动鲜明、推进感强、适合跑步/健身/有氧运动听的高能量或节奏型歌曲。',
    pinCount: 0,
  },
  '【AI】游戏': {
    dimensionGroup: 'scene',
    isExclusive: false,
    description: '适合打游戏时听的歌：既收录游戏原声/主题曲/电竞推广曲，也收录燃向、节奏感强、适合对局的普通流行/摇滚/电音歌曲。',
    pinCount: 0,
  },
  '【AI】放松': {
    dimensionGroup: 'scene',
    isExclusive: false,
    description: '旋律舒缓、治愈、怀旧或情绪温和，适合休息、散步、睡前、放空放松听的歌曲。',
    pinCount: 0,
  },
  '【AI】80后': {
    dimensionGroup: 'era',
    isExclusive: false,
    description: '80 后听众熟悉常听的歌曲，按原曲走红/传唱年代（约 1980s-2000s 经典及跨代名曲）判断，不拘泥于重录版发行年份。',
    pinCount: 3,
  },
  '【AI】90后': {
    dimensionGroup: 'era',
    isExclusive: false,
    description: '90 后听众熟悉常听的歌曲，按原曲走红/传唱与翻红年代（约 1995-2015 青春记忆与跨代流行）判断，可跨代多选。',
    pinCount: 3,
  },
  '【AI】00后': {
    dimensionGroup: 'era',
    isExclusive: false,
    description: '00 后听众熟悉常听的歌曲，包含 2010s 至今热歌以及近年来在短视频/综艺/网络翻红的经典老歌。',
    pinCount: 3,
  },
};

export const PLAYLIST_GROUPS = { scene: '场景', era: '年代', exclusive: '独占专题' };

export const DIMENSION_LABELS = {
  scene: '场景维度',
  era: '年代维度',
  exclusive: '独占专题',
  other: '其他自定义维度',
};

export const VERSION_LABELS = {
  live: '现场版', piano: '钢琴版', ambient: '氛围版', opera: '戏腔版', remix: '混音版',
  rerecord: '重录版', remaster: '重制版', collection: '精选集', vinyl: '黑胶',
  alternate: '其他版本', instrumental: '纯音乐 / 伴奏', cover: '翻唱版',
};

export const VERSION_PATTERNS = [
  { tag: 'live', re: /\b(?:live|concert|unplugged)\b|现场版?|演唱会|音乐会|首唱|現場|演唱會|live版/i },
  { tag: 'piano', re: /钢琴(?:现场|独奏|弹唱|伴奏)?版|piano\s*(?:ver|version|arr|live)|纯钢琴/i },
  { tag: 'ambient', re: /氛围版|ambient|chill|lofi|lo-fi|轻音乐|助眠/i },
  { tag: 'opera', re: /戏腔版|戏腔|京剧|昆曲/i },
  { tag: 'remix', re: /\b(?:remix|dj|club|mix|edit|mashup)\b|电音版|混音|混音版|重混|DJ版/i },
  { tag: 'rerecord', re: /重录|重錄|重唱|苏打绿版|taylor.?s\s*version|re[- ]?record(?:ed|ing)?\b/i },
  { tag: 'remaster', re: /重制|重製|remaster(?:ed)?/i },
  { tag: 'collection', re: /精选|精選|合辑|合輯/i },
  { tag: 'vinyl', re: /黑胶|黑膠|\bvinyl\b/i },
  { tag: 'alternate', re: /新版|经典版|經典版|202\d版|·202\d/i },
  { tag: 'instrumental', re: /纯音乐|純音樂|伴奏|instrumental|orchestral|管弦乐/i },
  { tag: 'cover', re: /翻唱|翻自|\bcover\b/i },
];

export const GAME_ALBUM_KEYWORDS =
  /电[竞玩]|電[競玩]|游戏|遊戲|手游|手遊|网游|網遊|端游|端遊|online\b|网络游戏|ゲーム|game\s*soundtrack|video\s*game|original\s*game|game\s*music|riot\s*games|英雄联盟|英雄聯盟|league\s*of\s*legends|王者[荣榮][耀燿]|忘川风华录|天龙八部|逆水寒|剑网[三3叁]|梦幻西游|奇迹暖暖|无限暖暖|古[剑劍]奇[谭譚]|天涯明月刀|阴阳师|仙剑奇侠传|ペルソナ|星穹铁道|原神|崩坏|穿越火线|大话西游/i;

export const DEFAULT_LLM_PROFILE = {
  id: 'default-openai',
  name: '默认云端模型（OpenAI 兼容）',
  providerType: 'openai-compatible',
  baseUrl: 'https://api.openai.com/v1',
  apiKey: '',
  model: 'gpt-4o-mini',
  temperature: 0.2,
  maxTokens: 4096,
  timeoutMs: 60000,
  extraSystemPrompt: '',
};
