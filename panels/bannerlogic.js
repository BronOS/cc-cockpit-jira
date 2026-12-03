'use strict'
// The mail banner's small decisions (the issue window opened from a mail, panels/issue.js), kept free of the DOM so
// node:test can check them (test/document.test.js requires this file; panels/issue.html loads it as a classic script
// before issue.js, where these become globals).

// A `data-part` name as the host writes it (lib/document.js); anything else is never put in a selector.
const BANNER_PART = /^[a-z][a-z0-9-]{0,39}$/

/** How long ago the mail came, for a person: "just now", "5 min ago", "3 h ago", "2 days ago", else the date. */
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']

// The same words as the issue's dates (lib/document.js relTime; a test keeps them equal): "2h ago", "yesterday",
// "Nov 3".
function ageText(at, now) {
  if (typeof at !== 'number' || !Number.isFinite(at) || at <= 0) return ''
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

/**
 * The banner as the page draws it, from the host's `state.banner` (null: none): `{ why, age, link }`, `link` null
 * or `{ label, part }`. Only a well-formed banner is drawn; a target whose name is not a part name has no link.
 */
function bannerView(b, now) {
  if (!b || typeof b !== 'object' || typeof b.why !== 'string' || !b.why) return null
  const t = b.target && typeof b.target === 'object' && typeof b.target.part === 'string' && BANNER_PART.test(b.target.part) ? b.target : null
  return {
    why: b.why,
    age: ageText(b.at, now),
    link: t ? { label: t.kind === 'change' ? 'See the change ↓' : 'See the comment ↓', part: t.part } : null,
  }
}

/**
 * What a host message does to the drawer: `{ open: tab|undefined }`, `{ close: true }` or null. `select` (a Reply
 * draft, a Reply click elsewhere) opens it on that tab; `drawer` (the header's Ask) toggles it, on the last tab.
 */
function drawerAction(m, isOpen) {
  if (!m || typeof m !== 'object') return null
  if (m.type === 'select') return typeof m.tab === 'string' ? { open: m.tab } : null
  if (m.type === 'drawer') {
    if (m.toggle === true && isOpen) return { close: true }
    return { open: typeof m.tab === 'string' ? m.tab : undefined }
  }
  return null
}

if (typeof module !== 'undefined' && module.exports) module.exports = { ageText, bannerView, drawerAction, BANNER_PART }
