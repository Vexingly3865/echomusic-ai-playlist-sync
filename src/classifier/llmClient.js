import { buildClassificationMessages, buildDescriptionMessages, parseLlmClassificationJson, parsePlaylistDescriptions } from './promptBuilder.js';
import { BatchLimitError, recordTokens, usageMeter } from './batches.js';
import { sleepAbortable } from '../kugou/client.js';

function normalizeBaseUrl(baseUrl) {
  return String(baseUrl || '')
    .trim()
    .replace(/\/+$/, '');
}

function buildChatCompletionsUrl(baseUrl) {
  const base = normalizeBaseUrl(baseUrl);
  if (!base) throw new Error('未配置大模型 Base URL');
  if (base.endsWith('/chat/completions')) return base;
  return `${base}/chat/completions`;
}

export function buildModelsUrl(baseUrl) {
  const base = normalizeBaseUrl(baseUrl);
  if (!base) throw new Error('未配置大模型 Base URL');
  if (base.endsWith('/chat/completions')) {
    return base.replace(/\/chat\/completions$/, '/models');
  }
  if (base.endsWith('/models')) return base;
  return `${base}/models`;
}

export function parseModelsResponse(rawText) {
  const data = typeof rawText === 'string' ? JSON.parse(rawText) : rawText;
  const list = Array.isArray(data)
    ? data
    : Array.isArray(data?.data)
      ? data.data
      : Array.isArray(data?.models)
        ? data.models
        : [];

  const names = [];
  const seen = new Set();
  for (const item of list) {
    let id =
      typeof item === 'string'
        ? item
        : String(item?.id ?? item?.name ?? item?.model ?? '').trim();
    if (!id) continue;
    // 兼容 Gemini OpenAI 兼容接口返回的 "models/gemini-2.5-flash"
    if (id.startsWith('models/')) id = id.slice('models/'.length);
    if (!seen.has(id)) {
      seen.add(id);
      names.push(id);
    }
  }
  names.sort((a, b) => a.localeCompare(b));
  return names;
}

export class LlmClient {
  constructor(ctx, onUsage = null) {
    this.ctx = ctx;
    this.onUsage = onUsage;
  }

  async _requestText({ url, method = 'GET', headers = {}, body = undefined, timeoutMs = 60000, signal }) {
    if (this.ctx?.net?.request) {
      const res = await this.ctx.net.request({
        url,
        method,
        headers,
        ...(body !== undefined ? { body } : {}),
        ...(headers.Authorization ? { maxRedirects: 0 } : {}),
        responseType: 'text',
        timeoutMs,
        signal,
      });
      return {
        status: Number(res?.status || 0),
        text: typeof res?.data === 'string' ? res.data : JSON.stringify(res?.data ?? ''),
      };
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    const onAbort = () => controller.abort();
    signal?.addEventListener('abort', onAbort, { once: true });
    try {
      const res = await fetch(url, {
        method,
        headers,
        ...(body !== undefined ? { body } : {}),
        ...(headers.Authorization ? { redirect: 'error' } : {}),
        signal: controller.signal,
      });
      return {
        status: res.status,
        text: await res.text(),
      };
    } catch (err) {
      if (controller.signal.aborted && !signal?.aborted) throw new Error('大模型请求超时');
      throw err;
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
    }
  }

  async _postJson(url, headers, bodyObj, timeoutMs = 60000, signal) {
    return this._requestText({
      url,
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...headers,
      },
      body: JSON.stringify(bodyObj),
      timeoutMs,
      signal,
    });
  }

  async fetchModels(profile, signal) {
    const start = Date.now();
    const url = buildModelsUrl(profile.baseUrl);
    const headers = {};
    if (profile.apiKey) {
      headers.Authorization = `Bearer ${profile.apiKey}`;
    }

    const tryGet = async (targetUrl) => {
      const res = await this._requestText({
        url: targetUrl,
        method: 'GET',
        headers,
        timeoutMs: Math.min(Number(profile.timeoutMs || 30000), 30000),
        signal,
      });
      if (res.status < 200 || res.status >= 300) {
        let errMsg = `HTTP ${res.status}`;
        try {
          const parsed = JSON.parse(res.text);
          errMsg = parsed?.error?.message || parsed?.message || errMsg;
        } catch {
          if (res.text) errMsg += `: ${res.text.slice(0, 120)}`;
        }
        throw new Error(errMsg);
      }
      return parseModelsResponse(res.text);
    };

    try {
      const models = await tryGet(url);
      if (models.length > 0) {
        return { models, latencyMs: Date.now() - start, sourceUrl: url };
      }
      throw new Error('远端返回的模型列表为空');
    } catch (primaryErr) {
      // 若是本机 Ollama，兜底尝试 /api/tags
      if (profile.providerType === 'ollama' || /11434/.test(String(profile.baseUrl || ''))) {
        try {
          const u = new URL(url);
          const ollamaUrl = `${u.origin}/api/tags`;
          const models = await tryGet(ollamaUrl);
          if (models.length > 0) {
            return { models, latencyMs: Date.now() - start, sourceUrl: ollamaUrl };
          }
        } catch {
          // ignore fallback error
        }
      }
      throw new Error(`拉取模型列表失败（${primaryErr?.message || String(primaryErr)}）`);
    }
  }

