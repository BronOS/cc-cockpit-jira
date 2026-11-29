'use strict'
// The inbox feed's content(id) (docs/design.md, "Full items for other plugins"): the lean read (no
// changelog, the last 10 comments), the rev rule, the caps and the cut, the reader's own comments, the
// pictures, every null (unknown id, not configured, signed out, rate limited, a 429, busy, past the
// deadline, the setting off, no words), and the setting's features() and sync. Made-up issues only.
const test = require('node:test')
const assert = require('node:assert/strict')
const host = require('../dist/host')
const { issueParts, fitParts, CAPS } = require('../dist/lib/content')
const { fakeJira, fakeCtx, fakeTriage, fixture, picture, wholePicture, NOW, CONFIGURED, ME } = require('./fakes')
const { isWhole } = require('../dist/lib/images')

function boot(opts = {}) {
  const jopts = opts.jira || {}
  const jira = fakeJira(jopts)
  const ctx = fakeCtx({ project: opts.project === undefined ? CONFIGURED : opts.project, triage: fakeTriage() })
  const h = host._start(ctx, { setInterval: () => 0, clearInterval: () => {}, fetch: jira.fetch, now: opts.now || (() => NOW), setTimeout: () => 0, clearTimeout: () => {}, platform: 'linux', cliWaitMs: 2000, imageWaitMs: 0, overlaySettleMs: 10, ...(opts.contentWaitMs ? { contentWaitMs: opts.contentWaitMs } : {}) })
  return { jira, jopts, ctx, h, content: (id) => ctx.callService('inbox-feed', 'content', [id]), features: () => ctx.callService('inbox-feed', 'features') }
}

async function polled(opts) {
  const b = boot(opts)
  await b.h.pollNow('test')
  await b.h.S.classifying
  return b
}

const itemOf = async (b, id) => (await b.ctx.callService('inbox-feed', 'snapshot')).items.find((i) => i.id === id)
const callsSince = (b, n) => b.jira.calls.slice(n).map((c) => c.url)
const adf = (text) => ({ type: 'doc', version: 1, content: [{ type: 'paragraph', content: [{ type: 'text', text }] }] })
const person = (id, name) => ({ accountId: id, displayName: name })
const comment = (i, o = {}) => ({ id: String(500 + i), author: o.author || person('557058:ann-0000-1111', 'Ann Smith'), created: `2026-10-${String(10 + i).padStart(2, '0')}T10:00:00.000+0000`, body: adf(o.text || `comment ${i}`) })
const abc1 = (patch) => {
  const raw = fixture('issue-ABC-1.json')
  patch(raw.fields, raw)
  return raw
}

test('features: content by default, none with the setting off; content is a method of the provider', async () => {
  const b = boot()
  assert.deepEqual(await b.features(), ['content'])
  assert.deepEqual(Object.keys(b.ctx.provided['inbox-feed']).sort(), ['act', 'content', 'describe', 'features', 'snapshot'])
  await b.h.stop()
  const off = boot({ project: { ...CONFIGURED, shareFullItems: false } })
  assert.deepEqual(await off.features(), [])
  await off.h.stop()
})

test('content: the description, then the comments oldest first, the reader marked self; the rev the feed told; no changelog request', async () => {
  const b = await polled()
  b.jopts.noChangelog = true
  const n = b.jira.calls.length
  const item = await itemOf(b, 'ABC-1')
  const c = await b.content('ABC-1')
  assert.ok(c, 'an answer')
  assert.equal(c.rev, item.rev)
  assert.ok(!('images' in c), 'no pictures on this issue')
  assert.equal(c.parts[0].from, 'Ann Smith', 'the description is the reporter\'s')
  assert.ok(c.parts[0].text.length > 0)
  assert.deepEqual(c.parts.slice(1).map((p) => [p.from, p.self === true]), [['Oleg Example', true], ['Ann Smith', false]])
  const times = c.parts.map((p) => p.time)
  assert.deepEqual(times, [...times].sort((x, y) => x - y), 'oldest first')
  const urls = callsSince(b, n)
  assert.equal(urls.length, 1, 'one request: Jira embedded every comment')
  assert.ok(!urls.some((u) => u.includes('changelog')))
  assert.equal(b.h.S.error, null, 'the poll\'s state untouched')
  await b.h.stop()
})

