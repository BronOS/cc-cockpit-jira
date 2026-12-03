'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const { relTime, initials, avatarTone, AVATAR_TONES, seeTarget, commentPart, HEAD_PART, MAIL_SLACK_MS, issueDetails, issueDocument, attachmentUrl, fmtSize, HTML_MAX_BYTES, statusTone, priorityTone } = require('../dist/lib/document')
const { compact } = require('../dist/lib/model')
const { fixture, ME, SITE } = require('./fakes')

/** ABC-1 with attachments, and an image referenced in the newest comment by its file name. */
function withAttachments() {
  const raw = fixture('issue-ABC-1.json')
  raw.fields.attachment = [
    { id: '10001', filename: 'shot.png', mimeType: 'image/png', size: 2048, created: '2026-11-01T10:14:00.000+0100', author: { displayName: 'Ann Smith' } },
    { id: '10002', filename: 'trace.log', mimeType: 'text/plain', size: 5 * 1024 * 1024, created: '2026-10-30T09:00:00.000+0100', author: { displayName: 'Ann Smith' } },
    { id: '10003', filename: 'old.jpg', mimeType: 'image/jpeg', size: 4096, created: '2026-10-29T09:00:00.000+0100', author: { displayName: 'Oleg Example' } },
    { id: 'x/../1', filename: 'bad id.png', mimeType: 'image/png', size: 1 },
  ]
  raw.fields.comment.comments[1].body.content.push({ type: 'mediaSingle', content: [{ type: 'media', attrs: { id: 'uuid', type: 'file', alt: 'shot.png' } }] })
  return raw
}

test('the header card: key and summary as h1, then status, priority and assignee as facts, then the rest', () => {
  const raw = fixture('issue-ABC-1.json')
  const { html } = issueDocument({ issue: compact(raw, ME, 'full'), raw, site: SITE })
  assert.match(html, /^<div class="card" data-part="issue-head"><h1>ABC-1: Checkout fails for EU cards<\/h1>\n<dl class="facts"><dt>Status<\/dt><dd><span class="lozenge lozenge-info">In Progress<\/span><\/dd><dt>Priority<\/dt><dd><span class="lozenge lozenge-warning">High<\/span><\/dd><dt>Assignee<\/dt><dd><span class="person">Oleg Example<\/span><\/dd><\/dl>\n<div class="meta">Bug · Reporter: Ann Smith · Created \d{4}-\d\d-\d\d \d\d:\d\d · Updated /)
  assert.match(html, /<h2>Description<\/h2>\n<p>Customers with EU cards get <code>PAYMENT_DECLINED<\/code> at checkout.<\/p>/)
  assert.match(html, /<pre><code>\{&quot;code&quot;: 402\}<\/code><\/pre>/)
})

test('comments oldest first as cards; the ones after the seen mark by others are .new', () => {
  const raw = fixture('issue-ABC-1.json')
  const issue = compact(raw, ME, 'full')
  const { html } = issueDocument({ issue, raw, site: SITE, mark: Date.parse('2026-10-31T12:00:00Z'), lane: 'inProgress' })
  assert.match(html, /<h2>Comments \(2\)<\/h2>/)
  const cards = [...html.matchAll(/<div class="card( new)?" data-part="comment-\d+"><div class="card-header"><strong>([^<]+)<\/strong>/g)].map((m) => [m[2], Boolean(m[1])])
  assert.deepEqual(cards, [['Oleg Example', false], ['Ann Smith', true]])
  assert.match(html, /<span class="lozenge">new<\/span>/)
  // Without a mark everything of others is new; with a mark after it nothing is.
  const later = issueDocument({ issue, raw, site: SITE, mark: Date.parse('2026-11-02T00:00:00Z'), lane: 'inProgress' }).html
  assert.ok(!later.includes('card new'))
})

