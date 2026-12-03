'use strict'
// The `jira` service (v1) other plugins call: its checks and limits (lib/service.js), and the host
// answering site(), issue() and document() through the fake ctx, the way bronos.gmail calls it.
const test = require('node:test')
const assert = require('node:assert/strict')
const host = require('../dist/host')
const svc = require('../dist/lib/service')
const { fakeJira, fakeCtx, fakeTriage, fixture, picture, SITE, TOKEN, ME, NOW, CONFIGURED, kitView, until, OWNER, READER } = require('./fakes')

function boot(opts = {}) {
  const jira = fakeJira(opts.jira)
  const ctx = fakeCtx({ project: opts.project === undefined ? CONFIGURED : opts.project, triage: fakeTriage() })
  let t = NOW
  const clock = opts.clock || { now: () => t, advance: (ms) => (t += ms) }
  const h = host._start(ctx, { setInterval: () => 0, clearInterval: () => {}, fetch: jira.fetch, now: () => clock.now(), setTimeout: () => 0, clearTimeout: () => {}, platform: 'linux', cliWaitMs: 2000, imageWaitMs: opts.imageWaitMs })
  const call = (method, ...args) => ctx.callService('jira', method, args)
  return { jira, ctx, h, call, clock }
}

/** An issue Jira knows but the lanes do not show (Done, assigned to the person). */
function doneIssue(key = 'OPS-5') {
  const raw = fixture('issue-ABC-2.json')
  raw.key = key
  raw.fields.status = { name: 'Done', statusCategory: { key: 'done' } }
  raw.fields.summary = 'Rotate the staging certificates'
  return raw
}

// ---- lib/service.js ----

test('serviceKey: the PROJ-123 shape only, strings only, bounded', () => {
  assert.equal(svc.serviceKey('abc-12'), 'ABC-12')
  assert.equal(svc.serviceKey('OPS_2-7'), 'OPS_2-7')
  for (const bad of ['ABC', 'ABC-0', 'ABC-1/../x', '1BC-2', 'ABC-1 OR x', '', 'A'.repeat(60) + '-1', 12, null, undefined, { key: 'ABC-1' }, ['ABC-1']]) assert.equal(svc.serviceKey(bad), null, String(bad))
  assert.throws(() => svc.checkKey('nope'), /^Error: jira: not an issue key/)
})

test('options are clamped to the plugin\'s own budgets: a caller can only ask for less', () => {
  assert.deepEqual(svc.issueOptions(), { maxAgeMs: 300000 })
  assert.deepEqual(svc.issueOptions({ maxAgeMs: 0 }), { maxAgeMs: 15000 })
  assert.deepEqual(svc.issueOptions({ maxAgeMs: 1e12 }), { maxAgeMs: 3600000 })
  assert.throws(() => svc.issueOptions('x'), /options are an object/)
  const max = { html: 2000000, images: 15, imageChars: 1000, waitMs: 10000 }
  assert.deepEqual(svc.documentOptions(undefined, max), { maxHtmlBytes: 2000000, maxImages: 15, maxImageChars: 1000 })
  assert.deepEqual(svc.documentOptions({ maxHtmlBytes: 5e9, maxImages: 99, maxImageChars: -4, waitMs: 1e9 }, max), { maxHtmlBytes: 2000000, maxImages: 15, maxImageChars: 0, waitMs: 10000 })
  assert.deepEqual(svc.documentOptions({ maxHtmlBytes: 10, maxImages: 0 }, max), { maxHtmlBytes: 20000, maxImages: 0, maxImageChars: 1000 })
})

test('the limiter: at most N at a time, a short queue, a cap per minute; refusals are at once', async () => {
  let t = 0
  const lim = svc.createLimiter({ concurrency: 2, perMinute: 5, queue: 1, what: 'lookups', now: () => t })
  let release
  const gate = new Promise((r) => (release = r))
  let peak = 0
  let running = 0
  const job = async () => {
    running++
    peak = Math.max(peak, running)
    await gate
    running--
    return 'ok'
  }
  const ps = [lim.run(job), lim.run(job), lim.run(job), lim.run(job)]
  const refused = await ps[3].catch((e) => e.message)
  assert.match(refused, /^jira: busy/)
  release()
  assert.deepEqual(await Promise.all(ps.slice(0, 3)), ['ok', 'ok', 'ok'])
  assert.equal(peak, 2)
  await lim.run(async () => 1)
  await lim.run(async () => 1)
  await assert.rejects(lim.run(async () => 1), /too many lookups \(at most 5 a minute\)/)
  t += 60000
  assert.equal(await lim.run(async () => 2), 2)
})

