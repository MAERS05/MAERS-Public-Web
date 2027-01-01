/** 为发布索引中已收录的电台单集解析播放，并支持媒体的范围读取。 */

import { isRadioEpisodeEntryId } from '../src/lib/radio.ts'

export const radioPlaybackPath = '/api/library/radio/playback'

const ximalayaEpisode = /^[1-9][0-9]{0,19}$/
const audioHost = /(?:^|\.)(?:xmcdn\.com|ximalaya\.com)$/i
const ximalayaHeaders = {
  Accept: 'application/json, text/plain, */*',
  'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0.0.0 Safari/537.36',
}
const ximalayaQuality = ['M4A_128', 'MP3_64', 'MP3_32']
const KEY_A = [204,53,135,197,39,73,58,160,79,24,12,83,180,250,101,60,206,30,10,227,36,95,161,16,135,150,235,116,242,116,165,171]
const SBOX_O = [183,174,108,16,131,159,250,5,239,110,193,202,153,137,251,176,119,150,47,204,97,237,1,71,177,42,88,218,166,82,87,94,14,195,69,127,215,240,225,197,238,142,123,44,219,50,190,29,181,186,169,98,139,185,152,13,141,76,6,157,200,132,182,49,20,116,136,43,155,194,101,231,162,242,151,213,53,60,26,134,211,56,28,223,107,161,199,15,229,61,96,41,66,158,254,21,165,253,103,89,3,168,40,246,81,95,58,31,172,78,99,45,148,187,222,124,55,203,235,64,68,149,180,35,113,207,118,111,91,38,247,214,7,212,209,189,241,18,115,173,25,236,121,249,75,57,216,10,175,112,234,164,70,206,198,255,140,230,12,32,83,46,245,0,62,227,72,191,156,138,248,114,220,90,84,170,128,19,24,122,146,80,39,37,8,34,22,11,93,130,63,154,244,160,144,79,23,133,92,54,102,210,65,67,27,196,201,106,143,52,74,100,217,179,48,233,126,117,184,226,85,171,167,86,2,147,17,135,228,252,105,30,192,129,178,120,36,145,51,163,77,205,73,4,188,125,232,33,243,109,224,104,208,221,59,9]
const crcTable = new Uint32Array(256)
for (let index = 0; index < 256; index++) {
  let value = index
  for (let bit = 0; bit < 8; bit++) value = value & 1 ? 0xedb88320 ^ (value >>> 1) : value >>> 1
  crcTable[index] = value >>> 0
}

const json = (value, status = 200) => Response.json(value, { status, headers: { 'Cache-Control': 'no-store' } })

class PlaybackError extends Error {
  constructor(status, message) {
    super(message)
    this.status = status
  }
}

function publicAudio(value) {
  if (typeof value !== 'string' || !value || value.length > 2048) return null
  try {
    const url = new URL(value)
    return url.protocol === 'https:' && !url.username && !url.password && !url.port ? url.href : null
  } catch {
    return null
  }
}

function ximalayaAudio(value) {
  const url = publicAudio(value)
  return url && audioHost.test(new URL(url).hostname) ? url : null
}

function crc32(text) {
  let crc = 0xffffffff
  for (const byte of new TextEncoder().encode(text)) crc = crcTable[(crc ^ byte) & 0xff] ^ (crc >>> 8)
  return ((crc ^ 0xffffffff) >>> 0).toString(16).padStart(8, '0')
}

function base62(number) {
  const alphabet = '0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ'
  let value = number
  let out = ''
  while (value > 0) {
    out = alphabet[value % 62] + out
    value = Math.floor(value / 62)
  }
  return out.padStart(8, '0')
}

async function ximalayaSign(now = Date.now()) {
  const random = crypto.getRandomValues(new Uint8Array(6))
  const head = [...random].map((byte) => byte.toString(16).padStart(2, '0')).join('') + base62(now) + '0202'
  const raw = new TextEncoder().encode(head + crc32(head))
  const padding = 16 - raw.length % 16
  const block = new Uint8Array(raw.length + padding)
  block.set(raw)
  block.fill(padding, raw.length)
  const key = new TextEncoder().encode('y3hbnr8d4s2ztjbc')
  const cryptoKey = await crypto.subtle.importKey('raw', key, { name: 'AES-CBC' }, false, ['encrypt'])
  const encrypted = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-CBC', iv: key }, cryptoKey, block))
  let binary = ''
  for (const byte of encrypted) binary += String.fromCharCode(byte)
  return `&&${btoa(binary).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '')}_2`
}

