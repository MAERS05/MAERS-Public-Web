/** 管理网易云和 QQ 音乐登录状态，并按当前访客会话查询播放地址。 */

import { Buffer } from 'node:buffer'
import handleQqRequest from '@yakult-green-tea/qq-music-api/serverless'
import { checkNeteaseQr, createNeteaseQr, neteasePlayback } from './netease-music-auth.mjs'
import { isMusicQuality, musicDLPlaybackUrl, musicDLTrackUrl } from '../src/lib/audiovisual.ts'

export const musicAuthPath = '/api/music-auth/'
const qrLifetime = 180
const sessionLifetime = 86_400
const encoder = new TextEncoder()
const decoder = new TextDecoder()

function reply(data, status = 200, cookies = [], allow) {
  const headers = new Headers({ 'Cache-Control': 'private, no-store' })
  for (const cookie of cookies) headers.append('Set-Cookie', cookie)
  if (allow) headers.set('Allow', allow)
  return Response.json(data, { status, headers })
}

export function readCookie(request, name) {
  const prefix = `${name}=`
  return request.headers.get('Cookie')?.split(';').map((item) => item.trim())
    .find((item) => item.startsWith(prefix))?.slice(prefix.length)
}

function cookie(url, provider, name, value, age) {
  const localHttp = url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)
  const secure = localHttp ? '' : '; Secure'
  return `${name}=${value}; Path=${musicAuthPath}${provider}; HttpOnly; SameSite=Strict; Max-Age=${age}${secure}`
}

export async function sealingKey(secret) {
  const digest = await crypto.subtle.digest('SHA-256', encoder.encode(secret))
  return crypto.subtle.importKey('raw', digest, 'AES-GCM', false, ['encrypt', 'decrypt'])
}

export async function seal(key, purpose, value) {
  const iv = crypto.getRandomValues(new Uint8Array(12))
  const ciphertext = await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: encoder.encode(purpose) },
    key, encoder.encode(JSON.stringify(value)))
  return Buffer.concat([iv, new Uint8Array(ciphertext)]).toString('base64url')
}

export async function unseal(key, purpose, value) {
  if (!value || !/^[\w-]{38,24000}$/.test(value)) return null
  try {
    const packed = Buffer.from(value, 'base64url')
    const plain = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: packed.subarray(0, 12), additionalData: encoder.encode(purpose) },
      key, packed.subarray(12))
    const data = JSON.parse(decoder.decode(plain))
    return data.expiresAt > Date.now() ? data : null
  } catch {
    return null
  }
}

class ProviderRequestError extends Error {
  constructor(status) {
    super('QQ Music request failed')
    this.status = status
  }
}

async function qqRequest(origin, secret, path, query = {}, token) {
  const url = new URL(path, origin)
  url.search = new URLSearchParams(query)
  const response = await handleQqRequest(new Request(url, { headers: token ? { 'X-QQ-Session': token } : undefined }),
    { QQ_SESSION_SECRET: `maers-qq:${secret}` })
  if (!response.ok) throw new ProviderRequestError(response.status)
  return response.json()
}

async function createQqQr(origin, secret, channel) {
  const result = await qqRequest(origin, secret, '/login/qr/key', { channel })
  const key = result.data?.unikey
  if (result.code !== 200 || typeof key !== 'string' || !key) throw new Error('QQ Music QR unavailable')
  const image = await qqRequest(origin, secret, '/login/qr/create', { key })
  const qrImage = image.data?.qrimg
  if (image.code !== 200 || typeof qrImage !== 'string' || !/^data:image\/(?:png|jpe?g|webp);base64,[a-z0-9+/]+=*$/i.test(qrImage)) {
    throw new Error('QQ Music QR image unavailable')
  }
  return { qr: { image: qrImage }, upstream: { key } }
}

