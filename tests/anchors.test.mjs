import assert from 'node:assert/strict';
import test from 'node:test';
import { discover } from '../src/experience.mjs';

function post(id, text) {
  return { title: `经历 ${id}`, author: '样例作者', text,
    url: `https://www.zhihu.com/question/90/answer/${id}?utm_source=test` };
}

function card(overrides = {}) {
  return { sourceId: 'S1', label: '碰到的一个细节', experience: '这是模型对经历的概括。', advice: '这是模型写下的具体建议。', ...overrides };
}

test('问答保留短摘要和长正文首尾，所选原帖的完整材料写回页面状态', async () => {
  const summary = '我做了一个以前没做过的项目。';
  const body = '完整正文行。'.repeat(9000) + '最后一段有结果。';
  const original = post(101, summary);
  const generated = card({ label: '  临时调整·颜色  ', advice: '保留这句原话，包括“标点”。' });
  let queries = 0;
  let calls = 0;
  const result = await discover({
    async search() { return ++queries === 1 ? [original] : [{ ...original, body }]; },
    async answer(prompt, mode) {
      calls++;
      assert.equal(mode, 'discover');
      assert.match(prompt.split('\n')[0], /我明天准备去剧场.*[？]/);
      assert.ok(prompt.length < 6000);
      const input = JSON.parse(prompt.split('\n资料：').at(-1));
      assert.equal(input.plan, '我明天准备去剧场');
      assert.deepEqual(input.details, ['我带了一个包']);
      const fragments = input.sources[0].fragments;
      assert.ok(fragments.some(f => f.kind === 'summary' && f.text === summary));
      const excerpt = fragments.find(f => f.kind === 'body').text;
      assert.ok(excerpt.startsWith('完整正文行。'));
      assert.ok(excerpt.endsWith('最后一段有结果。'));
      assert.ok(excerpt.length < body.length);
      return JSON.stringify({ items: [
        { ...generated, sourceId: '没有这个编号' }, { ...generated, advice: '   ' },
        { ...generated, source: { url: 'https://example.com/wrong' } },
      ], gaps: ['入场后能否寄存背包？'] });
    },
  }, { plan: '我明天准备去剧场', details: ['我带了一个包'] });
  assert.equal(calls, 1);
  assert.deepEqual(result, { items: [{
    label: generated.label, experience: generated.experience, advice: generated.advice,
    source: { title: original.title, author: original.author, url: original.url },
  }], leads: [], gaps: ['入场后能否寄存背包？'], hasNewEvidence: true, sources: [{
    title: original.title, author: original.author, url: original.url,
    fragments: [{ kind: 'summary', text: summary }, { kind: 'body', text: body }],
  }] });
});

test('两轮长原帖在同一问答内公平分配篇幅，转义后的资料仍有界', async () => {
  let searches = 0;
  const material = '观星记录"\\\n🌙'.repeat(200);
  const hits = Array.from({ length: 20 }, (_, i) => post(200 + i, '出发' + material + '看见月亮'));
  await discover({
    async search() { return searches++ ? hits.slice(10) : hits.slice(0, 10); },
    async answer(prompt) {
      assert.ok(prompt.length < 6100);
      const { sources } = JSON.parse(prompt.split('\n资料：').at(-1));
      assert.equal(sources.length, 20);
      assert.ok(sources.every(source => /^出发.*….*看见月亮$/su.test(source.fragments[0].text)));
      assert.ok(sources.every(source => source.fragments[0].text.isWellFormed()));
      return { items: [card({ sourceId: 'S20' })], gaps: [] };
    },
  }, { plan: '我准备观星' });
});

test('长会话的补充条件完整送入直答', async () => {
  const details = Array.from({ length: 20 }, (_, i) => String(i) + '星'.repeat(250));
  await discover({
    search: async () => [post(201, '我看到了月亮。')],
    async answer(prompt) {
      assert.deepEqual(JSON.parse(prompt.split('\n资料：').at(-1)).details, details);
      return { items: [], gaps: [] };
    },
  }, { plan: '我准备观星', details });
});

test('每次展示最多十五项，只有三段文本完全相同才按明显重复排除', async () => {
  const first = card({ experience: '第二位作者说的是另一件事' });
  const second = card({ experience: first.experience, advice: '核对另一个条件。' });
  const more = Array.from({ length: 20 }, (_, i) => card({ label: '细节' + i }));
  const actual = await discover({
    async search() { return [post(102, '作者的实际经历')]; },
    async answer() { return { items: [first, first, second, ...more], gaps: [] }; },
  }, { plan: '我想整理家具', focus: '尺寸' });
  assert.equal(actual.items.length, 15);
  assert.deepEqual(actual.items.slice(0, 2).map(i => [i.experience, i.advice]),
    [[first.experience, first.advice], [second.experience, second.advice]]);
  assert.equal(actual.items.at(-1).label, '细节12');
  assert.equal(actual.sources.length, 1);
});

test('只有线索时不调用模型，模型的协议错误可与真实空结果区分', async () => {
  const lead = post(103, '');
  const noEvidence = await discover({
    async search() { return [lead]; },
    async answer() { assert.fail('没有可读材料'); },
  }, { plan: '我第一次观星' });
  assert.deepEqual(noEvidence, { items: [], leads: [{ title: lead.title, url: lead.url, author: lead.author }],
    sources: [], gaps: ['我第一次观星'], hasNewEvidence: false });
  for (const reply of ['格式不正确', { items: '错误的数组', gaps: [] }, { items: [] }, { items: [], gaps: [null] }]) {
    await assert.rejects(discover({ search: async () => [post(104, '我的实测记录')], answer: async () => reply },
      { plan: '我准备观星' }), { code: 'MODEL_FORMAT', status: 502 });
  }
});

test('直答输出完整 JSON 代码块时也能整理，夹带额外文本时仍报告格式错误', async () => {
  const json = JSON.stringify({ items: [card()], gaps: [] });
  const fenced = ['```json', json, '```'].join('\n');
  const run = reply => discover({
    search: async () => [post(105, '我的观星记录')],
    answer: async () => reply,
  }, { plan: '我准备观星' });
  const result = await run(fenced);
  assert.equal(result.items[0].source.url, post(105).url);
  await assert.rejects(run('额外解释\n' + fenced), { code: 'MODEL_FORMAT', status: 502 });
});
