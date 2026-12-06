import { execFile } from 'node:child_process';
import path from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);
const cliHome = fileURLToPath(new URL('../.tools/zhihu-cli/', import.meta.url));
const binary = path.join(cliHome, 'current', process.platform === 'win32' ? 'zhihu-cli.exe' : 'zhihu-cli');
const model = 'zhida-fast-1p5';

function providerError(status, code, message) {
  return Object.assign(new Error(message), { status, code });
}

function parseJson(text) {
  try { return JSON.parse(text); }
  catch { return null; }
}

// CLI errors may use either the native API's Code or the CLI's own error.code.
// Only return application-authored messages. The CLI's exception includes its full command.
function failure(operation, payload, { exitCode, killed, status } = {}) {
  const code = String(payload?.error?.code ?? payload?.Code ?? payload?.error?.type ?? '').toUpperCase();
  if (exitCode === 'E2BIG' || exitCode === 'ENAMETOOLONG') {
    return providerError(413, 'CONTEXT_TOO_LONG', '本轮材料超过本机知乎 CLI 的输入长度，请用主要条件重新提交计划。');
  }
  if (['30002', 'QUOTA_EXHAUSTED', 'QUOTA_EXCEEDED', 'INSUFFICIENT_QUOTA'].includes(code)) {
    return Object.assign(providerError(429, 'QUOTA_EXHAUSTED', `知乎${operation}额度已用完，请在额度恢复后再试。`), { upstreamCode: code });
  }
  if (['30001', 'RATE_LIMIT', 'RATE_LIMITED', 'RATE_LIMIT_ERROR', 'RATE_LIMIT_EXCEEDED'].includes(code)) {
    return Object.assign(providerError(429, 'RATE_LIMIT', `知乎${operation}触发调用限制，请稍后再试。`), { upstreamCode: code });
  }
  // An HTTP 429 or CLI exit status 4 alone does not distinguish rate and quota.
  if (code === '429' || exitCode === 4 || status === 429) {
    return providerError(429, 'LIMIT_UNSPECIFIED', `知乎${operation}调用受限，请核对剩余额度或稍后再试。`);
  }
  if ([3, 7].includes(exitCode) || [401, 403].includes(status) || ['20001', 'AUTH_REQUIRED', 'AUTH_INVALID', 'KEYCHAIN_UNAVAILABLE'].includes(code)) {
    return providerError(503, 'ZHIHU_AUTH', `知乎${operation}凭证不可用，请检查服务端凭证配置。`);
  }
  if (killed || status === 504 || status === 408 || code === 'TIMEOUT' || exitCode === 'ETIMEDOUT') {
    return providerError(504, 'UPSTREAM_TIMEOUT', `知乎${operation}响应超时，请稍后再试。`);
  }
  if (exitCode === 'ENOENT') {
    return providerError(503, 'CLI_MISSING', '服务端找不到项目内的知乎 CLI。');
  }
  if (exitCode === 5 || code === 'NETWORK_ERROR') {
    return providerError(503, 'UPSTREAM_NETWORK', `暂时无法连接知乎${operation}，请检查服务端网络后再试。`);
  }
  return providerError(502, 'UPSTREAM_ERROR', `知乎${operation}暂时不可用，请稍后再试。`);
}

async function runCli(execute, args, timeoutSeconds, operation, signal) {
  let result;
  try {
    result = await execute(binary, [...args, '--timeout', `${timeoutSeconds}s`], {
      env: { ...process.env, ZHIHU_CLI_HOME: cliHome },
      signal,
      windowsHide: true,
      encoding: 'utf8',
      timeout: (timeoutSeconds + 5) * 1000,
      maxBuffer: 4 * 1024 * 1024,
    });
  } catch (error) {
    const payload = parseJson(error.stdout) ?? parseJson(error.stderr);
    throw failure(operation, payload, { exitCode: error.code, killed: error.killed });
  }
  const payload = parseJson(result.stdout);
  if (!payload || payload.error || payload.ok === false || (payload.Code != null && Number(payload.Code) !== 0)) {
    throw failure(operation, payload);
  }
  return payload;
}

