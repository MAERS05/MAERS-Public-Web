/** 观看端 Service Worker 按当前页面的授权读取受保护媒体，首页连接失败时提供重试界面。 */

const scope = new URL(self.registration.scope)
const prefix = new URL('category-media/', scope).pathname
const viewerPages = new Set([scope.pathname, new URL('index.html', scope).pathname])
const encoder = new TextEncoder()
const bytes = (encoded) => Uint8Array.from(atob(encoded), (letter) => letter.charCodeAt(0))

self.addEventListener('install', (event) => event.waitUntil(self.skipWaiting()))
self.addEventListener('activate', (event) => event.waitUntil(self.clients.claim()))

function offlinePage() {
  return new Response(`<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <meta name="theme-color" content="#f8f5ef">
  <title>暂时无法连接 · 私人收藏馆</title>
  <style>
    :root { color-scheme: light; --bg: #f8f5ef; --text: #4b3038; --muted: #79656b; --button: #5b3543; --label: #fffaf4; }
    :root[data-white] { --bg: #fefefe; --text: #171717; --muted: #4d4d4d; --button: var(--text); --label: #ffffff; }
    @media (prefers-color-scheme: dark) {
      :root { color-scheme: dark; --bg: #010101; --text: #ededed; --muted: #a1a1a1; --button: var(--text); --label: #0a0a0a; }
    }
    body { display: grid; min-height: 100vh; min-height: 100dvh; margin: 0; place-items: center; background: var(--bg); color: var(--text); font-family: system-ui, sans-serif; }
    main { width: min(28rem, calc(100% - 3rem)); padding-block: 3rem; }
    h1 { margin: 0; font-family: Georgia, "Songti SC", serif; font-size: clamp(2rem, 7vw, 3rem); font-weight: 400; }
    p { margin: 1rem 0 1.5rem; color: var(--muted); line-height: 1.75; }
    button { min-height: 44px; padding: .6rem 1.3rem; border: 0; border-radius: 999px; background: var(--button); color: var(--label); font: inherit; cursor: pointer; }
    button:focus-visible { outline: 2px solid currentColor; outline-offset: 4px; color: var(--text); background: transparent; }
  </style>
</head>
<body>
  <main>
    <h1>暂时无法连接</h1>
    <p>联网后即可继续浏览收藏。</p>
    <button type="button" id="retry">重新连接</button>
  </main>
  <script>
    const meta = document.querySelector('meta[name="theme-color"]')
    if (matchMedia('(prefers-color-scheme: dark)').matches) meta.content = '#010101'
    else {
      try {
        if (localStorage.getItem('maers:light-theme') === 'white') {
          document.documentElement.dataset.white = ''
          meta.content = '#fefefe'
        }
      } catch {}
    }
    document.getElementById('retry').addEventListener('click', () => location.reload())
  </script>
</body>
</html>`, { status: 503, headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' } })
}

async function grant(clientId, id) {
  // 授权由发起请求的页面持有，Service Worker 需要时通过消息通道临时取得。
  const client = clientId ? await self.clients.get(clientId) : null
  if (!client) return null
  const channel = new MessageChannel()
  return new Promise((resolve) => {
    function finish(value) {
      clearTimeout(timer)
      channel.port1.close()
      resolve(value)
    }
    const timer = setTimeout(() => finish(null), 3000)
    channel.port1.onmessage = (event) => finish(event.data)
    client.postMessage({ type: 'maers-category-asset', id }, [channel.port2])
  })
}

function rangeFor(header, size) {
  if (!header) return { start: 0, end: size - 1 }
  const match = /^bytes=(\d*)-(\d*)$/.exec(header)
  if (!match || (!match[1] && !match[2])) return null
  const suffix = !match[1]
  const start = suffix ? Math.max(0, size - Number(match[2])) : Number(match[1])
  const end = suffix || !match[2] ? size - 1 : Math.min(size - 1, Number(match[2]))
  return Number.isSafeInteger(start) && Number.isSafeInteger(end) && start >= 0 && end >= start ? { start, end } : null
}

async function packedReader(url, first, last, size, chunkSize, signal) {
  const overhead = 28
  const packedSize = size + Math.ceil(size / chunkSize) * overhead
  const start = first * (chunkSize + overhead)
  const end = Math.min(packedSize, (last + 1) * (chunkSize + overhead)) - 1
  const response = await fetch(url, { headers: { Range: `bytes=${start}-${end}` }, signal, redirect: 'error' })
  if (response.status !== 206 || !response.body
      || response.headers.get('Content-Range') !== `bytes ${start}-${end}/${packedSize}`) {
    await response.body?.cancel()
    throw new Error('Encrypted media range is unavailable')
  }
  const reader = response.body.getReader()
  let remainder = new Uint8Array()
  return {
    async chunk(index) {
      const chunk = new Uint8Array(Math.min(chunkSize, size - index * chunkSize) + overhead)
      let offset = 0
      while (offset < chunk.length) {
        if (!remainder.length) {
          const part = await reader.read()
          if (part.done) throw new Error('Encrypted media ended before the requested range')
          remainder = part.value
        }
        const count = Math.min(remainder.length, chunk.length - offset)
        chunk.set(remainder.subarray(0, count), offset)
        offset += count
        remainder = remainder.subarray(count)
      }
      return chunk
    },
    cancel: () => reader.cancel(),
  }
}

async function responseFor(event, identity) {
  const opened = await grant(event.clientId, identity)
  if (!opened) return new Response(null, { status: 404 })
  const { asset, chunkSize } = opened
  if (typeof asset?.path !== 'string' || !/^category-protected\/(?:photos|library)-assets\/[a-f0-9]{32}$/.test(asset.path)
      || !asset.path.endsWith('/' + identity) || !Number.isSafeInteger(asset.size) || asset.size < 1
      || !Number.isSafeInteger(chunkSize) || chunkSize < 1 || chunkSize > 4 * 1024 * 1024) {
    return new Response(null, { status: 404 })
  }
  const remote = asset.url ? new URL(asset.url) : undefined
  if (remote && (remote.protocol !== 'https:' || remote.username || remote.password || remote.search || remote.hash
      || remote.pathname !== `/av/encrypted/${identity}.bin` || !/^[a-f0-9]{64}$/.test(asset.token))) {
    return new Response(null, { status: 404 })
  }
  if (remote) remote.searchParams.set('t', asset.token)
  const rangeHeader = event.request.headers.get('Range')
  const range = rangeFor(rangeHeader, asset.size)
  const headers = new Headers({ 'Accept-Ranges': 'bytes', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' })
  if (!range) {
    headers.set('Content-Range', 'bytes */' + asset.size)
    return new Response(null, { status: 416, headers })
  }
  const { start, end } = range
  headers.set('Content-Type', asset.mime)
  headers.set('Content-Length', String(end - start + 1))
  const status = rangeHeader ? 206 : 200
  if (rangeHeader) headers.set('Content-Range', 'bytes ' + start + '-' + end + '/' + asset.size)
  if (event.request.method === 'HEAD') return new Response(null, { status, headers })
  const key = await crypto.subtle.importKey('raw', bytes(asset.key), 'AES-GCM', false, ['decrypt'])
  const abort = new AbortController()
  let position = start
  let packed
  const stream = new ReadableStream({
    async pull(controller) {
      if (position > end) {
        await packed?.cancel()
        controller.close()
        return
      }
      // 读取覆盖目标范围的分块，只把该请求需要的明文范围交回浏览器。
      const index = Math.floor(position / chunkSize)
      let buffer
      if (remote) {
        packed ??= await packedReader(remote, index, Math.floor(end / chunkSize), asset.size, chunkSize, abort.signal)
        buffer = await packed.chunk(index)
      } else {
        const file = new URL(asset.path + '/' + index + '.bin', self.registration.scope)
        const response = await fetch(file, { signal: abort.signal, redirect: 'error' })
        if (!response.ok) throw new Error('Encrypted media is unavailable')
        buffer = new Uint8Array(await response.arrayBuffer())
      }
      const iv = buffer.slice(0, 12)
      const data = new Uint8Array(await crypto.subtle.decrypt({
        name: 'AES-GCM', iv, additionalData: encoder.encode(asset.path + ':' + index),
      }, key, buffer.slice(12)))
      const offset = position - index * chunkSize
      const length = Math.min(data.length - offset, end - position + 1)
      if (length <= 0) throw new Error('Encrypted media size mismatch')
      controller.enqueue(data.subarray(offset, offset + length))
      position += length
    },
    cancel() { abort.abort() },
  })
  return new Response(stream, { status, headers })
}

self.addEventListener('fetch', (event) => {
  const url = new URL(event.request.url)
  if (url.origin !== scope.origin) return
  if (event.request.mode === 'navigate' && event.request.method === 'GET' && viewerPages.has(url.pathname)) {
    event.respondWith(fetch(event.request).catch(offlinePage))
    return
  }
  if (!url.pathname.startsWith(prefix)) return
  const identity = url.pathname.slice(prefix.length)
  if (!/^[a-f0-9]{32}$/.test(identity) || !['GET', 'HEAD'].includes(event.request.method)) {
    event.respondWith(new Response(null, { status: 404 }))
    return
  }
  event.respondWith(responseFor(event, identity).catch(() => new Response(null, { status: 404 })))
})