  async chatCompletion(profile, messages, signal, maxAttempts = 4) {
    const url = buildChatCompletionsUrl(profile.baseUrl);
    if (!profile.model) throw new Error('未配置大模型 Model 名称');

    const headers = {};
    if (profile.apiKey) {
      headers.Authorization = `Bearer ${profile.apiKey}`;
    }

    const isReasoningStyleModel = /(?:^|\/|-)(?:o1|o3|o4|gpt-5)(?:$|-|\.)/i.test(String(profile.model).trim());
    const tokenLimit = Number(profile.maxTokens || 4096);
    const payload = {
      model: profile.model,
      messages,
      ...(isReasoningStyleModel
        ? { max_completion_tokens: tokenLimit }
        : {
            temperature: Number.isFinite(Number(profile.temperature)) ? Number(profile.temperature) : 0.2,
            max_tokens: tokenLimit,
          }),
    };

    let lastError = null;
    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      if (signal?.aborted) throw new DOMException('任务已中止', 'AbortError');
      const request = usageMeter();
      request.calls = 1;
      try {
        if (profile.meter) profile.meter.calls++;
        const res = await this._postJson(url, headers, payload, Number(profile.timeoutMs || 60000), signal);
        if (signal?.aborted) throw new DOMException('任务已中止', 'AbortError');
        if (res.status < 200 || res.status >= 300) {
          let errMsg = `HTTP ${res.status}`;
          try {
            const parsed = JSON.parse(res.text);
            errMsg = parsed?.error?.message || parsed?.message || errMsg;
          } catch {
            if (res.text) errMsg += `: ${res.text.slice(0, 160)}`;
          }

          if (res.status === 413 || ([400, 422].includes(res.status) &&
              /context[_ ]length|context window|input (?:is )?too (?:long|large)|prompt (?:is )?too long|上下文.*(?:过长|超)|输入.*过长/i.test(errMsg))) {
            throw new BatchLimitError();
          }
          // 参数自适应兼容：部分新模型不支持 max_tokens 或非默认 temperature，自动调整参数重试
          if (res.status === 400) {
            let adapted = false;
            if (/max_completion_tokens|max_tokens/i.test(errMsg) && 'max_tokens' in payload) {
              payload.max_completion_tokens = payload.max_tokens;
              delete payload.max_tokens;
              adapted = true;
            } else if (/max_completion_tokens/i.test(errMsg) && 'max_completion_tokens' in payload) {
              delete payload.max_completion_tokens;
              adapted = true;
            }
            if (/temperature/i.test(errMsg) && 'temperature' in payload) {
              delete payload.temperature;
              adapted = true;
            }
            if (adapted) continue;
          }

          // 401/403/404/未自适应的 400 直接抛出，不无意义重试
          if ([400, 401, 403, 404].includes(res.status)) {
            throw new Error(`大模型接口返回错误（${errMsg}）`);
          }
          throw new Error(`大模型请求失败（${errMsg}）`);
        }

        const data = JSON.parse(res.text);
        recordTokens(request, data?.usage);
        recordTokens(profile.meter, data?.usage);
        if (['length', 'max_tokens'].includes(data?.choices?.[0]?.finish_reason)) throw new BatchLimitError();
        const content = data?.choices?.[0]?.message?.content;
        if (typeof content !== 'string' || !content.trim()) {
          throw new Error('大模型响应中缺少 message.content');
        }
        return {
          content,
          usage: data?.usage || null,
          model: data?.model || profile.model,
        };
      } catch (err) {
        if (signal?.aborted) throw new DOMException('任务已中止', 'AbortError');
        if (err?.name === 'AbortError') throw err;
        if (err instanceof BatchLimitError) throw err;
        lastError = err;
        if (/大模型接口返回错误/.test(String(err?.message || ''))) throw err;
        if (attempt + 1 < maxAttempts) await sleepAbortable(400 * 2 ** attempt, signal);
      } finally {
        // 统计失败不能触发模型重试。仅写入数字，不记录请求内容或方案资料。
        try { await this.onUsage?.(request); } catch { /* 本机统计不可用 */ }
      }
    }
    throw lastError || new Error('大模型调用失败');
  }

  async testConnection(profile, signal) {
    const start = Date.now();
    const res = await this.chatCompletion(
      profile,
      [
        { role: 'system', content: '你是一个连通性测试助手，只回复 JSON：{"ok":true}' },
        { role: 'user', content: 'ping' },
      ],
      signal
    );
    return {
      ok: true,
      latencyMs: Date.now() - start,
      model: res.model,
      preview: res.content.slice(0, 80),
    };
  }

  async describePlaylists(profile, profiles, signal) {
    const messages = buildDescriptionMessages(profiles);
    const res = await this.chatCompletion(profile, messages, signal, 2);
    return parsePlaylistDescriptions(res.content, profiles);
  }

  async classifyBatch(profile, items, profiles, signal) {
    const messages = buildClassificationMessages({
      items,
      profiles,
      extraSystemPrompt: profile.extraSystemPrompt || '',
    });
    const res = await this.chatCompletion(profile, messages, signal);
    const parsed = parseLlmClassificationJson(res.content);
    return {
      results: parsed,
      usage: res.usage,
      model: res.model,
    };
  }
}
