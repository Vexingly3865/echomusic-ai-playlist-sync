/**
 * 强规则匹配（独占歌单关键词、自定义关键词与排除词）以及多维度结构约束校验
 */
export function evaluateKeywordRules(feature, profiles) {
  const haystack = [
    feature.name,
    feature.title,
    feature.artistText,
    (feature.singers || []).join(' '),
    feature.albumName,
    feature.albumIntro,
  ]
    .filter(Boolean)
    .join(' ')
    .toLowerCase();

  const matchedExclusive = [];
  const keywordBoosts = new Map(); // listId -> { boost, excluded, reason }

  for (const prof of profiles) {
    if (prof.enabled === false) continue;
    const excludes = (prof.excludeKeywords || []).map((k) => String(k).trim().toLowerCase()).filter(Boolean);
    const hitExclude = excludes.find((kw) => haystack.includes(kw));
    if (hitExclude) {
      keywordBoosts.set(String(prof.listId), {
        boost: -1,
        excluded: true,
        reason: `命中排除词「${hitExclude}」`,
      });
      continue;
    }

    const keywords = (prof.keywords || []).map((k) => String(k).trim().toLowerCase()).filter(Boolean);
    const hitKw = keywords.find((kw) => haystack.includes(kw));
    if (hitKw) {
      if (prof.isExclusive) {
        matchedExclusive.push({
          listId: String(prof.listId),
          name: prof.name,
          score: 0.98,
          reason: `命中独占规则关键词「${hitKw}」`,
        });
      } else {
        keywordBoosts.set(String(prof.listId), {
          boost: 0.35,
          excluded: false,
          reason: `命中关键词「${hitKw}」`,
        });
      }
    }
  }

  return { matchedExclusive, keywordBoosts };
}

/**
 * 对任意来源（本地模型或云端大模型）的分类结果执行结构约束校验：
 * 1. 白名单过滤：仅保留当前启用的【AI】歌单
 * 2. 独占互斥约束：一旦包含独占歌单，剔除所有非独占歌单
 * 3. 维度完整性检查：计算是否有未覆盖的必选普通维度
 */
export function enforcePlaylistConstraints(selectedListIds, profiles, requiredDimensions = null) {
  const enabledProfiles = (profiles || []).filter((p) => p.enabled !== false);
  const byId = new Map(enabledProfiles.map((p) => [String(p.listId), p]));
  const byName = new Map(enabledProfiles.map((p) => [p.name, p]));

  // 支持传入 listId 或歌单名，统一规范为 listId
  const normalizedIds = [];
  const seen = new Set();
  for (const raw of selectedListIds || []) {
    const key = String(raw || '').trim();
    const prof = byId.get(key) || byName.get(key);
    if (!prof) continue;
    const id = String(prof.listId);
    if (!seen.has(id)) {
      seen.add(id);
      normalizedIds.push(id);
    }
  }

  // 独占互斥规则
  const exclusiveSelected = normalizedIds.filter((id) => byId.get(id)?.isExclusive);
  if (exclusiveSelected.length > 0) {
    return {
      listIds: [exclusiveSelected[0]],
      isExclusiveResult: true,
      missingDimensions: [],
      valid: true,
    };
  }

  // 检查普通维度覆盖情况
  const normalDims =
    requiredDimensions ||
    [...new Set(enabledProfiles.filter((p) => !p.isExclusive).map((p) => p.dimensionGroup || 'scene'))];

  const coveredDims = new Set(normalizedIds.map((id) => byId.get(id)?.dimensionGroup || 'scene'));
  const missingDimensions = normalDims.filter((d) => !coveredDims.has(d));

  return {
    listIds: normalizedIds,
    isExclusiveResult: false,
    missingDimensions,
    valid: normalizedIds.length > 0 && missingDimensions.length === 0,
  };
}
