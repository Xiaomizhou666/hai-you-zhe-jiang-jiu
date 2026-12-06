import { originalPostKey } from './zhihu.mjs';

const string = value => typeof value === 'string' ? value.trim() : '';
const comparable = text => text.normalize('NFKC').toLowerCase().replace(/[\s\p{P}]+/gu, '');
const sameAuthor = (a, b) => !a || !b || a.normalize('NFC') === b.normalize('NFC');

const experienceTerm = /经验|踩坑|注意|避雷|亲身经历|实际体验/u;

function withExperienceTerms(text) {
  return experienceTerm.test(text) ? text : text + ' 经验 踩坑';
}

function experienceQuestion(topic) {
  if (experienceTerm.test(topic)) return topic;
  // A classifier in a bare purchase phrase is usually an indefinite article.
  // Keep quantities in qualified plans such as “只买一件” or “网购两件”.
  const subject = topic.replace(/^(网购|购买|买|在网上买|网上买)一[件条个]([\p{Script=Han}]{1,8})$/u,
    (full, verb, noun) => /[一二两三四五六七八九十只限各每送]/u.test(noun) ? full : verb + noun);
  return subject + '，你有哪些亲身经历或踩坑经验？';
}

function topicFrom(plan) {
  // Keep time, quantity, intended use and any other user-supplied conditions.
  return plan.replace(/^我(?:正准备|正打算|准备|打算|计划|想要|想|要)/u, '')
    .replace(/[，。！？!?]+/gu, ' ').trim()
    .replace(/(?:需要|应该|要)?注意(?:什么|哪些)(?:问题|地方|事项|细节)?(?:呢|吗)?$/u, ' 注意')
    .replace(/\s+/gu, ' ').trim() || plan;
}

const segmenter = new Intl.Segmenter('zh', { granularity: 'word' });
const genericWords = new Set('关心 在意 担心 想要 想问 是否 会不会 怎么 可以 可能 大概 我们 这个 那个 什么 一个'.split(' '));

function titleOverlap(title, focus) {
  const words = [...segmenter.segment(focus)].filter(part => part.isWordLike && !genericWords.has(part.segment));
  return words.reduce((score, { segment }) => score + (segment.length > 1 && title.includes(segment) ? segment.length : 0), 0);
}

function focusQuery(topic, focus, leads) {
  let best = '';
  let bestScore = 0;
  for (const lead of leads) {
    const title = string(lead.title);
    const score = titleOverlap(title, focus);
    if (score > bestScore) {
      best = title;
      bestScore = score;
    }
  }
  // A URL on its own is enough to locate a previously returned post. Only use
  // that hint when it is unambiguous. It still cannot supply evidence.
  if (!best && leads.length === 1 && !leads[0].title && originalPostKey(leads[0].url)) {
    const url = new URL(leads[0].url);
    best = url.origin + url.pathname;
  }
  let terms = [topic, focus];
  if (comparable(topic).includes(comparable(focus))) terms = [topic];
  else if (comparable(focus).includes(comparable(topic))) terms = [focus];
  if (best && !terms.some(term => comparable(term).includes(comparable(best)))) terms.push(best.slice(0, 120));
  return withExperienceTerms(terms.join(' '));
}

export function openConditions(detail) {
  const clauses = detail.split(/[，,。；;\n]+|(?:但是|不过|另外|同时)/u).map(part => part.trim()).filter(Boolean);
  const settled = /不(?:再)?(?:关心|关注|在意)|不(?:用|必)(?:再)?(?:考虑|担心|管)|(?:已经|早就|已)(?:.{0,5})(?:核对|对过|确认|量过|解决|处理好)|(?:核对|查|量|对|确认)(?:过|好了|完了)|(?:解决|确认)了/u;
  const unchecked = /还没|尚未|(?:未|没(?:有)?|(?:是否|是不是)(?:已|已经)?)(?:核对|确认|对过|量过|查过)|不确定|[?？吗]/u;
  return [...new Set(clauses.filter(part => unchecked.test(part) || !settled.test(part)))];
}

// Whitespace and Unicode composition may vary between snippets for the same
// passage. Keep the original text for citation even when comparing normalized copies.
const materialText = value => value.normalize('NFC').replace(/\s/gu, '');

function addFragment(post, kind, value) {
  const text = string(value);
  if (!/[\p{L}\p{N}]/u.test(text) || /^(?:暂无摘要|暂无正文|点击查看全文|展开全文|查看全文)[。…]*$/u.test(text)) return;
  const normalized = materialText(text);
  const canCover = f => f.kind === kind || f.kind === 'body';
  if (post.fragments.some(f => canCover(f) && materialText(f.text).includes(normalized))) return;
  post.fragments = post.fragments.filter(f => !(kind === 'body' || f.kind === kind) || !normalized.includes(materialText(f.text)));
  post.fragments.push({ kind, text });
}

export async function retrieve(provider, { plan, detail = '', focus = '', leads = [], previousSources = [] }) {
  const raw = string(plan);
  const topic = topicFrom(raw);
  let queries = [raw, experienceQuestion(topic)];
  if (string(focus)) queries = [focusQuery(topic, string(focus), leads)];
  else if (string(detail)) queries = [focusQuery(topic, openConditions(detail).join(' ') || string(detail), [])];
  const seenQueries = new Set();
  const byPost = new Map();
  const titleLeads = [];

  function collect(row, fragments = [{ kind: 'summary', text: row?.text }, { kind: 'body', text: row?.body }]) {
    if (!row) return;
    const title = string(row.title);
    const author = string(row.author);
    const key = originalPostKey(row.url);
    if (!key) {
      if (!row.url && title && !titleLeads.some(lead => lead.title === title && lead.author === author)) {
        titleLeads.push({ title, author, url: '' });
      }
      return;
    }
    let post = byPost.get(key);
    if (!post) {
      post = { title, author, url: row.url, fragments: [] };
      byPost.set(key, post);
    }
    if (!sameAuthor(post.author, author)) return;
    if (!post.title) post.title = title;
    if (!post.author) post.author = author;
    for (const fragment of fragments) {
      if (fragment?.kind === 'summary' || fragment?.kind === 'body') addFragment(post, fragment.kind, fragment.text);
    }
  }

  // Collect the last round's displayed posts first to preserve their original
  // URLs. New S/F numbers refer only to the merged material of this request.
  for (const post of previousSources) collect(post, post?.fragments || []);
  const oldText = [...byPost.values()].flatMap(p => p.fragments.map(f => materialText(f.text)));
  // Prior leads are metadata only. Never accept evidence from a lead.
  for (const { title, author, url } of leads) collect({ title, author, url });
  for (const query of queries) {
    const key = comparable(query);
    if (seenQueries.has(key)) continue;
    seenQueries.add(key);
    for (const row of await provider.search(query)) collect(row);
  }

  const posts = [];
  const remaining = [];
  for (const { title, author, url, fragments } of byPost.values()) {
    if (fragments.length) {
      posts.push({ id: `S${posts.length + 1}`, title, author, url,
        fragments: fragments.map((fragment, i) => ({ id: `F${i + 1}`, ...fragment })) });
    } else {
      remaining.push({ title, author, url });
    }
  }
  for (const lead of titleLeads) {
    const matches = posts.filter(p => comparable(lead.title) === comparable(p.title) && sameAuthor(p.author, lead.author));
    if (matches.length !== 1) remaining.push(lead);
  }
  const hasNewEvidence = posts.some(p => p.fragments.some(f => {
    const text = materialText(f.text);
    return !oldText.some(old => old.includes(text));
  }));
  return { posts, leads: remaining, hasNewEvidence };
}
