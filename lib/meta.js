// Link/video metadata: fetched once when a note is enriched (oEmbed for
// YouTube/Vimeo, OpenGraph tags for everything else), with the thumbnail
// downloaded into data/uploads — so cards show real titles/previews without
// ever hitting the network again.
import { writeFile } from 'node:fs/promises'
import path from 'node:path'
import http from 'node:http'
import https from 'node:https'
import dns from 'node:dns'
import net from 'node:net'
import { createGunzip, createInflate, createBrotliDecompress } from 'node:zlib'
import { UPLOAD_DIR } from './store.js'

const FETCH_TIMEOUT_MS = 8000
const MAX_HTML = 1024 * 1024 // only scan the first 1 MB for meta tags
const MAX_THUMB = 5 * 1024 * 1024
const MAX_JSON = 256 * 1024
const MAX_REDIRECTS = 5
const UA = 'Mozilla/5.0 (compatible; Stash/1.0; local notes app)'

// ---- outbound request guard ----------------------------------------------
// Saved links are untrusted: a page (or its og:image, or a redirect) could
// point the server at the operator's own network. Only public http(s)
// destinations are allowed. The check runs inside the socket's DNS lookup, so
// the address that is validated is the address that is connected to (no DNS
// rebinding window), and it runs again on every redirect hop.
const BLOCKED = new net.BlockList()
for (const [addr, prefix] of [
  ['0.0.0.0', 8], //        "this" network
  ['10.0.0.0', 8], //       private
  ['100.64.0.0', 10], //    carrier-grade NAT (also Tailscale)
  ['127.0.0.0', 8], //      loopback
  ['169.254.0.0', 16], //   link-local / cloud metadata
  ['172.16.0.0', 12], //    private
  ['192.0.0.0', 24], //     IETF protocol assignments
  ['192.0.2.0', 24], //     TEST-NET-1
  ['192.168.0.0', 16], //   private
  ['198.18.0.0', 15], //    benchmarking
  ['198.51.100.0', 24], //  TEST-NET-2
  ['203.0.113.0', 24], //   TEST-NET-3
  ['224.0.0.0', 4], //      multicast
  ['240.0.0.0', 4], //      reserved + broadcast
]) BLOCKED.addSubnet(addr, prefix, 'ipv4')
for (const [addr, prefix] of [
  ['::', 128], //           unspecified
  ['::1', 128], //          loopback
  ['64:ff9b:1::', 48], //   local-use NAT64
  ['100::', 64], //         discard
  ['2001:db8::', 32], //    documentation
  ['fc00::', 7], //         unique local
  ['fe80::', 10], //        link-local
  ['fec0::', 10], //        old site-local
  ['ff00::', 8], //         multicast
]) BLOCKED.addSubnet(addr, prefix, 'ipv6')

