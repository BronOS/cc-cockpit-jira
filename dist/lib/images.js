'use strict'
// The reader's images: which image attachments are downloaded and inlined, the size budget, the
// on-disk cache, and the bounded wait when an issue is opened.
//
// The reviewer's HTML mode takes images as `assets` at call time only (`[{ id, name, mime,
// dataUrl }]`: png, jpeg, gif, webp; each dataUrl at most 1,000,000 chars, all of them at most
// 8 MiB, at most 30). The plugin stays under that with room to spare:
// - at most 15 images an issue, the newest attachments first (the old connector's rule: a thread
//   of screenshots gets heavy, and the latest ones are what the discussion is about);
// - each at most 700 KiB raw (716,800 bytes, so its base64 dataUrl is at most 955,759 chars);
//   a bigger one is a link to the attachment in Jira (no image scaling in a plain JS host);
// - all dataUrls together at most 7.5 MiB (7,864,320 chars), below the 8 MiB cap;
// - the wait for downloads is bounded (10 s an open): what is not there by then is a link this
//   time. Downloads already running finish in the background into the cache (each one bounded
//   by the request's own timeout), so the next open has them; none starts after the wait.
// The bytes are checked against the image formats themselves (magic numbers), not the type Jira
// claims: an SVG or an HTML page saved as `x.png` is never handed on as an image.

const fs = require('node:fs')
const path = require('node:path')
const crypto = require('node:crypto')

const RASTER = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp'])
const MAX_IMAGES = 15
const MAX_IMAGE_BYTES = 700 * 1024
const MAX_TOTAL_CHARS = 7.5 * 1024 * 1024
const MAX_DATAURL_CHARS = 1000000 // the reviewer's cap for one asset
const WAIT_MS = 10000
const CONCURRENCY = 3
const CACHE_MAX_FILES = 300
const CACHE_MAX_BYTES = 64 * 1024 * 1024

/** The length of the dataUrl a picture of `bytes` bytes becomes (`data:<mime>;base64,` + base64). */
function dataUrlLength(bytes, mime = 'image/jpeg') {
  return `data:${mime};base64,`.length + 4 * Math.ceil(bytes / 3)
}

/** Whether an attachment is a picture type worth fetching (no SVG: it is a document, not pixels). */
function isRaster(att) {
  return Boolean(att) && RASTER.has(att.mime)
}

/**
 * Which image attachments to download: `wanted` (newest first), and `links` (pictures shown as a
 * link: over the per-image size, past the count, or past the total budget). An attachment whose
 * size Jira did not give is budgeted at the per-image maximum (the download enforces it).
 *
 * @param {{ id: string, mime: string, size: number|null, created: number }[]} attachments
 */
function selectImages(attachments, o = {}) {
  const max = o.max || MAX_IMAGES
  const maxBytes = o.maxBytes || MAX_IMAGE_BYTES
  const budget = o.totalChars || MAX_TOTAL_CHARS
  const pics = (attachments || []).filter(isRaster).sort((x, y) => (y.created || 0) - (x.created || 0) || Number(y.id) - Number(x.id))
  const wanted = []
  const links = []
  let total = 0
  for (const a of pics) {
    const bytes = a.size === null || a.size === undefined ? maxBytes : a.size
    const chars = dataUrlLength(bytes, a.mime)
    if (bytes > maxBytes || wanted.length >= max || total + chars > budget) {
      links.push(a)
      continue
    }
    wanted.push(a)
    total += chars
  }
  return { wanted, links }
}

/** The image type of the bytes (png, jpeg, gif, webp), or null for anything else. */
function sniff(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 12) return null
  if (buf[0] === 0x89 && buf.toString('latin1', 1, 4) === 'PNG' && buf[4] === 0x0d && buf[5] === 0x0a) return 'image/png'
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'image/jpeg'
  const head = buf.toString('latin1', 0, 6)
  if (head === 'GIF87a' || head === 'GIF89a') return 'image/gif'
  if (buf.toString('latin1', 0, 4) === 'RIFF' && buf.toString('latin1', 8, 12) === 'WEBP') return 'image/webp'
  return null
}

