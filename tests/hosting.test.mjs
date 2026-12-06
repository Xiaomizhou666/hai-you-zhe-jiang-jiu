import assert from 'node:assert/strict';
import { once } from 'node:events';
import { request } from 'node:http';
import test from 'node:test';
import { buildServer } from '../server.mjs';

async function serve(t, options) {
  const provider = { search: async () => [], answer: async () => assert.fail('无须调用模型') };
  const server = buildServer(provider, options);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolve => server.close(resolve)));
  return (method, path, headers) => new Promise((resolve, reject) => {
    const req = request({ hostname: '127.0.0.1', port: server.address().port, method, path, headers:
      { 'Content-Type': 'application/json', ...headers } }, res => {
      res.resume();
      res.on('end', () => resolve(res));
    });
    req.on('error', reject);
    req.end(method === 'POST' ? JSON.stringify({ plan: '搬家经验' }) : undefined);
  });
}

test('本机模式只向回环地址提供体验，并保留本机来源与嵌入限制', async t => {
  const send = await serve(t);
  const page = await send('GET', '/', { host: 'localhost' });
  assert.equal(page.statusCode, 200);
  assert.match(page.headers['content-security-policy'], /frame-ancestors 'none'/);
  assert.doesNotMatch(page.headers['content-security-policy'], /script-src|connect-src/);
  assert.equal((await send('GET', '/', { host: 'app.example' })).statusCode, 403);
  assert.equal((await send('POST', '/api/sessions', { host: 'localhost', origin: 'http://localhost' })).statusCode, 201);
  assert.equal((await send('POST', '/api/sessions', { host: 'localhost', origin: 'https://app.example',
    'x-forwarded-host': 'app.example' })).statusCode, 403);
});

test('AI Works 接受公开 HTTPS 和反向代理上的同源首问，拒绝其他网站提交', async t => {
  const send = await serve(t, { aiWorks: true });
  const page = await send('GET', '/', { host: 'app.example' });
  assert.equal(page.statusCode, 200);
  const post = headers => send('POST', '/api/sessions', { origin: 'https://app.example', ...headers });
  assert.equal((await post({ host: 'app.example:443' })).statusCode, 201);
  assert.equal((await post({ host: 'internal:4318', 'x-forwarded-host': 'app.example, gateway' })).statusCode, 201);
  assert.equal((await post({ host: 'internal:4318', 'sec-fetch-site': 'same-origin' })).statusCode, 201);
  assert.equal((await post({ host: 'app.example', origin: 'http://app.example' })).statusCode, 403);
  assert.equal((await post({ host: 'app.example', origin: 'https://another.example' })).statusCode, 403);
  assert.equal((await post({ host: 'app.example', 'sec-fetch-site': 'cross-site' })).statusCode, 403);
  assert.equal((await post({ host: 'internal:4318', 'x-forwarded-host': 'another.example' })).statusCode, 403);
});

test('知乎父页可嵌入两个入口及搜索动画，作品 iframe 内的首问仍需同源', async t => {
  const send = await serve(t, { aiWorks: true });
  for (const path of ['/', '/index.html', '/experience.html', '/liukanshan-search.svg']) {
    const page = await send('GET', path, { host: 'app.example',
      referer: 'https://www.zhihu.com/project-square', 'sec-fetch-site': 'cross-site', 'sec-fetch-dest': 'iframe' });
    assert.equal(page.statusCode, 200);
    assert.equal(page.headers['x-frame-options'], undefined);
    const directives = page.headers['content-security-policy'].split(';').map(part => part.trim());
    assert.deepEqual(directives.filter(part => part.startsWith('frame-ancestors')), [
      "frame-ancestors 'self' https://zhihu.com https://*.zhihu.com",
    ]);
    const bridgeRules = directives.filter(part => /^(script-src|connect-src)\s/.test(part));
    if (path.endsWith('.svg')) {
      assert.ok(directives.includes("default-src 'none'"));
      assert.deepEqual(bridgeRules, []);
    } else {
      assert.deepEqual(bridgeRules, [
        "script-src 'self' 'sha256-EoPGuFoq/s3r6h+3VAlMJ15toAPmybAFkhWE58QcZqI='",
        "connect-src 'self' https://tracking.aiworks.site/api/v1/event_tracking",
      ]);
    }
  }
  const css = await send('HEAD', '/home.css', { host: 'app.example' });
  assert.equal(css.statusCode, 200);
  assert.doesNotMatch(css.headers['content-security-policy'], /script-src|connect-src/);
  const submit = (origin, site) => send('POST', '/api/sessions', {
    host: 'internal', 'x-forwarded-host': 'app.example', origin, 'sec-fetch-site': site,
  });
  assert.equal((await submit('https://app.example', 'same-origin')).statusCode, 201);
  assert.equal((await submit('https://www.zhihu.com', 'cross-site')).statusCode, 403);
  assert.equal((await submit('null', 'cross-site')).statusCode, 403);
});

test('魔搭直链与官网 iframe 共享作品服务，父页和其他创空间不能跨源提交', async t => {
  const send = await serve(t, { modelScope: true });
  const host = 'one-studio.ms.show';
  const origin = 'https://' + host;
  const direct = await send('GET', '/', { host });
  assert.equal(direct.statusCode, 200);
  for (const parent of ['https://modelscope.cn', 'https://www.modelscope.cn']) {
    const page = await send('GET', '/experience.html', {
      host, referer: parent + '/studios/test/demo', 'sec-fetch-site': 'cross-site', 'sec-fetch-dest': 'iframe',
    });
    assert.equal(page.statusCode, 200);
    assert.equal(page.headers['x-frame-options'], undefined);
    const csp = page.headers['content-security-policy'].split(';').map(value => value.trim());
    assert.deepEqual(csp.filter(rule => rule.startsWith('frame-ancestors')), [
      "frame-ancestors 'self' https://modelscope.cn https://www.modelscope.cn",
    ]);
    assert.doesNotMatch(csp.join(';'), /aiworks\.site|\*\.ms\.show|\*\.modelscope\.cn/);
    assert.equal((await send('POST', '/api/sessions', {
      host, origin: parent, 'sec-fetch-site': 'cross-site',
    })).statusCode, 403);
  }
  assert.equal((await send('POST', '/api/sessions', {
    host: 'internal:7860', 'x-forwarded-host': host, origin, 'sec-fetch-site': 'same-origin',
  })).statusCode, 201);
  for (const other of ['https://another-studio.ms.show', 'null']) {
    assert.equal((await send('POST', '/api/sessions', {
      host, origin: other, 'sec-fetch-site': 'same-site',
    })).statusCode, 403);
  }
});
