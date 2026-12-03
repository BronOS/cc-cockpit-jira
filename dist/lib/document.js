'use strict'
// The opened issue as one HTML document (the issue window, 0.9.0, drawn by the overlay kit's renderer, and
// the `jira` service's document()): a header card (key and summary, then type, status, priority, people and dates), the
// description, the comments oldest first as cards (the ones after the person's seen mark get
// `.new`), and the attachments. Everything goes through adfhtml's escaping; this file writes only
// fixed markup around it, with the classes the reviewer's allow-list keeps (card, card-header,
// meta, new, lozenge and lozenge-<tone>, facts, person, attachment-list).
//
// Size: the reviewer takes at most 2 MiB of html. A description over 1 MB of markup becomes its
// plain text (cut), and when the comments do not fit the oldest ones give way first, with a line
// that says how many are left out (the newest are what the discussion is about).

const { adfToHtml, textToHtml, esc } = require('./adfhtml')
const { attachmentsOf } = require('./model')
const { newEvents } = require('./seen')
const { adfToText } = require('./adf')
const { stamp, cut, parseTime } = require('./util')

const HTML_MAX_BYTES = 2000000 // below the reviewer's 2 MiB (2,097,152), counted in UTF-8 bytes
const DESCRIPTION_MAX_BYTES = 1000000

/** The attachment's address in Jira (the person's browser session opens it; no token here). */
function attachmentUrl(site, id) {
  return `${site}/rest/api/3/attachment/content/${encodeURIComponent(id)}`
}

/** `412 KB`, `3.1 MB`: an attachment's size for a person. */
function fmtSize(bytes) {
  if (!Number.isFinite(bytes)) return ''
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
}

const bytes = (s) => Buffer.byteLength(s, 'utf8')

/**
 * @param {object} o
 * @param {object} o.issue the kept issue (model.compact, `full`): header fields, events, attachments
 * @param {object|null} [o.raw] the issue as Jira sent it (ADF bodies); null for the cached copy,
 *   whose description and comments are plain text
 * @param {string} o.site
 * @param {number} [o.mark] the person's seen mark before this open
 * @param {string} [o.lane]
 * @param {Map<string, string>} [o.assets] attachment id -> asset id of the images downloaded
 * @param {string} [o.note] a line shown above the header (the cached copy's reason)
 * @param {boolean} [o.window] the issue window's look: the head (key, title, one meta line with More details at its
 *   end) comes back apart as `head`, the body has small section labels and comments as flat rows with an initials
 *   avatar; ignored with `aside`
 * @param {string} [o.me] the person's accountId (the window: their comments and fields read "You")
 * @param {number} [o.now] the time the window's relative dates count from ("2h ago"; the window look only)
 * @param {number} [o.maxBytes] the html budget in UTF-8 bytes (default and maximum HTML_MAX_BYTES; the
 *   `jira` service passes a smaller one when another plugin embeds the issue in its own document)
 * @returns {{ html: string, head?: string, inlined: Set<string>, omittedComments: number, commentParts: string[] }}
 */