/**
 * Whether a picture's bytes are whole, checked at the end as well as the start (the magic number alone
 * passed a truncated PNG, which a model then described as "a black screen"): PNG ends with its IEND
 * chunk, JPEG with the EOI marker FF D9, GIF with the trailer 3B, and WebP's RIFF size field is the
 * length minus 8. Used where bytes are handed to another plugin (the inbox feed's content).
 */
function isWhole(buf) {
  const mime = sniff(buf)
  if (!mime) return false
  const n = buf.length
  if (mime === 'image/png') return n >= 20 && buf.toString('hex', n - 8) === '49454e44ae426082'
  if (mime === 'image/jpeg') return buf[n - 2] === 0xff && buf[n - 1] === 0xd9
  if (mime === 'image/gif') return buf[n - 1] === 0x3b
  return buf.readUInt32LE(4) === n - 8
}

/** `{ mime, dataUrl }` of the bytes when they are a picture, else null. */
function toDataUrl(buf) {
  const mime = sniff(buf)
  if (!mime) return null
  return { mime, dataUrl: `data:${mime};base64,${buf.toString('base64')}` }
}

/** The asset id an attachment's image gets (the reviewer's `asset:<id>`; letters and digits only). */
function assetId(attachmentId) {
  return `att${attachmentId}`
}

/**
 * The downloaded originals, one file per attachment under `dir`, for one site (attachment ids are
 * per site, and the data folder is per project, whose site setting can change). Bounded: at most
 * 300 files and 64 MiB; the least recently used go first. A read refreshes the file's time.
 */
function imageCache(dir, site, limits = {}) {
  const prefix = crypto.createHash('sha256').update(String(site)).digest('hex').slice(0, 12)
  const maxFiles = limits.maxFiles || CACHE_MAX_FILES
  const maxBytes = limits.maxBytes || CACHE_MAX_BYTES
  const fileOf = (id) => {
    if (!/^[0-9]{1,20}$/.test(String(id))) throw new Error('an attachment id is digits only')
    return path.join(dir, `${prefix}-${id}.img`)
  }
  let chain = Promise.resolve()
  return {
    dir,
    async get(id) {
      const file = fileOf(id)
      try {
        const buf = await fs.promises.readFile(file)
        const t = new Date()
        await fs.promises.utimes(file, t, t).catch(() => {})
        return buf
      } catch {
        return null
      }
    },
    put(id, buf) {
      const file = fileOf(id)
      chain = chain
        .then(async () => {
          await fs.promises.mkdir(dir, { recursive: true, mode: 0o700 })
          const tmp = `${file}.${process.pid}.tmp`
          await fs.promises.writeFile(tmp, buf, { mode: 0o600 })
          await fs.promises.rename(tmp, file)
          await prune(dir, maxFiles, maxBytes)
        })
        .catch(() => {})
      return chain
    },
    flush: () => chain,
  }
}

/** The oldest files go until at most `maxFiles` and `maxBytes` are left. */
async function prune(dir, maxFiles, maxBytes) {
  const names = (await fs.promises.readdir(dir)).filter((n) => n.endsWith('.img'))
  const files = []
  for (const n of names) {
    try {
      const st = await fs.promises.stat(path.join(dir, n))
      files.push({ file: path.join(dir, n), size: st.size, at: st.mtimeMs })
    } catch {
      // Gone meanwhile.
    }
  }
  files.sort((a, b) => b.at - a.at)
  let total = 0
  for (let i = 0; i < files.length; i++) {
    total += files[i].size
    if (i >= maxFiles || total > maxBytes) await fs.promises.unlink(files[i].file).catch(() => {})
  }
}