test('attachments: an inlined image is "shown above", a downloaded unreferenced one shows in the list, the rest are https links', () => {
  const raw = withAttachments()
  const issue = compact(raw, ME, 'full')
  const assets = new Map([['10001', 'att10001'], ['10003', 'att10003']])
  const { html, inlined } = issueDocument({ issue, raw, site: SITE, assets })
  assert.deepEqual([...inlined], ['10001'])
  assert.match(html, /<figure><img data-asset="att10001" alt="shot.png" title="shot.png"><\/figure>/)
  const list = html.slice(html.indexOf('<h2>Attachments (3)</h2>'))
  assert.match(list, /^<h2>Attachments \(3\)<\/h2>\n<ul class="attachment-list">/)
  assert.match(list, /<li>shot\.png · 2 KB · Ann Smith \(shown above\)<\/li>/)
  assert.match(list, new RegExp(`<li><a href="${SITE}/rest/api/3/attachment/content/10002">trace\\.log</a> · 5\\.0 MB · Ann Smith</li>`))
  assert.match(list, /<li><figure><img data-asset="att10003" alt="old.jpg" title="old.jpg"><figcaption>old\.jpg · 4 KB · Oleg Example<\/figcaption><\/figure><\/li>/)
  assert.ok(!html.includes('bad id'), 'an attachment whose id is not digits is dropped')
})

test('an image that was not downloaded is a link where the text shows it and in the list', () => {
  const raw = withAttachments()
  const { html, inlined } = issueDocument({ issue: compact(raw, ME, 'full'), raw, site: SITE, assets: new Map() })
  assert.equal(inlined.size, 0)
  assert.ok(!html.includes('<img'))
  assert.match(html, new RegExp(`<p><a href="${SITE}/rest/api/3/attachment/content/10001">shot\\.png</a></p>`))
  assert.match(html, new RegExp(`<li><a href="${SITE}/rest/api/3/attachment/content/10001">shot\\.png</a>`))
})

test('the cached copy (no raw ADF): plain-text bodies, escaped, with the note on top', () => {
  const issue = compact(fixture('issue-ABC-1.json'), ME, 'full')
  issue.description = 'Text <script>x</script>'
  const { html } = issueDocument({ issue, raw: null, site: SITE, note: 'Jira could not be reached' })
  assert.match(html, /^<p><em>Jira could not be reached<\/em><\/p>/)
  assert.match(html, /<p>Text &lt;script&gt;x&lt;\/script&gt;<\/p>/)
  assert.match(html, /<h2>Comments \(2\)<\/h2>/)
})

test('text from Jira never becomes markup: a hostile summary, author and file name', () => {
  const raw = withAttachments()
  raw.fields.summary = '<img src=x onerror=alert(1)>'
  raw.fields.comment.comments[0].author.displayName = '<b>Mallory</b>'
  raw.fields.attachment[1].filename = '"><script>alert(1)</script>.txt'
  const { html } = issueDocument({ issue: compact(raw, ME, 'full'), raw, site: SITE })
  assert.ok(!html.includes('<script'))
  assert.ok(!html.includes('<img src'))
  assert.match(html, /<h1>ABC-1: &lt;img src=x onerror=alert\(1\)&gt;<\/h1>/)
  assert.match(html, /<strong>&lt;b&gt;Mallory&lt;\/b&gt;<\/strong>/)
})

test('under the 2 MiB cap: the oldest comments give way, with a line saying how many', () => {
  const raw = fixture('issue-ABC-1.json')
  const big = (n) => ({ type: 'doc', version: 1, content: [{ type: 'paragraph', content: [{ type: 'text', text: `comment ${n} ` + 'x'.repeat(300000) }] }] })
  raw.fields.comment.comments = Array.from({ length: 10 }, (_, i) => ({ id: String(200 + i), author: { displayName: 'Ann Smith', accountId: 'a' }, created: `2026-10-2${i}T10:00:00.000+0100`, body: big(i) }))
  const { html, omittedComments } = issueDocument({ issue: compact(raw, ME, 'full'), raw, site: SITE })
  assert.ok(Buffer.byteLength(html) <= HTML_MAX_BYTES)
  assert.equal(omittedComments, 4)
  assert.match(html, /<h2>Comments \(10\)<\/h2>\n<p><em>4 earlier comments are not shown here/)
  assert.ok(!html.includes('comment 3 ') && html.includes('comment 4 ') && html.includes('comment 9 '))
})

test('a huge description falls back to its plain text', () => {
  const raw = fixture('issue-ABC-1.json')
  raw.fields.description = { type: 'doc', version: 1, content: Array.from({ length: 2000 }, () => ({ type: 'paragraph', content: [{ type: 'text', text: 'y'.repeat(600), marks: [{ type: 'strong' }] }] })) }
  const { html } = issueDocument({ issue: compact(raw, ME, 'full'), raw, site: SITE })
  assert.match(html, /too long to show formatted/)
  assert.ok(Buffer.byteLength(html) <= HTML_MAX_BYTES)
})

