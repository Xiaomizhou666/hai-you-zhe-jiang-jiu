import assert from 'node:assert/strict';
import { once } from 'node:events';
import test from 'node:test';
import { buildServer } from '../server.mjs';
import { createSessions } from '../src/sessions.mjs';

const plan = '我想网购一条牛仔裤';
const detail = '我每天开车时间长，裤长已经对过了';
const gap = '长时间开车时安全带会不会压住裤腰';
const rateLimit = Object.assign(new Error('搜索限流'), { code: 'RATE_LIMIT', status: 429 });
const url = 'https://www.zhihu.com/question/123/answer/456?utm_source=test';
const original = { title: '两次试穿的感受', text: '我站着试很合身，坐进车里才觉得肚子受压。', author: '甲', url };
const belt = { sourceId: 'S1', label: '坐姿时留量', experience: '入座之后，腰间的余量比站立试衣时更值得留意。',
  advice: '穿上后摆出平日驾驶的姿势，感受腹部的压力。' };
const second = { sourceId: 'S1', label: '裤脚磨损', experience: '买家在回家时看到裤边起毛。', advice: '看看试穿时裤脚的落点。' };

function pageState({ notice, ...state }) {
  return state;
}

test('同一部署的实例能接续追问，轮换凭据、切换环境或本地重启后旧签名过期', async () => {
  const provider = {
    async search() { return [original]; },
    async answer() { return { items: [belt], gaps: [] }; },
  };
  const deployment = { accessSecret: 'offline-session-secret', environmentId: 'test-environment' };
  const state = pageState(await createSessions(provider, deployment).start(plan));
  const replica = createSessions(provider, deployment);
  const next = await replica.change(state, 'refine', detail);
  assert.deepEqual(next.details, [detail]);
  assert.equal(next.items[0].source.url, url);
  assert.ok(!JSON.stringify(next).includes(deployment.accessSecret));
  await assert.rejects(replica.change({ ...state, plan: '不同计划' }, 'refine', detail), { code: 'INVALID_STATE' });

  for (const other of [
    { ...deployment, accessSecret: 'rotated-offline-secret' },
    { ...deployment, environmentId: 'other-environment' },
  ]) {
    await assert.rejects(createSessions(provider, other).change(state, 'refine', detail), { code: 'STATE_EXPIRED' });
  }
  const local = { accessSecret: '', environmentId: '' };
  const localState = pageState(await createSessions(provider, local).start(plan));
  await assert.rejects(createSessions(provider, local).change(localState, 'refine', detail), { code: 'STATE_EXPIRED' });
});

async function app(t) {
  const searches = [], replies = [], calls = [], queries = [];
  const server = buildServer({
    async search(query) {
      calls.push('search');
      queries.push(query);
      assert.ok(searches.length, '意外搜索 ' + query);
      const hits = searches.shift();
      if (hits instanceof Error) throw hits;
      return hits;
    },
    async answer(prompt, mode) {
      calls.push(mode);
      assert.ok(replies.length, '意外直答调用');
      const reply = replies.shift();
      const result = typeof reply === 'function' ? reply(prompt) : reply;
      return JSON.stringify(result);
    }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolve => server.close(resolve)));
  async function post(route, body, status = 200) {
    const response = await fetch('http://127.0.0.1:' + server.address().port + '/api/sessions' + route, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body)
    });
    const result = await response.json();
    assert.equal(response.status, status, JSON.stringify(result.error));
    assert.equal(response.headers.get('cache-control'), 'no-store');
    return result;
  }
  return { post, searches, replies, calls, queries };
}

