'use strict'
/* global document, ccPanel, ccKit, replyAction, moveOption, keepChoice, commentLength, replyFields, REPLY_MAX_COMMENT, bannerView, drawerAction */
// The issue window (0.9.0; 0.11.0: one column with a drawer). The host (dist/host.js, through the kit's makePage)
// sends this copy `cc-kit.init` (its access, the app's word, and its last used drawer tab), then the issue
// (`cc-kit.state`: { key, summary, url, html, assets, reply, banner }), or loading / failed, and `cc-kit.drawer`
// when the header's Ask was pressed on this screen. Ask, Reply and Notes are in the kit's drawer, closed at open;
// `banner` (a window opened from a mail) says what the mail was about, with See … to the entry it points at.
// Its own messages:
//   { type: 'reply', v, own?, comment?, transitionId?, marker, asked, edited, busy, loaded, loadError,
//     status, tone, transitions, max, note }   the one Reply form of the issue (owner and write copies only)
//   { type: 'replyNote', kind, text }         a refused click of this copy; nothing was written
//   { type: 'select', tab }                   a draft or a Reply click: show that tab
// To the host: { type: 'replyOpen' } when Reply shows, { type: 'edit', comment, transitionId } on every change
// the person makes, { type: 'post', comment, transitionId } on the Post click, { type: 'reload' } (Try again),
// { type: 'browser' } (a move that needs fields: open it in Jira).
//
// Never innerHTML: the issue goes through the kit's renderer, every other text through textContent. Nothing is
// sent, posted or opened without a click (no Ctrl/Cmd+Enter for Post: the click is the decision), and an Ask
// answer never fills Reply (only a `reply` message from the host does: replylogic.replyFields).

const $ = (id) => document.getElementById(id)
const main = $('main')
const side = $('side')
const el = (tag, attrs = {}, ...kids) => {
  const n = document.createElement(tag)
  for (const [k, v] of Object.entries(attrs)) n.setAttribute(k, v)
  for (const k of kids) n.append(k)
  return n
}

let init = { access: 'read', tab: 'ask', features: ccKit.features() }
let mounted = []
let tabs = null
let reply = null // the Reply tab's parts, while drawn
let lastReply = null // the host's last form message (drawn again with each state)
let wanted = null // a tab (true: the last one) the drawer is to open on once drawn: asked for while none was drawn
let noteCount = 0 // the notes' count (the Notes tab's label), kept over a redraw
let chosenTab = null // the drawer tab the person last clicked on this screen (the Ask button opens on it), over a redraw
let keptDrawer = null // the drawer as it was before a Loading… (a Post's re-read): drawn again with the next state

// A redraw (a new state: the issue read again after a Post, a newer mail's banner) keeps the drawer as the person
// left it on this screen: open or closed, on the same tab.
function drawerState() {
  return tabs ? { open: tabs.isOpen(), tab: tabs.selected() } : null
}

function reset() {
  for (const m of mounted) m.destroy()
  mounted = []
  tabs = null
  reply = null
  main.replaceChildren()
  side.replaceChildren()
  side.hidden = true
}

ccKit.connect({
  init(info) {
    init = info
  },
  loading() {
    // A Post reads the issue again as loading() then state(): keep the drawer over the Loading… in between.
    keptDrawer = drawerState() || keptDrawer
    reset()
    main.append(el('p', { class: 'muted' }, 'Loading…'))
  },
  failed(f) {
    keptDrawer = drawerState() || keptDrawer
    reset()
    mounted.push(ccKit.mountError(main, { message: f.message, retry: f.retry }))
  },
  state(s) {
    draw(s)
  },
  message(m) {
    onHost(m)
  },
  // The header's Ask (the host's page.drawer): this screen's click only.
  drawer(d) {
    onDrawer({ type: 'drawer', tab: d && d.tab, toggle: d && d.toggle === true })
  },
})

function onDrawer(m) {
  // No drawer drawn (before the first state, or during a Post's re-read): the drawer the person sees next is the one
  // wanted, else the one kept over the Loading…, so a header Ask toggles that one, not a closed one.
  const openNow = tabs ? tabs.isOpen() : Boolean(wanted || (keptDrawer && keptDrawer.open))
  const a = drawerAction(m, openNow)
  if (!a) return
  if (!tabs) {
    if (a.close) {
      wanted = null
      if (keptDrawer) keptDrawer = { ...keptDrawer, open: false }
      ccPanel.post({ type: 'drawerOpen', open: false })
    } else wanted = a.open === undefined ? true : a.open // true: open on the last tab
    return
  }
  if (a.close) tabs.close()
  else tabs.open(a.open)
}

