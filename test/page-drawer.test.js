'use strict'
// The issue window's drawer across a redraw, as the person sees it: the real page script (panels/issue.js) and the
// real vendored kit's side tabs, in a small fake DOM (node:test has no browser). The rest of the kit is stubbed.
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const vm = require('node:vm')

class Node {
  constructor(doc, type, tag) {
    this.ownerDocument = doc
    this.nodeType = type
    this.tagName = tag
    this.childNodes = []
    this.parentNode = null
    this.attrs = new Map()
    this.listeners = new Map()
    this.text = ''
    this.value = '' // form fields (the Reply's textarea and select)
  }
  get firstChild() { return this.childNodes[0] || null }
  get children() { return this.childNodes.filter((c) => c.nodeType === 1) }
  get id() { return this.attrs.get('id') || '' }
  get hidden() { return this.attrs.has('hidden') }
  set hidden(on) { if (on) this.attrs.set('hidden', ''); else this.attrs.delete('hidden') }
  get className() { return this.attrs.get('class') || '' }
  set className(v) { this.attrs.set('class', String(v)) }
  get textContent() { return this.nodeType === 3 ? this.text : this.childNodes.map((c) => c.textContent).join('') }
  set textContent(v) { this.replaceChildren(this.ownerDocument.createTextNode(String(v))) }
  get classList() {
    const names = () => this.className.split(/\s+/).filter(Boolean)
    return {
      add: (n) => (this.className = [...names().filter((c) => c !== n), n].join(' ')),
      remove: (n) => (this.className = names().filter((c) => c !== n).join(' ')),
      contains: (n) => names().includes(n),
      toggle: (n, on) => ((on === undefined ? !names().includes(n) : on) ? this.classList.add(n) : this.classList.remove(n)),
    }
  }
  setAttribute(k, v) { this.attrs.set(k, String(v)) }
  getAttribute(k) { return this.attrs.has(k) ? this.attrs.get(k) : null }
  removeAttribute(k) { this.attrs.delete(k) }
  appendChild(c) {
    if (c.parentNode) c.parentNode.removeChild(c)
    c.parentNode = this
    this.childNodes.push(c)
    return c
  }
  append(...kids) { for (const k of kids) this.appendChild(typeof k === 'string' ? this.ownerDocument.createTextNode(k) : k) }
  insertBefore(c, ref) {
    if (c.parentNode) c.parentNode.removeChild(c)
    const i = this.childNodes.indexOf(ref)
    c.parentNode = this
    this.childNodes.splice(i < 0 ? this.childNodes.length : i, 0, c)
    return c
  }
  removeChild(c) {
    this.childNodes = this.childNodes.filter((x) => x !== c)
    c.parentNode = null
    return c
  }
  replaceChildren(...kids) {
    for (const c of [...this.childNodes]) this.removeChild(c)
    this.append(...kids)
  }
  addEventListener(type, fn) { (this.listeners.get(type) || this.listeners.set(type, []).get(type)).push(fn) }
  removeEventListener(type, fn) { this.listeners.set(type, (this.listeners.get(type) || []).filter((f) => f !== fn)) }
  click() { for (const fn of [...(this.listeners.get('click') || [])]) fn({ type: 'click', target: this }) }
  *all() { for (const c of this.childNodes) { if (c.nodeType === 1) { yield c; yield* c.all() } } }
  // Only the selector the page uses for See …: [data-part="…"].
  querySelectorAll(sel) {
    const m = /^\[data-part="([^"]+)"\]$/.exec(sel)
    return m ? [...this.all()].filter((n) => n.getAttribute('data-part') === m[1]) : []
  }
  querySelector(sel) { return this.querySelectorAll(sel)[0] || null }
  scrollIntoView(o) { this.scrolled = o }
  animate(keyframes, ms) { (this.animations || (this.animations = [])).push({ keyframes, ms }) }
}

function fakeDocument() {
  const doc = {
    createElement: (tag) => new Node(doc, 1, tag.toUpperCase()),
    createTextNode: (t) => Object.assign(new Node(doc, 3, '#text'), { text: String(t) }),
    getElementById: (id) => [...doc.body.all()].find((n) => n.id === id) || null,
  }
  doc.body = doc.createElement('body')
  const app = doc.createElement('div')
  app.setAttribute('id', 'app')
  for (const id of ['main', 'side']) {
    const n = doc.createElement('div')
    n.setAttribute('id', id)
    app.appendChild(n)
  }
  doc.body.appendChild(app)
  return doc
}

