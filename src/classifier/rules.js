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
