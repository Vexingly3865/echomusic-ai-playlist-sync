const FILE_NAME = 'ai-playlist-sync.settings.enc.json';
// 同一密文中包括当前配置和最多十个历史版本。
const MAX_BYTES = 32 * 1024 * 1024;
const encoder = new TextEncoder();

// 只将插件自行生成的提示显示在设置页。宿主异常和服务器响应可能包含完整地址或认证信息。
export class SyncError extends Error {}

function base64(bytes) {
  let binary = '';
  for (let i = 0; i < bytes.length; i += 8192) {
    binary += String.fromCharCode(...bytes.subarray(i, i + 8192));
  }
  return btoa(binary);
}

function decode(text) {
  if (typeof text !== 'string' || text.length > MAX_BYTES) throw new SyncError('加密文件格式异常');
  const bytes = Uint8Array.from(atob(text), (ch) => ch.charCodeAt(0));
  if (base64(bytes) !== text) throw new SyncError('加密文件格式异常');
  return bytes;
}

// v1 使用固定参数，不接受服务端提供的算法或迭代次数。连接信息和云端配置不可互换。
async function vault(phrase, salt, iv, purpose) {
  const subtle = globalThis.crypto?.subtle;
  if (!subtle) throw new SyncError('当前环境无法使用加密功能，已停止同步');
  const secret = await subtle.importKey('raw', encoder.encode(phrase), 'PBKDF2', false, ['deriveKey']);
  const key = await subtle.deriveKey(
    { name: 'PBKDF2', hash: 'SHA-256', salt, iterations: 600000 },
    secret, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']
  );
  const additionalData = encoder.encode('ai-playlist-sync/v1/' + purpose);
  return { subtle, key, params: { name: 'AES-GCM', iv, additionalData, tagLength: 128 } };
}

export async function encryptConfig(data, phrase, purpose) {
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const { subtle, key, params } = await vault(phrase, salt, iv, purpose);
  const plaintext = encoder.encode(JSON.stringify(data));
  const ciphertext = await subtle.encrypt(params, key, plaintext);
  const text = JSON.stringify({ version: 1, salt: base64(salt), iv: base64(iv), data: base64(new Uint8Array(ciphertext)) });
  if (text.length > MAX_BYTES) throw new SyncError('加密配置和历史超过 32 MB，请减少同步内容');
  return text;
}

export async function decryptConfig(text, phrase, purpose) {
  if (typeof text !== 'string' || text.length > MAX_BYTES) throw new SyncError('加密文件大小或格式异常');
  try {
    const blob = JSON.parse(text);
    if (blob?.version !== 1) throw new SyncError('无法识别加密文件版本，未覆盖任何配置');
    const salt = decode(blob.salt);
    const iv = decode(blob.iv);
    const bytes = decode(blob.data);
    if (salt.length !== 16 || iv.length !== 12 || bytes.length < 16) throw new SyncError('加密文件格式异常');
    const { subtle, key, params } = await vault(phrase, salt, iv, purpose);
    const plaintext = await subtle.decrypt(params, key, bytes);
    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(plaintext));
  } catch (err) {
    if (err instanceof SyncError) throw err;
    throw new SyncError('同步口令不正确或加密文件已损坏，未覆盖任何配置');
  }
}

function directory(address) {
  let url;
  try {
    url = new URL(address);
  } catch {
    throw new SyncError('请填写完整的 WebDAV 目录地址');
  }
  if (url.protocol !== 'https:' || !/^https:\/\/[^/]/i.test(address)) {
    throw new SyncError('请使用 HTTPS 目录地址，避免泄露登录信息');
  }
  if (url.username || url.password || /[?#\\\x00-\x1f]/.test(address)) {
    throw new SyncError('目录地址不能含登录信息、查询参数或片段');
  }
  if (!url.pathname.endsWith('/')) url.pathname += '/';
  return url.href;
}

function checkStatus(status) {
  if (status === 401 || status === 403) throw new SyncError('认证或授权失败，请检查账号、应用密码和目录权限');
  if (status === 404 || status === 409) throw new SyncError('找不到 WebDAV 目录，请先在服务器上创建目录');
  if (status === 412) throw new SyncError('云端配置已变化，请重新预览后再上传');
  if (status === 423) throw new SyncError('云端文件被锁定，请稍后再试');
  if (status === 507) throw new SyncError('WebDAV 存储空间不足');
  if (status >= 300 && status < 400) throw new SyncError('已拦截重定向，请填写最终的 HTTPS 目录地址');
  throw new SyncError('WebDAV 请求未成功' + (Number.isInteger(status) ? '（HTTP ' + status + '）' : ''));
}

export function webdavClient(ctx, { address, username, password }) {
  const root = directory(address.trim());
  const user = username.trim();
  if (!user || !password || /[:\r\n]/.test(user)) throw new SyncError('请填写有效的 WebDAV 账号和密码');
  const auth = 'Basic ' + base64(encoder.encode(user + ':' + password));
  const request = async (method, headers, body) => {
    try {
      return await ctx.net.request({
        url: method === 'PROPFIND' ? root : root + FILE_NAME,
        method, headers: { Authorization: auth, 'Cache-Control': 'no-store', ...headers },
        ...(body === undefined ? {} : { body }),
        responseType: 'text', timeoutMs: 30000, maxResponseBytes: MAX_BYTES, maxRedirects: 0,
      });
    } catch {
      throw new SyncError('无法完成 WebDAV 请求，请检查网络、目录地址、证书和文件大小');
    }
  };
  const read = async () => {
    const res = await request('GET');
    if (res?.status === 404) return null;
    if (res?.status !== 200) checkStatus(res?.status);
    const tag = res.headers?.etag ?? res.headers?.ETag;
    const etag = typeof tag === 'string' && /^"[^"\s\x00-\x1f]*"$/.test(tag) ? tag : '';
    return { text: res.data, etag };
  };

  return {
    async test() {
      const res = await request('PROPFIND', { Depth: '0', 'Content-Type': 'application/xml; charset=utf-8' },
        '<propfind xmlns="DAV:"><prop><resourcetype/></prop></propfind>');
      if (res?.status !== 207) checkStatus(res?.status);
      if (!/<(?:[\w.-]+:)?collection[\s/>]/i.test(res.data)) throw new SyncError('请确认此地址指向可访问的 WebDAV 目录');
    },
    read,
    async write(text, previous) {
      const headers = { 'Content-Type': 'application/json' };
      if (!previous) headers['If-None-Match'] = '*';
      else if (previous.etag) headers['If-Match'] = previous.etag;
      else if ((await read())?.text !== previous.text) {
        throw new SyncError('云端配置已变化，请重新预览后再上传');
      }
      const res = await request('PUT', headers, text);
      if (![200, 201, 204].includes(res?.status)) checkStatus(res?.status);
      if ((await read())?.text !== text) throw new SyncError('上传后校验不一致，请重新读取云端配置');
    },
  };
}