test('content: the last 10 of 15 comments with one /comment page from startAt = total - 10', async () => {
  const all = Array.from({ length: 15 }, (_, i) => comment(i + 1))
  const raw = abc1((f) => (f.comment = { comments: all.slice(0, 5), total: 15, maxResults: 5, startAt: 0 }))
  const b = await polled({ jira: { issues: { 'ABC-1': raw }, comments: { 'ABC-1': all } } })
  b.jopts.noChangelog = true
  const n = b.jira.calls.length
  const c = await b.content('ABC-1')
  assert.deepEqual(c.parts.slice(1).map((p) => p.text), all.slice(5).map((x) => x.body.content[0].content[0].text))
  const pages = callsSince(b, n).filter((u) => u.includes('/comment'))
  assert.equal(pages.length, 1)
  assert.equal(new URL(pages[0]).searchParams.get('startAt'), '5')
  await b.h.stop()
})

test('caps: description 10,000, a comment 4,000, at most 50,000 in all with the first part kept', () => {
  const raw = { fields: { reporter: person('r', 'R'), created: '2026-10-01T00:00:00.000+0000', description: adf('d'.repeat(30000)), comment: { comments: Array.from({ length: 12 }, (_, i) => comment(i + 1, { text: 'c'.repeat(9000), author: person(ME, 'Me') })) } } }
  const parts = issueParts(raw, ME)
  assert.equal(parts.length, 11, 'description + the last 10')
  assert.equal(parts[0].text.length, CAPS.description)
  for (const p of parts.slice(1)) assert.equal(p.text.length, CAPS.comment)
  assert.ok(parts.slice(1).every((p) => p.self))
  assert.ok(parts.reduce((s, p) => s + p.text.length, 0) <= CAPS.total)
  // The cut itself: the oldest after the first go whole, the first stays.
  const fit = fitParts([{ text: 'a'.repeat(20) }, { text: 'b'.repeat(20) }, { text: 'c'.repeat(20) }, { text: 'd'.repeat(20) }], 50)
  assert.deepEqual(fit.map((p) => p.text[0]), ['a', 'd'])
  const tight = fitParts([{ text: 'a'.repeat(30) }, { text: 'b'.repeat(30) }], 40)
  assert.equal(tight.reduce((s, p) => s + p.text.length, 0), 40)
  assert.equal(tight[0].text, 'a'.repeat(30), 'the first whole, the newest cut at its end')
  // from is one line of at most 120.
  const long = issueParts({ fields: { reporter: person('x', 'N'.repeat(300)), description: adf('hi') } }, ME)
  assert.equal(long[0].from.length, 120)
})

test('null: unknown id, a Done issue, not a string; no words is an answer with no parts, not null', async () => {
  const b = await polled({ project: { ...CONFIGURED, lanes: { done: true } } })
  assert.equal(await b.content('ABC-999'), null)
  assert.equal(await b.content('ABC-3'), null, 'Done is not in the feed')
  assert.equal(await b.content(42), null)
  const item = await itemOf(b, 'ABC-2')
  assert.deepEqual(await b.content('ABC-2'), { rev: item.rev, parts: [] }, 'no description, no comments: nothing to read, now')
  await b.h.stop()
})

