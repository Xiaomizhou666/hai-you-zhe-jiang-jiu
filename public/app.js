const byId = (id) => document.getElementById(id)
const startScreen = byId('start-screen')
const resultScreen = byId('result-screen')
resultScreen.innerHTML = `
  <div class="plan-bar">
    <h1 id="result-title" tabindex="-1"></h1>
    <button id="change-plan" type="button" class="text-button">换个计划</button>
  </div>
  <ul class="details-list" id="details-list" aria-label="已补充的条件" hidden></ul>
  <form id="detail-form" class="detail-form" autocomplete="off">
    <div class="input-shell">
      <input id="detail" name="detail" type="text" enterkeyhint="search" maxlength="300" required aria-label="补充条件" placeholder="说说你的情况或顾虑">
      <button type="submit" class="primary"><i aria-hidden="true"></i>补充条件</button>
    </div>
    <p class="feedback" id="detail-status" role="status"></p>
    <p class="feedback error" id="detail-error" role="alert"></p>
  </form>
  <section id="gap-section" class="gap-section" aria-labelledby="gap-title" hidden>
    <h2 id="gap-title">这些关注点还缺少经历</h2>
    <p>选一项，再去知乎补找。</p>
    <div id="gaps" class="gap-list"></div>
    <p class="feedback" id="gap-status" role="status"></p>
    <p class="feedback error" id="gap-error" role="alert"></p>
  </section>
  <div class="section-heading">
    <h2 id="items-title" tabindex="-1" aria-describedby="notice">值得留意的细节</h2>
    <span id="item-count"></span>
  </div>
  <p id="notice" class="notice" hidden></p>
  <div id="items" aria-labelledby="items-title"></div>
`

const planForm = byId('plan-form')
const detailForm = byId('detail-form')
const planInput = byId('plan')
const detailInput = byId('detail')
const items = byId('items')
const changePlan = byId('change-plan')
let pageState = null
let pending = null
let expired = false

function el(tag, className, value) {
  const node = document.createElement(tag)
  if (className) node.className = className
  if (value !== undefined) node.textContent = value
  return node
}

function originalPost(raw) {
  try {
    const url = new URL(raw)
    if (url.protocol !== 'https:' || url.port || url.username || url.password) return false
    if (url.hostname === 'zhuanlan.zhihu.com') return /^\/p\/\d+\/?$/.test(url.pathname)
    return ['www.zhihu.com', 'zhihu.com'].includes(url.hostname) && /^\/(?:question\/\d+\/answer|answer)\/\d+\/?$/.test(url.pathname)
  } catch {
    return false
  }
}

function sourceLink(source) {
  const title = source.title.trim() || '知乎原帖'
  const author = source.author.trim()
  const anchor = el('a', 'source-link', title)
  if (author) {
    anchor.append(' ', el('span', 'source-author', '· ' + author + '\u00a0↗'))
  } else {
    anchor.append('\u00a0↗')
  }
  anchor.href = source.url
  anchor.target = '_blank'
  anchor.rel = 'noopener noreferrer'
  anchor.setAttribute('aria-label', '打开' + [title, author].filter(Boolean).join(' · ') + '（新标签页）')
  return anchor
}

function makeItem(item, index) {
  const row = el('details', 'item')
  row.dataset.id = item.id
  row.open = index === 0
  const keyword = el('summary', 'keyword')
  const toggle = el('i', 'toggle')
  toggle.setAttribute('aria-hidden', 'true')
  keyword.append(el('span', '', item.label), toggle)
  const body = el('div', 'item-body')
  const story = el('p', 'experience', item.experience)
  const advice = el('p', 'advice')
  advice.append(el('strong', 'advice-label', '建议'), document.createTextNode(item.advice))
  const button = el('button', 'text-button deepen-button', '再找相关经历')
  button.type = 'button'
  const location = 'item-' + item.id
  const status = el('p', 'feedback related-status')
  status.id = location + '-status'
  status.setAttribute('role', 'status')
  const error = el('p', 'feedback error')
  error.id = location + '-error'
  error.setAttribute('role', 'alert')
  button.addEventListener('click', () => supplement({ itemId: item.id }, location, '去知乎翻翻大家的经验……', item.label))
  const actions = el('div', 'item-actions')
  actions.append(sourceLink(item.source), button)
  body.append(story, advice, actions, status, error)
  row.append(keyword, body)
  return row
}