test('追问自动搜索，按来源合并新旧摘录，同时生成与排序；进一步补找可以改选整版答案', async t => {
  const site = await app(t);
  const dropped = { ...original, url: 'https://zhuanlan.zhihu.com/p/99', text: '未用于作答的另一篇摘录' };
  const supplementUrl = 'https://zhuanlan.zhihu.com/p/789?source=test';
  const additional = '扣上安全带半小时后，肚脐旁边的扣子一直顶着。';
  site.searches.push([original, dropped], []);
  site.replies.push({ items: [
    { ...belt, sourceId: '从未返回的原帖编号' },
    { ...second, url: 'https://example.org/invented' }, belt,
  ], gaps: [] });
  const initial = await site.post('', { plan }, 201);
  assert.deepEqual(site.calls, ['search', 'search', 'discover']);
  assert.equal(initial.items.length, 2);
  assert.equal(initial.items[1].experience, belt.experience);
  assert.equal(initial.items[1].advice, belt.advice);
  assert.equal(initial.items[0].source.url, url);
  assert.ok(initial.items.every(item => !('citations' in item) && !('evidence' in item)));
  assert.equal(initial.sources.length, 1);
  assert.deepEqual(initial.sources[0].fragments.map(f => f.text), [original.text]);

  site.searches.push([{ ...original, url: url.replace('test', 'followup'), text: additional }]);
  site.replies.push(prompt => {
    const data = JSON.parse(prompt.slice(prompt.lastIndexOf('\n资料：') + 4));
    assert.deepEqual(data.details, [detail]);
    assert.equal(data.plan, plan);
    assert.equal(data.sources.length, 1);
    const source = data.sources[0];
    assert.deepEqual(new Set(source.fragments.map(f => f.text)), new Set([original.text, additional]));
    return { items: [{ ...belt, sourceId: source.sourceId }, { ...second, sourceId: source.sourceId }], gaps: [gap] };
  });
  const ranked = await site.post('/refine', { state: pageState(initial), detail });
  assert.deepEqual(ranked.items.map(i => i.label), [belt.label, second.label]);
  assert.ok(ranked.items.every(i => i.source.url === url));
  assert.deepEqual(ranked.details, [detail]);
  assert.deepEqual(ranked.gaps, [gap]);
  assert.deepEqual(site.calls, ['search', 'search', 'discover', 'search', 'discover']);
  assert.match(site.queries.at(-1), /牛仔裤/);
  assert.match(site.queries.at(-1), /开车|驾驶/);

  const state = pageState(ranked);
  const count = site.calls.length;
  await site.post('/supplement', { state, focus: '页面未给出的关注点' }, 400);
  assert.equal(site.calls.length, count);

  site.searches.push(rateLimit);
  await site.post('/supplement', { state, focus: gap }, 429);
  const supplementText = '扣上安全带开了一小时，金属扣顶到肚子。';
  site.searches.push([{ ...original, url: supplementUrl, text: supplementText }]);
  site.replies.push(prompt => {
    const data = JSON.parse(prompt.slice(prompt.lastIndexOf('\n资料：') + 4));
    assert.ok(data.details.includes(detail)); assert.equal(data.focus, gap);
    const sourceId = data.sources.find(s => s.fragments.some(f => f.text === supplementText)).sourceId;
    return { items: [{ ...belt, sourceId, label: '带扣压腰', experience: '连续开车后，带扣硌到腹部。' }], gaps: [] };
  });
  const result = await site.post('/supplement', { state, focus: gap });
  assert.deepEqual(site.calls.slice(-3), ['search', 'search', 'discover']);
  assert.equal(result.items.length, 1);
  assert.deepEqual(result.sources.map(s => s.url), [supplementUrl]);
  assert.equal(result.items.find(item => item.label === '带扣压腰').source.url, supplementUrl);
});

test('原帖来源随页面回传，伪造来源或只有旧会话号均不可用于续问', async t => {
  const site = await app(t);
  site.searches.push([original], []);
  site.replies.push({ items: [belt], gaps: [] });
  const first = await site.post('', { plan }, 201);
  const state = structuredClone(pageState(first));
  state.items[0].source.url = 'https://www.zhihu.com/question/1/answer/2';
  await site.post('/refine', { state, detail }, 400);
  const changedExcerpt = structuredClone(pageState(first));
  changedExcerpt.sources[0].fragments[0].text = '替换的摘录';
  await site.post('/refine', { state: changedExcerpt, detail }, 400);
  await site.post('/refine', { detail }, 400);
  await site.post('/00000000-0000-0000-0000-000000000000/refine', { detail }, 404);
  assert.deepEqual(site.calls, ['search', 'search', 'discover']);
});