test('attachmentUrl and fmtSize', () => {
  assert.equal(attachmentUrl(SITE, '10001'), `${SITE}/rest/api/3/attachment/content/10001`)
  assert.equal(fmtSize(512), '512 B')
  assert.equal(fmtSize(716800), '700 KB')
  assert.equal(fmtSize(3.1 * 1024 * 1024), '3.1 MB')
  assert.equal(fmtSize(null), '')
})

test('status and priority tones: On hold lane amber, Done green; priority names matched loosely', () => {
  assert.equal(statusTone({ category: 'indeterminate' }, 'onHold'), 'warning')
  assert.equal(statusTone({ category: 'done' }, 'done'), 'success')
  assert.equal(statusTone({ category: 'new' }, 'backlog'), 'neutral')
  for (const [name, tone] of [['1-Critical', 'danger'], ['Highest', 'danger'], ['Blocker', 'danger'], ['P2', 'warning'], ['High', 'warning'], ['3-Medium', 'info'], ['Medium', 'info'], ['Low', 'neutral'], ['5-Trivial', 'neutral'], ['', 'neutral']]) {
    assert.equal(priorityTone(name), tone, name)
  }
})

test('an unassigned issue says so in the facts', () => {
  const raw = fixture('issue-ABC-1.json')
  const issue = { ...compact(raw, ME, 'full'), assignee: '' }
  assert.match(issueDocument({ issue, raw, site: SITE }).html, /<dt>Assignee<\/dt><dd><em>Unassigned<\/em><\/dd>/)
})

test('the details column: toned facts first, then each attribute the issue has, escaped; parent as a link', () => {
  const raw = fixture('issue-ABC-1.json')
  const issue = compact(raw, ME, 'full')
  const extra = {
    ...raw,
    fields: {
      ...raw.fields,
      labels: ['payments', '<b>x</b>'],
      components: [{ name: 'Checkout' }],
      fixVersions: [{ name: '1.7.10' }],
      duedate: '2026-11-20',
      parent: { key: 'ABC-0', fields: { summary: 'EU launch' } },
      resolution: null,
    },
  }
  const html = issueDetails(issue, extra, 'inProgress', SITE)
  assert.match(html, /^<dl class="facts"><dt>Status<\/dt><dd><span class="lozenge lozenge-info">In Progress<\/span><\/dd><dt>Priority<\/dt>/)
  assert.match(html, /<dt>Labels<\/dt><dd><span class="lozenge lozenge-neutral">payments<\/span> <span class="lozenge lozenge-neutral">&lt;b&gt;x&lt;\/b&gt;<\/span><\/dd>/)
  assert.match(html, /<dt>Components<\/dt><dd><span class="lozenge lozenge-neutral">Checkout<\/span><\/dd>/)
  assert.match(html, /<dt>Due<\/dt><dd>2026-11-20<\/dd>/)
  assert.ok(html.includes(`<dt>Parent</dt><dd><a href="${SITE}/browse/ABC-0">ABC-0</a> EU launch</dd>`))
  assert.doesNotMatch(html, /Resolution/)
  const { aside, html: body } = issueDocument({ issue, raw: extra, site: SITE, aside: true })
  assert.equal(aside, issueDetails(issue, extra, undefined, SITE))
  assert.doesNotMatch(body, /class="facts"/)
})


test('seeTarget: the first New entry (a change points at the header card, a comment at its card); else the mail\'s comment', () => {
  const raw = fixture('issue-ABC-1.json')
  const issue = compact(raw, ME, 'full')
  const H501 = 1793430000000 // Ann's status change
  const C101 = 1793524500000 // Ann's comment
  // A mark before Ann's change: the change is the first New entry (changes are not cards: the header card).
  assert.deepEqual(seeTarget(issue, { mark: H501 - 1, lane: 'inProgress', fromAt: C101 }), { kind: 'change', part: HEAD_PART, isNew: true })
  // Between the change and the comment: the comment, New.
  assert.deepEqual(seeTarget(issue, { mark: H501, lane: 'inProgress', fromAt: C101 }), { kind: 'comment', part: 'comment-101', isNew: true })
  // Seen it all: the first comment from two minutes before the mail on, not New.
  assert.deepEqual(seeTarget(issue, { mark: C101, lane: 'inProgress', fromAt: C101 + MAIL_SLACK_MS }), { kind: 'comment', part: 'comment-101', isNew: false })
  assert.equal(seeTarget(issue, { mark: C101, lane: 'inProgress', fromAt: C101 + MAIL_SLACK_MS + 1 }), null)
  // No mark in a mail's window (Infinity: nothing New) behaves the same; the document marks nothing New either.
  assert.deepEqual(seeTarget(issue, { mark: Infinity, fromAt: C101 - 5000 }), { kind: 'comment', part: 'comment-101', isNew: false })
  assert.ok(!issueDocument({ issue, raw, site: SITE, mark: Infinity }).html.includes('card new'))
  // Both targets exist in the document the page scrolls.
  const { html } = issueDocument({ issue, raw, site: SITE, mark: H501, fold: true })
  assert.match(html, /<div class="card new" data-part="comment-101">/)
  assert.match(html, /^<div class="card" data-part="issue-head">/)
  // A comment id that would not make a valid part name gets none (no target, no attribute).
  assert.equal(commentPart('12/x'), null)
  assert.equal(commentPart('1'.repeat(40)), null)
  assert.equal(commentPart('100'), 'comment-100')
})


