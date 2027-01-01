/** 通过 /img 统一代理公开的 HTTPS 图片地址。 */

const route = '/img'
const imageType = /^image\/(?:jpeg|png|webp|avif|gif|svg\+xml|x-icon|vnd\.microsoft\.icon)$/i
const maxBytes = 10 * 1024 * 1024
const timeoutMs = 10_000
const maxRedirects = 3
const maxUrlLength = 4096
const imageHeaders = {
  Accept: 'image/avif,image/webp,image/apng,image/svg+xml,image/*,*/*;q=0.8',
  'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
}

function unavailable(status) {
  return new Response(null, { status, headers: { 'Cache-Control': 'no-store' } })
}

function parseTarget(value) {
  if (typeof value !== 'string' || !value || value.length > maxUrlLength) return null
  let url
  try { url = new URL(value) } catch { return null }
  if (url.protocol !== 'https:' || url.username || url.password || url.port) return null
  const host = url.hostname.toLowerCase().replace(/^\[|\]$/g, '')
  if (!host || host.includes(':') || host === 'localhost' || host.endsWith('.localhost')
    || host.endsWith('.local') || host.endsWith('.internal')
    || /^(?:0\.|127\.|10\.|169\.254\.|192\.168\.|172\.(?:1[6-9]|2\d|3[01])\.)/.test(host)) return null
  return url
}

function imageTarget(url) {
  if (url.pathname === route) {
    const keys = [...url.searchParams.keys()]
    const values = url.searchParams.getAll('url')
    if (keys.length !== 1 || keys[0] !== 'url' || values.length !== 1) return { error: 400 }
    const target = parseTarget(values[0])
    return target ? { target } : { error: 400 }
  }
  return null
}

async function follow(target, method, signal) {
  let current = target
  for (let hop = 0; ; hop++) {
    const upstream = await fetch(current.href, {
      method,
      redirect: 'manual',
      signal,
      headers: imageHeaders,
      cf: { cacheEverything: true, cacheTtlByStatus: { 200: 86400, '300-599': -1 } },
    })
    if (![301, 302, 303, 307, 308].includes(upstream.status)) return upstream
    const location = upstream.headers.get('location')
    await upstream.body?.cancel().catch(() => {})
    if (!location || hop >= maxRedirects) return null
    current = parseTarget(new URL(location, current).href)
    if (!current) return null
    if (upstream.status === 303) method = 'GET'
  }
}

function limited(body) {
  const reader = body.getReader()
  let total = 0
  return new ReadableStream({
    async pull(controller) {
      try {
        const { done, value } = await reader.read()
        if (done) {
          controller.close()
          return
        }
        total += value.byteLength
        if (total > maxBytes) {
          await reader.cancel().catch(() => {})
          controller.error(new Error('Image exceeds size limit'))
          return
        }
        controller.enqueue(value)
      } catch (error) {
        controller.error(error)
      }
    },
    cancel(reason) {
      return reader.cancel(reason)
    },
  })
}

async function respond(request, target) {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  let upstream
  try {
    upstream = await follow(target, request.method, controller.signal)
  } catch {
    return unavailable(502)
  } finally {
    clearTimeout(timer)
  }
  if (!upstream) return unavailable(502)
  const contentType = upstream.headers.get('content-type')?.split(';')[0].trim().toLowerCase()
  const length = Number(upstream.headers.get('content-length'))
  if (upstream.status !== 200 || !imageType.test(contentType ?? '') || (Number.isFinite(length) && length > maxBytes)) {
    await upstream.body?.cancel().catch(() => {})
    return unavailable(upstream.status === 404 ? 404 : 502)
  }
  const headers = {
    'Content-Type': contentType,
    'Cache-Control': 'public, max-age=86400',
    'X-Content-Type-Options': 'nosniff',
    'Cross-Origin-Resource-Policy': 'same-origin',
    'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; sandbox",
  }
  if (request.method === 'HEAD' || !upstream.body) {
    await upstream.body?.cancel().catch(() => {})
    return new Response(null, { status: 200, headers })
  }
  return new Response(limited(upstream.body), { status: 200, headers })
}

export async function handleImageProxy(request, env) {
  const url = new URL(request.url)
  const match = imageTarget(url)
  if (!match) return env.ASSETS.fetch(request)
  if (request.method !== 'GET' && request.method !== 'HEAD') {
    return new Response(null, { status: 405, headers: { Allow: 'GET, HEAD' } })
  }
  if (match.error) return unavailable(match.error)
  const site = request.headers.get('sec-fetch-site')
  if (site && !['same-origin', 'same-site', 'none'].includes(site)) return unavailable(403)
  return respond(request, match.target)
}
