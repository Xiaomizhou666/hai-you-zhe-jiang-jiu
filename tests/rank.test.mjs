import assert from 'node:assert/strict';
import test from 'node:test';
import { discover } from '../src/experience.mjs';

const plan = '我想网购一条牛仔裤';
const detail = '我每天开车时间长，裤长已经对过了';
const lengthPost = {
  title: '我买长了的那条裤子', author: '甲', url: 'https://zhuanlan.zhihu.com/p/110',
  fragments: [{ kind: 'summary', text: '买长了，裤脚走路时拖了地。' }],
};
const fitPost = {
  title: '在家试穿时的感觉', author: '乙', url: 'https://zhuanlan.zhihu.com/p/111',
  fragments: [{ kind: 'summary', text: '站着不觉得，坐在沙发里试了一会儿，腰头勒得难受。' }],
};
const washHit = {
  title: '头一次洗牛仔裤', author: '丙', url: 'https://zhuanlan.zhihu.com/p/112',
  text: '我第一次洗的时候单独用盆泡，水变成了蓝色。',
};

function resultCard(sourceId, label, experience, advice) {
  return { sourceId, label, experience, advice };
}

test('追加条件后检索一次，结合保留原帖与新材料生成整份有序答案', async () => {
  let searches = 0;
  let calls = 0;
  const details = ['我用洗衣盆手洗', detail];
  const expectedGaps = ['长时间开车后腰头是否一直紧？'];
  const sitting = resultCard('S2', '坐下后腰头紧', '作者坐在自家沙发里试穿，才发现腰头勒。', '可以坐下试试腰头，再按自己的驾驶坐姿判断。');
  const washing = resultCard('S3', '单洗时掉色', '作者用盆泡时发现水变蓝。', '初洗时先分开泡一泡，观察盆里的水。');
  const next = await discover({
    async search(query) {
      searches++;
      assert.match(query, /开车/);
      return [washHit];
    },
    async answer(prompt, mode) {
      calls++;
      assert.equal(mode, 'discover');
      const input = JSON.parse(prompt.split('\n资料：').at(-1));
      assert.deepEqual([input.plan, input.details, input.detail, input.focus], [plan, details, detail, '']);
      assert.deepEqual(input.sources.map(s => [s.sourceId, s.title]), [
        ['S1', lengthPost.title], ['S2', fitPost.title], ['S3', washHit.title],
      ]);
      assert.deepEqual(input.sources[1].fragments, fitPost.fragments);
      return { items: [sitting, washing], gaps: expectedGaps };
    },
  }, { plan, details, detail, previousSources: [lengthPost, fitPost] });
  assert.deepEqual([searches, calls], [1, 1]);
  assert.deepEqual(next.items.map(({ label, experience, advice }) => [label, experience, advice]),
    [sitting, washing].map(({ label, experience, advice }) => [label, experience, advice]));
  assert.deepEqual(next.sources, [fitPost, { title: washHit.title, author: washHit.author, url: washHit.url,
    fragments: [{ kind: 'summary', text: washHit.text }] }]);
  assert.deepEqual(next.gaps, expectedGaps);
  assert.equal(next.hasNewEvidence, true);
});

test('点选补找未获增量时仍用上轮原帖重新整理，保留具体问题', async () => {
  const focus = '连续开车两个小时会勒腰吗？';
  const events = [];
  const next = await discover({
    async search(query) { events.push('search'); assert.ok(query.includes(focus)); return []; },
    async answer(prompt, mode) {
      events.push(mode);
      const input = JSON.parse(prompt.split('\n资料：').at(-1));
      assert.deepEqual([input.focus, input.details], [focus, [detail]]);
      assert.deepEqual(input.sources.map(s => s.title), [fitPost.title]);
      return { items: [resultCard('S1', '坐在沙发上勒腰', '这条裤子坐下后勒腰。', '试穿时坐下感受贴合度。')], gaps: [focus] };
    },
  }, { plan, details: [detail], focus, previousSources: [fitPost] });
  assert.deepEqual(events, ['search', 'discover']);
  assert.deepEqual(next.sources, [fitPost]);
  assert.deepEqual(next.gaps, [focus]);
  assert.equal(next.hasNewEvidence, false);
});

test('空材料时首问保留原计划，补找保留点选项，追加仅列仍待核对的原文子句', async () => {
  const focus = '会勒腰吗？';
  const provider = { search: async () => [], answer: async () => assert.fail('无可读材料') };
  for (const [input, expected] of [
    [{}, [plan]],
    [{ detail }, ['我每天开车时间长']],
    [{ detail: '裤长已经确认没有问题，开车久坐会勒腰吗，另外我还担心洗后缩水' },
      ['开车久坐会勒腰吗', '我还担心洗后缩水']],
    [{ detail: '裤长已经核对过了，腰围不再关心' }, [plan]],
    [{ focus, detail }, [focus]],
  ]) {
    const next = await discover(provider, { plan, details: [detail], ...input });
    assert.deepEqual(next, { items: [], leads: [], sources: [], gaps: expected, hasNewEvidence: false });
  }
});