async function checkQqQr(origin, secret, { key }) {
  const result = await qqRequest(origin, secret, '/login/qr/check', { key })
  if (result.code !== 803) return { code: result.code }
  const token = typeof result.cookie === 'string' ? /^qqmusic_session=([^;]+)$/.exec(result.cookie)?.[1] : undefined
  if (!token) throw new Error('QQ Music did not return a session')
  const status = await qqRequest(origin, secret, '/login/status', {}, token)
  const profile = status.data?.profile
  return { code: result.code, credential: token,
    account: { id: profile?.str_musicid ?? profile?.musicid, name: profile?.nickname ?? profile?.nick } }
}

const qqQuality = {
  standard: { level: '128', file: /^\/M500[A-Za-z0-9]+\.mp3$/ },
  high: { level: '320', file: /^\/M800[A-Za-z0-9]+\.mp3$/ },
  lossless: { level: 'flac', file: /^\/F000[A-Za-z0-9]+\.flac$/ },
}

async function qqPlayback(origin, secret, id, quality, credential) {
  const detail = await qqRequest(origin, secret, '/getSongInfo/' + id).catch(() => null)
  const track = detail?.response?.songinfo?.data?.track_info
  const mediaId = track?.mid === id ? track.file?.media_mid : undefined
  const { level, file } = qqQuality[quality]
  const result = await qqRequest(origin, secret, '/getMusicPlay', {
    songmid: id, quality: level, ...(/^[A-Za-z0-9]{14}$/.test(mediaId ?? '') ? { mediaId } : {}),
  }, credential)
  const entry = result.data?.playUrl?.[id]
  if (entry?.error !== false || entry.preview || entry.source?.kind !== 'full' || entry.source.trial) return {}
  const url = musicDLPlaybackUrl(httpsAudio(entry.url), 'qq:' + id)
  if (!url || !file.test(new URL(url).pathname) || (entry.source.quality && entry.source.quality !== level)) return {}
  return { url }
}

