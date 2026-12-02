'use strict'
// The `jira` service (v1) other plugins of the project call (design "The jira service"): the pure
// parts. The host (dist/host.js) wires them to its cache, its client and the issue view.
//
// - Methods: `site()`, `issue(key, { maxAgeMs? })`, `document(key, { maxHtmlBytes?, maxImages?,
//   maxImageChars?, waitMs? })`. Arguments come from another plugin, so every one is checked here:
//   the key must have the PROJ-123 shape (it goes into a Jira URL path), options are clamped to
//   the plugin's own budgets (a caller can only ask for less).
// - Bounded: a service call is a plain call inside the plugin host, with no rate or size limit
//   from the app (`ccc guide api`, services: "a provider that must protect itself counts and caps
//   its own callers"). So lookups that need Jira run at most 2 at a time and 30 a minute, documents
//   1 at a time and 6 a minute; a call past that is refused at once (no long queue), and the answer
//   of a lookup is cached (TTL) so a mail plugin asking about the same key every poll costs nothing.
// - Results are plain data (the registry copies them with structuredClone). Errors are thrown as
//   `jira: <why>`; nothing here ever carries the token (the client's messages never do either).
// - `openIssue(key, { reply?, from? })` (from 0.11.0): `from` is the mail a window is opened for
//   (`{ source, id, why, at }`, checked by fromOption below). It is taken only from the plugin it names
//   (`source` equals the caller the app names), and anything wrong in it is ignored: the issue opens as
//   without it, never an error. `site()` answers `openFrom: true` and openIssue `{ opened: true, from: true }`
//   when it took `from` (plus `focused: true` when a window of the same item was open and only came to the front:
//   the caller's item is the one it opened before, with the type data it had then), so a caller tells an older Jira
//   (which ignores the key) from this one. Windows opened
//   for another plugin count against this plugin's overlay limits (3 open, 10 started a minute): a refusal
//   rejects, and the caller (Gmail) opens its own window instead.

const { issueKey } = require('./util')

const LIMITS = {
  lookup: { concurrency: 2, perMinute: 30, queue: 20, what: 'issue lookups' },
  document: { concurrency: 1, perMinute: 6, queue: 3, what: 'issue documents' },
  // The inbox feed's `content(id)`: one at a time, 30 a minute, nothing waits. The
  // caller (the summariser) asks one item at a time and retries a busy answer later, so a queue would
  // only hold calls past their 20 s deadline.
  content: { concurrency: 1, perMinute: 30, queue: 0, what: 'full items' },
}
// How old an answer `issue()` may be: the caller's maxAgeMs, clamped. The default is a bit more
// than the default poll interval (3 min), so a project that polls finds most keys in the poll.
const MAX_AGE = { def: 300000, min: 15000, max: 3600000 }
const NEGATIVE_MS = 300000 // a key Jira does not know (or hides) is not asked again for 5 min
const LOOKUP_CACHE = 300
const KEY_MAX = 64

const FROM_ID_MAX = 200
const FROM_WHY_MAX = 120
const FROM_SOURCE_MAX = 100
// A plugin id: dot-separated lower-case words (`bronos.gmail`), as the app names a caller.
const PLUGIN_ID = /^[a-z0-9][a-z0-9-]*(\.[a-z0-9][a-z0-9-]*)+$/
// Plain text on one line: no control characters (a newline included), no line or paragraph separator, and no bidi
// or invisible formatting (the Arabic letter mark included), which could make the banner read as something other
// than what it says.
const NOT_PLAIN = /[\u0000-\u001f\u007f-\u009f\u061c\u200b-\u200f\u2028-\u202e\u2060-\u2069\ufeff]/

/**
 * The `from` of an `openIssue` call: `{ source, id, why, at }` when every piece is right and `source` is the
 * calling plugin, else null (the caller's words: the window then opens as a plain one). Nothing is cut: a `why` over
 * the limit is refused, so the banner never shows less than the caller meant; only leading and trailing spaces are
 * trimmed.
 * @param {unknown} value the caller's `from`
 * @param {string} caller the plugin the app names as the caller (`ctx.services.caller()`)
 */
function fromOption(value, caller) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  const { source, id, why, at } = value
  if (typeof source !== 'string' || source.length > FROM_SOURCE_MAX || !PLUGIN_ID.test(source) || source !== caller) return null
  if (typeof id !== 'string' || id.length < 1 || id.length > FROM_ID_MAX) return null
  if (typeof why !== 'string' || !why.trim() || why.length > FROM_WHY_MAX || NOT_PLAIN.test(why)) return null
  if (typeof at !== 'number' || !Number.isFinite(at) || at <= 0) return null
  return { source, id, why: why.trim(), at }
}

/** The issue key of a service argument (`ABC-123`, upper-cased), or null: strings only, bounded. */
function serviceKey(value) {
  if (typeof value !== 'string' || !value || value.length > KEY_MAX) return null
  return issueKey(value)
}

