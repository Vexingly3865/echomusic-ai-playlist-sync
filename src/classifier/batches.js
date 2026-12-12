export function outputBatchLimit(size, profile, audit = false) {
  // 预留 JSON 外层和曲目 ID，复查还需要理由。实际的输出上限由模型响应校正。
  const tokens = Number(profile?.maxTokens) || 4096;
  return Math.max(1, Math.min(Math.floor(Number(size)) || 18, Math.floor((tokens - 32) / (audit ? 160 : 96))));
}

export class BatchLimitError extends Error {
  constructor() { super('单批内容超出模型限制，请检查模型上下文或输出上限'); }
}

export async function runBatches(items, { size, signal, onProgress }, processBatch) {
  let limit = Math.max(1, Math.floor(Number(size)) || 18);
  let done = 0;
  let batchNo = 0;
  while (done < items.length) {
    if (signal?.aborted) throw new DOMException('任务已中止', 'AbortError');
    const batch = items.slice(done, done + limit);
    const totalBatches = batchNo + Math.ceil((items.length - done) / limit);
    const progress = { stage: 'llm', done, total: items.length, batchNo: ++batchNo, totalBatches };
    onProgress?.(progress);
    if (signal?.aborted) throw new DOMException('任务已中止', 'AbortError');
    try {
      await processBatch(batch, progress);
      done += batch.length;
    } catch (err) {
      if (!(err instanceof BatchLimitError) || batch.length <= 1 || signal?.aborted) throw err;
      // 保留当前起点，缩小本批和后续批次后依次请求。
      limit = Math.floor(batch.length / 2);
    }
  }
}

export function usageMeter() {
  return { calls: 0, tokens: 0, reported: 0 };
}

export function recordTokens(meter, usage) {
  if (!meter || !usage) return;
  const input = usage.prompt_tokens ?? usage.input_tokens;
  const output = usage.completion_tokens ?? usage.output_tokens;
  const total = usage.total_tokens ?? (Number.isFinite(input) && Number.isFinite(output) ? input + output : null);
  if (Number.isSafeInteger(total) && total >= 0) {
    meter.tokens += total;
    meter.reported++;
  }
}

export function usageLabel(meter) {
  if (!meter?.calls) return '';
  const tokenText = !meter.reported ? 'Token 未返回' :
    `${meter.tokens.toLocaleString('zh-CN')} Token` + (meter.reported < meter.calls ? '（部分请求未返回用量）' : '');
  return `模型请求 ${meter.calls} 次 · ${tokenText}`;
}