test('the TTL cache is bounded, oldest out', () => {
  const c = svc.createTtlCache(2)
  c.set('a', 1)
  c.set('b', 2)
  c.set('a', 3)
  c.set('c', 4)
  assert.equal(c.get('b'), undefined)
  assert.equal(c.get('a'), 3)
  assert.equal(c.size, 2)
})

// ---- the host ----

test('the host provides jira with site, issue, document and openIssue (major 1, openIssue since 0.9.0)', () => {
  const { ctx, h } = boot()
  assert.deepEqual(Object.keys(ctx.provided.jira).sort(), ['document', 'issue', 'openIssue', 'site'])
  return h.stop()
})

test('site(): not configured says so; configured: the site, jira@<host>, the account once known', async () => {
  const off = boot({ project: {} })
  const s0 = await off.call('site')
  assert.equal(s0.ready, false)
  assert.deepEqual(s0.senders, [])
  assert.match(s0.error, /not configured in this project \(site, email, apiToken\)/)
  await assert.rejects(off.call('issue', 'ABC-1'), /^Error: jira: the Jira plugin is not configured/)
  assert.equal(off.jira.calls.length, 0)
  await off.h.stop()

  const { call, h } = boot()
  const s1 = await call('site')
  // openFrom: openIssue takes `from` (a caller tells this Jira from an older one, which ignores the key).
  assert.deepEqual(s1, { ready: true, openFrom: true, site: SITE, senders: ['jira@acme.atlassian.net'], account: null })
  await h.pollNow('test')
  assert.deepEqual((await call('site')).account, { accountId: ME, displayName: 'Oleg Example' })
  await h.stop()

  const own = boot({ project: { ...CONFIGURED, mailSenders: ['notify@example.com'] } })
  assert.deepEqual((await own.call('site')).senders, ['notify@example.com'])
  await own.h.stop()
})

test('issue(): from the last poll with no request; mine, lane, done, the browse URL', async () => {
  const { call, h, jira } = boot()
  await h.pollNow('test')
  const before = jira.calls.length
  const a = await call('issue', 'abc-1')
  assert.deepEqual(a, {
    key: 'ABC-1',
    summary: 'Checkout fails for EU cards',
    status: 'In Progress',
    category: 'indeterminate',
    done: false,
    priority: a.priority,
    type: a.type,
    assignee: 'Oleg Example',
    mine: true,
    lane: 'inProgress',
    url: `${SITE}/browse/ABC-1`,
    updatedAt: a.updatedAt,
    source: 'poll',
    at: NOW,
  })
  const m = await call('issue', 'XYZ-9')
  assert.equal(m.mine, false)
  assert.equal(m.lane, 'mentioned')
  assert.equal(m.assignee, 'Bob Jones')
  assert.equal(jira.calls.length, before, 'no request: the poll had them')
  await h.stop()
})

test('issue(): a key the lanes do not have is read once (header fields only), then cached', async () => {
  const { call, h, jira, clock } = boot({ jira: { issues: { 'OPS-5': doneIssue() } } })
  await h.pollNow('test')
  const before = jira.calls.length
  const d = await call('issue', 'OPS-5')
  assert.equal(d.done, true)
  assert.equal(d.category, 'done')
  assert.equal(d.mine, true)
  assert.equal(d.lane, 'done')
  assert.equal(d.source, 'fetch')
  const reads = jira.calls.slice(before)
  assert.equal(reads.length, 1)
  const u = new URL(reads[0].url)
  assert.equal(u.pathname, '/rest/api/3/issue/OPS-5')
  assert.equal(u.searchParams.get('expand'), null, 'no changelog')
  assert.doesNotMatch(u.searchParams.get('fields'), /comment|description/)
  // Cached within maxAgeMs; asked again after it.
  await call('issue', 'OPS-5')
  assert.equal(jira.calls.length, before + 1)
  clock.advance(60000)
  await call('issue', 'OPS-5', { maxAgeMs: 30000 })
  assert.equal(jira.calls.length, before + 2)
  // Two calls at once: one request.
  clock.advance(400000)
  await Promise.all([call('issue', 'OPS-5'), call('issue', 'OPS-5')])
  assert.equal(jira.calls.length, before + 3)
  await h.stop()
})