function issueDocument(o) {
  const { issue, raw, site } = o
  const maxBytes = Math.min(HTML_MAX_BYTES, Number.isFinite(o.maxBytes) && o.maxBytes > 0 ? o.maxBytes : HTML_MAX_BYTES)
  // The description may take at most half of a smaller budget (the comments need room too).
  const descMax = Math.min(DESCRIPTION_MAX_BYTES, Math.floor(maxBytes / 2))
  const assets = o.assets || new Map()
  const attachments = raw ? attachmentsOf(raw) : issue.attachments || []
  const inlined = new Set()
  // ADF names an attachment by its file name (attrs.alt); with two of the same name the newest
  // wins (attachments are newest first).
  const byName = new Map()
  for (const a of attachments) if (!byName.has(a.name)) byName.set(a.name, a)
  const media = (attrs) => {
    const name = typeof attrs.alt === 'string' ? attrs.alt.trim() : ''
    const a = name ? byName.get(name) : null
    if (!a) return null
    const asset = assets.get(a.id)
    if (asset) {
      inlined.add(a.id)
      return { kind: 'image', assetId: asset, name: a.name }
    }
    return { kind: 'link', href: attachmentUrl(site, a.id), name: a.name }
  }
  const render = (body) => adfToHtml(body, { media, base: site })

  const parts = []
  if (o.note) parts.push(`<p><em>${esc(o.note)}</em></p>`)
  // With a details column (o.aside) the facts live there and the body starts with the title alone.
  const win = Boolean(o.window) && !o.aside
  // The window draws its head apart (the mail banner goes between it and the body): see windowHead.
  const me = typeof o.me === 'string' && o.me ? o.me : ''
  const now = Number.isFinite(o.now) ? o.now : Date.now()
  const head = win ? windowHead(issue, o.lane, issueDetails(issue, raw, o.lane, site), me) : ''
  if (!win) parts.push(o.aside ? `<div class="card"><h1>${esc(issue.key)}: ${esc(issue.summary || '')}</h1></div>` : headerCard(issue, o.lane))

  // Description.
  parts.push('<h2>Description</h2>')
  const descBody = raw && raw.fields ? raw.fields.description : issue.description
  let desc = render(descBody)
  if (bytes(desc) > descMax) {
    const text = typeof descBody === 'string' ? descBody : adfToText(descBody)
    desc = `<p><em>The description is too long to show formatted; its text follows.</em></p>\n${textToHtml(cut(text, Math.min(300000, Math.floor(descMax / 3))))}`
    // Escaping can still grow a text past a small budget: then only the note, the issue in Jira has it.
    if (bytes(desc) > descMax) desc = '<p><em>The description is too long to show here; the issue in Jira has it.</em></p>'
  }
  parts.push(desc || '<p><em>No description.</em></p>')

  // Comments, oldest first; the new ones (others' since the mark) as the text marks them.
  const fresh = new Set(newEvents(issue, o.mark, o.lane === 'mentioned' ? 'any' : o.lane || 'any').map((e) => e.id))
  const commentParts = []
  const comments = commentsOf(issue, raw, me).map((c) => {
    commentParts.push(commentPart(c.id))
    const isNew = fresh.has(`c${c.id}`)
    if (win) return commentRow(c, isNew, render(c.body), now)
    const head = `<div class="card-header"><strong>${esc(c.by)}</strong> · ${esc(stamp(c.at))}${isNew ? ' · <span class="lozenge">new</span>' : ''}</div>`
    return `<div class="card${isNew ? ' new' : ''}"${partAttr(commentPart(c.id))}>${head}\n${render(c.body) || '<p><em>(empty comment)</em></p>'}</div>`
  })

  // Attachments: rendered after the comments have marked what they inline, but measured first.
  const tail = () => attachmentsHtml(attachments, assets, inlined, site)
  const fixed = bytes(parts.join('\n')) + bytes(head) + bytes(tail()) + 2000
  let room = maxBytes - fixed
  const kept = []
  const keptParts = [] // the part names of the comment cards kept (the banner's See … can only point at those)
  for (let i = comments.length - 1; i >= 0; i--) {
    const b = bytes(comments[i]) + 1
    if (b > room) break
    room -= b
    kept.unshift(comments[i])
    if (commentParts[i]) keptParts.unshift(commentParts[i])
  }
  const omitted = comments.length - kept.length
  if (comments.length) {
    parts.push(win ? '<h2>Activity</h2>' : `<h2>Comments (${comments.length})</h2>`)
    if (omitted) parts.push(`<p><em>${omitted} earlier comment${omitted === 1 ? ' is' : 's are'} not shown here (too long together); the issue in Jira has ${omitted === 1 ? 'it' : 'them'}.</em></p>`)
    parts.push(...kept)
  }
  // An image only an omitted comment showed is listed with the attachments again.
  if (omitted) {
    inlined.clear()
    const again = parts.join('\n')
    for (const [id, asset] of assets) if (again.includes(`data-asset="${asset}"`)) inlined.add(id)
  }
  const att = tail()
  if (att) parts.push(att)
  return { html: parts.join('\n'), ...(win ? { head } : {}), inlined, omittedComments: omitted, commentParts: keptParts, ...(o.aside ? { aside: issueDetails(issue, raw, o.lane, site) } : {}) }
}

/**
 * The tone of a status pill: Done green, In progress blue, On hold (the person's onHoldStatuses,
 * which put the issue in that lane) amber, anything else (To Do) neutral.
 */
function statusTone(i, lane) {
  if (lane === 'onHold') return 'warning'
  if (i.category === 'done') return 'success'
  if (i.category === 'indeterminate') return 'info'
  return 'neutral'
}

/**
 * The tone of a priority pill from its name. Jira sites rename priorities freely ("1-Critical",
 * "P2", "Blocker"), so the name is matched loosely: a leading number counts (1 highest), then words.
 */