// ---- the mail banner in the page (panels/bannerlogic.js) ----
const { ageText, bannerView, drawerAction } = require('../panels/bannerlogic')

test('banner: what the page draws from state.banner; a bad target has no link, a missing banner draws nothing', () => {
  const now = Date.parse('2026-12-02T12:00:00Z')
  assert.deepEqual(bannerView({ why: 'Ann Smith commented', at: now - 2 * 3600000, target: { kind: 'comment', part: 'comment-101', isNew: true } }, now), {
    why: 'Ann Smith commented',
    age: '2h ago',
    link: { label: 'See the comment ↓', part: 'comment-101' },
  })
  assert.deepEqual(bannerView({ why: 'Ann moved it', at: now, target: { kind: 'change', part: 'issue-head', isNew: true } }, now).link, { label: 'See the change ↓', part: 'issue-head' })
  assert.equal(bannerView({ why: 'x', at: now, target: null }, now).link, null)
  // A part name that is not one never reaches a selector.
  for (const part of ['"]', 'Comment-1', 'a b', '', 'x'.repeat(41)]) assert.equal(bannerView({ why: 'x', at: now, target: { kind: 'comment', part } }, now).link, null, part)
  for (const b of [null, undefined, {}, { why: '' }, { why: 3 }, 'x']) assert.equal(bannerView(b, now), null)
  assert.deepEqual([0, 59, 60, 3599, 3600, 86399, 86400, 172800, 7 * 86400].map((s) => ageText(now - s * 1000, now)), ['just now', 'just now', '1m ago', '59m ago', '1h ago', '23h ago', 'yesterday', '2 days ago', 'Nov 25'])
  assert.equal(ageText(now + 5000, now), 'just now', 'a mail time a little ahead of this clock')
  assert.equal(ageText(undefined, now), '')
})


test('seeTarget: a New comment the document left out (past the size budget) is skipped for the next one shown', () => {
  const raw = fixture('issue-ABC-1.json')
  const issue = compact(raw, ME, 'full')
  const H501 = 1793430000000
  const mark = H501 + 1 // after Ann's change: only her comment c101 is New
  // Both comments kept: the target is c101.
  const full = issueDocument({ issue, raw, site: SITE, mark })
  assert.deepEqual(full.commentParts, ['comment-100', 'comment-101'])
  assert.equal(seeTarget(issue, { mark, fromAt: 0, shown: full.commentParts }).part, 'comment-101')
  // c101 left out: no New entry is in the document, and the mail's-time fallback skips it too.
  assert.equal(seeTarget(issue, { mark, fromAt: 1793524500000, shown: ['comment-100'] }), null)
  // Two New comments, the first left out: the second one is the target.
  const two = structuredClone(issue)
  two.events.push({ id: 'c102', kind: 'comment', at: 1793524600000, by: 'Bob', byId: 'bob', mine: false, text: 'me too' })
  assert.deepEqual(seeTarget(two, { mark, fromAt: 0, shown: ['comment-102'] }), { kind: 'comment', part: 'comment-102', isNew: true })
  // A trimmed document reports only what it kept.
  const small = issueDocument({ issue, raw, site: SITE, mark, maxBytes: Buffer.byteLength(full.html) - 20 })
  assert.ok(small.omittedComments >= 1)
  assert.deepEqual(small.commentParts, ['comment-100', 'comment-101'].slice(small.omittedComments))
})