function readPageState(data) {
  const invalid = () => { throw new Error('收到的结果不完整，请重新查询。') }
  const short = text => typeof text === 'string' && text.trim() && text.length <= 300
  const metadata = source => source && typeof source.title === 'string' && typeof source.author === 'string' && typeof source.url === 'string'
  if (!data || !short(data.plan) || !Array.isArray(data.details) || !data.details.every(short) ||
      !Array.isArray(data.gaps) || !data.gaps.every(short) || !Array.isArray(data.items) || data.items.length > 15 ||
      !Array.isArray(data.sources) || !Array.isArray(data.leads) ||
      !data.leads.every(lead => metadata(lead) && (lead.url ? originalPost(lead.url) : lead.title.trim())) ||
      typeof data.proof !== 'string' || !/^[\w-]{12}\.[\w-]{43}$/.test(data.proof)) invalid()

  const ids = new Set()
  const displayed = new Map()
  const copySource = ({ title, author, url }) => ({ title, author, url })
  const cards = data.items.map(item => {
    if (!item || typeof item.id !== 'string' || !/^e[1-9]\d*$/.test(item.id) ||
        Number(item.id.slice(1)) > data.items.length || ids.has(item.id) ||
        ![item.label, item.experience, item.advice].every(text => typeof text === 'string' && text.trim()) ||
        !metadata(item.source) || !originalPost(item.source.url)) invalid()
    ids.add(item.id)
    displayed.set(item.source.url, item.source)
    return { id: item.id, label: item.label, experience: item.experience, advice: item.advice, source: copySource(item.source) }
  })
  const sources = data.sources.map(source => {
    const cardSource = displayed.get(source?.url)
    if (!cardSource || !metadata(source) || cardSource.title !== source.title || cardSource.author !== source.author ||
        !Array.isArray(source.fragments) || !source.fragments.length ||
        !source.fragments.every(f => f && ['summary', 'body'].includes(f.kind) && typeof f.text === 'string' && f.text.trim())) invalid()
    displayed.delete(source.url)
    return { ...copySource(source), fragments: source.fragments.map(({ kind, text }) => ({ kind, text })) }
  })
  if (displayed.size) invalid()
  return { plan: data.plan, details: data.details, items: cards, sources, gaps: data.gaps, leads: data.leads.map(copySource), proof: data.proof }
}

function render(next, message) {
  const rows = next.items.map(makeItem)
  const detailList = byId('details-list')
  const details = next.details.map((entry) => el('li', '', entry))
  const gaps = next.gaps.map((focus) => {
    const button = el('button', 'gap-button', '补找「' + focus + '」')
    button.type = 'button'
    button.addEventListener('click', () => supplement({ focus }, 'gap', '正在补找与「' + focus + '」有关的经历…'))
    return button
  })
  pageState = next
  expired = false
  byId('result-title').textContent = next.plan
  detailList.replaceChildren(...details)
  detailList.hidden = !details.length
  items.replaceChildren(...rows)
  byId('item-count').textContent = rows.length ? rows.length + ' 条' : ''
  const notice = byId('notice')
  notice.textContent = message || (rows.length ? '' : '这次没有找到有具体情境和结果的经历。可以再补充一点场景。')
  notice.hidden = !notice.textContent
  byId('gaps').replaceChildren(...gaps)
  byId('gap-section').hidden = !gaps.length
  startScreen.hidden = true
  resultScreen.hidden = false
}

function syncControls() {
  const busy = Boolean(pending)
  planForm.setAttribute('aria-busy', String(busy && !startScreen.hidden))
  for (const button of document.querySelectorAll('#start-screen button, #result-screen button')) {
    const needsSession = detailForm.contains(button) || byId('gaps').contains(button) || items.contains(button)
    button.disabled = busy || (expired && needsSession)
  }
  planInput.readOnly = busy
  detailInput.readOnly = busy || expired
}

function clearFeedback() {
  for (const message of document.querySelectorAll('.feedback')) message.textContent = ''
}

