import assert from 'node:assert/strict';
import test from 'node:test';
import { retrieve } from '../src/retrieval.mjs';
import { originalPostKey } from '../src/zhihu.mjs';

function searchResults(...rounds) {
  const queries = [];
  return {
    queries,
    async search(query) {
      queries.push(query);
      assert.ok(rounds.length, '发生未安排的搜索');
      return rounds.shift();
    },
  };
}

function hit(id, text, author = '记录者') {
  return { title: '试穿记录 ' + id, author, url: 'https://www.zhihu.com/answer/' + id, text };
}

test('第一轮查询保留原话，第二轮复用用户条件；相同查询只发一次', async () => {
  const plan = '我想在下雨天骑滑板去上班';
  const provider = searchResults([], []);
  await retrieve(provider, { plan });
  assert.deepEqual(provider.queries, [plan, '在下雨天骑滑板去上班，你有哪些亲身经历或踩坑经验？']);
  for (const [raw, subject] of [
    ['我想网购一件羊毛衫', '网购羊毛衫'],
    ['我只想买一件礼物', '我只想买一件礼物'],
    ['我打算网购两件羊毛衫', '网购两件羊毛衫'],
  ]) {
    const pair = searchResults([], []);
    await retrieve(pair, { plan: raw });
    assert.deepEqual(pair.queries, [raw, subject + '，你有哪些亲身经历或踩坑经验？']);
  }
  const same = searchResults([]);
  await retrieve(same, { plan: '搬家经验' });
  assert.equal(same.queries.length, 1);
  const question = '我打算下周末搬家，要注意什么？';
  const natural = searchResults([], []);
  await retrieve(natural, { plan: question });
  assert.deepEqual(natural.queries, [question, '下周末搬家 注意']);
  const focused = searchResults([]);
  await retrieve(focused, { plan, focus: plan });
  assert.deepEqual(focused.queries, [plan + ' 经验 踩坑']);
});

test('按原帖身份合并两轮、保留互补摘要和正文，使用第一次的真实链接并隔离作者冲突', async () => {
  const first = hit(10, '雨天骑到坡底时轮子打滑。');
  first.url += '?utm_medium=api&utm_source=first';
  const second = { ...hit(10, '穿过路口后我发现刹车距离变长了。'),
    url: 'https://zhihu.com/question/50/answer/10/?utm_source=second' };
  const body = '上班路上遇到了阵雨。' + first.text + '路旁还有积水。';
  const other = { ...second, author: '其他作者', text: '错误作者的摘要。' };
  const provider = searchResults([first], [second, other, { ...second, body }]);
  const { posts, leads } = await retrieve(provider, { plan: '雨天骑滑板' });
  assert.equal(originalPostKey(first.url), originalPostKey(second.url));
  assert.equal(posts.length, 1);
  assert.equal(posts[0].url, first.url);
  assert.equal(posts[0].author, first.author);
  assert.deepEqual(posts[0].fragments.map(({ kind, text }) => [kind, text]), [
    ['summary', second.text], ['body', body],
  ]);
  assert.deepEqual(leads, []);
});

test('两轮独立的十条都参与分配，完整保留每一条原始搜索摘要', async () => {
  const rows = Array.from({ length: 20 }, (_, index) => hit(index + 1, '较长的返图记录。'.repeat(300) + index));
  const { posts } = await retrieve(searchResults(rows.slice(0, 10), rows.slice(10)), { plan: '网购试穿' });
  assert.equal(posts.length, 20);
  for (const [i, post] of posts.entries()) {
    assert.equal(post.id, 'S' + (i + 1));
    assert.equal(post.fragments[0].text, rows[i].text);
  }
});

test('缺正文的命中只作线索，单次确认检索使用相关标题；消解线索仍需有来源内容', async () => {
  const titleOnly = { title: '折叠伞放进裤袋后的经历', author: '作者甲', url: '', text: '无出处的搜索文字' };
  const urlOnly = { ...hit(501, ''), title: '' };
  const empty = await retrieve(searchResults([urlOnly], [titleOnly]), { plan: '我想网购牛仔裤' });
  assert.deepEqual(empty.posts, []);
  assert.deepEqual(empty.leads, [
    { title: '', author: urlOnly.author, url: urlOnly.url },
    { title: titleOnly.title, author: titleOnly.author, url: '' },
  ]);
  const found = { ...titleOnly, url: 'https://zhuanlan.zhihu.com/p/600', text: '骑车后发现折叠伞掉出来了。' };
  const provider = searchResults([found]);
  const result = await retrieve(provider, { plan: '我想网购牛仔裤', focus: '折叠伞掉出来', leads: empty.leads });
  assert.equal(provider.queries.length, 1);
  assert.ok(provider.queries[0].includes(titleOnly.title));
  assert.equal(result.posts[0].fragments[0].text, found.text);
  assert.deepEqual(result.leads, [empty.leads[0]]);
  const linkProvider = searchResults([]);
  const unresolved = await retrieve(linkProvider, { plan: '购物', focus: '使用感受', leads: result.leads });
  assert.ok(linkProvider.queries[0].includes(urlOnly.url));
  assert.deepEqual(unresolved, { posts: [], leads: result.leads, hasNewEvidence: false });
});