test('null: not configured, signed out, rate limited at the poll', async () => {
  const none = boot({ project: {} })
  assert.equal(await none.content('ABC-1'), null)
  await none.h.stop()
  const b = await polled()
  b.h.S.error = 'refused'
  b.h.S.errorKind = 'auth'
  assert.equal(await b.content('ABC-1'), null)
  b.h.S.errorKind = 'rate'
  assert.equal(await b.content('ABC-1'), null)
  b.h.S.errorKind = 'network'
  assert.ok(await b.content('ABC-1'), 'another error does not stop it')
  await b.h.stop()
})

test('a 429 on a content read: null, no read again before Retry-After, the poll state untouched', async () => {
  let t = NOW
  let limited = false
  const routes = (url) => (limited && /\/issue\/ABC-1\?/.test(url) ? new Response(JSON.stringify({}), { status: 429, headers: { 'retry-after': '30' } }) : undefined)
  const b = await polled({ jira: { routes }, now: () => t })
  limited = true
  assert.equal(await b.content('ABC-1'), null)
  assert.equal(b.h.S.error, null)
  assert.equal(b.h.S.errorKind, null)
  limited = false
  const n = b.jira.calls.length
  t += 20000
  assert.equal(await b.content('ABC-1'), null, 'within Retry-After')
  assert.equal(b.jira.calls.length, n, 'no request')
  t += 11000
  assert.ok(await b.content('ABC-1'))
  await b.h.stop()
})

test('rev: a fresher issue than the feed told answers null', async () => {
  const jira = {}
  const b = await polled({ jira })
  jira.issues = { 'ABC-1': abc1((f) => (f.updated = '2026-11-02T11:59:00.000+0000')) }
  assert.equal(await b.content('ABC-1'), null)
  await b.h.stop()
})

test('one at a time and 30 a minute, nothing queued: past it null', async () => {
  let release
  let slow = false
  const routes = async (url) => {
    if (slow && /\/issue\/ABC-1\?/.test(url)) await new Promise((r) => (release = r))
    return undefined
  }
  const b = await polled({ jira: { routes } })
  slow = true
  const first = b.content('ABC-1')
  await new Promise((r) => setTimeout(r, 10))
  assert.equal(await b.content('ABC-1'), null, 'busy')
  release()
  assert.ok(await first)
  slow = false
  // 1 started above; 29 more fit in the minute (the clock stands still), the 31st does not.
  for (let i = 0; i < 29; i++) assert.ok(await b.content('ABC-1'), `call ${i + 2}`)
  assert.equal(await b.content('ABC-1'), null, 'too many a minute')
  await b.h.stop()
})

test('past the deadline: null, and the next call runs', async () => {
  let hang = false // the poll reads ABC-1 too: hang only the content read
  const routes = async (url, init) => {
    if (hang && /\/issue\/ABC-1\?/.test(url)) {
      await new Promise((resolve, reject) => init.signal.addEventListener('abort', () => reject(init.signal.reason)))
    }
    return undefined
  }
  const b = await polled({ jira: { routes }, contentWaitMs: 50 })
  hang = true
  const t0 = Date.now()
  assert.equal(await b.content('ABC-1'), null)
  assert.ok(Date.now() - t0 < 1000)
  hang = false
  await new Promise((r) => setTimeout(r, 10))
  assert.ok(await b.content('ABC-1'), 'the aborted read freed the slot')
  await b.h.stop()
})