test('issue(): an old poll is not used past maxAgeMs; a stale header is read again', async () => {
  const { call, h, jira, clock } = boot()
  await h.pollNow('test')
  clock.advance(120000)
  const before = jira.calls.length
  assert.equal((await call('issue', 'ABC-1')).source, 'poll', 'within the default 5 min')
  assert.equal((await call('issue', 'ABC-1', { maxAgeMs: 60000 })).source, 'fetch')
  assert.equal(jira.calls.length, before + 1)
  await h.stop()
})

test('issue(): an unknown key throws jira: ... and is not asked again for a while; a bad key never reaches Jira', async () => {
  const { call, h, jira } = boot()
  await h.pollNow('test')
  const before = jira.calls.length
  await assert.rejects(call('issue', 'NOPE-1'), (e) => /^jira: /.test(e.message) && /does not exist/.test(e.message))
  await assert.rejects(call('issue', 'NOPE-1'), /^Error: jira: /)
  assert.equal(jira.calls.length, before + 1)
  for (const bad of ['../../myself', 'ABC-1?expand=x', 42, null]) await assert.rejects(call('issue', bad), /not an issue key/)
  assert.equal(jira.calls.length, before + 1)
  await h.stop()
})

test('issue(): errors never carry the token', async () => {
  const { call, h } = boot({ jira: { token: 'another-token' } })
  const e = await call('issue', 'ABC-1').catch((x) => x)
  assert.match(e.message, /^jira: /)
  assert.ok(!e.message.includes(TOKEN))
  await h.stop()
})

test('issue(): a burst of lookups is bounded (2 at a time, 20 waiting, 30 a minute)', async () => {
  let peak = 0
  let open = 0
  const { call, h, ctx } = boot({
    jira: {
      routes: async (url) => {
        if (!/\/rest\/api\/3\/issue\/BURST-/.test(url)) return undefined
        open++
        peak = Math.max(peak, open)
        await new Promise((r) => setTimeout(r, 5))
        open--
        return new Response(JSON.stringify({ errorMessages: ['Issue does not exist'] }), { status: 404, headers: { 'content-type': 'application/json' } })
      },
    },
  })
  await h.pollNow('test')
  const all = await Promise.allSettled(Array.from({ length: 26 }, (_, i) => call('issue', `BURST-${i + 1}`)))
  const msgs = all.map((r) => (r.status === 'rejected' ? r.reason.message : 'ok'))
  assert.equal(msgs.filter((m) => /busy/.test(m)).length, 4)
  assert.equal(peak, 2)
  assert.ok(ctx.logs.some(([lvl, t]) => lvl === 'warn' && /refused a lookup of BURST-\d+ for bronos\.gmail/.test(t)))
  // 22 started this minute; 8 more fit, the 9th does not.
  const more = await Promise.allSettled(Array.from({ length: 9 }, (_, i) => call('issue', `BURST-${i + 100}`)))
  assert.equal(more.filter((r) => r.status === 'rejected' && /too many issue lookups/.test(r.reason.message)).length, 1)
  await h.stop()
})

