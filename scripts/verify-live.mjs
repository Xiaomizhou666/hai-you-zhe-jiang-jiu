// Each live case uses real Zhihu search and Zhida. Only a public example is printed.
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { buildServer } from '../server.mjs';
import { createZhihuProvider, originalPostKey } from '../src/zhihu.mjs';

const cases = {
  denim: ['我想网购一条牛仔裤', '我每天开车时间长，裤长已经对过了'],
  wool: ['我想网购一件羊毛衫', '我准备贴身穿，主要关心穿起来扎不扎'],
  down: ['我准备网购一件羽绒服', '我关心穿的时候会不会钻绒'],
  shirt: ['我想在网上买一件白衬衫', '我最在意穿在身上透不透，尺码已经核对过了'],
  yoga: ['我想网购一条瑜伽裤', '我练习时下蹲很多，最在意腰头会不会卷边'],
  skirt: ['我想网购一条半身裙', '我上班要爬楼梯，走起来方便最重要'],
  moving: ['我明天搬家', '我家没有电梯，想提前把搬运费谈清楚']
};
const args = process.argv.slice(2);
const firstOnly = args.includes('--first-only');
const supplement = args.includes('--supplement');
const selected = args.filter(arg => !['--first-only', '--supplement'].includes(arg));
if ((firstOnly && supplement) || !selected.length || selected.some(name => !Object.hasOwn(cases, name))) {
  console.error('用法：node scripts/verify-live.mjs denim [wool down shirt yoga skirt moving] [--first-only | --supplement]');
  process.exit(2);
}

async function run(key) {
  const [plan, detail] = cases[key];
  const calls = [];
  const urls = new Set();
  const hits = [];
  const queries = [];
  const zhihu = createZhihuProvider();
  const server = buildServer({
    async search(query) {
      calls.push('search');
      queries.push(query);
      const result = await zhihu.search(query);
      hits.push(...result);
      for (const hit of result) if (hit.url) urls.add(hit.url);
      return result;
    },
    async answer(prompt, mode) {
      calls.push(mode);
      return zhihu.answer(prompt, mode);
    },
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const base = 'http://127.0.0.1:' + server.address().port + '/api/sessions';
  async function post(route, data) {
    const response = await fetch(base + route, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(data),
    });
    const body = await response.json();
    assert.ok(response.ok, body.error?.code || String(response.status));
    assert.ok(body.items.length <= 15);
    for (const item of body.items) {
      assert.ok(urls.has(item.source.url), '每个原帖链接应由本次真实搜索返回');
      assert.ok(item.label && item.experience && item.advice);
      assert.ok(body.sources.some(source => source.url === item.source.url && source.fragments.length),
        '每条经历应能对应到包含摘录的原帖');
    }
    for (const source of body.sources) {
      assert.ok(body.items.some(item => item.source.url === source.url));
      const originals = hits.filter(hit => originalPostKey(hit.url) === originalPostKey(source.url));
      for (const fragment of source.fragments) {
        assert.ok(originals.some(hit => (fragment.kind === 'body' ? hit.body : hit.text) === fragment.text),
          '页面携带的摘录必须来自本次实际搜索的同一原帖');
      }
    }
    return body;
  }
  function state({ notice, ...current }) { return current; }
  function checkCalls(searchCount, retained, recentHits) {
    const expected = Array(searchCount).fill('search');
    if (retained.length || recentHits.some(hit => hit.url && (hit.text || hit.body))) expected.push('discover');
    assert.deepEqual(calls, expected);
  }
  try {
    const first = await post('', { plan });
    checkCalls(2, [], hits);
    const initialModels = calls.filter(c => c === 'discover').length;
    if (firstOnly) {
      assert.equal(initialModels, 1, '首问应实际调用一次知乎直答');
      assert.ok(first.items.length, '首问应产生至少一条有出处的经历');
      const sample = first.items[0];
      console.log('%s 首问通过，2 次知乎搜索、1 次知乎直答、%d 条经历，已核对原帖与摘录。', key, first.items.length);
      console.log('首条经历「%s」 %s', sample.label, sample.source.url);
      return;
    }
    calls.length = 0;
    const previousHits = hits.length;
    const next = await post('/refine', { state: state(first), detail });
    checkCalls(1, first.sources, hits.slice(previousHits));
    assert.deepEqual(next.details, [detail]);
    console.log('%s 首问：2 次搜索、%d 次知乎直答、%d 条；追问：1 次自动搜索、%d 次知乎直答、%d 条、%d 项待深挖。',
      key, initialModels, first.items.length, calls.filter(c => c === 'discover').length, next.items.length, next.gaps.length);
    if (key === 'denim') {
      assert.match(queries.at(-1), /牛仔裤/);
      assert.match(queries.at(-1), /开车|驾驶/);
      const seated = item => /驾驶|开车|坐姿|久坐|坐下|坐着|坐久|坐进|坐车|落座/.test(item.label + item.experience);
      const lengthOnly = item => /裤长|裤腿过长|裤脚拖地|裤脚磨|改裤脚|截短/.test(item.label) && !seated(item);
      if (next.items.some(seated)) {
        assert.ok(seated(next.items[0]), '追问后与驾驶或坐姿有关的经历应当优先展示');
      } else assert.ok(next.gaps.length, '缺少坐姿或驾驶材料时应交代证据缺口');
      const lengths = next.items.flatMap((item, index) => lengthOnly(item) ? [index + 1] : []);
      assert.ok(!lengths.includes(1) || !next.items.some(seated), '已确认的裤长不应排在驾驶相关经历前');
      console.log('驾驶/坐姿相关 %d 条；已核对的裤长项位置 %s；全部 %d 个链接已与搜索结果逐项核对。',
        next.items.filter(seated).length, lengths.join('、') || '未入选', next.items.length);
    }
    if (key === 'denim' && supplement) {
      assert.ok(next.gaps.length || next.items.length, '页面应提供至少一个可深挖的问题或条目');
      const selection = next.gaps.length ? { focus: next.gaps[0] } : { itemId: next.items[0].id };
      calls.length = 0;
      const previousHitCount = hits.length;
      const extended = await post('/supplement', { state: state(next), ...selection });
      checkCalls(1, next.sources, hits.slice(previousHitCount));
      assert.ok(extended.items.length <= 15);
      console.log('点击深挖一次，当轮共展示 %d 条，仍有 %d 项缺直接经历。', extended.items.length, extended.gaps.length);
    }
  } finally {
    await new Promise(resolve => server.close(resolve));
  }
}
for (const key of selected) await run(key);