test('pictures: the newest 4 image attachments, each at most 700 KiB, the type the bytes are, copied; a bad one dropped alone', async () => {
  const att = (id, created, o = {}) => ({ id: String(id), filename: `p${id}.png`, mimeType: o.mime || 'image/png', size: o.size === undefined ? 200 : o.size, created: `2026-10-${created}T10:00:00.000+0000`, author: person('a', 'A') })
  const attachments = [att(1, 10), att(2, 11), att(3, 12, { mime: 'image/png' }), att(4, 13), att(5, 14, { size: 800 * 1024 }), att(6, 15, { mime: 'image/svg+xml' }), att(7, 16), att(8, 17)]
  const bytes = { 1: wholePicture('png', 200), 2: picture('png', 200), 3: wholePicture('jpeg', 200), 4: Buffer.from('not a picture at all, just text'), 5: wholePicture('png', 200), 6: Buffer.from('<svg/>'), 7: wholePicture('gif', 200), 8: wholePicture('webp', 200) }
  const raw = abc1((f) => (f.attachment = attachments))
  const b = await polled({ jira: { issues: { 'ABC-1': raw }, attachments: bytes } })
  const c = await b.content('ABC-1')
  assert.ok(c.parts.length, 'the text still comes')
  // Newest raster and in size: 8, 7, 4 (not a picture: dropped), 3 (a jpeg sent as png: the bytes win); 5 is too big, 6
  // is SVG; 2 and 1 are past the 4 chosen.
  assert.deepEqual(c.images.map((i) => [i.name, i.mime]), [['p8.png', 'image/webp'], ['p7.png', 'image/gif'], ['p3.png', 'image/jpeg']])
  for (const i of c.images) {
    assert.ok(i.bytes instanceof Uint8Array)
    assert.equal(i.bytes.byteLength, 200)
    assert.equal(i.bytes.buffer.byteLength, 200, 'its own buffer, not a view on the pool')
  }
  await b.h.stop()
})

test('the setting: off answers null and leaves features; a change forces a sync, another setting does not', async () => {
  const b = await polled()
  const syncs = () => b.ctx.emitted.filter((e) => e.service === 'inbox-feed' && e.event === 'sync').length
  const s0 = syncs()
  await b.ctx.changeSettings({ ...CONFIGURED, shareFullItems: false })
  assert.equal(syncs(), s0 + 1)
  assert.deepEqual(await b.features(), [])
  assert.equal(await b.content('ABC-1'), null)
  await b.ctx.changeSettings({ ...CONFIGURED, shareFullItems: false, pollMinutes: 5 })
  assert.equal(syncs(), s0 + 1, 'no sync for another setting (the state is the same)')
  await b.ctx.changeSettings({ ...CONFIGURED, shareFullItems: true, pollMinutes: 5 })
  assert.equal(syncs(), s0 + 2)
  assert.deepEqual(await b.features(), ['content'])
  await b.h.stop()
})

test('a 429 on a picture: the text still comes, and no content read before Retry-After', async () => {
  let t = NOW
  const raw = abc1((f) => (f.attachment = [{ id: '9', filename: 'p.png', mimeType: 'image/png', size: 100, created: '2026-10-20T10:00:00.000+0000', author: person('a', 'A') }]))
  const routes = (url) => (/\/attachment\/content\/9$/.test(url) ? new Response('{}', { status: 429 }) : undefined)
  const b = await polled({ jira: { issues: { 'ABC-1': raw }, routes }, now: () => t })
  const c = await b.content('ABC-1')
  assert.ok(c.parts.length && !('images' in c))
  const n = b.jira.calls.length
  t += 30000
  assert.equal(await b.content('ABC-1'), null, 'within the 60 s of a 429 without Retry-After')
  assert.equal(b.jira.calls.length, n)
  assert.equal(b.h.S.error, null)
  await b.h.stop()
})

test('pictures checked at both ends: a truncated one is dropped alone', async () => {
  const att = (id, created) => ({ id: String(id), filename: `p${id}.png`, mimeType: 'image/png', size: 300, created: `2026-10-${created}T10:00:00.000+0000`, author: person('a', 'A') })
  const cutOff = (buf) => buf.subarray(0, buf.length - 5)
  const bytes = { 1: wholePicture('png', 300), 2: cutOff(wholePicture('png', 300)), 3: cutOff(wholePicture('jpeg', 300)), 4: wholePicture('jpeg', 300) }
  const raw = abc1((f) => (f.attachment = [att(1, 10), att(2, 11), att(3, 12), att(4, 13)]))
  const b = await polled({ jira: { issues: { 'ABC-1': raw }, attachments: bytes } })
  const c = await b.content('ABC-1')
  assert.deepEqual(c.images.map((i) => i.name), ['p4.png', 'p1.png'])
  assert.ok(c.parts.length)
  // The check itself, each type at both ends.
  for (const t of ['png', 'jpeg', 'gif', 'webp']) {
    assert.ok(isWhole(wholePicture(t, 100)), t)
    assert.ok(!isWhole(picture(t, 100)), `${t} without its end`)
  }
  const w = wholePicture('webp', 100)
  assert.ok(!isWhole(w.subarray(0, 90)), 'webp shorter than its RIFF size')
  await b.h.stop()
})