/**
 * The mail banner between the issue's head and its body, or null; its See … link only when the part it names is in
 * one of the two documents (the header for a change, a comment row in the body).
 */
function drawBanner(b, boxes) {
  const v = bannerView(b, Date.now())
  if (!v) return null
  const what = el('span', { class: 'grow' }, 'The mail was about: ', el('strong', {}, v.why))
  if (v.age) what.append(` · ${v.age}`)
  const n = el('div', { class: 'mail-banner', role: 'note' }, el('span', { 'aria-hidden': 'true' }, '✉'), what)
  const find = (sel) => boxes.flatMap((x) => [...x.querySelectorAll(sel)])
  const target = v.link ? find(`[data-part="${v.link.part}"]`)[0] || null : null
  if (target) {
    const link = el('button', { type: 'button', class: 'link' }, v.link.label)
    // As the mock-up: the entry centred, an amber outline fading out in about 1.4 s.
    link.addEventListener('click', () => {
      target.scrollIntoView({ block: 'center', behavior: 'smooth' })
      if (typeof target.animate === 'function') target.animate([{ outline: '2px solid #e0af68', outlineOffset: '3px' }, { outline: '2px solid transparent', outlineOffset: '3px' }], 1400)
    })
    n.append(link)
  }
  return n
}

function draw(s) {
  const was = drawerState() || keptDrawer
  keptDrawer = null
  reset()
  if (!s || typeof s !== 'object') return
  const assets = {}
  for (const a of Array.isArray(s.assets) ? s.assets : []) if (a && typeof a.id === 'string') assets[a.id] = a.dataUrl
  const tools = el('div', { class: 'page-tools' })
  // The head (key, title, the meta line) is its own document, so the mail banner sits between it and the body as
  // in the mock-up without a node of ours inside the body the notes count text in. Notes and the selection menu
  // are the body's. (The jira service's document() for other plugins keeps the header in its one document.)
  const headBox = el('div', { class: 'doc doc-head' })
  const box = el('div', { class: 'doc' })
  main.append(tools, headBox, box)
  if (typeof s.head === 'string' && s.head) mounted.push(ccKit.renderDocument(headBox, { html: s.head }, {}))
  const doc = ccKit.renderDocument(box, { html: typeof s.html === 'string' ? s.html : '' }, { assets })
  mounted.push(doc)
  const banner = drawBanner(s.banner, [headBox, box])
  if (banner) main.insertBefore(banner, box)
  const canWrite = init.access === 'owner' || init.access === 'write'

  // The drawer: Ask (owner and write guests, an app with core's Ask), Reply (the host's `reply` flag) and Notes
  // (core's, on an app that has them; a read guest's are read-only, the note for Claude at their foot). The notes
  // are highlighted in the issue.
  const list = []
  let ask = null
  if (canWrite) {
    const pane = el('div')
    // `word`: the kit's Ask says "Ask about this issue" (an older kit ignores it and says "document").
    ask = ccKit.mountAsk(pane, { word: 'issue', canContinue: init.access === 'owner' })
    mounted.push(ask)
    if (ask.el) list.push({ id: 'ask', label: 'Ask', panel: pane })
  }
  if (s.reply === true && canWrite) {
    const pane = el('div')
    reply = buildReply(pane, s)
    list.push({ id: 'reply', label: 'Reply', panel: pane })
  }
  const notesPane = el('div')
  // The kit's label ("Notes", "Notes 2"), the same in every plugin's drawer.
  const notesLabel = () => ccKit.notesLabel(noteCount)
  const notes = ccKit.mountNotes(notesPane, {
    canWrite,
    // The mock-up's Notes: "select it in the issue", "A note on the whole issue…", and "You" on the viewer's own.
    word: 'issue',
    access: init.access,
    ...(typeof init.person === 'string' ? { person: init.person } : {}),
    rendered: doc,
    onCount: (n) => {
      noteCount = n
      if (tabs) tabs.setLabel('notes', notesLabel())
    },
  })
  // No "+ Note for Claude" any more: the Notes' own field at the foot is the note on the whole issue (the mock-up).
  mounted.push(notes)
  if (notes.el) list.push({ id: 'notes', label: notesLabel(), panel: notesPane })
  if (list.length) {
    side.hidden = false
    tabs = ccKit.mountSideTabs(side, {
      tabs: list,
      // The tab the person chose (else the owner's last used): the kit opens the header's Ask on it. A tab shown by
      // code (Ask about this, a draft's Reply) is only restored below, never taken as chosen.
      selected: chosenTab || init.tab,
      drawer: true,
      // Reply's form is read when Reply shows (its issue header and moves), not on every open.
      onSelect: (id, byUser) => {
        if (byUser) chosenTab = id
        if (id === 'reply' && tabs && tabs.isOpen()) ccPanel.post({ type: 'replyOpen' })
      },
      onOpenChange: (open) => {
        // (The open drawer pushes the issue over: the kit pads the root while it is open.)
        if (open && tabs.selected() === 'reply') ccPanel.post({ type: 'replyOpen' })
        // The host presses the header's Ask while the drawer is open.
        ccPanel.post({ type: 'drawerOpen', open })
      },
    })
    mounted.push(tabs)
    if (wanted) tabs.open(typeof wanted === 'string' ? wanted : undefined)
    else if (was && was.open) tabs.open(was.tab)
    wanted = null
    // A read copy has no header buttons (the app shows them to the views that may write): its own Notes toggle.
    if (!canWrite && notes.el) {
      const t = el('button', { type: 'button', class: 'notes-toggle' }, 'Notes')
      t.addEventListener('click', () => (tabs.isOpen() ? tabs.close() : tabs.open('notes')))
      tools.append(t)
    }
  }
  if (reply && lastReply) drawReply(lastReply)

  // The kit's selection menu: Ask about this, Note (the box at the selection), Discuss (the selection noted first);
  // only for a copy that may write.
  mounted.push(ccKit.mountSelectionMenu(doc, { canWrite, ask, drawer: tabs, notes }))
}