test('the window look: the head apart, comments as flat rows with an initials avatar, New with its tag', () => {
  const raw = fixture('issue-ABC-1.json')
  const issue = compact(raw, ME, 'full')
  const d = issueDocument({ issue, raw, site: SITE, mark: 1793430000001, window: true })
  assert.match(d.head, /^<div data-part="issue-head"><p data-part="issue-key">ABC-1<\/p><h1>Checkout fails for EU cards<\/h1>/)
  assert.match(d.head, /<div data-part="issue-meta"><span class="status lozenge-info">In Progress<\/span><span>Priority <strong>High<\/strong><\/span><span>Assignee <strong>Oleg Example<\/strong><\/span><span>Reporter Ann Smith<\/span><details><summary>More details<\/summary><dl class="facts">/)
  assert.ok(!d.html.includes('issue-head') && !d.html.includes('class="card'), 'the body has no head and no cards')
  assert.match(d.html, /^<h2>Description<\/h2>/)
  assert.match(d.html, /<h2>Activity<\/h2>\n<div data-part="comment-100"><span data-part="avatar-\d">OE<\/span><div><p class="meta"><strong>Oleg Example<\/strong> · /)
  assert.match(d.html, /<div class="new" data-part="comment-101"><span data-part="avatar-\d">AS<\/span><div><p class="meta"><strong>Ann Smith<\/strong> · [^<]+ <span data-part="new-tag">new<\/span><\/p>/)
  assert.deepEqual(d.commentParts, ['comment-100', 'comment-101'])
  // The service's document() for other plugins (aside) keeps its own markup.
  assert.equal(issueDocument({ issue, raw, site: SITE, window: true, aside: true }).head, undefined)
})

test('initials and avatar tones: letters and digits of the first and last word; a tone fixed per name', () => {
  assert.equal(initials('Ann Smith'), 'AS')
  assert.equal(initials('Anna Maria Kovalenko'), 'AK')
  assert.equal(initials('dev'), 'D')
  assert.equal(initials('<b>x</b>'), 'B', 'markup is no letter: one word')
  assert.equal(initials('  '), '?')
  assert.equal(initials('Élodie Ünal'), 'ÉÜ')
  assert.equal(avatarTone('Ann Smith'), avatarTone('Ann Smith'))
  for (const n of ['a', 'Ann', 'Bob Lee', 'Zoë']) assert.ok(avatarTone(n) >= 0 && avatarTone(n) < AVATAR_TONES)
})


test('relative dates as the mock-up says them, the same words in the issue and the page banner', () => {
  const now = new Date(2026, 11, 3, 12, 0).getTime()
  const S = 1000
  const cases = [[0, 'just now'], [5 * 60, '5m ago'], [2 * 3600, '2h ago'], [30 * 3600, 'yesterday'], [3 * 86400, '3 days ago']]
  for (const [s, want] of cases) assert.equal(relTime(now - s * S, now), want)
  assert.equal(relTime(new Date(2026, 10, 3, 9, 0).getTime(), now), 'Nov 3')
  assert.equal(relTime(new Date(2025, 10, 3, 9, 0).getTime(), now), 'Nov 3, 2025')
  assert.equal(relTime(0, now), '')
  for (let s = 0; s < 400 * 86400; s += 3517) assert.equal(ageText(now - s * S, now), relTime(now - s * S, now), String(s))
})

test('the window look: the person\'s own comments and fields read You; Sprint when the issue has one', () => {
  const raw = fixture('issue-ABC-1.json')
  raw.sprint = 'Sprint 48'
  const issue = compact(raw, ME, 'full')
  assert.equal(issue.sprint, 'Sprint 48')
  const now = issue.events.at(-1).at + 2 * 3600000
  const d = issueDocument({ issue, raw, site: SITE, mark: Infinity, window: true, me: ME, now })
  assert.match(d.head, /<span>Assignee <strong>You<\/strong><\/span><span>Reporter Ann Smith<\/span><span>Sprint Sprint 48<\/span><details>/)
  assert.match(d.html, /<div data-part="comment-100"><span data-part="avatar-\d">Y<\/span><div><p class="meta"><strong>You<\/strong> · /)
  assert.match(d.html, /<strong>Ann Smith<\/strong> · 2h ago<\/p>/)
  // Nobody's id given: names as Jira has them.
  const plain = issueDocument({ issue, raw, site: SITE, mark: Infinity, window: true, now })
  assert.match(plain.head, /Assignee <strong>Oleg Example<\/strong>/)
  assert.ok(!plain.html.includes('<strong>You</strong>'))
})