export function isBlockedAddress(address) {
  const family = net.isIP(address)
  if (family === 4) return BLOCKED.check(address, 'ipv4')
  if (family !== 6) return true
  const lower = address.toLowerCase()
  // IPv4-mapped / -compatible / NAT64 forms carry an IPv4 address: check that.
  const v4 = /^(?:::ffff:(?:0:)?|::|64:ff9b::)(\d+\.\d+\.\d+\.\d+)$/.exec(lower)
  if (v4) return isBlockedAddress(v4[1])
  const hex = /^(?:::ffff:(?:0:)?|64:ff9b::)([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(lower)
  if (hex) {
    const n = (parseInt(hex[1], 16) << 16) | parseInt(hex[2], 16)
    return isBlockedAddress([n >>> 24, (n >>> 16) & 255, (n >>> 8) & 255, n & 255].join('.'))
  }
  return BLOCKED.check(address, 'ipv6')
}

// dns.lookup replacement handed to http(s).request: refuses the connection
// when any resolved address is non-public.
function guardedLookup(hostname, options, callback) {
  dns.lookup(hostname, { ...options, all: true }, (err, addresses) => {
    if (err) return callback(err)
    const bad = addresses.find((a) => isBlockedAddress(a.address))
    if (bad || !addresses.length) {
      const e = new Error(`blocked non-public address for ${hostname}`)
      e.code = 'EBLOCKED'
      return callback(e)
    }
    if (options.all) return callback(null, addresses)
    callback(null, addresses[0].address, addresses[0].family)
  })
}

export function checkUrl(raw) {
  let u
  try {
    u = new URL(raw)
  } catch {
    throw new Error('invalid URL')
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') throw new Error(`blocked scheme ${u.protocol}`)
  if (u.username || u.password) throw new Error('credentials in URL not allowed')
  // Literal IPs never go through the lookup hook, so check them here.
  const host = u.hostname.replace(/^\[|\]$/g, '')
  if (net.isIP(host) && isBlockedAddress(host)) throw new Error(`blocked non-public address ${host}`)
  return u
}

function requestOnce(u, accept, signal) {
  return new Promise((resolve, reject) => {
    const mod = u.protocol === 'https:' ? https : http
    const req = mod.request(
      u,
      {
        method: 'GET',
        lookup: guardedLookup,
        agent: false,
        signal,
        headers: { 'User-Agent': UA, Accept: accept, 'Accept-Encoding': 'gzip, deflate, br' },
      },
      resolve
    )
    req.on('error', reject)
    req.end()
  })
}

function readBody(res, limit, signal) {
  const enc = (res.headers['content-encoding'] || '').toLowerCase()
  let stream = res
  if (enc === 'gzip' || enc === 'x-gzip') stream = res.pipe(createGunzip())
  else if (enc === 'deflate') stream = res.pipe(createInflate())
  else if (enc === 'br') stream = res.pipe(createBrotliDecompress())
  return new Promise((resolve, reject) => {
    const chunks = []
    let size = 0
    let done = false
    const finish = () => {
      if (done) return
      done = true
      res.destroy()
      resolve(Buffer.concat(chunks))
    }
    stream.on('data', (c) => {
      // Past the limit: keep what we have (HTML is only scanned up to it) and
      // tell the caller it was truncated via the size check below.
      size += c.length
      chunks.push(c)
      if (size > limit) finish()
    })
    stream.on('end', finish)
    stream.on('error', (e) => (done ? null : ((done = true), reject(e))))
    signal.addEventListener('abort', () => (done ? null : ((done = true), res.destroy(), reject(signal.reason))), { once: true })
  })
}

// GET a public URL, following at most MAX_REDIRECTS redirects, each checked.
// Resolves { status, contentType, body } with body capped at `limit` bytes
// (plus at most one chunk; callers compare against their own cap).
async function get(url, accept, limit) {
  const signal = AbortSignal.timeout(FETCH_TIMEOUT_MS)
  let u = checkUrl(url)
  for (let hop = 0; ; hop++) {
    const res = await requestOnce(u, accept, signal)
    const status = res.statusCode || 0
    if (status >= 300 && status < 400 && res.headers.location) {
      res.resume()
      if (hop >= MAX_REDIRECTS) throw new Error('too many redirects')
      u = checkUrl(new URL(res.headers.location, u).href)
      continue
    }
    if (status < 200 || status >= 300) {
      res.resume()
      throw new Error(`HTTP ${status}`)
    }
    const body = await readBody(res, limit, signal)
    return { status, contentType: res.headers['content-type'] || '', body, url: u.href }
  }
}

function decodeEntities(s) {
  return (s || '')
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(+n))
    .replace(/&#x([0-9a-f]+);/gi, (_, n) => String.fromCodePoint(parseInt(n, 16)))
    .replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&nbsp;/g, ' ')
}

// <meta property="og:title" content="..."> (handles either attribute order)
function metaTag(html, prop) {
  const re = new RegExp(`<meta[^>]+(?:property|name)=["']${prop}["'][^>]*>`, 'i')
  const m = re.exec(html)
  if (!m) return null
  const c = /content=["']([^"']*)["']/i.exec(m[0])
  return c?.[1] ? decodeEntities(c[1]).trim() : null
}

function titleTag(html) {
  const m = /<title[^>]*>([^<]*)<\/title>/i.exec(html)
  return m?.[1] ? decodeEntities(m[1]).trim() : null
}

// oEmbed gives clean JSON (title, author, thumbnail) without scraping.
const OEMBED = [
  { match: /(?:youtube\.com|youtu\.be)/i, endpoint: (u) => `https://www.youtube.com/oembed?url=${encodeURIComponent(u)}&format=json` },
  { match: /vimeo\.com/i, endpoint: (u) => `https://vimeo.com/api/oembed.json?url=${encodeURIComponent(u)}` },
]

// Returns { siteTitle, siteDesc, siteName, thumb } (thumb = local /uploads
// path). Throws on total failure; partial results are fine.
export async function fetchLinkMeta(url, noteId) {
  const meta = { siteTitle: null, siteDesc: null, siteName: null, thumb: null }
  let thumbUrl = null
  let pageUrl = url
  checkUrl(url)

  const oe = OEMBED.find((o) => o.match.test(url))
  if (oe) {
    try {
      const d = JSON.parse((await get(oe.endpoint(url), 'application/json', MAX_JSON)).body.toString('utf8'))
      meta.siteTitle = d.title || null
      meta.siteName = d.provider_name || null
      meta.siteDesc = d.author_name ? `by ${d.author_name}` : null
      thumbUrl = d.thumbnail_url || null
    } catch {
      /* fall through to HTML scrape */
    }
  }

  if (!meta.siteTitle) {
    const page = await get(url, 'text/html,*/*', MAX_HTML)
    pageUrl = page.url
    const html = page.body.toString('utf8').slice(0, MAX_HTML)
    meta.siteTitle = metaTag(html, 'og:title') || metaTag(html, 'twitter:title') || titleTag(html)
    meta.siteDesc = metaTag(html, 'og:description') || metaTag(html, 'description')
    meta.siteName = metaTag(html, 'og:site_name')
    thumbUrl = thumbUrl || metaTag(html, 'og:image') || metaTag(html, 'twitter:image')
  }

  if (thumbUrl) {
    try {
      // Relative og:image paths resolve against the final (post-redirect) page.
      meta.thumb = await saveThumb(new URL(thumbUrl, pageUrl).href, noteId)
    } catch (e) {
      /* no thumbnail is fine */
    }
  }
  return meta
}

async function saveThumb(url, noteId) {
  const res = await get(url, 'image/*', MAX_THUMB)
  const ct = res.contentType
  if (!ct.startsWith('image/')) return null
  const buf = res.body
  if (!buf.length || buf.length > MAX_THUMB) return null
  const ext = ct.includes('png') ? 'png' : ct.includes('webp') ? 'webp' : ct.includes('gif') ? 'gif' : 'jpg'
  const name = `meta-${noteId}.${ext}`
  await writeFile(path.join(UPLOAD_DIR, name), buf)
  return `/uploads/${name}`
}
