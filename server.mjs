import { createServer } from 'node:http';
import { createReadStream } from 'node:fs';
import { readFile, stat } from 'node:fs/promises';
import { pipeline } from 'node:stream/promises';
import { createSessions, maxStateBytes } from './src/sessions.mjs';

const files = new Map([
  ['/', ['index.html', 'text/html; charset=utf-8']],
  ['/index.html', ['index.html', 'text/html; charset=utf-8']],
  ['/experience.html', ['experience.html', 'text/html; charset=utf-8']],
  ['/home.css', ['home.css', 'text/css; charset=utf-8']],
  ['/home.js', ['home.js', 'text/javascript; charset=utf-8']],
  ['/style.css', ['style.css', 'text/css; charset=utf-8']],
  ['/app.js', ['app.js', 'text/javascript; charset=utf-8']],
  ['/favicon.svg', ['favicon.svg', 'image/svg+xml']],
  ['/liukanshan-search.svg', ['liukanshan-search.svg', 'image/svg+xml']],
  ['/liukanshan-search-still.png', ['liukanshan-search-still.png', 'image/png']]
]);

const filmAssets = new Map([
  ['/outputs/four-act-film/four-acts-landscape.mp4', 'video/mp4'],
  ['/outputs/four-act-film/four-acts-portrait.mp4', 'video/mp4'],
  ['/outputs/homepage-b-preview/media/desktop.jpg', 'image/jpeg'],
  ['/outputs/homepage-b-preview/media/mobile.jpg', 'image/jpeg']
]);

async function serveFilmAsset(request, response, path) {
  const file = new URL('.' + path, import.meta.url);
  let info;
  try {
    info = await stat(file);
  } catch (error) {
    if (error.code === 'ENOENT') throw failure(404, 'NOT_FOUND', '没有这个媒体文件。');
    throw error;
  }
  const { size, mtime } = info;
  let start = 0;
  let end = size - 1;
  let status = 200;
  response.setHeader('Accept-Ranges', 'bytes');
  response.setHeader('Last-Modified', mtime.toUTCString());
  response.setHeader('Cache-Control', 'private, max-age=3600');
  const range = request.headers.range;
  if (range) {
    const match = /^bytes=(\d*)-(\d*)$/i.exec(range.trim());
    if (match) {
      if (match[1]) {
        start = Number(match[1]);
        if (match[2]) end = Math.min(end, Number(match[2]));
      } else {
        start = Math.max(0, size - Number(match[2]));
      }
    }
    if (!match || start > end || start >= size) {
      response.writeHead(416, { 'Content-Range': 'bytes */' + size, 'Content-Length': 0 });
      response.end();
      return;
    }
    status = 206;
    response.setHeader('Content-Range', `bytes ${start}-${end}/${size}`);
  }
  response.writeHead(status, { 'Content-Type': filmAssets.get(path), 'Content-Length': end - start + 1 });
  if (request.method === 'HEAD') response.end();
  else await pipeline(createReadStream(file, { start, end }), response);
}

function failure(status, code, message) {
  return Object.assign(new Error(message), { status, code });
}

async function readBody(request, limit) {
  if (request.headers['content-type']?.split(';')[0].trim() !== 'application/json') {
    throw failure(415, 'INVALID_FORMAT', '请以 JSON 格式提交。');
  }
  const chunks = [];
  let size = 0;
  for await (const chunk of request) {
    size += chunk.length;
    if (size > limit) throw failure(413, 'INPUT_TOO_LONG', '提交的内容过长，请缩短后再试。');
    chunks.push(chunk);
  }
  try {
    const body = JSON.parse(Buffer.concat(chunks));
    if (!body || typeof body !== 'object' || Array.isArray(body)) throw new Error();
    return body;
  } catch {
    throw failure(400, 'INVALID_JSON', '无法读取本次输入，请重新提交。');
  }
}