test('a failure logs a fixed category and the status, never the API body', async () => {
  let fail = false
  const routes = (url) => (fail && /\/issue\/ABC-1\?/.test(url) ? new Response(JSON.stringify({ errorMessages: ['SECRET-BODY from the server'] }), { status: 500 }) : undefined)
  const b = await polled({ jira: { routes } })
  fail = true
  assert.equal(await b.content('ABC-1'), null)
  const lines = b.ctx.logs.map((l) => l[1])
  assert.ok(!lines.some((l) => l.includes('SECRET-BODY')), lines.join('\n'))
  assert.ok(lines.some((l) => /^content of ABC-1: http 500$/.test(l)), lines.join('\n'))
  await b.h.stop()
})

test('a comment newer than the issue read (added between the two requests) answers null', async () => {
  const all = Array.from({ length: 12 }, (_, i) => comment(i + 1))
  const raw = abc1((f) => (f.comment = { comments: all.slice(0, 2), total: 12 }))
  const jopts = { issues: { 'ABC-1': raw }, comments: { 'ABC-1': all } }
  const b = await polled({ jira: jopts })
  assert.ok(await b.content('ABC-1'), 'the comments are older than updated')
  jopts.comments['ABC-1'] = [...all.slice(0, 11), { ...comment(12), created: '2026-11-02T11:00:00.000+0000' }]
  assert.equal(await b.content('ABC-1'), null, 'a new comment')
  // An old comment edited after the issue read: its `updated` counts, not its `created`.
  jopts.comments['ABC-1'] = [...all.slice(0, 11), { ...comment(12), updated: '2026-11-01T09:15:00.001Z' }]
  assert.equal(await b.content('ABC-1'), null, 'an edited comment')
  // Stamped the same instant as the issue's updated (Jira bumps the issue with the comment): still answers.
  jopts.comments['ABC-1'] = [...all.slice(0, 11), { ...comment(12), updated: '2026-11-01T09:15:00.000Z' }]
  assert.ok(await b.content('ABC-1'), 'the same instant')
  await b.h.stop()
})

test('the call\'s requests are aborted once it answers (nothing of it runs on)', async () => {
  let sig = null
  const routes = (url, init) => {
    if (/\/issue\/ABC-1\?/.test(url)) sig = init.signal
    return undefined
  }
  const b = await polled({ jira: { routes } })
  sig = null
  assert.ok(await b.content('ABC-1'))
  assert.ok(sig, 'the content read was seen')
  assert.equal(sig.aborted, true)
  await b.h.stop()
})