async function submit(path, body, location, progress, afterSuccess) {
  if (pending) return
  clearFeedback()
  const controller = new AbortController()
  pending = controller
  syncControls()
  const status = byId(location + '-status')
  const errorBox = byId(location + '-error')
  status.textContent = progress
  try {
    const response = await fetch(path, {
      method: 'POST',
      signal: controller.signal,
      // The AI Works author preview authenticates requests to this site's API.
      mode: 'same-origin',
      credentials: 'same-origin',
      cache: 'no-store',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    })
    const data = await response.json().catch(() => null)
    if (pending !== controller) return
    if (!response.ok) {
      if (data?.error?.code === 'STATE_EXPIRED' || data?.error?.code === 'INVALID_STATE') {
        expired = true
        throw new Error((data.error.message || '当前页的内容无法核验。') + ' 点“换个计划”可重新查询。')
      }
      if (typeof data?.error?.message === 'string') throw new Error(data.error.message)
      const status = response.status
      if (status === 433 || status === 504) throw new Error(`托管服务等待回答超时（HTTP ${status}）。`)
      if (status === 401 || status === 403) throw new Error(`当前体验页的访问权限校验失败（HTTP ${status}），请从作品页重新打开。`)
      throw new Error(`托管服务未能完成这次请求（HTTP ${status}）。`)
    }
    render(readPageState(data), typeof data.notice === 'string' ? data.notice : '')
    afterSuccess()
  } catch (error) {
    if (pending === controller) errorBox.textContent = error instanceof TypeError ? '未能连接问答服务，请刷新当前体验页后重试。' : error.message
  } finally {
    if (pending === controller) {
      status.textContent = ''
      pending = null
      syncControls()
    }
  }
}

function readInput(input) {
  const value = input.value.trim()
  input.setCustomValidity(value ? '' : '请先写下一点具体的内容。')
  if (!input.reportValidity()) return ''
  return value
}

for (const input of [planInput, detailInput]) {
  input.addEventListener('input', () => input.setCustomValidity(''))
}

for (const sample of document.querySelectorAll('[data-plan]')) {
  sample.addEventListener('click', () => {
    planInput.value = sample.dataset.plan
    planInput.setCustomValidity('')
    planInput.focus()
  })
}

planForm.addEventListener('submit', (event) => {
  event.preventDefault()
  const plan = readInput(planInput)
  if (!plan) return
  if (location.protocol === 'file:') {
    const link = el('a', '', '打开本地首页')
    link.href = 'http://127.0.0.1:4318/'
    byId('start-error').replaceChildren('搜索需要连接本地服务。', link)
    return
  }
  submit('./api/sessions', { plan }, 'start', '正在找相关经历。', () => {
    detailInput.value = ''
    byId('result-title').focus()
  })
})

detailForm.addEventListener('submit', (event) => {
  event.preventDefault()
  if (!pageState || expired) return
  const detail = readInput(detailInput)
  if (!detail) return
  submit('./api/sessions/refine', { state: pageState, detail }, 'detail',
    '正在按补充条件搜索知乎，结合已有材料整理经历…', () => {
      detailInput.value = ''
      byId('items-title').focus()
    })
})

function supplement(selection, location, progress, itemLabel) {
  if (!pageState || expired) return
  submit('./api/sessions/supplement', { state: pageState, ...selection }, location, progress, () => {
    if (itemLabel) {
      const notice = byId('notice')
      notice.prepend('已围绕「' + itemLabel + '」重新整理结果。')
      notice.hidden = false
    }
    byId('items-title').focus()
  })
}

function resetPage() {
  const old = pending
  pending = null
  old?.abort()
  pageState = null
  expired = false
  clearFeedback()
  planForm.reset()
  detailForm.reset()
  planInput.value = ''
  planInput.setCustomValidity('')
  detailInput.setCustomValidity('')
  items.replaceChildren()
  for (const id of ['result-title', 'details-list', 'item-count', 'notice', 'gaps']) byId(id).replaceChildren()
  for (const id of ['details-list', 'notice', 'gap-section']) byId(id).hidden = true
  startScreen.hidden = false
  resultScreen.hidden = true
  syncControls()
}

changePlan.addEventListener('click', () => {
  resetPage()
  planInput.focus()
})

// Kept only in this document. A page restored by the browser starts fresh too.
window.addEventListener('pagehide', () => resetPage())
window.addEventListener('pageshow', event => {
  if (event.persisted || ['reload', 'back_forward'].includes(performance.getEntriesByType('navigation')[0]?.type)) resetPage()
})
resetPage()