function sameOriginRequest(headers, hosted) {
  const origin = headers.origin;
  if (!hosted) return !origin || origin === `http://${headers.host}`;
  const site = headers['sec-fetch-site'];
  if (site && site !== 'same-origin') return false;
  if (!origin) return true;
  const parsed = URL.parse(origin);
  if (parsed?.protocol !== 'https:' || parsed.origin !== origin) return false;

  // The gateway can rewrite Host to an internal service name. Browsers supply
  // the original relationship in Fetch Metadata, even without a forwarded host.
  const forwardedHost = headers['x-forwarded-host']?.split(',')[0].trim();
  const publicHost = forwardedHost || headers.host;
  if (parsed.host === publicHost?.toLowerCase().replace(/:443$/, '')) return true;
  return !forwardedHost && site === 'same-origin';
}

export function buildServer(provider, { aiWorks = false, modelScope = false } = {}) {
  const sessions = createSessions(provider);
  const hosted = aiWorks || modelScope;
  let ancestors = "'none'";
  if (aiWorks) ancestors = "'self' https://zhihu.com https://*.zhihu.com";
  if (modelScope) ancestors = "'self' https://modelscope.cn https://www.modelscope.cn";
  return createServer(async (request, response) => {
    response.setHeader('X-Content-Type-Options', 'nosniff');
    response.setHeader('Referrer-Policy', 'no-referrer');
    response.setHeader('Cache-Control', 'no-store');
    try {
      if (!hosted && !/^(?:127\.0\.0\.1|localhost)(?::\d+)?$/i.test(request.headers.host || '')) {
        throw failure(403, 'LOCAL_HOST_REQUIRED', '请使用本机的 localhost 或 127.0.0.1 地址打开。');
      }
      const path = request.url.split('?')[0];
      if (/^(GET|HEAD)$/.test(request.method) && filmAssets.has(path)) {
        await serveFilmAsset(request, response, path);
        return;
      }
      if (/^(GET|HEAD)$/.test(request.method) && files.has(path)) {
        const [name, type] = files.get(path);
        const data = await readFile(new URL('./public/' + name, import.meta.url));
        let policy = name === 'liukanshan-search.svg'
          ? "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'"
          : "default-src 'self'; object-src 'none'; base-uri 'none'; form-action 'self'";
        if (aiWorks && type.startsWith('text/html;')) {
          // deploy-helper 1.2.2 injects the same inline event script into both HTML pages.
          policy += "; script-src 'self' 'sha256-EoPGuFoq/s3r6h+3VAlMJ15toAPmybAFkhWE58QcZqI='";
          policy += "; connect-src 'self' https://tracking.aiworks.site/api/v1/event_tracking";
        }
        response.setHeader('Content-Security-Policy', `${policy}; frame-ancestors ${ancestors};`);
        response.writeHead(200, { 'Content-Type': type });
        response.end(request.method === 'HEAD' ? undefined : data);
        return;
      }
      const change = /^\/api\/sessions\/(refine|supplement)$/.exec(path);
      if (request.method !== 'POST' || (path !== '/api/sessions' && !change)) {
        throw failure(404, 'NOT_FOUND', '没有这个页面或操作。');
      }
      if (!sameOriginRequest(request.headers, hosted)) {
        throw failure(403, 'ORIGIN_MISMATCH', '请从当前作品的体验页提交。');
      }
      const body = await readBody(request, change ? maxStateBytes + 8192 : 8192);
      const result = change
        ? await sessions.change(body.state, change[1], change[1] === 'refine' ? body.detail : body.focus, body.itemId)
        : await sessions.start(body.plan);
      response.writeHead(change ? 200 : 201, { 'Content-Type': 'application/json; charset=utf-8' });
      response.end(JSON.stringify(result));
    } catch (error) {
      if (response.destroyed || response.headersSent) return;
      const known = Number.isInteger(error.status) && error.status >= 400 && error.status <= 599 && typeof error.code === 'string';
      response.writeHead(known ? error.status : 500, { 'Content-Type': 'application/json; charset=utf-8' });
      response.end(JSON.stringify({ error: known
        ? { code: error.code, message: error.message }
        : { code: 'SERVER_ERROR', message: '服务暂时无法完成请求，请稍后再试。' } }));
    }
  });
}
