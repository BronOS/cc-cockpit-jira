// cc-cockpit overlay kit 0.2.0. Copied from kit/src/frame-height.js by scripts/build-kit.mjs; do not edit.
// The Original frame's one script (kit/dist/cc-kit-frame.js, a classic script loaded by the frame document by its exact
// URL; original.mjs explains the walls). It reads no part of the mail: it measures the document's height and posts
// { type: 'cc-kit.frame-height', height } to the page at most once per animation frame, only when the height changed.
// The page takes it only from this frame's window, as a finite number, and clamps it (original-frame.mjs).
//
// It settles. A mail sized by the frame's own height (`calc(3000px - 100vh)`, a min-height media pair) would make the
// frame flip between two heights for ever: each report resizes the frame, which changes the document. So a height
// that returns to the one reported before the last stops the reports, at the larger of the two (nothing is cut; the
// rest is the paper's white). A mail that grows with the frame (`height: calc(100% + 10px)`) stops after
// MAX_REPORTS. A folded part the person opens or closes is new content: it starts the count again.
;(() => {
  'use strict'
  const MAX = 20000
  const MAX_REPORTS = 40
  let last = -1
  let before = -1
  let reports = 0
  let settled = false
  let queued = false
  const report = (height) => {
    before = last
    last = height
    reports++
    window.parent.postMessage({ type: 'cc-kit.frame-height', height }, '*')
  }
  const measure = () => {
    queued = false
    if (settled) return
    const root = document.documentElement
    const body = document.body
    if (!root) return
    // The content's own height (the root's box, not the viewport) plus a horizontal scrollbar's height when one shows.
    const bar = Math.max(0, window.innerHeight - root.clientHeight)
    const height = Math.min(MAX, Math.ceil(Math.max(root.getBoundingClientRect().height, body ? body.scrollHeight : 0) + bar))
    if (height === last) return
    if (height === before) {
      // Back to the height before the last: the layout follows the frame's own size. Stop at the larger one.
      settled = true
      if (height > last) report(height)
      return
    }
    if (reports >= MAX_REPORTS) {
      settled = true
      return
    }
    report(height)
  }
  const later = () => {
    if (queued || settled) return
    queued = true
    window.requestAnimationFrame(measure)
  }
  const watch = new ResizeObserver(later)
  watch.observe(document.documentElement)
  if (document.body) watch.observe(document.body)
  // Pictures loading change the height without always resizing the root first.
  document.addEventListener('load', later, true)
  // A folded part opened or closed: new content, so a new count (a settled frame measures again).
  document.addEventListener(
    'toggle',
    () => {
      settled = false
      reports = 0
      before = -1
      later()
    },
    true
  )
  window.addEventListener('load', later)
  later()
})()