test('document(): the reviewer view (html, aside facts, image assets); not marked read', async () => {
  const raw = fixture('issue-ABC-1.json')
  raw.fields.attachment = [{ id: '10001', filename: 'shot.png', mimeType: 'image/png', size: 300, created: '2026-11-01T10:14:00.000+0100', author: { displayName: 'Ann Smith' } }]
  const { call, h, ctx } = boot({ jira: { issues: { 'ABC-1': raw }, attachments: { 10001: picture('png', 300) } } })
  await h.pollNow('test')
  await ctx.runCli(['unread', 'ABC-1'])
  const d = await call('document', 'ABC-1')
  assert.equal(d.key, 'ABC-1')
  assert.equal(d.title, 'ABC-1: Checkout fails for EU cards')
  assert.equal(d.url, `${SITE}/browse/ABC-1`)
  assert.match(d.html, /^<div class="card"><h1>ABC-1: Checkout fails for EU cards<\/h1><\/div>/)
  assert.match(d.html, /<h2>Description<\/h2>/)
  assert.match(d.aside, /^<dl class="facts"><dt>Status<\/dt>/)
  assert.deepEqual(d.assets.map((a) => [a.id, a.mime]), [['att10001', 'image/png']])
  assert.equal(h.S.view.lanes.find((l) => l.id === 'inProgress').rows.find((r) => r.issue.key === 'ABC-1').unread, true, 'still unread')
  // A caller with its own pictures asks for none, and a small html budget.
  const small = await call('document', 'ABC-1', { maxImages: 0, maxHtmlBytes: 20000 })
  assert.deepEqual(small.assets, [])
  assert.match(small.html, /href="https:\/\/acme\.atlassian\.net\/rest\/api\/3\/attachment\/content\/10001"/, 'the picture is a link')
  assert.ok(Buffer.byteLength(small.html) <= 20000)
  await h.stop()
})

test('document(): a long issue fits the caller\'s html budget (oldest comments give way)', async () => {
  const raw = fixture('issue-ABC-1.json')
  const c = raw.fields.comment.comments[0]
  raw.fields.comment.comments = Array.from({ length: 60 }, (_, i) => ({ ...structuredClone(c), id: String(5000 + i), body: { type: 'doc', version: 1, content: [{ type: 'paragraph', content: [{ type: 'text', text: `comment ${i} ` + 'x'.repeat(2000) }] }] } }))
  raw.fields.comment.total = 60
  const { call, h } = boot({ jira: { issues: { 'ABC-1': raw } } })
  const d = await call('document', 'ABC-1', { maxHtmlBytes: 50000 })
  assert.ok(Buffer.byteLength(d.html) <= 50000, `${Buffer.byteLength(d.html)} bytes`)
  assert.match(d.html, /earlier comments are not shown here/)
  assert.match(d.html, /comment 59 /, 'the newest stays')
  await h.stop()
})

test('document(): one at a time, a short queue; the rest are refused', async () => {
  const { call, h } = boot({ jira: { routes: async (url) => (/\/issue\/ABC-1\b/.test(url) ? (await new Promise((r) => setTimeout(r, 10)), undefined) : undefined) } })
  const all = await Promise.allSettled(Array.from({ length: 6 }, () => call('document', 'ABC-1')))
  const refused = all.filter((r) => r.status === 'rejected')
  assert.equal(refused.length, 2)
  assert.match(refused[0].reason.message, /^jira: busy \(issue documents: 1 at a time, 3 waiting\)/)
  await h.stop()
})

test('openIssue(key, { reply }) (0.9.0): the issue window, focused when open; Reply only when asked and writes are on', async () => {
  const { ctx, call, h } = boot()
  await h.pollNow('test')
  assert.deepEqual(await call('openIssue', 'abc-1'), { opened: true })
  const o = ctx.overlays[0]
  assert.equal(o.spec.file, 'panels/issue.html')
  o.connect(OWNER)
  await until(() => kitView(o, 'c-owner').phase === 'ready')
  assert.ok(!kitView(o, 'c-owner').own.some((m) => m.type === 'select'), 'no Reply unless asked')
  assert.deepEqual(await call('openIssue', 'ABC-1', { reply: true }), { opened: true })
  assert.equal(ctx.overlays.length, 1)
  assert.equal(o.focused, 1)
  await until(() => kitView(o, 'c-owner').own.some((m) => m.type === 'select' && m.tab === 'reply'))
  // { reply: 'yes' } is not true: no Reply.
  await assert.rejects(call('openIssue', 'nope'), /jira: not an issue key/)
  await h.stop()
  const off = boot({ project: {} })
  await assert.rejects(off.call('openIssue', 'ABC-1'), /not configured/)
  assert.equal(off.ctx.overlays.length, 0)
  await off.h.stop()
})