test('同名帖不能只凭标题并帖，无法唯一定位的旧线索保留', async () => {
  const first = hit(801, '第一篇记录的原句。', '甲');
  const second = { ...hit(802, '第二篇记录的原句。', '乙'), title: first.title };
  const lead = { title: first.title, author: '', url: '' };
  const result = await retrieve(searchResults([first, second]), { plan: '购物', focus: '试穿', leads: [lead] });
  assert.equal(result.posts.length, 2);
  assert.deepEqual(result.leads, [lead]);
});

test('追问结合原主题与待核对条件自动查一次；全是已解决条件仍查一次', async () => {
  const plan = '我想网购一条牛仔裤';
  const mixed = searchResults([]);
  await retrieve(mixed, { plan, detail: '我每天开车时间长，裤长已经对过了' });
  assert.equal(mixed.queries.length, 1);
  assert.match(mixed.queries[0], /牛仔裤.*开车时间长/);
  assert.doesNotMatch(mixed.queries[0], /裤长/);
  const settled = searchResults([]);
  await retrieve(settled, { plan: '我明天搬家', detail: '电梯的尺寸已经核对过了' });
  assert.equal(settled.queries.length, 1);
  assert.match(settled.queries[0], /搬家.*电梯的尺寸/);
  const uncertain = searchResults([]);
  await retrieve(uncertain, { plan, detail: '裤长还没核对过，腰围不再关注' });
  assert.match(uncertain.queries[0], /裤长还没核对过/);
  assert.doesNotMatch(uncertain.queries[0], /腰围/);
});

test('追问重编新旧帖和互补片段的编号，真实首个 URL 和之前的摘录仍在', async () => {
  const old = hit(18, '我把滑板送到店里，师傅换了轮子。');
  old.url += '?utm_source=initial';
  const previousSources = [{ ...old, id: 'S99', text: undefined, fragments: [
    { id: 'F8', kind: 'summary', text: old.text },
  ] }];
  const duplicate = { ...old, url: 'https://zhihu.com/question/1/answer/18?utm_source=new' };
  const extra = { ...duplicate, text: '拿回滑板后我骑了一周，轮子没再打滑。' };
  const unrelatedAuthor = { ...duplicate, author: '另一位作者', text: '不可拼接的文字。' };
  const next = hit(20, '我的滑板淋雨以后轮子锈住了。');
  const result = await retrieve(searchResults([duplicate, unrelatedAuthor, extra, next]), {
    plan: '修滑板', detail: '我经常骑去上班', previousSources,
  });
  assert.equal(result.hasNewEvidence, true);
  assert.deepEqual(result.posts.map(p => [p.id, p.url]), [['S1', old.url], ['S2', next.url]]);
  assert.deepEqual(result.posts[0].fragments.map(f => [f.id, f.text]), [['F1', old.text], ['F2', extra.text]]);
  assert.equal(previousSources[0].fragments[0].id, 'F8');
});

test('只有旧文字、缩短的引文、不同排版或线索时不会标成新增材料', async () => {
  const original = hit(35, '发车前我提前量了箱子。装车时，后备厢刚好放下。');
  const first = await retrieve(searchResults([original], []), { plan: '搬东西' });
  assert.equal(first.hasNewEvidence, true);
  const second = await retrieve(searchResults([
    { ...original, text: '装车时，\n后备厢刚好放下。', body: original.text },
    { ...original, url: 'https://www.zhihu.com/answer/50', text: original.text },
    { ...original, text: '不能拼进旧帖的实测。', author: '不相同的人' },
    { title: '新标题没有摘录', url: '' },
  ]), { plan: '搬东西', detail: '箱子有点大', previousSources: first.posts });
  assert.equal(second.hasNewEvidence, false);
  assert.deepEqual(second.posts[0].fragments.map(f => f.text), [original.text]);
  assert.equal(second.leads[0].title, '新标题没有摘录');
  const empty = await retrieve(searchResults([]), {
    plan: '搬东西', focus: '箱子能不能放下', previousSources: first.posts,
  });
  assert.deepEqual(empty.posts, first.posts);
  assert.equal(empty.hasNewEvidence, false);
  const placeholders = await retrieve(searchResults([hit(60, '……'), hit(61, '点击查看全文')]), {
    plan: '搬东西', detail: '箱子很重', previousSources: first.posts,
  });
  assert.equal(placeholders.hasNewEvidence, false);
  assert.equal(placeholders.leads.length, 2);
});

test('追问限流原样上抛，先前来源不被修改，也不额外搜索', async () => {
  const first = await retrieve(searchResults([hit(45, '这次搬运之后，箱子完整无损。')], []), { plan: '搬家' });
  const previous = structuredClone(first.posts);
  const limit = Object.assign(new Error('搜索受限'), { status: 429, code: 'RATE_LIMIT' });
  let calls = 0;
  await assert.rejects(retrieve({ async search() { calls++; throw limit; } }, {
    plan: '搬家', detail: '需要上楼', previousSources: first.posts,
  }), error => error === limit);
  assert.equal(calls, 1);
  assert.deepEqual(first.posts, previous);
});