test('after a 429 on one picture, no other picture is downloaded', async () => {
  const att = (id, created) => ({ id: String(id), filename: `p${id}.png`, mimeType: 'image/png', size: 100, created: `2026-10-${created}T10:00:00.000+0000`, author: person('a', 'A') })
  const raw = abc1((f) => (f.attachment = [att(1, 10), att(2, 11), att(3, 12), att(4, 13)]))
  const routes = async (url) => {
    if (/\/attachment\/content\/4$/.test(url)) return new Response('{}', { status: 429 })
    if (/\/attachment\/content\/\d$/.test(url)) await new Promise((r) => setTimeout(r, 30))
    return undefined
  }
  const b = await polled({ jira: { issues: { 'ABC-1': raw }, routes, attachments: { 1: wholePicture('png', 100), 2: wholePicture('png', 100), 3: wholePicture('png', 100), 4: wholePicture('png', 100) } } })
  await b.content('ABC-1')
  const asked = b.jira.calls.map((c) => c.url).filter((u) => /\/attachment\/content\//.test(u)).map((u) => u.split('/').pop())
  assert.ok(!asked.includes('1'), `asked ${asked.join(',')}`)
  await b.h.stop()
})

test('content reads the image cache but never writes it', async () => {
  const fs = require('node:fs')
  const path = require('node:path')
  const raw = abc1((f) => (f.attachment = [{ id: '7', filename: 'p.png', mimeType: 'image/png', size: 100, created: '2026-10-20T10:00:00.000+0000', author: person('a', 'A') }]))
  const b = await polled({ jira: { issues: { 'ABC-1': raw }, attachments: { 7: wholePicture('png', 100) } } })
  const c = await b.content('ABC-1')
  assert.equal(c.images.length, 1)
  await new Promise((r) => setTimeout(r, 20))
  const dir = path.join(b.ctx.dataDir, 'images')
  assert.deepEqual(fs.existsSync(dir) ? fs.readdirSync(dir) : [], [])
  await b.h.stop()
})

test('the rev is the one the feed last told, not one the view holds but Inbox was never told', async () => {
  const b = await polled()
  const told = (await itemOf(b, 'ABC-1')).rev
  // The view moves on (a rebuild) before the feed's next event: content still answers for the told rev.
  for (const l of b.h.S.view.lanes) for (const r of l.rows) if (r.issue.key === 'ABC-1') r.issue = { ...r.issue, updated: '2026-11-02T11:30:00.000+0000' }
  const c = await b.content('ABC-1')
  assert.ok(c, 'answers for the told rev')
  assert.equal(c.rev, told)
  await b.h.stop()
})

test('a stalled start holds no caller past the deadline, and only one takes the slot', async () => {
  const jira = fakeJira({})
  const ctx = fakeCtx({ project: CONFIGURED, triage: fakeTriage() })
  let release
  const stall = new Promise((r) => (release = r))
  const get = ctx.storage.get.bind(ctx.storage)
  ctx.storage.get = async (k) => (k === 'ui' ? stall.then(() => get(k)) : get(k))
  const h = host._start(ctx, { setInterval: () => 0, clearInterval: () => {}, fetch: jira.fetch, now: () => NOW, setTimeout: () => 0, clearTimeout: () => {}, platform: 'linux', cliWaitMs: 2000, imageWaitMs: 0, overlaySettleMs: 10, contentWaitMs: 50 })
  const content = (id) => ctx.callService('inbox-feed', 'content', [id])
  const t0 = Date.now()
  const timeout = new Promise((r) => setTimeout(() => r('held'), 1000))
  const got = await Promise.race([Promise.all([content('ABC-1'), content('ABC-1'), content('ABC-1')]), timeout])
  assert.deepEqual(got, [null, null, null])
  assert.ok(Date.now() - t0 < 500, `took ${Date.now() - t0} ms`)
  release()
  await h.ready
  await h.stop()
})

test('refusals that need no state spend none of the limiter\'s starts', async () => {
  const b = await polled()
  for (let i = 0; i < 40; i++) assert.equal(await b.content('ABC-999'), null)
  assert.ok(await b.content('ABC-1'), 'the 30 a minute are still there')
  await b.h.stop()
})

test('refusals that need state spend none of the limiter\'s starts once the state is loaded', async () => {
  const b = await polled()
  b.h.S.error = 'Jira refused the token'
  b.h.S.errorKind = 'auth'
  for (let i = 0; i < 30; i++) assert.equal(await b.content('ABC-1'), null)
  b.h.S.error = null
  b.h.S.errorKind = null
  assert.ok(await b.content('ABC-1'), 'the recovered call reads')
  await b.h.stop()
})
