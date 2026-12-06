import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { discover } from './experience.mjs';
import { isOriginalPost } from './zhihu.mjs';

// Leave room in the request for a 300-character follow-up and its JSON envelope.
export const maxStateBytes = 8 * 1024 * 1024;

function fail(status, code, message) {
  throw Object.assign(new Error(message), { status, code });
}

function shortInput(value) {
  return typeof value === 'string' && value.trim().length > 0 && value.length <= 300;
}

function input(value, label) {
  if (typeof value !== 'string' || !shortInput(value.trim())) {
    fail(400, 'INVALID_INPUT', '请填写' + label + '，最多 300 字。');
  }
  return value.trim();
}

function supplementFocus(state, value, itemId) {
  if (itemId === undefined) {
    const focus = input(value, '要补找的关注点');
    if (state.gaps.includes(focus)) return focus;
  } else if (value === undefined) {
    const item = state.items.find(card => card.id === itemId);
    if (item) {
      const clip = (text, limit) => text.trim().slice(0, limit).replace(/[\uD800-\uDBFF]$/u, '').trimEnd();
      const sameName = state.items.filter(card => card.id !== itemId && card.label.trim() === item.label.trim());
      if (!sameName.length) return clip(item.label, 300);
      const sharedStory = sameName.some(card => card.experience === item.experience);
      const context = sharedStory ? '条目建议：' + item.advice : '原帖经历：' + item.experience;
      return clip(item.label, 90) + '（' + clip(context, 200) + '）';
    }
  }
  fail(400, 'UNKNOWN_FOCUS', '请选择页面上的一个条目或待补找的关注点。');
}

function sourceFields(source) {
  return { title: source.title, author: source.author, url: source.url };
}

function metadata(source) {
  return source && typeof source.title === 'string' && typeof source.author === 'string' && typeof source.url === 'string';
}

// Keep only the source material backing the current edition. Rebuild every
// signed object in a fixed field order so JSON key order never affects proof.
function pageState(raw) {
  if (!raw || !shortInput(raw.plan) || !Array.isArray(raw.details) || !raw.details.every(shortInput) ||
      !Array.isArray(raw.gaps) || !raw.gaps.every(shortInput) || !Array.isArray(raw.leads) ||
      !raw.leads.every(lead => metadata(lead) && (lead.url ? isOriginalPost(lead.url) : lead.title.trim())) ||
      !Array.isArray(raw.items) || raw.items.length > 15 || !Array.isArray(raw.sources)) return null;

  const ids = new Set();
  const displayed = new Map();
  const items = [];
  for (const item of raw.items) {
    if (!item || typeof item.id !== 'string' || !/^e[1-9]\d*$/.test(item.id) ||
        Number(item.id.slice(1)) > raw.items.length || ids.has(item.id) ||
        ![item.label, item.experience, item.advice].every(s => typeof s === 'string' && s.trim()) ||
        !metadata(item.source) || !isOriginalPost(item.source.url)) return null;
    ids.add(item.id);
    displayed.set(item.source.url, item.source);
    items.push({ id: item.id, label: item.label, experience: item.experience, advice: item.advice, source: sourceFields(item.source) });
  }
  const sources = [];
  for (const source of raw.sources) {
    const cardSource = displayed.get(source?.url);
    if (!cardSource || !metadata(source) || source.title !== cardSource.title || source.author !== cardSource.author ||
        !Array.isArray(source.fragments) || !source.fragments.length ||
        !source.fragments.every(f => f && ['summary', 'body'].includes(f.kind) && typeof f.text === 'string' && f.text.trim())) return null;
    displayed.delete(source.url);
    sources.push({ ...sourceFields(source), fragments: source.fragments.map(({ kind, text }) => ({ kind, text })) });
  }
  if (displayed.size) return null;
  return {
    plan: raw.plan, details: [...raw.details], items, sources,
    gaps: [...raw.gaps], leads: raw.leads.map(sourceFields),
  };
}

export function createSessions(provider, {
  accessSecret = process.env.ZHIHU_ACCESS_SECRET, environmentId = process.env.TCB_ENV || '',
} = {}) {
  if (typeof provider?.search !== 'function' || typeof provider.answer !== 'function') {
    throw new TypeError('请提供知乎搜索与直答接口。');
  }
  // Each replica derives the same signing key. Bind it to this app, purpose and cloud environment.
  const signingKey = accessSecret
    ? createHmac('sha256', accessSecret).update('hai-you-zhe-jiang-jiu/session-state/v1\0').update(environmentId).digest()
    : randomBytes(32);
  const generation = createHash('sha256').update(signingKey).digest('base64url').slice(0, 12);
  const mac = payload => createHmac('sha256', signingKey).update(payload).digest('base64url');

  function present(data, notice = '') {
    const state = pageState(data);
    if (!state) fail(502, 'INVALID_RESULT', '整理结果中的条目或来源无效，请稍后再试。');
    const payload = JSON.stringify(state);
    if (Buffer.byteLength(payload) > maxStateBytes) {
      fail(413, 'STATE_TOO_LARGE', '当前计划的内容太多，可以换个计划，集中核对最关心的细节。');
    }
    return { ...state, proof: generation + '.' + mac(payload), notice };
  }

  function verify(raw) {
    const state = pageState(raw);
    const proof = typeof raw?.proof === 'string' && /^([\w-]{12})\.([\w-]{43})$/.exec(raw.proof);
    if (!state || !proof) fail(400, 'INVALID_STATE', '当前页的内容无法核验，请重新提交计划。');
    if (proof[1] !== generation) fail(410, 'STATE_EXPIRED', '本页的签名已过期，请重新提交计划。');
    if (!timingSafeEqual(Buffer.from(proof[2]), Buffer.from(mac(JSON.stringify(state))))) {
      fail(400, 'INVALID_STATE', '当前页的内容无法核验，请重新提交计划。');
    }
    return state;
  }

  async function buildEdition({ plan, details, detail = '', focus = '', leads = [], previousSources = [] }) {
    const found = await discover(provider, { plan, details, detail, focus, leads, previousSources });
    const items = found.items.map((item, i) => ({ ...item, id: 'e' + (i + 1) }));
    const state = { plan, details, items, sources: found.sources, leads: found.leads, gaps: found.gaps };
    let notice = '';
    if (!found.hasNewEvidence && previousSources.length) {
      notice = '这次没有找到新的可读材料，已按现有材料重新整理。';
    } else if (!items.length) {
      notice = found.leads.length
        ? '找到了一些原帖线索，现有材料还不足以整理成经历。可以补充场景或选择补找。'
        : '这次没有找到能支撑这些情况的经历。可以换个说法或补充场景。';
    }
    if (items.length && found.gaps.length) notice += '目前的材料还不足以回答下面的关注点。';
    return present(state, notice);
  }

  return {
    start(rawPlan) {
      return buildEdition({ plan: input(rawPlan, '准备做的事'), details: [] });
    },
    async change(rawState, action, value, itemId) {
      const state = verify(rawState);
      if (!['refine', 'supplement'].includes(action)) fail(400, 'INVALID_ACTION', '没有这个操作。');
      const detail = action === 'refine' ? input(value, '补充的情况') : '';
      const focus = action === 'supplement' ? supplementFocus(state, value, itemId) : '';
      const details = [...state.details];
      if (detail) details.push(detail);
      else if (!state.plan.includes(focus) && !details.some(entry => entry.includes(focus))) details.push(focus);
      return buildEdition({ plan: state.plan, details, detail, focus, leads: state.leads, previousSources: state.sources });
    },
  };
}