test('LIMITS.content: 1 at a time, 30 a minute, nothing waits (a second call while one runs is refused)', async () => {
  assert.deepEqual(svc.LIMITS.content, { concurrency: 1, perMinute: 30, queue: 0, what: 'full items' })
  const l = svc.createLimiter({ ...svc.LIMITS.content, now: () => NOW })
  let release
  const first = l.run(() => new Promise((r) => (release = r)))
  await assert.rejects(l.run(async () => 1), /^Error: jira: busy/)
  release(7)
  assert.equal(await first, 7)
})


// ---- openIssue with `from` (0.11.0): a window opened for a mail ----

const C101 = 1793524500000 // Ann's comment in issue-ABC-1.json (the newest activity of others)
const FROM = { source: 'bronos.gmail', id: 'thread-1', why: 'Ann Smith commented', at: C101 + 30000 }

test('fromOption: every piece checked; anything wrong, or a source that is not the caller, is null', () => {
  assert.deepEqual(svc.fromOption(FROM, 'bronos.gmail'), FROM)
  assert.deepEqual(svc.fromOption({ ...FROM, why: '  Ann Smith commented ' }, 'bronos.gmail').why, 'Ann Smith commented')
  const bad = [
    null, 'x', [], {},
    { ...FROM, source: 'bronos.calendar' }, // not the caller
    { ...FROM, source: 'Bronos.Gmail' }, { ...FROM, source: 'gmail' }, { ...FROM, source: 42 },
    { ...FROM, id: '' }, { ...FROM, id: 'x'.repeat(201) }, { ...FROM, id: 7 },
    { ...FROM, why: '' }, { ...FROM, why: '   ' }, { ...FROM, why: 'x'.repeat(121) }, { ...FROM, why: 'line\nbreak' },
    { ...FROM, why: `Ann${String.fromCharCode(0x202e)}moc.live` }, { ...FROM, why: 3 },
    { ...FROM, at: Infinity }, { ...FROM, at: NaN }, { ...FROM, at: '1' }, { ...FROM, at: 0 }, { ...FROM, at: undefined },
  ]
  for (const b of bad) assert.equal(svc.fromOption(b, 'bronos.gmail'), null, JSON.stringify(b))
  assert.equal(svc.fromOption({ ...FROM, id: 'x'.repeat(200), why: 'y'.repeat(120) }, 'bronos.gmail').id.length, 200)
})

test('openIssue with from: the mail item\'s type, the banner in every copy (a read guest too, no Reply), sources first', async () => {
  const { ctx, call, h } = boot()
  await h.pollNow('test')
  assert.deepEqual(await call('openIssue', 'ABC-1', { from: FROM }), { opened: true, from: true })
  const o = ctx.overlays[0]
  assert.deepEqual(o.spec.type, { name: 'inbox-item', data: { source: 'bronos.gmail', id: 'thread-1' } })
  assert.deepEqual(o.sources.map((s) => s.ids), [['bronos.gmail']])
  // Before the page helper listens or anything is posted (to a copy or not): no copy sees the mail's line first.
  assert.equal(o.calls[0], 'addSources', o.calls.join(' '))
  o.connect(OWNER)
  o.connect(READER)
  await until(() => kitView(o, 'c-owner').phase === 'ready' && kitView(o, 'c-read').phase === 'ready')
  // The seen marks were seeded at the poll: nothing is New, so See … points at the comment the mail was about.
  const banner = { why: 'Ann Smith commented', at: FROM.at, target: { kind: 'comment', part: 'comment-101', isNew: false } }
  assert.deepEqual(kitView(o, 'c-owner').state.banner, banner)
  assert.deepEqual(kitView(o, 'c-read').state.banner, banner)
  assert.equal(kitView(o, 'c-read').state.reply, false, 'a read guest gets the banner and the issue, no Reply')
  assert.match(kitView(o, 'c-read').state.html, /data-part="comment-101"/)
  // Ask and Discuss start with what the mail was about.
  assert.match((await o.ask(OWNER)).text, /^Opened from a mail: Ann Smith commented\n\nABC-1: Checkout fails/)
  assert.match((await o.discuss(OWNER)).text, /^About Jira ABC-1: .*\n\nThe issue as it is now[^\n]*\n\nOpened from a mail: Ann Smith commented\n/)
  await h.stop()
})