function priorityTone(name) {
  const p = String(name || '').trim().toLowerCase()
  const n = /^p?([1-5])\b/.exec(p)
  if (n) return ['danger', 'warning', 'info', 'neutral', 'neutral'][Number(n[1]) - 1]
  if (/highest|critical|blocker|urgent/.test(p)) return 'danger'
  if (/high|major/.test(p)) return 'warning'
  if (/medium|normal/.test(p)) return 'info'
  return 'neutral'
}

/**
 * The header card: key and summary as the h1 (the reviewer puts its open-in-browser icon after it),
 * then what matters most as pills in a `dl.facts` grid (status, priority, assignee), then the rest
 * as one muted line. Only classes the reviewer's allow-list keeps (cc-cockpit 0.9.1+: facts,
 * lozenge-<tone>, person); an older reviewer drops the new classes and shows plain text, which reads fine.
 */
/**
 * The details column (reviewer `aside`, cc-cockpit 0.9.1+): every attribute worth a glance, as one
 * `dl.facts` (the reviewer draws it as a vertical list there). Status, priority and assignee first
 * and toned like the header card; then the rest, each only when the issue has it. Read from the raw
 * fields of the fresh read (labels .. parent are fetched for this alone, client.js ISSUE_FIELDS).
 */
function issueDetails(i, raw, lane, site) {
  const f = (raw && raw.fields) || {}
  const names = (list) => (Array.isArray(list) ? list.map((x) => (x && typeof x.name === 'string' ? x.name : '')).filter(Boolean) : [])
  const row = (label, value) => (value ? `<dt>${esc(label)}</dt><dd>${value}</dd>` : '')
  const pills = (list) => list.map((x) => `<span class="lozenge lozenge-neutral">${esc(x)}</span>`).join(' ')
  const labels = Array.isArray(f.labels) ? f.labels.filter((x) => typeof x === 'string' && x) : []
  const parent = f.parent && typeof f.parent.key === 'string' ? f.parent : null
  const parentLink = parent
    ? `<a href="${esc(`${site}/browse/${encodeURIComponent(parent.key)}`)}">${esc(parent.key)}</a>${parent.fields && parent.fields.summary ? ` ${esc(parent.fields.summary)}` : ''}`
    : ''
  const project = f.project && f.project.name ? `${esc(f.project.name)} (${esc(f.project.key || i.project)})` : esc(i.project || '')
  return [
    '<dl class="facts">',
    row('Status', i.status ? `<span class="lozenge lozenge-${statusTone(i, lane)}">${esc(i.status)}</span>` : ''),
    row('Priority', i.priority ? `<span class="lozenge lozenge-${priorityTone(i.priority)}">${esc(i.priority)}</span>` : ''),
    row('Assignee', i.assignee ? `<span class="person">${esc(i.assignee)}</span>` : '<em>Unassigned</em>'),
    row('Reporter', i.reporter ? esc(i.reporter) : ''),
    row('Type', esc(i.type || '')),
    row('Project', project),
    row('Parent', parentLink),
    row('Labels', pills(labels)),
    row('Components', pills(names(f.components))),
    row('Fix versions', pills(names(f.fixVersions))),
    row('Due', typeof f.duedate === 'string' ? esc(f.duedate) : ''),
    row('Resolution', f.resolution && f.resolution.name ? esc(f.resolution.name) : ''),
    row('Created', i.created ? esc(stamp(i.created)) : ''),
    row('Updated', i.updatedAt ? esc(stamp(i.updatedAt)) : ''),
    '</dl>',
  ].join('')
}

/**
 * The issue window's head (drawn as its own document above the mail banner): the key small above the title, then
 * one meta line (status pill, priority, assignee, reporter) with More details folded at its end. No card around it.
 * Only kept markup: the hooks are `data-part` names (the kit keeps them on div, p and span), styled by the page.
 */
function windowHead(i, lane, more, me = '') {
  const you = (id, name) => (me && id === me ? 'You' : name)
  const meta = []
  if (i.status) meta.push(`<span class="status lozenge-${statusTone(i, lane)}">${esc(i.status)}</span>`)
  if (i.priority) meta.push(`<span>Priority <strong>${esc(i.priority)}</strong></span>`)
  meta.push(i.assignee ? `<span>Assignee <strong>${esc(you(i.assigneeId, i.assignee))}</strong></span>` : '<span>Unassigned</span>')
  if (i.reporter) meta.push(`<span>Reporter ${esc(you(i.reporterId, i.reporter))}</span>`)
  // "Sprint 48" whether the site names it "48" or "Sprint 48" (the word once).
  if (i.sprint) meta.push(`<span>${/^sprint\b/i.test(i.sprint) ? '' : 'Sprint '}${esc(i.sprint)}</span>`)
  meta.push(`<details><summary>More details</summary>${more}</details>`)
  return `<div data-part="${HEAD_PART}"><p data-part="issue-key">${esc(i.key)}</p><h1>${esc(i.summary || '')}</h1>\n<div data-part="issue-meta">${meta.join('')}</div></div>`
}

