// cc-cockpit overlay kit 0.2.0. Copied from kit/src/frame-height.js by scripts/build-kit.mjs; do not edit.
// The Original frame's one script (kit/dist/cc-kit-frame.js, a classic script loaded by the frame document by its exact
// URL; original.mjs explains the walls). It reads no part of the mail: it measures the document's height and posts
// { type: 'cc-kit.frame-height', height } to the page at most once per animation frame, only when the height changed.
// The page takes it only from this frame's window, as a finite number, and clamps it (original-frame.mjs).
;(() => {
  'use strict'
  const MAX = 20000
  let last = -1
  let queued = false
  const measure = () => {
    queued = false
    const root = document.documentElement
    const body = document.body
    if (!root) return
    // The content's own height (the root's box, not the viewport) plus a horizontal scrollbar's height when one shows.
    const bar = Math.max(0, window.innerHeight - root.clientHeight)
    const height = Math.min(MAX, Math.ceil(Math.max(root.getBoundingClientRect().height, body ? body.scrollHeight : 0) + bar))
    if (height === last) return
    last = height
    window.parent.postMessage({ type: 'cc-kit.frame-height', height }, '*')
  }
  const later = () => {
    if (queued) return
    queued = true
    window.requestAnimationFrame(measure)
  }
  const watch = new ResizeObserver(later)
  watch.observe(document.documentElement)
  if (document.body) watch.observe(document.body)
  // Pictures loading and folded parts opening change the height without always resizing the root first.
  document.addEventListener('load', later, true)
  document.addEventListener('toggle', later, true)
  window.addEventListener('load', later)
  later()
})()