function onHost(m) {
  if (!m || typeof m !== 'object') return
  if (m.type === 'reply') {
    lastReply = m
    if (reply) drawReply(m)
  } else if (m.type === 'replyNote' && reply) {
    line(reply.message, typeof m.text === 'string' ? m.text : '', 'error')
  } else if (m.type === 'toast' && typeof m.text === 'string') {
    showToast(m.text)
  } else if (m.type === 'select') {
    // A draft (ccc jira update) or a Reply click elsewhere: the drawer opens on that tab (onOpenChange and
    // onSelect tell the host when Reply shows).
    onDrawer(m)
  }
}

/** A short line at the foot of the window (the mock-up's toast), gone after about 2 s; text only. */
let toastTimer = null
function showToast(text) {
  let t = $('toast')
  if (!t) {
    t = el('div', { id: 'toast', role: 'status' })
    $('app').append(t)
  }
  t.textContent = text.slice(0, 200)
  t.hidden = false
  clearTimeout(toastTimer)
  toastTimer = setTimeout(() => (t.hidden = true), 2200)
}

// ---- Reply ----

function line(n, text, kind) {
  n.textContent = text || ''
  n.hidden = !text
  n.className = `line${kind ? ` ${kind}` : ''}`
}

function buildReply(pane, s) {
  const r = {}
  r.loading = el('p', { class: 'muted' }, 'Reading the issue…')
  r.failed = el('p', { class: 'line error', hidden: '' })
  r.retry = el('button', { type: 'button', hidden: '' }, 'Try again')
  r.marker = el('p', { class: 'marker', hidden: '' })
  r.asked = el('p', { class: 'line info', hidden: '' })
  r.message = el('p', { class: 'line', hidden: '' })
  r.steps = el('ul', { class: 'steps', hidden: '' })
  r.move = el('select', { id: 'move' })
  r.openJira = el('button', { type: 'button', class: 'link' }, 'open in Jira')
  r.needsFields = el('p', { class: 'help', hidden: '' }, 'A status marked "needs fields" asks for more: ', r.openJira, '.')
  r.comment = el('textarea', { id: 'comment', class: 'reply', rows: '7', spellcheck: 'true', placeholder: 'Write a comment…', 'aria-label': `Comment on ${s.key || 'the issue'}` })
  // The count shows only near the limit (plain text, 32,000 characters): a number on every key is noise.
  r.count = el('p', { class: 'count', hidden: '' })
  r.send = el('button', { type: 'button', class: 'primary', disabled: '' }, 'Comment')
  r.statusRow = el('div', { class: 'reply-row' }, el('label', { for: 'move' }, 'Status'), r.move)
  // As the mock-up's Reply: "Comment on KEY", the field, Status below it, and the one button pinned at the foot.
  // The body ends with the comment field (its count shows under it only near the limit); Status sits in the foot
  // row, left of the button, on one line at the drawer's width (the person's layout on the built app).
  r.body = el('div', { class: 'reply-body' }, el('p', { class: 'reply-label' }, `Comment on ${s.key || 'the issue'}`), r.marker, r.asked, r.message, r.steps, r.needsFields, r.comment, r.count)
  r.foot = el('div', { class: 'reply-foot' }, r.statusRow, r.send)
  r.form = el('div', { class: 'reply-form', hidden: '' }, r.body, r.foot)
  pane.classList.add('reply-pane')
  pane.append(r.loading, r.failed, r.retry, r.form)
  r.max = REPLY_MAX_COMMENT
  r.busy = false
  r.transitions = []
  const edited = () => {
    refresh(r)
    ccPanel.post({ type: 'edit', comment: r.comment.value, transitionId: r.move.value })
  }
  r.comment.addEventListener('input', edited)
  r.move.addEventListener('change', edited)
  r.send.addEventListener('click', () => {
    if (!r.busy) ccPanel.post({ type: 'post', comment: r.comment.value, transitionId: r.move.value })
  })
  r.openJira.addEventListener('click', () => ccPanel.post({ type: 'browser' }))
  r.retry.addEventListener('click', () => {
    r.loading.hidden = false
    r.failed.hidden = true
    r.retry.hidden = true
    ccPanel.post({ type: 'reload' })
  })
  return r
}