test('openIssue with an invalid from, or one naming another plugin: a plain window, no banner, no throw', async () => {
  for (const [from, as] of [[{ ...FROM, why: 'x'.repeat(121) }, 'bronos.gmail'], [{ ...FROM, at: 'soon' }, 'bronos.gmail'], [FROM, 'bronos.calendar'], ['thread-1', 'bronos.gmail']]) {
    const { ctx, h } = boot()
    await h.pollNow('test')
    assert.deepEqual(await ctx.callService('jira', 'openIssue', ['ABC-1', { from }], as), { opened: true })
    const o = ctx.overlays[0]
    assert.deepEqual(o.spec.type, { name: 'inbox-item', data: { source: 'bronos.jira', id: 'ABC-1' } })
    assert.equal(o.sources, undefined, 'no sources added')
    o.connect(OWNER)
    await until(() => kitView(o, 'c-owner').phase === 'ready')
    assert.equal(kitView(o, 'c-owner').state.banner, null)
    assert.ok(ctx.logs.some(([, t]) => /from ignored/.test(t)))
    await h.stop()
  }
})

test('openIssue with from: an open window of another item is replaced (Reply draft kept); the same thread updates the banner', async () => {
  const { ctx, call, h } = boot()
  await h.pollNow('test')
  // Opened from Jira's own row first, with a Reply draft.
  await ctx.sendPanel({ type: 'open', key: 'ABC-1' })
  const row = ctx.overlays[0]
  row.connect(OWNER)
  await until(() => kitView(row, 'c-owner').phase === 'ready')
  row.send({ type: 'replyOpen' }, OWNER)
  await until(() => kitView(row, 'c-owner').own.some((m) => m.type === 'reply' && m.loaded))
  row.send({ type: 'edit', comment: 'half written', transitionId: '' }, OWNER)
  // The mail: the row's window closes and one with the mail's type opens.
  assert.deepEqual(await call('openIssue', 'ABC-1', { from: FROM }), { opened: true, from: true })
  assert.equal(row.closed, true)
  assert.equal(ctx.overlays.length, 2)
  const m = ctx.overlays[1]
  assert.deepEqual(m.spec.type.data, { source: 'bronos.gmail', id: 'thread-1' })
  m.connect(OWNER)
  m.send({ type: 'replyOpen' }, OWNER)
  await until(() => kitView(m, 'c-owner').own.some((x) => x.type === 'reply' && x.comment === 'half written'))
  await until(() => kitView(m, 'c-owner').phase === 'ready')
  // The same thread again, a newer message: focused, the banner follows; New marks stay as first drawn.
  const html = kitView(m, 'c-owner').state.html
  // Only focused: the answer says so (the caller keeps what it knew about the window it opened before).
  assert.deepEqual(await call('openIssue', 'ABC-1', { from: { ...FROM, why: 'Ann Smith moved it', at: FROM.at + 1000 } }), { opened: true, from: true, focused: true })
  assert.equal(ctx.overlays.length, 2)
  assert.equal(m.focused, 1)
  await until(() => kitView(m, 'c-owner').state.banner.why === 'Ann Smith moved it')
  assert.equal(kitView(m, 'c-owner').state.html, html)
  // A plain open (Jira's own row) of the mail's window focuses it and keeps the banner.
  await ctx.sendPanel({ type: 'open', key: 'ABC-1' })
  assert.equal(ctx.overlays.length, 2)
  assert.equal(m.focused, 2)
  assert.equal(kitView(m, 'c-owner').state.banner.why, 'Ann Smith moved it')
  // Another thread about the same issue: replaced again, a new window (not focused).
  assert.deepEqual(await call('openIssue', 'ABC-1', { from: { ...FROM, id: 'thread-2' } }), { opened: true, from: true })
  assert.equal(m.closed, true)
  assert.deepEqual(ctx.overlays[2].spec.type.data, { source: 'bronos.gmail', id: 'thread-2' })
  await h.stop()
})