function decryptPlayUrl(value) {
  if (typeof value !== 'string' || !value) return ''
  const normalized = value.replaceAll('_', '/').replaceAll('-', '+')
  let binary
  try {
    binary = atob(normalized + '='.repeat((4 - normalized.length % 4) % 4))
  } catch {
    return ''
  }
  const encrypted = Uint8Array.from(binary, (character) => character.charCodeAt(0))
  if (encrypted.length < 16) return value
  const data = encrypted.subarray(0, encrypted.length - 16)
  const iv = encrypted.subarray(encrypted.length - 16)
  const out = new Uint8Array(data.length)
  for (let index = 0; index < data.length; index++) {
    out[index] = SBOX_O[data[index]] ^ iv[index % 16] ^ KEY_A[index % 32]
  }
  return new TextDecoder().decode(out)
}

async function readPublished(url, env) {
  if (!env.ASSETS?.fetch) throw new PlaybackError(502, '无法读取已发布的电台资料')
  let response
  try {
    response = await env.ASSETS.fetch(new URL('/library/radio.json', url))
  } catch {
    throw new PlaybackError(502, '无法读取已发布的电台资料')
  }
  if (!response.ok) {
    await response.body?.cancel().catch(() => {})
    throw new PlaybackError(502, '无法读取已发布的电台资料')
  }
  let data
  try {
    data = await response.json()
  } catch {
    throw new PlaybackError(502, '已发布的电台资料格式不正确')
  }
  if (!data || typeof data !== 'object' || !Array.isArray(data.shows)) {
    throw new PlaybackError(502, '已发布的电台资料格式不正确')
  }
  return data
}

async function directPlayback(episode) {
  try {
    const response = await fetch(`https://m.ximalaya.com/tracks/${episode}.json`, {
      headers: {
        ...ximalayaHeaders,
        Referer: `https://www.ximalaya.com/sound/${episode}`,
        'xm-sign': await ximalayaSign(),
      },
      redirect: 'manual',
      signal: AbortSignal.timeout(10_000),
    })
    if (response.status !== 200) {
      await response.body?.cancel().catch(() => {})
      return { error: true }
    }
    const data = await response.json().catch(() => null)
    if (!data || typeof data !== 'object') return { error: true }
    if (data.isPaid === true || data.is_paid === true) return { paid: true }
    const url = ximalayaAudio(data.play_path_64) ?? ximalayaAudio(data.play_path_32) ?? ximalayaAudio(data.play_path)
    return url ? { url } : {}
  } catch {
    return { error: true }
  }
}

async function officialPlayback(episode) {
  try {
    const url = new URL(`https://www.ximalaya.com/mobile-playpage/track/v3/baseInfo/${Date.now()}`)
    url.search = new URLSearchParams({ device: 'www2', trackQualityLevel: '2', trackId: episode }).toString()
    const response = await fetch(url, {
      headers: {
        Accept: 'application/json, text/plain, */*',
        'User-Agent': 'ting_6.7.9(GM1900,Android29)',
        Referer: `https://www.ximalaya.com/sound/${episode}`,
        'xm-sign': await ximalayaSign(),
      },
      redirect: 'manual',
      signal: AbortSignal.timeout(10_000),
    })
    if (response.status !== 200) {
      await response.body?.cancel().catch(() => {})
      return { error: true }
    }
    const data = await response.json().catch(() => null)
    if (!data || typeof data !== 'object') return { error: true }
    if (data.ret === 50) return { login: true }
    if (data.ret !== 0) return {}
    const info = data.trackInfo
    if (!info || typeof info !== 'object') return { error: true }
    if (!info.isAuthorized) return {}
    const list = Array.isArray(info.playUrlList) ? info.playUrlList : []
    const candidates = list
      .filter((item) => item && typeof item === 'object' && typeof item.url === 'string')
      .sort((left, right) => {
        const rank = (type) => {
          const quality = ximalayaQuality.indexOf(type)
          return quality === -1 ? ximalayaQuality.length : quality
        }
        return rank(left.type) - rank(right.type)
      })
    for (const item of candidates) {
      const url = ximalayaAudio(decryptPlayUrl(item.url))
      if (url) return { url }
    }
    return {}
  } catch {
    return { error: true }
  }
}

async function resolveXimalaya(episode) {
  let paid = false
  let login = false
  let upstreamError = false
  const direct = await directPlayback(episode)
  if (direct.url) return direct.url
  if (direct.paid) paid = true
  else if (direct.error) upstreamError = true
  const official = await officialPlayback(episode)
  if (official.url) return official.url
  if (official.paid) paid = true
  if (official.login) login = true
  else if (official.error) upstreamError = true
  if (paid) {
    throw new PlaybackError(403, '该单集需要喜马拉雅会员或购买，线上无法直接播放')
  }
  if (login) {
    throw new PlaybackError(403, '该单集需要喜马拉雅登录，线上无法直接播放')
  }
  if (upstreamError) throw new PlaybackError(502, '暂时无法连接喜马拉雅，请稍后重试')
  throw new PlaybackError(404, '该单集没有可用的公开音频')
}

function radioStreamUrl(url) {
  const stream = new URL(url)
  stream.searchParams.set('stream', '1')
  return stream.href
}

