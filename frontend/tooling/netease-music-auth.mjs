/** 网易云扫码状态和播放请求的来源适配。 */

import { Buffer } from 'node:buffer'
import { constants, createCipheriv, createHash, publicEncrypt, randomBytes } from 'node:crypto'

const webOrigin = 'https://music.163.com'
const desktopOrigin = 'https://interfacepc.music.163.com'
const desktopAgent = 'Mozilla/5.0 (Windows NT 10.0; WOW64) AppleWebKit/537.36 Chrome/91.0.4472.164 NeteaseMusicDesktop/3.1.29.205117'
const webKey = `-----BEGIN PUBLIC KEY-----
MIGfMA0GCSqGSIb3DQEBAQUAA4GNADCBiQKBgQDgtQn2JZ34ZC28NWYpAUd98iZ37BUrX/aKzmFbt7clFSs6sXqHauqKWqdtLkF2KexO40H1YTX8z2lSgBBOAxLsvaklV8k4cBFK9snQXE9/DDaFt6Rr7iVZMldczhC0JNgTz+SHXT6CBHuX3e9SdB1Ua44oncaTWz7OBGLbCiK45wIDAQAB
-----END PUBLIC KEY-----`

function encrypt(mode, key, iv, text) {
  const cipher = createCipheriv(mode, key, iv)
  return Buffer.concat([cipher.update(text, 'utf8'), cipher.final()])
}

async function post(url, data, cookie, userAgent) {
  const response = await fetch(url, {
    method: 'POST',
    headers: { Cookie: cookie, Referer: `${webOrigin}/`, 'User-Agent': userAgent },
    body: new URLSearchParams(data),
    redirect: 'manual',
    signal: AbortSignal.timeout(10_000),
  })
  if (!response.ok) throw new Error('NetEase authentication request failed')
  return { body: await response.json(), cookies: response.headers.getSetCookie() }
}

// The QR requests use the desktop protocol. The account lookup uses the web protocol.
function desktopRequest(path, data, { deviceId, nmtid, musicUser, csrf }, origin = desktopOrigin) {
  const header = {
    os: 'pc', osver: 'Microsoft-Windows-10-Professional-build-19045-64bit', ...(deviceId ? { deviceId } : {}),
    appver: '3.1.29.205117', versioncode: '140', channel: 'netease',
    requestId: `${Date.now()}_${randomBytes(2).toString('hex')}`,
    ...(nmtid ? { NMTID: nmtid } : {}),
    ...(musicUser ? { MUSIC_U: musicUser } : {}), ...(csrf ? { __csrf: csrf } : {}),
  }
  const cookie = Object.entries(header).map(([key, value]) => `${key}=${encodeURIComponent(value)}`).join('; ')
  const payload = JSON.stringify({ ...data, header })
  const digest = createHash('md5').update(`nobody${path}use${payload}md5forencrypt`).digest('hex')
  const params = encrypt('aes-128-ecb', 'e82ckenh8dichen8', null,
    [path, payload, digest].join('-36cd479b6b5-')).toString('hex').toUpperCase()
  return post(`${origin}/eapi/${path.slice(5)}`, { params }, cookie, desktopAgent)
}

function cookieValue(cookies, name) {
  const prefix = `${name}=`
  return cookies.find((cookie) => cookie.startsWith(prefix))?.split(';', 1)[0].slice(prefix.length) ?? ''
}

async function accountFrom({ musicUser, csrf }) {
  if (!musicUser) throw new Error('NetEase did not return a session')
  const token = randomBytes(8).toString('hex')
  const iv = '0102030405060708'
  const inner = encrypt('aes-128-cbc', '0CoJUm6Qyw8W8jud', iv, JSON.stringify({ csrf_token: csrf })).toString('base64')
  const params = encrypt('aes-128-cbc', token, iv, inner).toString('base64')
  const encSecKey = publicEncrypt({ key: webKey, padding: constants.RSA_NO_PADDING },
    Buffer.concat([Buffer.alloc(112), Buffer.from(token).reverse()])).toString('hex')
  const { body } = await post(`${webOrigin}/weapi/w/nuser/account/get`, { params, encSecKey },
    `MUSIC_U=${musicUser}; __csrf=${csrf}`, 'Mozilla/5.0')
  if (body.code !== 200) throw new Error('NetEase account verification failed')
  return { id: body.profile?.userId ?? body.account?.id, name: body.profile?.nickname }
}

export async function createNeteaseQr() {
  const deviceId = randomBytes(26).toString('hex').toUpperCase()
  const { body, cookies } = await desktopRequest('/api/login/qrcode/unikey', { type: 3 }, { deviceId })
  if (body.code !== 200 || typeof body.unikey !== 'string' || !body.unikey) throw new Error('NetEase QR unavailable')
  const qr = new URL('/login', webOrigin)
  qr.searchParams.set('codekey', body.unikey)
  return { qr: { value: qr.href }, upstream: { key: body.unikey, deviceId, nmtid: cookieValue(cookies, 'NMTID') } }
}

export async function checkNeteaseQr(upstream) {
  const { body, cookies } = await desktopRequest('/api/login/qrcode/client/login', { type: 3, key: upstream.key }, upstream)
  if (body.code !== 803) return { code: body.code }
  const credential = {
    deviceId: upstream.deviceId,
    nmtid: cookieValue(cookies, 'NMTID') || upstream.nmtid,
    musicUser: cookieValue(cookies, 'MUSIC_U'),
    csrf: cookieValue(cookies, '__csrf'),
  }
  return { code: body.code, account: await accountFrom(credential), credential }
}

const qualityLevel = { standard: 'standard', high: 'exhigh', lossless: 'lossless' }
const deliveredLevel = { standard: 'standard', higher: 'high', exhigh: 'high', lossless: 'lossless',
  hires: 'lossless', jyeffect: 'lossless', jymaster: 'lossless', sky: 'lossless' }

export async function neteasePlayback(id, quality, credential = {}) {
  const { body } = await desktopRequest('/api/song/enhance/player/url/v1', {
    ids: '[' + id + ']', level: qualityLevel[quality], encodeType: quality === 'lossless' ? 'flac' : 'mp3',
  }, credential, 'https://interface3.music.163.com')
  if ([301, 401, 403].includes(body.code)) return { requiresLogin: true }
  const entry = Array.isArray(body.data) ? body.data.find((row) => String(row?.id) === id) : undefined
  if (!entry || body.code !== 200 || entry.code !== 200 || entry.freeTrialInfo != null) return {}
  const actual = deliveredLevel[entry.level] ?? (entry.type === 'flac' ? 'lossless'
    : Number.isInteger(entry.br) && entry.br > 0 ? entry.br >= 192000 ? 'high' : 'standard' : undefined)
  if (quality === 'lossless' && entry.type !== 'flac' && !/\.flac(?:\?|$)/i.test(entry.url ?? '')) return {}
  return actual === quality ? { url: entry.url } : {}
}