test('openIssue with from, an issue with no seen mark (outside the lanes): no New marks; See … only from the mail\'s time', async () => {
  const raw = fixture('issue-ABC-1.json')
  raw.key = 'OPS-5'
  const { ctx, call, h } = boot({ jira: { issues: { 'OPS-5': raw } } })
  await h.pollNow('test')
  await call('openIssue', 'OPS-5', { from: FROM })
  const o = ctx.overlays[0]
  o.connect(OWNER)
  await until(() => kitView(o, 'c-owner').phase === 'ready')
  const s = kitView(o, 'c-owner').state
  assert.ok(!s.html.includes('class="new"'), 'nothing New without a mark')
  assert.ok(!/\[new\]/.test((await o.ask(OWNER)).text), 'nor in the text Claude gets')
  assert.deepEqual(s.banner.target, { kind: 'comment', part: 'comment-101', isNew: false })
  // A mail long after every comment: no target, the banner alone.
  await call('openIssue', 'OPS-5', { from: { ...FROM, id: 'thread-9', at: C101 + 3600000 } })
  const o2 = ctx.overlays[1]
  o2.connect(OWNER)
  await until(() => kitView(o2, 'c-owner').phase === 'ready')
  assert.deepEqual(kitView(o2, 'c-owner').state.banner, { why: FROM.why, at: C101 + 3600000, target: null })
  await h.stop()
})

test('the Ask button counts the notes of the issue (any view\'s write)', async () => {
  const { ctx, call, h } = boot()
  await h.pollNow('test')
  await call('openIssue', 'ABC-1', { from: FROM })
  const o = ctx.overlays[0]
  const label = () => o.buttons.find((b) => b.id === 'ask').label
  assert.equal(label(), '✦ Ask')
  const notes = ctx.notes('jira:ABC-1')
  const a = await notes.add({ quote: 'q', text: '' })
  await until(() => label() === '✦ Ask · 1 note')
  await notes.add({ quote: 'r', text: 'x' })
  await until(() => label() === '✦ Ask · 2 notes')
  await notes.remove(a.id)
  await until(() => label() === '✦ Ask · 1 note')
  // Opened from a mail: the issue half of the issue / mail switch leads, pressed, and stays over every update.
  assert.deepEqual(o.buttons[0], { id: 'show-issue', label: '◆ Issue ABC-1', slot: 'start', pressed: true })
  assert.deepEqual(o.buttons.find((b) => b.id === 'open-jira'), { id: 'open-jira', label: 'Open in Jira', icon: 'open-external', slot: 'icon' })
  await h.stop()
})


test('openIssue with from: every plugin of the caller chain is a source, and a newer mail of the thread adds them again', async () => {
  const { ctx, call, h } = boot()
  await h.pollNow('test')
  // Inbox asked Gmail, which asked us: both are behind the content.
  ctx.callerChain = ['bronos.inbox', 'bronos.gmail']
  await call('openIssue', 'ABC-1', { from: FROM })
  const o = ctx.overlays[0]
  assert.deepEqual(o.sources.map((s) => s.ids), [['bronos.inbox', 'bronos.gmail']])
  // The same thread again (updateFrom): its callers are sources before the new banner goes out.
  o.connect(OWNER)
  await until(() => kitView(o, 'c-owner').phase === 'ready')
  ctx.callerChain = ['bronos.calendar', 'bronos.gmail']
  await call('openIssue', 'ABC-1', { from: { ...FROM, why: 'Ann Smith moved it' } })
  assert.deepEqual(o.sources.map((s) => s.ids), [['bronos.inbox', 'bronos.gmail'], ['bronos.calendar', 'bronos.gmail']])
  const lastSources = o.calls.lastIndexOf('addSources')
  assert.ok(lastSources >= 0 && o.calls.indexOf('post', lastSources) > lastSources, 'the banner update is posted after')
  await until(() => kitView(o, 'c-owner').state.banner.why === 'Ann Smith moved it')
  ctx.callerChain = undefined
  await h.stop()
})

test('fromOption: line and paragraph separators and the Arabic letter mark are refused; only outer spaces are trimmed', () => {
  for (const c of [0x2028, 0x2029, 0x061c]) assert.equal(svc.fromOption({ ...FROM, why: `Ann${String.fromCharCode(c)}commented` }, 'bronos.gmail'), null, c.toString(16))
  assert.equal(svc.fromOption({ ...FROM, why: '  Ann  commented  ' }, 'bronos.gmail').why, 'Ann  commented')
})


