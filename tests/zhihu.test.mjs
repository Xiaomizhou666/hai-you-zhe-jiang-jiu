import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import { createZhihuProvider, originalPostKey } from '../src/zhihu.mjs';

function reply(payload) {
  return async () => ({ stdout: JSON.stringify(payload) });
}

function cliProvider(options) {
  return createZhihuProvider({ ...options, accessSecret: '' });
}

test('搜索保留原帖溯源 URL，过滤站外页面并去掉高亮标记', async () => {
  const Url = 'https://www.zhihu.com/question/12/answer/34?utm_source=sample';
  const post = { Title: '试穿经历', ContentText: '这条<em>裤</em>子坐下会勒。', AuthorName: '用户甲', Url };
  const provider = cliProvider({ execute: reply({
    Code: 0, Data: { Items: [post, { ...post, Url: 'https://www.zhihu.com.example.org/answer/34' }] },
  }) });
  assert.deepEqual(await provider.search('买裤子'), [
    { title: '试穿经历', text: '这条裤子坐下会勒。', author: '用户甲', url: Url },
  ]);
});

test('站内搜索把原始问题作为独立参数，子进程使用项目 CLI 目录', async () => {
  const query = '牛仔裤\n"--model" & 试穿';
  const provider = cliProvider({ execute: async (binary, args, options) => {
    assert.equal(path.dirname(path.dirname(binary)), path.resolve(options.env.ZHIHU_CLI_HOME));
    assert.deepEqual(args.slice(0, 2), ['search', 'zhihu']);
    assert.equal(args[args.indexOf('--query') + 1], query);
    assert.ok(!options.shell);
    return { stdout: JSON.stringify({ Code: 0, Data: { Items: [] } }) };
  } });
  assert.deepEqual(await provider.search(query), []);
});

test('知乎直答使用快速模型，只取最终答复，保留项目凭据和取消信号的传递方式', async () => {
  const prompt = '整理这批材料\n"原话" & 内容';
  const signal = new AbortController().signal;
  let calls = 0;
  const provider = cliProvider({ signal, execute: async (binary, args, options) => {
    calls++;
    assert.deepEqual(args.slice(0, 5), ['answer', '--model', 'zhida-fast-1p5', '--query', prompt]);
    assert.equal(path.dirname(path.dirname(binary)), path.resolve(options.env.ZHIHU_CLI_HOME));
    assert.equal(options.signal, signal);
    assert.ok(!options.shell && options.timeout > 0);
    return { stdout: JSON.stringify({ choices: [{ message: {
      content: '  {"items":[],"gaps":[]}\n', reasoning_content: '分析过程',
    }, finish_reason: 'stop' }] }) };
  } });
  assert.equal(await provider.answer(prompt), '{"items":[],"gaps":[]}');
  assert.equal(calls, 1);
});

test('知乎直答对缺失、被截断的答复和上游错误给出明确错误', async () => {
  for (const choice of [undefined, { message: { reasoning_content: '分析' } },
    { message: { content: '{"items":' }, finish_reason: 'length' }]) {
    const provider = cliProvider({ execute: reply({ choices: choice ? [choice] : [] }) });
    await assert.rejects(provider.answer('测试'), { status: 502, code: 'UPSTREAM_FORMAT' });
  }
  const provider = cliProvider({ execute: reply({ error: { code: 'insufficient_quota' } }) });
  await assert.rejects(provider.answer('测试'), { status: 429, code: 'QUOTA_EXHAUSTED' });
  const tooLong = cliProvider({ execute: async () => { throw Object.assign(new Error(), { code: 'E2BIG' }); } });
  await assert.rejects(tooLong.answer('测试'), { status: 413, code: 'CONTEXT_TOO_LONG' });
});

test('搜索保留只有标题或链接的定位线索，未绑定原帖的文字不能作依据', async () => {
  const url = 'https://www.zhihu.com/answer/999?utm_source=test';
  const provider = cliProvider({ execute: reply({ Code: 0, Data: { Items: [
    { Title: '仅有标题', ContentText: '此句没有可核验的来源。' }, { Url: url }, null,
  ] } }) });
  assert.deepEqual(await provider.search('购物'), [
    { title: '仅有标题', author: '', text: '', url: '' },
    { title: '', author: '', text: '', url },
  ]);
  assert.equal(originalPostKey(url), 'answer:999');
  assert.equal(originalPostKey('https://zhuanlan.zhihu.com/p/999'), 'article:999');
});

