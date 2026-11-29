'use strict'
// The inbox feed's `content(id)` (docs/design.md, "Full items for other plugins"): an issue as the plain parts
// another plugin reads to summarise it. The pure parts; the host (dist/host.js) does the lean read
// (client.issue with `changelog: false, lastComments: 10`), the limits and the pictures.
//
// - Parts, oldest first: the description (by the reporter, at the creation), then the last 10
//   comments. No changelog: a status change says nothing the summary needs, and reading it costs pages.
// - Caps: the description 10,000 characters, a comment 4,000, each cut at its end; then the oldest
//   parts go whole until the total is at most 50,000, except the first one: the description is the
//   issue's opening and usually holds the ask, so it is the last thing to lose. With these caps a full
//   issue is 10,000 + 10 x 4,000 = 50,000 at most, so the drop is only the safety net.
// - `self`: written by the signed-in account, so the reader can tell "waiting for an answer" from
//   "asked something".
// - No text at all (no description, no comments with words): no parts, `{ rev, parts: [] }` (the host
//   answers it, pictures may still come): "nothing to read", so the caller uses the title at once.

const { adfToText } = require('./adf')
const { cut, oneLine, parseTime } = require('./util')

const CAPS = { description: 10000, comment: 4000, total: 50000, from: 120, comments: 10 }

/** One part: `{ from?, time?, text, self? }`, or null when it has no words. */
function part(text, author, time, me, max) {
  const t = cut(String(text || '').replace(/\r\n?/g, '\n').trim(), max)
  if (!t) return null
  const p = {}
  const name = author && typeof author.displayName === 'string' ? cut(oneLine(author.displayName), CAPS.from) : ''
  if (name) p.from = name
  const at = parseTime(time)
  if (at > 0) p.time = at
  p.text = t
  if (me && author && author.accountId === me) p.self = true
  return p
}

/**
 * The parts of an issue read lean (client.issue with `lastComments`): description, then the newest
 * comments oldest first, capped and fitted.
 * @param {object} raw the issue as Jira sent it
 * @param {string} me the signed-in accountId
 */
function issueParts(raw, me) {
  const f = (raw && raw.fields) || {}
  const parts = []
  const d = part(adfToText(f.description), f.reporter, f.created, me, CAPS.description)
  if (d) parts.push(d)
  const comments = ((f.comment && f.comment.comments) || [])
    .filter((c) => c && c.id != null)
    .sort((x, y) => parseTime(x.created) - parseTime(y.created) || Number(x.id) - Number(y.id))
    .slice(-CAPS.comments)
  for (const c of comments) {
    const p = part(adfToText(c.body), c.author, c.created, me, CAPS.comment)
    if (p) parts.push(p)
  }
  return fitParts(parts, CAPS.total)
}

/**
 * At most `total` characters of text: the oldest parts after the first go whole until it fits; when
 * the first and the newest alone are over, the newest is cut at its end.
 */
function fitParts(parts, total) {
  const size = (list) => list.reduce((n, p) => n + p.text.length, 0)
  if (size(parts) <= total) return parts
  const [first, ...rest] = parts
  while (rest.length > 1 && first.text.length + size(rest) > total) rest.shift()
  const out = [first, ...rest]
  let over = size(out) - total
  // Cut from the end of the newest first, then the first part, so the total holds whatever the caps were.
  for (let i = out.length - 1; i >= 0 && over > 0; i--) {
    const keep = Math.max(0, out[i].text.length - over)
    over -= out[i].text.length - keep
    out[i] = { ...out[i], text: out[i].text.slice(0, keep) }
  }
  return out.filter((p) => p.text)
}

module.exports = { issueParts, fitParts, CAPS }