// An initials avatar's colour: one of AVATAR_TONES fixed hues, the same for a name every time.
const AVATAR_TONES = 6

/** "Ann Smith" -> "AS", "dev" -> "D"; letters and digits only (a name is untrusted text). */
function initials(name) {
  const words = String(name || '').split(/\s+/).map((w) => w.replace(/[^\p{L}\p{N}]/gu, '')).filter(Boolean)
  const two = words.length > 1 ? [words[0], words[words.length - 1]] : words
  return two.map((w) => [...w][0].toUpperCase()).join('') || '?'
}

function avatarTone(name) {
  let h = 0
  for (const ch of String(name || '')) h = (h * 31 + ch.codePointAt(0)) >>> 0
  return h % AVATAR_TONES
}

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']

/**
 * When, as the mock-up says it: "just now", "5m ago", "2h ago", "yesterday", "3 days ago", then a date ("Nov 3",
 * with the year when it is not this year's). Local time, as stamp(). The page's banner age (panels/bannerlogic.js
 * ageText) says the same; a test keeps them equal.
 */
function relTime(at, now) {
  if (!Number.isFinite(at) || at <= 0) return ''
  const s = Math.floor((now - at) / 1000)
  if (s < 60) return 'just now'
  const m = Math.floor(s / 60)
  if (m < 60) return `${m}m ago`
  const h = Math.floor(m / 60)
  if (h < 24) return `${h}h ago`
  const d = Math.floor(h / 24)
  if (d === 1) return 'yesterday'
  if (d < 7) return `${d} days ago`
  const t = new Date(at)
  const day = `${MONTHS[t.getMonth()]} ${t.getDate()}`
  return t.getFullYear() === new Date(now).getFullYear() ? day : `${day}, ${t.getFullYear()}`
}

/** A comment as a flat row: initials avatar, who ("You" for the person's own) and when (and the NEW tag), the body. */
function commentRow(c, isNew, body, now) {
  const name = c.mine ? 'You' : c.by
  const when = relTime(c.at, now)
  const who = `<p class="meta"><strong>${esc(name)}</strong>${when ? ` · ${esc(when)}` : ''}${isNew ? ' <span data-part="new-tag">new</span>' : ''}</p>`
  const av = `<span data-part="avatar-${avatarTone(c.by)}">${esc(initials(name))}</span>`
  return `<div${isNew ? ' class="new"' : ''}${partAttr(commentPart(c.id))}>${av}<div>${who}\n${body || '<p><em>(empty comment)</em></p>'}</div></div>`
}

function headerCard(i, lane) {
  const facts = []
  if (i.status) facts.push(`<dt>Status</dt><dd><span class="lozenge lozenge-${statusTone(i, lane)}">${esc(i.status)}</span></dd>`)
  if (i.priority) facts.push(`<dt>Priority</dt><dd><span class="lozenge lozenge-${priorityTone(i.priority)}">${esc(i.priority)}</span></dd>`)
  facts.push(`<dt>Assignee</dt><dd>${i.assignee ? `<span class="person">${esc(i.assignee)}</span>` : '<em>Unassigned</em>'}</dd>`)
  const meta = []
  if (i.type) meta.push(esc(i.type))
  if (i.reporter) meta.push(`Reporter: ${esc(i.reporter)}`)
  if (i.created) meta.push(`Created ${esc(stamp(i.created))}`)
  if (i.updatedAt) meta.push(`Updated ${esc(stamp(i.updatedAt))}`)
  return `<div class="card" data-part="${HEAD_PART}"><h1>${esc(i.key)}: ${esc(i.summary || '')}</h1>\n<dl class="facts">${facts.join('')}</dl>\n<div class="meta">${meta.join(' · ')}</div></div>`
}

// Where "See …" in the window's mail banner scrolls: the kit keeps `data-part` names (a lower-case word, at most
// 40 characters) on a block, so a comment card and the header card carry one; nothing else reads them.
const HEAD_PART = 'issue-head'
const PART_NAME = /^[a-z][a-z0-9-]{0,39}$/

/** A comment card's part name, or null when Jira's id would not make a valid one (no target then). */
function commentPart(id) {
  const name = `comment-${String(id).toLowerCase()}`
  return PART_NAME.test(name) ? name : null
}

function partAttr(name) {
  return name ? ` data-part="${name}"` : ''
}

