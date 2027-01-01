/** 通过项目使用的无头浏览器读取抖音公开页面的封面和作者。 */

import { spawn } from 'node:child_process'
import { setTimeout as delay } from 'node:timers/promises'

const [, , executable, profile, videoId] = process.argv
if (!executable || !profile || !/^[0-9]{19}$/.test(videoId ?? '')) process.exit(1)

const browser = spawn(executable, [
  '--headless', '--no-first-run', '--no-default-browser-check', '--disable-extensions',
  '--disable-background-networking', '--remote-debugging-pipe',
  `--user-data-dir=${profile}`, 'about:blank',
], { windowsHide: true, stdio: ['ignore', 'ignore', 'ignore', 'pipe', 'pipe'] })
const [, , , write, read] = browser.stdio
const closed = new Promise((resolve) => browser.once('close', resolve))
const pending = new Map()
const detailRequests = new Set()
let nextId = 0
let buffer = ''
let stopped = false
let author = ''

function stop() {
  stopped = true
  for (const { reject } of pending.values()) reject(new Error('Browser closed or timed out'))
  pending.clear()
}

browser.on('error', stop)
browser.on('close', stop)
write.on('error', stop)
read.on('error', stop)
read.setEncoding('utf8')
read.on('data', (chunk) => {
  buffer += chunk
  let end
  while ((end = buffer.indexOf('\0')) !== -1) {
    const message = JSON.parse(buffer.slice(0, end))
    buffer = buffer.slice(end + 1)
    if (message.method) {
      readAuthor(message)
      continue
    }
    const request = pending.get(message.id)
    if (!request) continue
    pending.delete(message.id)
    if (message.error) request.reject(new Error('Browser command failed'))
    else request.resolve(message.result)
  }
})

function send(method, params, sessionId) {
  if (stopped) return Promise.reject(new Error('Browser closed or timed out'))
  return new Promise((resolve, reject) => {
    const id = ++nextId
    pending.set(id, { resolve, reject })
    write.write(JSON.stringify({ id, method, params, sessionId }) + '\0')
  })
}

function readAuthor({ method, params, sessionId }) {
  if (method === 'Network.responseReceived') {
    const { requestId, response } = params
    if (response.status !== 200 || !URL.canParse(response.url)) return
    const url = new URL(response.url)
    if (['https://www.douyin.com', 'https://www-hj.douyin.com'].includes(url.origin)
        && url.pathname === '/aweme/v1/web/aweme/detail/'
        && url.searchParams.get('aweme_id') === videoId) {
      detailRequests.add(requestId)
    }
  } else if (method === 'Network.loadingFinished' && detailRequests.delete(params.requestId)) {
    void send('Network.getResponseBody', { requestId: params.requestId }, sessionId).then(({ body, base64Encoded }) => {
      const detail = JSON.parse(base64Encoded ? Buffer.from(body, 'base64').toString('utf8') : body)?.aweme_detail
      // Only use the requested video's author, never a recommended video or comment author.
      if (detail?.aweme_id === videoId && typeof detail.author?.nickname === 'string' && detail.author.nickname.trim()) {
        author = detail.author.nickname.trim()
      }
    }).catch(() => {})
  }
}

async function readMetadata() {
  const { targetId } = await send('Target.createTarget', { url: 'about:blank' })
  const { sessionId } = await send('Target.attachToTarget', { targetId, flatten: true })
  await send('Network.enable', { maxTotalBufferSize: 8 * 1024 * 1024, maxResourceBufferSize: 2 * 1024 * 1024 }, sessionId).catch(() => {})
  const url = `https://open.douyin.com/player/video?vid=${videoId}&autoplay=0`
  const navigation = await send('Page.navigate', { url }, sessionId)
  if (navigation.errorText) return {}
  const expression = String.raw`(() => {
    if (location.origin !== 'https://open.douyin.com' || location.pathname !== '/player/video'
        || new URLSearchParams(location.search).get('vid') !== ${JSON.stringify(videoId)}) return '';
    const poster = document.querySelector('xg-poster.xgplayer-poster');
    return poster ? /^url\("(https:\/\/[^"]{1,2040})"\)$/.exec(getComputedStyle(poster).backgroundImage)?.[1] ?? '' : '';
  })()`

  let cover = ''
  while (!stopped) {
    const response = await send('Runtime.evaluate', { expression, returnByValue: true }, sessionId).catch(() => null)
    if (response?.result?.value) cover = response.result.value
    if (cover && author) break
    await delay(240)
  }
  return { cover, author }
}

const deadline = globalThis.setTimeout(stop, 8500)
try {
  const metadata = await readMetadata()
  process.stdout.write(JSON.stringify(metadata))
} catch {
  process.exitCode = 1
} finally {
  clearTimeout(deadline)
  if (browser.exitCode === null && !write.destroyed) {
    write.end(JSON.stringify({ id: ++nextId, method: 'Browser.close' }) + '\0')
  }
  const shutdown = globalThis.setTimeout(() => browser.kill(), 1300)
  await closed
  clearTimeout(shutdown)
}
