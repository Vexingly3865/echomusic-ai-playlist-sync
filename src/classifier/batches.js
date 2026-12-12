// 并发上限只用于模型请求，歌单写入仍按顺序执行。
export function concurrencyLimit(value) {
  return Math.min(4, Math.max(1, Math.floor(Number(value)) || 1));
}

export async function runBatches(items, { size, concurrency, signal, onProgress }, processBatch) {
  const limit = Math.max(1, Math.floor(Number(size)) || 18);
  const totalBatches = Math.ceil(items.length / limit);
  let next = 0;
  let completed = 0;
  let failure;
  const worker = async () => {
    while (!failure && next < totalBatches) {
      const index = next++;
      const batch = items.slice(index * limit, (index + 1) * limit);
      const progress = { stage: 'llm', done: completed, total: items.length, batchNo: index + 1, totalBatches };
      try {
        onProgress?.(progress);
        if (signal?.aborted) throw new DOMException('任务已中止', 'AbortError');
        await processBatch(batch, progress);
        completed += batch.length;
      } catch (err) {
        failure ||= err || new Error('模型请求失败');
      }
    }
  };
  // 等待已经在途的请求收尾，避免停止后回包修改下一次预览。
  await Promise.all(Array.from({ length: Math.min(concurrencyLimit(concurrency), totalBatches) }, worker));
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