// The mail a window was opened for is often older than the person's look at the issue: a comment from up to this
// long before the mail's time still counts as the one the mail was about (a mail goes out a little after the change).
const MAIL_SLACK_MS = 120000

/**
 * What the banner of a window opened from a mail points at: `{ kind: 'comment' | 'change', part, isNew }`, or
 * null (no link). The first entry that is New (others' activity after the seen mark, as the document marks
 * it); a change or a mention is not drawn as an entry, so it points at the header card with the status and
 * people. When nothing is New (the person saw it already, or the issue has no mark), the first comment at or
 * after the mail's time less MAIL_SLACK_MS, which the page outlines without calling it New.
 * @param {object} issue the kept issue (events)
 * A comment the document left out (the oldest give way past the size budget) is skipped: the first New entry that
 * is in the document wins.
 * @param {{ mark?: number, lane?: string, fromAt: number, shown?: Iterable<string> }} o `mark` as the document was
 *   drawn with; `shown` the comment part names the document kept (issueDocument's `commentParts`; all when absent)
 */
function seeTarget(issue, o) {
  const lane = o.lane === 'mentioned' ? 'any' : o.lane || 'any'
  const shown = o.shown ? new Set(o.shown) : null
  const inDoc = (part) => Boolean(part) && (!shown || shown.has(part))
  const fresh = newEvents(issue, o.mark, lane).slice().sort((a, b) => a.at - b.at)
  for (const e of fresh) {
    // A change or a mention is no card: the header card with the status and people is always there.
    if (e.kind !== 'comment') return { kind: 'change', part: HEAD_PART, isNew: true }
    const part = commentPart(e.id.slice(1))
    if (inDoc(part)) return { kind: 'comment', part, isNew: true }
  }
  if (typeof o.fromAt !== 'number' || !Number.isFinite(o.fromAt)) return null
  const since = o.fromAt - MAIL_SLACK_MS
  const comments = (issue.events || []).filter((e) => e.kind === 'comment' && e.at >= since).sort((a, b) => a.at - b.at)
  for (const c of comments) {
    const part = commentPart(c.id.slice(1))
    if (inDoc(part)) return { kind: 'comment', part, isNew: false }
  }
  return null
}

/** `{ id, by, at, body, mine }` oldest first: ADF bodies from the raw issue, else the kept text. */
function commentsOf(issue, raw, me = '') {
  const list = raw && raw.fields && raw.fields.comment && Array.isArray(raw.fields.comment.comments) ? raw.fields.comment.comments : null
  if (list) {
    return list
      .filter((c) => c && c.id != null)
      .map((c) => ({ id: String(c.id), by: (c.author && c.author.displayName) || 'someone', at: parseTime(c.created), body: c.body, mine: Boolean(me) && Boolean(c.author) && c.author.accountId === me }))
      .sort((x, y) => x.at - y.at)
  }
  return (issue.events || []).filter((e) => e.kind === 'comment').map((e) => ({ id: e.id.slice(1), by: e.by, at: e.at, body: e.text, mine: e.mine === true }))
}

/**
 * The Attachments section, newest first: an image inlined above is its name and size; an image
 * downloaded but not referenced in the text shows here; every other attachment (and an image
 * that is not downloaded: too big, past the count, late) is an https link to it in Jira.
 */
function attachmentsHtml(attachments, assets, inlined, site) {
  if (!attachments.length) return ''
  const items = attachments.map((a) => {
    const size = fmtSize(a.size)
    const meta = [size, a.by].filter(Boolean).map(esc).join(' · ')
    const asset = assets.get(a.id)
    if (asset && inlined.has(a.id)) return `<li>${esc(a.name)}${meta ? ` · ${meta}` : ''} (shown above)</li>`
    if (asset) return `<li><figure><img data-asset="${esc(asset)}" alt="${esc(a.name)}" title="${esc(a.name)}"><figcaption>${esc(a.name)}${meta ? ` · ${meta}` : ''}</figcaption></figure></li>`
    return `<li><a href="${esc(attachmentUrl(site, a.id))}">${esc(a.name)}</a>${meta ? ` · ${meta}` : ''}</li>`
  })
  return `<h2>Attachments (${attachments.length})</h2>\n<ul class="attachment-list">${items.join('')}</ul>`
}

module.exports = { relTime, initials, avatarTone, AVATAR_TONES, seeTarget, commentPart, HEAD_PART, MAIL_SLACK_MS, issueDetails, issueDocument, attachmentUrl, fmtSize, HTML_MAX_BYTES, statusTone, priorityTone }