async function streamXimalaya(request, source, episode) {
  const range = request.headers.get('Range')
  if (range && !/^bytes=(?:\d{1,16}-\d{0,16}|-\d{1,16})$/.test(range)) {
    return json({ error: '音频读取范围不正确' }, 400)
  }
  const headers = new Headers({
    Accept: 'audio/*, */*;q=0.8',
    'Accept-Encoding': 'identity',
    'User-Agent': ximalayaHeaders['User-Agent'],
    Referer: `https://www.ximalaya.com/sound/${episode}`,
  })
  if (range) headers.set('Range', range)

  let upstream
  let target = source
  for (let hop = 0; hop <= 3; hop++) {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), 15_000)
    try {
      upstream = await fetch(target, {
        method: request.method, headers, redirect: 'manual',
        signal: AbortSignal.any([controller.signal, request.signal]),
      })
    } finally {
      clearTimeout(timer)
    }
    if (![301, 302, 303, 307, 308].includes(upstream.status)) break
    const location = upstream.headers.get('Location')
    await upstream.body?.cancel().catch(() => {})
    target = location && ximalayaAudio(new URL(location, target).href)
    if (!target || hop === 3) throw new PlaybackError(502, '无法读取喜马拉雅音频')
  }

  const type = upstream.headers.get('Content-Type')?.split(';')[0].trim().toLowerCase()
  const responseHeaders = new Headers({
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    'Cross-Origin-Resource-Policy': 'same-origin',
  })
  for (const name of ['Content-Length', 'Content-Range', 'Accept-Ranges']) {
    const value = upstream.headers.get(name)
    if (value) responseHeaders.set(name, value)
  }
  if (upstream.status === 416) {
    await upstream.body?.cancel().catch(() => {})
    responseHeaders.delete('Content-Length')
    return new Response(null, { status: 416, headers: responseHeaders })
  }
  if (![200, 206].includes(upstream.status) || !type || !/^audio\/[a-z0-9.+-]+$/.test(type)
    || (upstream.status === 206 && !upstream.headers.get('Content-Range'))) {
    await upstream.body?.cancel().catch(() => {})
    throw new PlaybackError(502, '无法读取喜马拉雅音频')
  }
  responseHeaders.set('Content-Type', type)
  if (upstream.status === 206) responseHeaders.set('Accept-Ranges', 'bytes')
  return new Response(upstream.body, { status: upstream.status, headers: responseHeaders })
}

export async function handleRadioPlayback(request, url, env) {
  const stream = url.searchParams.get('stream') === '1'
  if (request.method !== 'GET' && !(stream && request.method === 'HEAD')) {
    return json({ error: '请使用 GET 请求播放地址' }, 405)
  }
  const id = url.searchParams.get('id') ?? ''
  const episode = url.searchParams.get('episode') ?? ''
  const allowed = new Set(['id', 'episode', 'stream'])
  if (!isRadioEpisodeEntryId(id, episode)
    || url.searchParams.getAll('id').length !== 1 || url.searchParams.getAll('episode').length !== 1
    || url.searchParams.getAll('stream').length > 1
    || (url.searchParams.has('stream') && !stream) || [...url.searchParams.keys()].some((key) => !allowed.has(key))) {
    return json({ error: '播放参数不正确' }, 400)
  }
  const site = request.headers.get('Sec-Fetch-Site')
  if (stream && site && !['same-origin', 'same-site', 'none'].includes(site)) {
    return json({ error: '无法读取音频' }, 403)
  }

  try {
    // 请求编号只表示候选单集，播放仍以本次部署的公开索引为准。
    const data = await readPublished(url, env)
    const show = data.shows.find((row) => row && typeof row === 'object' && row.id === id)
    const item = show?.episodes?.[0]
    if (!show || show.episodes?.length !== 1 || item?.id !== episode) return json({ error: '没有找到该单集' }, 404)

    if (show.source === 'ximalaya') {
      if (!ximalayaEpisode.test(episode)) return json({ error: '播放参数不正确' }, 400)
      if (item.playable) {
        let source
        try {
          source = await resolveXimalaya(episode)
        } catch (error) {
          const fallback = publicAudio(item.audioUrl)
          if (!fallback) throw error
          if (!ximalayaAudio(fallback)) {
            if (stream) throw error
            return json({ url: fallback })
          }
          source = fallback
        }
        return stream ? await streamXimalaya(request, source, episode) : json({ url: radioStreamUrl(url) })
      }
    }
    if (stream) return json({ error: '该单集没有可用的公开音频' }, 404)
    const direct = publicAudio(item.audioUrl)
    return direct ? json({ url: direct }) : json({ error: '该单集没有可用的公开音频' }, 404)
  } catch (error) {
    if (error instanceof PlaybackError) return json({ error: error.message }, error.status)
    return json({ error: '暂时无法读取播放地址，请稍后重试' }, 502)
  }
}