function drawTransitions(r, list, keep, status) {
  r.transitions = Array.isArray(list) ? list : []
  // The first choice is the status the issue has (kept); the others are where a transition goes.
  const keepOpt = el('option', { value: '' }, status || 'Keep status')
  r.move.replaceChildren(keepOpt)
  for (const t of r.transitions) {
    const o = moveOption(t)
    const n = el('option', { value: o.value }, o.text)
    n.disabled = o.disabled
    r.move.append(n)
  }
  r.move.value = keepChoice(r.transitions, keep)
  r.needsFields.hidden = !r.transitions.some((t) => !t.enabled)
  r.statusRow.hidden = !r.transitions.length
}

function drawSteps(r, steps) {
  r.steps.replaceChildren()
  for (const s of Array.isArray(steps) ? steps : []) {
    const mark = el('span', { class: 'mark' }, s.ok ? '✓' : '✗')
    const what = s.step === 'comment' ? (s.ok ? 'Comment posted' : `Comment not posted: ${s.message || ''}`) : s.ok ? `Moved to ${s.to}` : `Not moved${s.to ? ` to ${s.to}` : ''}: ${s.message || ''}`
    r.steps.append(el('li', {}, mark, what))
  }
  r.steps.hidden = !r.steps.children.length
}

function refresh(r) {
  const n = commentLength(r.comment.value)
  r.count.textContent = `${n.toLocaleString('en-US')} / ${r.max.toLocaleString('en-US')}`
  r.count.classList.toggle('over', n > r.max)
  r.count.hidden = n < r.max * 0.9
  const a = replyAction(r.comment.value, r.move.value)
  r.send.textContent = a.label
  r.send.disabled = a.disabled || r.busy
}

function drawReply(m) {
  const r = reply
  if (Number.isInteger(m.max) && m.max > 0) r.max = Math.min(m.max, REPLY_MAX_COMMENT)
  if (m.loadError && !m.loaded) {
    r.loading.hidden = true
    line(r.failed, `Could not read the issue from Jira: ${m.loadError}`, 'error')
    r.retry.hidden = false
    r.form.hidden = true
    return
  }
  if (!m.loaded) return
  r.loading.hidden = true
  r.failed.hidden = true
  r.retry.hidden = true
  r.form.hidden = false
  const f = replyFields(m)
  drawTransitions(r, m.transitions, f ? f.transitionId : r.move.value, typeof m.status === 'string' ? m.status : '')
  if (f && r.comment.value !== f.comment) r.comment.value = f.comment
  // "✎ Draft from Claude": a framed line with a bold word, set as text.
  r.marker.replaceChildren()
  if (m.marker) r.marker.append(el('strong', {}, '✎ '), m.marker)
  r.marker.hidden = !m.marker
  line(r.asked, m.asked || '', 'info')
  const note = m.note && typeof m.note === 'object' ? m.note : null
  line(r.message, note ? note.text : m.loadError ? `Could not read the issue from Jira: ${m.loadError}` : '', note && note.kind === 'info' ? 'info' : 'error')
  drawSteps(r, note && note.steps)
  r.busy = m.busy === true
  r.comment.readOnly = r.busy
  r.move.disabled = r.busy
  refresh(r)
}