function checkKey(value) {
  const k = serviceKey(value)
  if (!k) throw new Error('jira: not an issue key (the PROJ-123 shape)')
  return k
}

function clampInt(v, def, lo, hi) {
  if (v === undefined || v === null) return def
  const n = Math.floor(Number(v))
  if (!Number.isFinite(n)) return def
  return Math.min(hi, Math.max(lo, n))
}

function options(o) {
  if (o === undefined || o === null) return {}
  if (typeof o !== 'object' || Array.isArray(o)) throw new Error('jira: the options are an object')
  return o
}

/** `issue()`'s options: `{ maxAgeMs }`. */
function issueOptions(o) {
  const x = options(o)
  return { maxAgeMs: clampInt(x.maxAgeMs, MAX_AGE.def, MAX_AGE.min, MAX_AGE.max) }
}

/**
 * `document()`'s options, each at most the plugin's own budget (images.js, document.js): a caller
 * that embeds the issue beside its own content asks for less room.
 * @param {object} o the caller's options
 * @param {{ html: number, images: number, imageChars: number, waitMs: number }} max
 */
function documentOptions(o, max) {
  const x = options(o)
  const out = {
    maxHtmlBytes: clampInt(x.maxHtmlBytes, max.html, 20000, max.html),
    maxImages: clampInt(x.maxImages, max.images, 0, max.images),
    maxImageChars: clampInt(x.maxImageChars, max.imageChars, 0, max.imageChars),
  }
  if (x.waitMs !== undefined) out.waitMs = clampInt(x.waitMs, max.waitMs, 0, max.waitMs)
  return out
}

/**
 * At most `concurrency` running and `perMinute` started in any 60 s; up to `queue` calls wait for a
 * free slot, more are refused at once. `run(fn)` resolves or rejects with fn's outcome.
 */
function createLimiter(o) {
  const now = o.now || Date.now
  const starts = []
  const waiting = []
  let running = 0
  function refuse(text) {
    return Promise.reject(new Error(`jira: ${text}`))
  }
  function next() {
    while (running < o.concurrency && waiting.length) {
      const w = waiting.shift()
      start(w.fn).then(w.resolve, w.reject)
    }
  }
  function start(fn) {
    running++
    starts.push(now())
    return Promise.resolve()
      .then(fn)
      .finally(() => {
        running--
        next()
      })
  }
  return {
    run(fn) {
      const t = now()
      while (starts.length && t - starts[0] >= 60000) starts.shift()
      if (starts.length + waiting.length >= o.perMinute) return refuse(`too many ${o.what} (at most ${o.perMinute} a minute); try again in a minute`)
      if (running < o.concurrency) return start(fn)
      if (waiting.length >= o.queue) return refuse(`busy (${o.what}: ${o.concurrency} at a time, ${o.queue} waiting); try again shortly`)
      return new Promise((resolve, reject) => waiting.push({ fn, resolve, reject }))
    },
    get running() {
      return running
    },
  }
}

/** A bounded map, least recently set first out. */
function createTtlCache(max = LOOKUP_CACHE) {
  const m = new Map()
  return {
    get: (k) => m.get(k),
    set(k, v) {
      m.delete(k)
      m.set(k, v)
      while (m.size > max) m.delete(m.keys().next().value)
    },
    clear: () => m.clear(),
    get size() {
      return m.size
    },
  }
}

/**
 * What `issue()` answers about one issue, from its header fields (model.header).
 * @param {object} h model.header
 * @param {{ me: string, browse: string, lane: string|null, source: 'poll'|'fetch', at: number }} o
 */
function issueFacts(h, o) {
  return {
    key: h.key,
    summary: h.summary || '',
    status: h.status || '',
    // Jira's status category: new (To Do), indeterminate (In Progress), done.
    category: h.category,
    done: h.category === 'done',
    priority: h.priority || '',
    type: h.type || '',
    assignee: h.assignee || '',
    // Whether the signed-in Jira account is the assignee ("mine"); false while the account is unknown.
    mine: Boolean(o.me) && h.assigneeId === o.me,
    lane: o.lane || null,
    url: o.browse,
    updatedAt: h.updatedAt || 0,
    // Where the answer came from and when Jira said so: the last poll's search, or a fetch for this call.
    source: o.source,
    at: o.at,
  }
}

/** An error as the service throws it: `jira: <message>`, a fresh Error with the text only. */
function serviceError(e) {
  const m = e && e.message ? e.message : String(e)
  return new Error(m.startsWith('jira: ') ? m : `jira: ${m}`)
}

module.exports = { fromOption, FROM_ID_MAX, FROM_WHY_MAX, serviceKey, checkKey, issueOptions, documentOptions, createLimiter, createTtlCache, issueFacts, serviceError, LIMITS, MAX_AGE, NEGATIVE_MS, LOOKUP_CACHE, KEY_MAX }