test('配额、限流、鉴权和网络错误与无搜索结果可区分', async t => {
  const cases = [
    [4, { Code: 30001 }, 'RATE_LIMIT', 429, '30001'],
    [4, { Code: 30002 }, 'QUOTA_EXHAUSTED', 429, '30002'],
    [4, { error: { code: 'QUOTA_EXHAUSTED' } }, 'QUOTA_EXHAUSTED', 429, 'QUOTA_EXHAUSTED'],
    [4, { error: { code: 'RATE_LIMITED' } }, 'RATE_LIMIT', 429, 'RATE_LIMITED'],
    [4, { error: { code: null, type: 'insufficient_quota' } }, 'QUOTA_EXHAUSTED', 429, 'INSUFFICIENT_QUOTA'],
    [4, { error: { code: 'PRIVATE_DIAGNOSTIC' } }, 'LIMIT_UNSPECIFIED', 429],
    [6, { error: { code: 'internal_error' } }, 'UPSTREAM_ERROR', 502],
    [6, { error: { code: 'FILE_PROCESSING' } }, 'UPSTREAM_ERROR', 502],
    [3, { Code: 20001 }, 'ZHIHU_AUTH', 503],
    [5, { ok: false, error: { code: 'NETWORK_ERROR' } }, 'UPSTREAM_NETWORK', 503],
    [5, { ok: false, error: { code: 'TIMEOUT' } }, 'UPSTREAM_TIMEOUT', 504],
  ];
  for (const [exitCode, payload, code, status, upstreamCode] of cases) {
    await t.test(code + ' ' + (payload.error?.code ?? payload.error?.type ?? payload.Code ?? ''), async () => {
      let calls = 0;
      const provider = cliProvider({ execute: async () => {
        calls++;
        throw Object.assign(new Error('PRIVATE_DIAGNOSTIC'), { code: exitCode, stderr: JSON.stringify(payload) });
      } });
      await assert.rejects(provider.search('买裤子'), error => {
        assert.doesNotMatch(error.message, /PRIVATE_DIAGNOSTIC/);
        assert.equal(error.upstreamCode, upstreamCode);
        return error.code === code && error.status === status;
      });
      assert.equal(calls, 1);
    });
  }
  const empty = cliProvider({ execute: reply({ Code: 0, Data: { Items: null, HasMore: false } }) });
  assert.deepEqual(await empty.search('买裤子'), []);
  const malformed = cliProvider({ execute: reply({ Code: 0, Data: {} }) });
  await assert.rejects(malformed.search('买裤子'), { code: 'UPSTREAM_FORMAT' });
});

test('云端使用官方搜索与直答 HTTP 协议，并按本地相同规则保留原帖和最终答复', async () => {
  const query = '试穿 & 清洗#牛仔裤';
  const prompt = '结合摘录给出经历\n第二行';
  const url = 'https://www.zhihu.com/answer/111?utm_source=test';
  const calls = [];
  const provider = createZhihuProvider({
    accessSecret: 'offline-fixture',
    async fetchImpl(endpoint, options) {
      calls.push({ endpoint: new URL(endpoint), ...options });
      if (options.method === 'GET') {
        return Response.json({ Code: 0, Data: { Items: [
          { Url: url, ContentText: '<em>洗</em>后', Title: '分享' },
          { Url: 'https://example.org/answer/111', ContentText: '站外' },
        ] } });
      }
      return Response.json({ choices: [{ message: { content: ' 答案 ', reasoning_content: '分析' }, finish_reason: 'stop' }] });
    },
  });
  assert.deepEqual(await provider.search(query), [{ url, title: '分享', text: '洗后', author: '' }]);
  assert.equal(await provider.answer(prompt), '答案');
  assert.equal(calls.length, 2);
  for (const call of calls) {
    assert.equal(call.endpoint.origin, 'https://developer.zhihu.com');
    assert.equal(call.headers.Authorization, 'Bearer offline-fixture');
    assert.ok(Math.abs(Date.now() / 1000 - Number(call.headers['X-Request-Timestamp'])) < 5);
    assert.equal(call.headers['Content-Type'], 'application/json');
    assert.equal(call.redirect, 'error');
    assert.ok(call.signal instanceof AbortSignal);
  }
  assert.equal(calls[0].endpoint.pathname, '/api/v1/content/zhihu_search');
  assert.deepEqual(Object.fromEntries(calls[0].endpoint.searchParams), { Query: query, Count: '10' });
  assert.equal(calls[0].method, 'GET');
  assert.equal(calls[0].body, undefined);
  assert.equal(calls[1].endpoint.pathname, '/v1/chat/completions');
  assert.equal(calls[1].method, 'POST');
  assert.deepEqual(JSON.parse(calls[1].body), {
    model: 'zhida-fast-1p5', messages: [{ role: 'user', content: prompt }], stream: false,
  });
});

test('云端上游错误只报告可识别的状态，每次直答只发送一次', async () => {
  const cases = [
    [401, 'private detail', 503, 'ZHIHU_AUTH'],
    [200, '{"Code":20001}', 503, 'ZHIHU_AUTH'],
    [200, '{"Code":30001}', 429, 'RATE_LIMIT'],
    [429, '{"error":{"code":"insufficient_quota"}}', 429, 'QUOTA_EXHAUSTED'],
    [429, 'private detail', 429, 'LIMIT_UNSPECIFIED'],
    [502, 'private detail', 502, 'UPSTREAM_ERROR'],
    [200, '<html>private detail</html>', 502, 'UPSTREAM_FORMAT'],
    [200, '{"choices":[]}', 502, 'UPSTREAM_FORMAT'],
  ];
  for (const [status, body, expectedStatus, code] of cases) {
    let calls = 0;
    const provider = createZhihuProvider({ accessSecret: 'offline-fixture', fetchImpl: async () => {
      calls++;
      return new Response(body, { status });
    } });
    await assert.rejects(provider.answer('样例'), err => {
      assert.doesNotMatch(err.message, /offline-fixture|private detail/);
      return err.code === code && err.status === expectedStatus;
    });
    assert.equal(calls, 1);
  }
});