const httpsAudio = (url) => typeof url === 'string' ? url.replace(/^http:\/\//, 'https://') : null

function loginRequired(renew = false) {
  return reply({
    code: renew ? 'music_session_expired' : 'music_login_required',
    error: renew ? '请在「音乐账号」重新扫码登录该平台，然后重试播放。' : '请在「音乐账号」扫码登录该平台，然后重试播放。',
  }, 401)
}

async function playback(provider, session, url, env) {
  const params = url.searchParams
  const id = params.get('id') ?? ''
  const quality = params.get('quality') ?? 'standard'
  const key = provider + ':' + id
  if (params.getAll('id').length !== 1 || params.getAll('quality').length > 1 || !musicDLTrackUrl(key) || !isMusicQuality(quality)
      || (provider === 'netease' && !Number.isSafeInteger(Number(id)))) {
    return reply({ error: '单曲编号或播放音质不正确。' }, 400)
  }

  const credential = session?.credential
  try {
    if (!credential) {
      if (session) return loginRequired(true)
      if (provider !== 'netease' || quality !== 'standard' || !env.ASSETS) return loginRequired()
      // Anonymous requests are limited to the public catalog. Signed-in requests use only the caller's own provider account.
      const index = await env.ASSETS.fetch(new URL('/library/musicdl-tracks.json', url))
      if (!index.ok) return loginRequired()
      const { tracks } = await index.json()
      if (!Array.isArray(tracks) || !tracks.some((track) => track?.id === key)) return loginRequired()
    }
    const source = provider === 'netease' ? await neteasePlayback(id, quality, credential)
      : await qqPlayback(url.origin, env.MUSIC_AUTH_SECRET, id, quality, credential)
    if (source.requiresLogin) return loginRequired(Boolean(credential))
    const audio = musicDLPlaybackUrl(httpsAudio(source.url), key)
    return audio ? reply({ url: audio, quality }) : reply({
      code: 'music_quality_unavailable',
      error: credential ? '平台未给当前账号返回该音质的完整音源，可在原站核对播放权限。'
        : '游客没有取得完整音源，可在「音乐账号」扫码后重试。',
    }, 404)
  } catch (error) {
    if (error instanceof ProviderRequestError && error.status === 401) return loginRequired(Boolean(credential))
    if (error instanceof ProviderRequestError && error.status === 429) {
      return reply({ error: '音乐平台请求过于频繁，请稍后重试。' }, 429)
    }
    return reply({ error: '暂时无法从音乐平台取得音源，请稍后重试。' }, 502)
  }
}

export async function handleMusicAuth(request, env, url = new URL(request.url)) {
  const route = /^(netease|qq)\/(session|qr|check|logout|playback)$/.exec(url.pathname.slice(musicAuthPath.length))
  if (!route) return reply({ error: '接口不存在。' }, 404)
  const [, provider, action] = route
  const method = action === 'session' || action === 'playback' ? 'GET' : 'POST'
  if (request.method !== method) return reply({ error: '请求方法不支持。' }, 405, [], method)
  if (method === 'POST' && request.headers.get('Origin') !== url.origin) {
    return reply({ error: '请从观看端发起登录请求。' }, 403)
  }

  const secret = env.MUSIC_AUTH_SECRET
  if (typeof secret !== 'string' || secret.length < 32) return reply({ error: '当前部署尚未启用音乐账号登录。' }, 503)

  const sessionName = `maers_music_${provider}`
  const bindingName = `${sessionName}_qr`
  const setCookie = (name, value, age) => cookie(url, provider, name, value, age)
  const flowScope = `${provider}:qr`
  const sessionScope = `${provider}:session`
  try {
    const key = await sealingKey(secret)
    if (action === 'session' || action === 'playback') {
      const session = await unseal(key, sessionScope, readCookie(request, sessionName))
      if (action === 'playback') return await playback(provider, session, url, env)
      return reply({ account: session?.credential ? session.account : null })
    }
    if (action === 'logout') {
      return reply({ account: null }, 200, [setCookie(sessionName, '', 0), setCookie(bindingName, '', 0)])
    }
    if (action === 'qr') {
      const channel = url.searchParams.get('channel') ?? 'qq'
      if (provider === 'qq' && channel !== 'qq' && channel !== 'wechat') {
        return reply({ error: '请选择手机 QQ 或微信扫码。' }, 400)
      }
      const { qr, upstream } = provider === 'netease' ? await createNeteaseQr() : await createQqQr(url.origin, secret, channel)
      const binding = crypto.randomUUID()
      const flow = await seal(key, flowScope, { upstream, binding, expiresAt: Date.now() + qrLifetime * 1000 })
      return reply({ ...qr, flow }, 200, [setCookie(bindingName, binding, qrLifetime)])
    }

    const flow = await unseal(key, flowScope, request.headers.get('X-Music-Login-Flow'))
    if (!flow || flow.binding !== readCookie(request, bindingName)) return reply({ state: 'expired' })
    const result = provider === 'netease' ? await checkNeteaseQr(flow.upstream) : await checkQqQr(url.origin, secret, flow.upstream)
    if (result.code === 800) return reply({ state: 'expired' })
    if (result.code === 801 || result.code === 802) return reply({ state: result.code === 801 ? 'waiting' : 'scanned' })
    const id = String(result.account?.id ?? '')
    if (result.code !== 803 || !/^\d{1,24}$/.test(id) || /^0+$/.test(id)) throw new Error('Music account could not be verified')
    const name = typeof result.account.name === 'string' ? result.account.name.trim().slice(0, 80) : ''
    const account = { id, name }
    const session = await seal(key, sessionScope, { account, credential: result.credential, expiresAt: Date.now() + sessionLifetime * 1000 })
    const browserSession = setCookie(sessionName, session, sessionLifetime)
    if (browserSession.length > 4096) return reply({ error: '音乐平台会话过大，浏览器无法保存，请换一种扫码方式。' }, 502)
    return reply({ state: 'signed-in', account }, 200, [browserSession, setCookie(bindingName, '', 0)])
  } catch {
    return reply({ error: '音乐平台暂时无法完成认证，请稍后重试。' }, 502)
  }
}
