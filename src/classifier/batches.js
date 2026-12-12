// 并发上限只用于模型请求，歌单写入仍按顺序执行。
export function concurrencyLimit(value) {
  return Math.min(4, Math.max(1, Math.floor(Number(value)) || 1));
}

export function outputBatchLimit(size, profile, audit = false) {
  // 预留 JSON 外层和曲目 ID，复查还需要理由。实际的输出上限由模型响应校正。
  const tokens = Number(profile?.maxTokens) || 4096;
  return Math.max(1, Math.min(Math.floor(Number(size)) || 18, Math.floor((tokens - 32) / (audit ? 160 : 96))));
}

export class BatchLimitError extends Error {
  constructor() { super('单批内容超出模型限制，请检查模型上下文或输出上限'); }
}

export async function runBatches(items, { size, concurrency, signal, onProgress }, processBatch) {
  let limit = Math.max(1, Math.floor(Number(size)) || 18);
  let next = 0;
  let started = 0;
  let completed = 0;
  let failure;
  const retry = [];
  const worker = async () => {
    while (!failure && (retry.length || next < items.length)) {
      const start = retry.pop();
      const batch = start ? start.splice(0, limit) : items.slice(next, next + limit);
      if (!start) next += batch.length;
      else if (start.length) retry.push(start);
      const batchNo = ++started;
      const totalBatches = started + Math.ceil((items.length - next) / limit) +
        retry.reduce((n, rows) => n + Math.ceil(rows.length / limit), 0);
      const progress = { stage: 'llm', done: completed, total: items.length, batchNo, totalBatches };
      try {
        onProgress?.(progress);
        if (signal?.aborted) throw new DOMException('任务已中止', 'AbortError');
        await processBatch(batch, progress);
        completed += batch.length;
      } catch (err) {
        if (err instanceof BatchLimitError && batch.length > 1 && !signal?.aborted) {
          limit = Math.min(limit, Math.floor(batch.length / 2));
          retry.push(batch);
          continue;
        }
        failure ||= err || new Error('模型请求失败');
      }
    }
  };
  // 等待在途请求收尾；重试仍占用同一个并发名额。
  const workers = Math.min(concurrencyLimit(concurrency), Math.ceil(items.length / limit));
  await Promise.all(Array.from({ length: workers }, worker));
  if (failure) throw failure;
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