test('openIssue focused: only when a window of the same item was open; a closed one opens anew and says nothing', async () => {
  const { ctx, call, h } = boot()
  await h.pollNow('test')
  assert.deepEqual(await call('openIssue', 'ABC-1', { from: FROM }), { opened: true, from: true })
  assert.deepEqual(await call('openIssue', 'ABC-1', { from: FROM }), { opened: true, from: true, focused: true })
  // The window closed (Esc): the same item opens a new window, so the caller takes the new open's facts.
  ctx.overlays[0].close()
  await new Promise((r) => setTimeout(r, 5))
  assert.deepEqual(await call('openIssue', 'ABC-1', { from: FROM }), { opened: true, from: true })
  assert.equal(ctx.overlays.length, 2)
  // A plain open (no from) says nothing about focus either.
  assert.deepEqual(await call('openIssue', 'ABC-1'), { opened: true })
  await h.stop()
})


test('the banner points at the first comment the window shows when the one it would point at was left out (size budget)', async () => {
  // OPS-5: outside the lanes (no seen mark, nothing New), thirty long comments of Ann's, together past the 2 MB
  // budget, so the oldest give way. The mail is older than all of them: the mail-time fallback would name the oldest.
  const raw = fixture('issue-ABC-1.json')
  raw.key = 'OPS-5'
  const base = raw.fields.comment.comments[1]
  const T0 = 1793524500000
  raw.fields.comment.comments = Array.from({ length: 30 }, (_, i) => ({
    ...structuredClone(base),
    id: String(200 + i),
    created: new Date(T0 + i * 60000).toISOString(),
    updated: new Date(T0 + i * 60000).toISOString(),
    body: { type: 'doc', version: 1, content: [{ type: 'paragraph', content: [{ type: 'text', text: `c${i} ` + 'x'.repeat(100000) }] }] },
  }))
  raw.fields.comment.total = 30
  const { ctx, call, h } = boot({ jira: { issues: { 'OPS-5': raw } } })
  await h.pollNow('test')
  await call('openIssue', 'OPS-5', { from: { ...FROM, at: T0 } })
  const o = ctx.overlays[0]
  o.connect(OWNER)
  await until(() => kitView(o, 'c-owner').phase === 'ready')
  const s = kitView(o, 'c-owner').state
  const shown = [...s.html.matchAll(/data-part="(comment-\d+)"/g)].map((m) => m[1])
  assert.ok(shown.length > 0 && shown.length < 30, `some comments left out (${shown.length} shown)`)
  assert.ok(!shown.includes('comment-200'))
  assert.deepEqual(s.banner.target, { kind: 'comment', part: shown[0], isNew: false })
  await h.stop()
})


test('Ask is pressed while a writer\'s drawer is open (the page says so); a read guest\'s drawer presses nothing', async () => {
  const { ctx, call, h } = boot()
  await h.pollNow('test')
  await call('openIssue', 'ABC-1')
  const o = ctx.overlays[0]
  o.connect(OWNER)
  o.connect(READER)
  await until(() => kitView(o, 'c-owner').phase === 'ready')
  const ask = () => o.buttons.find((b) => b.id === 'ask')
  assert.equal(ask().pressed, undefined)
  o.send({ type: 'drawerOpen', open: true }, READER)
  await new Promise((r) => setTimeout(r, 5))
  assert.equal(ask().pressed, undefined, 'a read guest has no header buttons to press')
  o.send({ type: 'drawerOpen', open: true }, OWNER)
  await until(() => ask().pressed === true)
  assert.equal(ask().label, '✦ Ask')
  o.send({ type: 'drawerOpen', open: 'yes' }, OWNER) // not a boolean: ignored
  await new Promise((r) => setTimeout(r, 5))
  assert.equal(ask().pressed, true, 'a malformed report changes nothing')
  o.send({ type: 'drawerOpen', open: false }, OWNER)
  await until(() => ask().pressed === undefined)
  await h.stop()
})