/**
 * The assets of an open: cached images at once, the others downloaded (at most 3 at a time) until
 * `waitMs` passes. Resolves with `{ assets, byAttachment, late, failed }`: `assets` in `wanted`'s
 * order (newest first) within the total budget, `byAttachment` attachment id -> asset id, `late`
 * how many were not there in time, `failed` `[{ id, message }]`. Never rejects.
 *
 * @param {object} o
 * @param {object[]} o.wanted selectImages' `wanted`
 * @param {((att: object, signal: AbortSignal) => Promise<Buffer>) | null} o.download null: the cache only (Jira is unreachable)
 * @param {ReturnType<typeof imageCache>} o.cache
 * @param {number} [o.waitMs]
 * @param {AbortSignal} [o.signal] the host's stop
 * @param {number} [o.totalChars] all dataUrls together at most this (default and maximum MAX_TOTAL_CHARS;
 *   the `jira` service passes a smaller one when another plugin embeds the issue beside its own pictures)
 * @param {boolean} [o.keepBytes] each asset also carries `bytes`, the checked Buffer (the inbox feed's
 *   `content` hands on bytes, not a data URL)
 */
async function gatherImages(o) {
  const waitMs = o.waitMs === undefined ? WAIT_MS : o.waitMs
  const budget = Math.min(MAX_TOTAL_CHARS, o.totalChars === undefined ? MAX_TOTAL_CHARS : o.totalChars)
  const got = new Map() // attachment id -> Buffer
  const failed = []
  const todo = []
  for (const a of o.wanted) {
    const buf = await o.cache.get(a.id)
    if (buf) got.set(a.id, buf)
    else todo.push(a)
  }
  let late = false
  if (todo.length && o.download) {
    let next = 0
    const worker = async () => {
      // None starts after the wait: a link this time, and the next open tries again.
      while (next < todo.length && !late && !(o.signal && o.signal.aborted)) {
        const a = todo[next++]
        try {
          const buf = await o.download(a, o.signal)
          if (!sniff(buf)) throw new Error('not a png, jpeg, gif or webp picture')
          await o.cache.put(a.id, buf)
          if (!late) got.set(a.id, buf)
        } catch (e) {
          if (!late) failed.push({ id: a.id, message: e && e.message ? e.message : String(e) })
        }
      }
    }
    const all = Promise.all(Array.from({ length: Math.min(CONCURRENCY, todo.length) }, worker))
    let timer
    const wait = new Promise((resolve) => {
      timer = setTimeout(resolve, waitMs)
      if (timer && typeof timer.unref === 'function') timer.unref()
    })
    await Promise.race([all, wait])
    clearTimeout(timer)
    late = true
  }
  const assets = []
  const byAttachment = new Map()
  let total = 0
  for (const a of o.wanted) {
    const buf = got.get(a.id)
    if (!buf) continue
    const d = toDataUrl(buf)
    if (!d || d.dataUrl.length > MAX_DATAURL_CHARS || total + d.dataUrl.length > budget) continue
    total += d.dataUrl.length
    const id = assetId(a.id)
    assets.push({ id, name: a.name, mime: d.mime, dataUrl: d.dataUrl, ...(o.keepBytes ? { bytes: buf } : {}) })
    byAttachment.set(a.id, id)
  }
  const missing = o.wanted.filter((a) => !got.has(a.id) && !failed.some((f) => f.id === a.id)).length
  return { assets, byAttachment, late: o.download ? missing : 0, failed }
}

module.exports = {
  RASTER,
  MAX_IMAGES,
  MAX_IMAGE_BYTES,
  MAX_TOTAL_CHARS,
  MAX_DATAURL_CHARS,
  WAIT_MS,
  dataUrlLength,
  isRaster,
  selectImages,
  sniff,
  isWhole,
  toDataUrl,
  assetId,
  imageCache,
  gatherImages,
}