function httpTransport(accessSecret, fetchImpl, shutdownSignal) {
  async function request(url, body, timeoutSeconds, operation) {
    const timeout = AbortSignal.timeout(timeoutSeconds * 1000);
    const signal = shutdownSignal ? AbortSignal.any([shutdownSignal, timeout]) : timeout;
    let response;
    let payload;
    try {
      response = await fetchImpl(url, {
        method: body ? 'POST' : 'GET',
        headers: {
          Authorization: 'Bearer ' + accessSecret,
          'X-Request-Timestamp': String(Math.floor(Date.now() / 1000)),
          'Content-Type': 'application/json',
        },
        body: body ? JSON.stringify(body) : undefined,
        redirect: 'error',
        signal,
      });
      payload = parseJson(await response.text());
    } catch {
      throw providerError(timeout.aborted ? 504 : 503, timeout.aborted ? 'UPSTREAM_TIMEOUT' : 'UPSTREAM_NETWORK',
        timeout.aborted ? `知乎${operation}响应超时，请稍后再试。` : `暂时无法连接知乎${operation}，请稍后再试。`);
    }
    if (!response.ok || payload?.error || (payload?.Code != null && Number(payload.Code) !== 0)) {
      throw failure(operation, payload, { status: response.status });
    }
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
      throw providerError(502, 'UPSTREAM_FORMAT', `知乎${operation}返回了无效的数据格式。`);
    }
    return payload;
  }
  return {
    search(query) {
      const url = new URL('https://developer.zhihu.com/api/v1/content/zhihu_search');
      url.search = new URLSearchParams({ Query: query, Count: '10' }).toString();
      return request(url, undefined, 35, '搜索');
    },
    answer(prompt) {
      const body = { model, messages: [{ role: 'user', content: prompt }], stream: false };
      return request('https://developer.zhihu.com/v1/chat/completions', body, 120, '直答');
    },
  };
}

function cleanText(text) {
  if (typeof text !== 'string') return '';
  return text.replace(/<\/?em\b[^>]*>/gi, '')
    .replace(/&(?:amp|lt|gt|quot|apos|nbsp|#39);/g, entity => ({
      '&amp;': '&', '&lt;': '<', '&gt;': '>', '&quot;': '"', '&apos;': "'", '&nbsp;': ' ', '&#39;': "'",
    })[entity])
    .trim();
}

export function originalPostKey(raw) {
  if (typeof raw !== 'string' || !URL.canParse(raw)) return '';
  const url = new URL(raw);
  if (url.protocol !== 'https:' || url.port || url.username || url.password) return '';
  if (url.hostname === 'zhuanlan.zhihu.com') {
    const article = /^\/p\/(\d+)\/?$/.exec(url.pathname);
    return article ? 'article:' + article[1] : '';
  }
  if (!['www.zhihu.com', 'zhihu.com'].includes(url.hostname)) return '';
  const answer = /^\/(?:question\/\d+\/answer|answer)\/(\d+)\/?$/.exec(url.pathname);
  return answer ? 'answer:' + answer[1] : '';
}

export function isOriginalPost(raw) {
  return Boolean(originalPostKey(raw));
}

export function createZhihuProvider({
  accessSecret = process.env.ZHIHU_ACCESS_SECRET, fetchImpl = fetch,
  execute = execFileAsync, searchIntervalMs = 1200, signal,
} = {}) {
  const transport = accessSecret ? httpTransport(accessSecret, fetchImpl, signal) : {
    search: query => runCli(execute, ['search', 'zhihu', '--query', query, '--count', '10'], 35, '搜索', signal),
    answer: prompt => runCli(execute, ['answer', '--model', model, '--query', prompt], 120, '直答', signal),
  };
  let nextSearch = 0;
  return {
    async search(query) {
      const now = performance.now();
      const slot = Math.max(now, nextSearch);
      nextSearch = slot + searchIntervalMs;
      if (slot > now) await wait(slot - now, undefined, { signal });
      const result = await transport.search(query);
      const items = result.Data?.Items;
      if (items === null || (items === undefined && result.Data?.HasMore === false)) return [];
      if (!Array.isArray(items)) throw providerError(502, 'UPSTREAM_FORMAT', '知乎搜索返回的摘要格式异常。');
      // The public search contract calls ContentText a summary. A title-only hit
      // can help locate a source later, but supplies no quotable material.
      return items.filter(item => item && (!item.Url || isOriginalPost(item.Url))).map(item => ({
        title: cleanText(item.Title), author: cleanText(item.AuthorName),
        text: item.Url ? cleanText(item.ContentText) : '', url: item.Url || '',
      })).filter(item => item.url || item.title);
    },
    async answer(prompt) {
      const result = await transport.answer(prompt);
      const choice = result.choices?.[0];
      const content = choice?.message?.content;
      if (typeof content !== 'string' || !content.trim() || (choice.finish_reason && choice.finish_reason !== 'stop')) {
        throw providerError(502, 'UPSTREAM_FORMAT', '知乎直答没有返回完整的回答，请稍后再试。');
      }
      return content.trim();
    },
  };
}