/** The page in a fresh context: the real kit's mountSideTabs, the rest of the kit stubbed; `kit` is what connect got. */
function loadPage() {
  const document = fakeDocument()
  const posts = []
  const ccPanel = { post: (m) => posts.push(m) }
  const timers = []
  const sandbox = { document, ccPanel, console, setTimeout: (fn) => timers.push(fn), clearTimeout: () => {} }
  sandbox.globalThis = sandbox
  vm.createContext(sandbox)
  const vendor = path.join(__dirname, '../vendor/cc-kit/dist/cc-kit.js')
  vm.runInContext(fs.readFileSync(vendor, 'utf8') + '\n;globalThis.__realKit = ccKit', sandbox, { filename: vendor })
  const real = sandbox.__realKit
  const part = () => ({ el: document.createElement('div'), destroy() {} })
  const kit = {}
  const mounted = { notes: [], global: [] }
  sandbox.ccKit = {
    features: () => ({}),
    connect: (handlers) => (kit.handlers = handlers),
    // Each data-part in the html becomes an element in the box (enough for See … to find its entry).
    renderDocument: (box, d) => {
      for (const m of String((d && d.html) || '').matchAll(/data-part="([^"]+)"/g)) {
        const n = document.createElement('div')
        n.setAttribute('data-part', m[1])
        box.appendChild(n)
      }
      return { destroy() {} }
    },
    mountAsk: part,
    mountNotes: (el, o) => (mounted.notes.push(o), part()),
    mountGlobalNote: (el, o) => (mounted.global.push(o), part()),
    mountSelectionMenu: part,
    mountError: part,
    mountSideTabs: (...a) => real.mountSideTabs(...a),
    notesLabel: (n) => real.notesLabel(n),
  }
  for (const f of ['bannerlogic.js', 'replylogic.js', 'issue.js']) {
    const file = path.join(__dirname, '../panels', f)
    vm.runInContext(fs.readFileSync(file, 'utf8'), sandbox, { filename: file })
  }
  const side = document.getElementById('side')
  const q = (pred) => [...side.all()].find(pred) || null
  return {
    document,
    timers,
    mounted,
    realKit: real,
    kit: kit.handlers,
    posts,
    tab: (id) => q((n) => n.getAttribute('data-tab') === id),
    selected: () => { const b = q((n) => n.getAttribute('role') === 'tab' && n.getAttribute('aria-selected') === 'true'); return b && b.getAttribute('data-tab') },
    isOpen: () => { const d = q((n) => n.classList.contains('cc-kit-drawer')); return Boolean(d) && !d.hidden },
  }
}

const STATE = { key: 'ABC-1', html: '<p>x</p>', reply: true }

test('a redraw keeps the drawer tab the person chose: the header Ask reopens on it, not on one code showed', () => {
  const p = loadPage()
  p.kit.init({ access: 'owner', tab: 'ask', features: {} })
  p.kit.state(STATE)
  assert.equal(p.isOpen(), false)
  p.kit.drawer({ toggle: true }) // the header's Ask
  assert.equal(p.isOpen(), true)
  p.tab('notes').click() // the person chooses Notes
  p.kit.message({ type: 'select', tab: 'ask' }) // code shows Ask (as Ask about this does)
  assert.equal(p.selected(), 'ask')
  p.kit.state({ ...STATE, banner: null }) // a newer mail's banner, a Post's re-read: the page draws again
  assert.equal(p.isOpen(), true, 'still open after the redraw')
  assert.equal(p.selected(), 'ask', 'on the tab it showed')
  p.kit.drawer({ toggle: true }) // close
  assert.equal(p.isOpen(), false)
  p.kit.drawer({ toggle: true }) // the header's Ask again: the person's choice
  assert.equal(p.isOpen(), true)
  assert.equal(p.selected(), 'notes')
})

test('a redraw with nothing chosen opens on the owner\'s last used tab, and a drawer closed stays closed', () => {
  const p = loadPage()
  p.kit.init({ access: 'owner', tab: 'reply', features: {} })
  p.kit.state(STATE)
  p.kit.message({ type: 'select', tab: 'ask' }) // code opens it on Ask
  p.kit.drawer({ toggle: true }) // closed
  p.kit.state(STATE)
  assert.equal(p.isOpen(), false)
  p.kit.drawer({ toggle: true })
  assert.equal(p.selected(), 'reply', 'nothing chosen here: the tab the window was opened with')
})


test('the mail banner sits between the issue head and its body', () => {
  const p = loadPage()
  p.kit.init({ access: 'owner', tab: 'ask', features: {} })
  p.kit.state({ ...STATE, head: '<div data-part="issue-head"></div>', banner: { why: 'Ann Smith commented', at: Date.now() - 60000, target: null } })
  const main = p.document.getElementById('main')
  assert.deepEqual(main.childNodes.map((n) => n.className), ['page-tools', 'doc doc-head', 'mail-banner', 'doc'])
  assert.match(main.childNodes[2].textContent, /The mail was about: Ann Smith commented/)
})


test('the page tells the host when its drawer opens and closes (the header\'s Ask is pressed while open)', () => {
  const p = loadPage()
  p.kit.init({ access: 'owner', tab: 'ask', features: {} })
  p.kit.state(STATE)
  const last = () => p.posts.filter((m) => m.type === 'drawerOpen').at(-1)
  p.kit.drawer({ toggle: true })
  assert.equal(last().open, true, 'the host presses Ask')
  p.kit.drawer({ toggle: true })
  assert.equal(last().open, false)
})