test('每轮最多展示十五条，空搜索时仍基于旧摘录和全部条件生成当前答案与缺口', async t => {
  const site = await app(t);
  const candidates = prefix => Array.from({ length: 18 }, (_, i) => ({
    ...belt, label: prefix + i, experience: prefix + i + ' 对应的一段模型经历。',
  }));
  site.searches.push([original], []);
  site.replies.push({ items: candidates('初次'), gaps: [] });
  const first = await site.post('', { plan }, 201);
  assert.equal(first.items.length, 15);
  site.searches.push([]);
  site.replies.push({ items: candidates('追问'), gaps: [gap] });
  const next = await site.post('/refine', { state: pageState(first), detail });
  assert.deepEqual(next.gaps, [gap]);
  assert.equal(next.items.length, 15);
  assert.ok(next.items.every(i => i.label.startsWith('追问')));
  assert.ok(next.notice);
  const extra = '我还需要带着遥控器坐车';
  site.searches.push([]);
  site.replies.push(prompt => {
    const data = JSON.parse(prompt.slice(prompt.lastIndexOf('\n资料：') + 4));
    assert.deepEqual(data.details, [detail, extra]);
    assert.equal(data.sources[0].fragments[0].text, original.text);
    return { items: [belt], gaps: [extra] };
  });
  const answer = await site.post('/refine', { state: pageState(next), detail: extra });
  assert.equal(answer.items.length, 1);
  assert.deepEqual(answer.gaps, [extra]);
  assert.deepEqual(site.calls, ['search', 'search', 'discover', 'search', 'discover', 'search', 'discover']);
});

test('空检索、标题线索和第二次搜索限流都不会生成无来源经历', async t => {
  const site = await app(t);
  site.searches.push([], []);
  const empty = await site.post('', { plan: '我明天搬家' }, 201);
  assert.deepEqual(empty.items, []);
  assert.ok(empty.notice);
  site.searches.push([{ ...original, text: '' }], []);
  const lead = await site.post('', { plan }, 201);
  assert.deepEqual(lead.items, []);
  assert.ok(lead.gaps.length);
  site.searches.push([original], rateLimit);
  const failed = await site.post('', { plan }, 429);
  assert.equal(failed.error.code, 'RATE_LIMIT');
  assert.ok(site.calls.every(c => c === 'search'));
});

test('没有缺口也能从当前条目补找，签名编号可区分同名条目，也能用于长标签', async t => {
  const site = await app(t);
  const otherStory = { ...second, label: belt.label };
  const longLabel = '细'.repeat(299) + '🚗';
  site.searches.push([original], []);
  site.replies.push({ items: [belt, otherStory, { ...belt, label: longLabel }], gaps: [] });
  const state = pageState(await site.post('', { plan }, 201));
  assert.deepEqual(state.gaps, []);
  const itemId = state.items[1].id;
  for (const selection of [{ itemId: 'e4' }, { focus: belt.label }, { itemId, focus: '自行填写的话题' }]) {
    const failure = await site.post('/supplement', { state, ...selection }, 400);
    assert.equal(failure.error.code, 'UNKNOWN_FOCUS');
  }
  assert.deepEqual(site.calls, ['search', 'search', 'discover']);

  site.searches.push([]);
  site.replies.push(prompt => {
    const data = JSON.parse(prompt.slice(prompt.lastIndexOf('\n资料：') + 4));
    assert.ok(data.focus.includes(otherStory.label));
    assert.ok(data.focus.includes(otherStory.experience));
    assert.ok(!data.focus.includes(belt.experience));
    assert.deepEqual(data.details, [data.focus]);
    return { items: [second], gaps: [] };
  });
  const deeper = await site.post('/supplement', { state, itemId });
  assert.match(deeper.notice, /现有材料/);
  assert.equal(deeper.items[0].label, second.label);

  site.searches.push([]);
  site.replies.push(prompt => {
    const data = JSON.parse(prompt.slice(prompt.lastIndexOf('\n资料：') + 4));
    assert.equal(data.focus, '细'.repeat(299));
    return { items: [], gaps: [data.focus] };
  });
  await site.post('/supplement', { state, itemId: state.items[2].id });
  assert.deepEqual(site.calls, ['search', 'search', 'discover', 'search', 'discover', 'search', 'discover']);
});
