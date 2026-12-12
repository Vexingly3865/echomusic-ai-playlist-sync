import test from 'node:test';
import assert from 'node:assert/strict';
import { BatchLimitError, outputBatchLimit, runBatches, usageMeter, usageLabel, recordTokens } from '../src/classifier/batches.js';
import { LlmClient } from '../src/classifier/llmClient.js';
import { DEFAULT_LLM_PROFILE } from '../src/constants.js';

test('模型按顺序处理每批，失败后不会启动后续请求', async () => {
  const started = [];
  const finished = [];
  await assert.rejects(runBatches([1, 2, 3, 4], { size: 1 }, async ([n]) => {
    started.push(n);
    if (n === 2) throw new Error('批次失败');
    await new Promise((resolve) => setImmediate(resolve));
    finished.push(n);
  }), /批次失败/);
  assert.deepEqual(started, [1, 2]);
  assert.deepEqual(finished, [1]);
});

test('用量按实际请求统计，不把缺失的 Token 当作零', async () => {
  const meter = usageMeter();
  assert.equal(usageLabel(meter), '');
  const statuses = [400, 200, 401];
  const client = new LlmClient({ net: { request: async () => ({
    status: statuses.shift(),
    data: { error: { message: 'temperature' }, choices: [{ message: { content: 'ok' } }], usage: { total_tokens: 23 } },
  }) } });
  const profile = { ...DEFAULT_LLM_PROFILE, meter };
  await client.chatCompletion(profile, []);
  await assert.rejects(client.chatCompletion(profile, []), /接口返回错误/);
  assert.deepEqual(meter, { calls: 3, tokens: 23, reported: 1 });
  assert.match(usageLabel(meter), /模型请求 3 次 · 23 Token（部分请求未返回用量）/);
  assert.match(usageLabel({ calls: 1, tokens: 0, reported: 0 }), /Token 未返回/);
  recordTokens(meter, { input_tokens: 4, output_tokens: 6 });
  recordTokens(meter, { total_tokens: -1 });
  assert.deepEqual(meter, { calls: 3, tokens: 33, reported: 2 });
});

test('等待重试时可立即停止，已取消的请求不会进入下一次重试', async () => {
  const controller = new AbortController();
  const meter = usageMeter();
  const client = new LlmClient({ net: { request: async () => {
    setImmediate(() => controller.abort());
    return { status: 429 };
  } } });
  await assert.rejects(client.chatCompletion({ ...DEFAULT_LLM_PROFILE, meter }, [], controller.signal), { name: 'AbortError' });
  assert.equal(meter.calls, 1);
});

test('按模型预算限制批大小，顺序拆分不会遗漏、重复或无休止重试单曲', async () => {
  assert.equal(outputBatchLimit(18, { maxTokens: 4096 }), 18);
  assert.equal(outputBatchLimit(18, { maxTokens: 512 }), 5);
  assert.equal(outputBatchLimit(18, { maxTokens: 512 }, true), 3);
  const songs = Array.from({ length: 37 }, (_, i) => i);
  const done = [];
  await runBatches(songs, { size: 9 }, async (batch) => {
    if (batch.length > 3) throw new BatchLimitError();
    done.push(...batch);
  });
  assert.deepEqual(done, songs);
  let attempts = 0;
  await assert.rejects(runBatches([1], { size: 7 }, async () => {
    attempts++;
    throw new BatchLimitError();
  }), BatchLimitError);
  assert.equal(attempts, 1);
});