test('Notes name the issue, and say "You" for the viewer\'s own (the kit\'s word and access)', () => {
  const p = loadPage()
  p.kit.init({ access: 'write', person: 'Ann', tab: 'notes', features: {} })
  p.kit.state(STATE)
  const o = p.mounted.notes.at(-1)
  assert.equal(o.word, 'issue')
  assert.equal(o.access, 'write')
  assert.equal(o.person, 'Ann')
  assert.equal(p.mounted.global.length, 0, 'no separate note for Claude: Notes\' own field')
})

test('Reply: "Comment on KEY" then the field ends the body; Status (the issue\'s own first) left of the button in the foot', () => {
  const p = loadPage()
  p.kit.init({ access: 'owner', tab: 'reply', features: {} })
  p.kit.state(STATE)
  p.kit.message({ type: 'reply', v: 1, loaded: true, status: 'In Progress', transitions: [{ id: '31', name: 'Done', to: 'Done', enabled: true }, { id: '41', name: 'Resolve', to: 'Resolved', enabled: false, why: 'needs fields' }], comment: '', transitionId: '', marker: '', asked: '', edited: false, busy: false, max: 32000 })
  const pane = [...p.document.getElementById('side').all()].find((n) => n.classList.contains('reply-pane'))
  const form = [...pane.all()].find((n) => n.classList.contains('reply-form'))
  assert.equal(form.hidden, false)
  const [body, foot] = form.childNodes
  assert.equal(body.className, 'reply-body')
  assert.equal(foot.className, 'reply-foot')
  const kids = body.childNodes.filter((n) => !n.hidden)
  assert.deepEqual(kids.map((n) => n.tagName + (n.className ? '.' + n.className : '')), ['P.reply-label', 'P.help', 'TEXTAREA.reply'])
  assert.equal(kids[0].textContent, 'Comment on ABC-1')
  assert.deepEqual(foot.childNodes.map((n) => n.tagName + (n.className ? '.' + n.className : '')), ['DIV.reply-row', 'BUTTON.primary'])
  const select = [...foot.childNodes[0].all()].find((n) => n.tagName === 'SELECT')
  assert.deepEqual(select.childNodes.map((o) => o.textContent), ['In Progress', 'Done', 'Resolved (Resolve) — needs fields'])
  assert.equal(foot.childNodes[1].textContent, 'Comment')
})


test('a toast from the host shows at the foot as text, then hides', async () => {
  const p = loadPage()
  p.kit.init({ access: 'owner', tab: 'ask', features: {} })
  p.kit.state(STATE)
  p.kit.message({ type: 'toast', text: '<b>Marked unread</b>' })
  const t = p.document.getElementById('toast')
  assert.equal(t.hidden, false)
  assert.equal(t.textContent, '<b>Marked unread</b>', 'text, never markup')
  p.timers.at(-1)()
  assert.equal(t.hidden, true)
})


test('a header Ask during a Post\'s re-read toggles the drawer the person will see: an open one closes', () => {
  const p = loadPage()
  p.kit.init({ access: 'owner', tab: 'ask', features: {} })
  p.kit.state(STATE)
  p.kit.drawer({ toggle: true })
  p.tab('reply').click()
  p.kit.loading() // the Post's re-read
  p.kit.drawer({ toggle: true }) // the person closes it meanwhile
  assert.equal(p.posts.filter((m) => m.type === 'drawerOpen').at(-1).open, false, 'Ask no longer pressed')
  p.kit.state(STATE)
  assert.equal(p.isOpen(), false, 'the close is kept')
  p.kit.loading()
  p.kit.drawer({ toggle: true }) // and a closed one opens, on the last tab
  p.kit.state(STATE)
  assert.equal(p.isOpen(), true)
  assert.equal(p.selected(), 'reply')
})

test('See the comment ↓ centres the entry and flashes an amber outline that fades in 1.4 s', () => {
  const p = loadPage()
  p.kit.init({ access: 'owner', tab: 'ask', features: {} })
  p.kit.state({ ...STATE, html: '<div data-part="comment-10001"><p>x</p></div>', banner: { why: 'Ann Smith commented', at: Date.now() - 60000, target: { kind: 'comment', part: 'comment-10001' } } })
  const main = p.document.getElementById('main')
  const banner = main.childNodes.find((n) => n.className === 'mail-banner')
  const link = [...banner.all()].find((n) => n.tagName === 'BUTTON')
  assert.equal(link.textContent, 'See the comment ↓')
  const target = [...main.all()].find((n) => n.getAttribute('data-part') === 'comment-10001')
  link.click()
  assert.equal(target.scrolled.block, 'center')
  assert.equal(target.animations.length, 1)
  const { keyframes, ms } = target.animations[0]
  assert.equal(ms, 1400)
  assert.match(keyframes[0].outline, /#e0af68/)
  assert.match(keyframes.at(-1).outline, /transparent/)
})


test('the Notes tab is labelled by the kit (notesLabel) and follows the count', () => {
  const p = loadPage()
  p.kit.init({ access: 'owner', tab: 'notes', features: {} })
  p.kit.state(STATE)
  assert.equal(p.tab('notes').textContent, 'Notes')
  p.mounted.notes.at(-1).onCount(2)
  assert.equal(p.tab('notes').textContent, p.realKit.notesLabel(2))
  assert.notEqual(p.realKit.notesLabel(2), 'Notes')
})
