/** 使用模拟来源验证扫码登录、会话过期和各音质播放请求。 */

import assert from 'node:assert/strict'
import { mock, test } from 'node:test'
import { createDecipheriv } from 'node:crypto'

let qqMedia = 'F000'
let qqKind = 'full'
let qqExpired = false
let qqPlaybackRequests = 0

mock.module('@yakult-green-tea/qq-music-api/serverless', {
  defaultExport: async (request) => {
    const url = new URL(request.url)
    if (url.pathname === '/login/qr/key') {
      assert.equal(url.searchParams.get('channel'), 'wechat')
      return Response.json({ code: 200, data: { unikey: 'QQ-qr-key' } })
    }
    if (url.pathname === '/login/qr/create') {
      assert.equal(url.searchParams.get('key'), 'QQ-qr-key')
      return Response.json({ code: 200, data: { qrimg: 'data:image/jpeg;base64,AA==' } })
    }
    if (url.pathname === '/login/qr/check') {
      assert.equal(url.searchParams.get('key'), 'QQ-qr-key')
      return Response.json({ code: 803, cookie: 'qqmusic_session=QQ-upstream-credential' })
    }
    if (url.pathname === '/getSongInfo/mockedSong1234') {
      return Response.json({ response: { songinfo: { data: { track_info: { mid: 'mockedSong1234', file: { media_mid: 'mockedMedia123' } } } } } })
    }
    if (url.pathname === '/getMusicPlay') {
      qqPlaybackRequests++
      assert.equal(request.headers.get('X-QQ-Session'), 'QQ-upstream-credential')
      assert.equal(url.searchParams.get('songmid'), 'mockedSong1234')
      assert.equal(url.searchParams.get('quality'), 'flac')
      assert.equal(url.searchParams.get('mediaId'), 'mockedMedia123')
      assert.equal(url.searchParams.has('preview'), false)
      if (qqExpired) return Response.json({ code: 401 }, { status: 401 })
      return Response.json({ data: { playUrl: { mockedSong1234: {
        url: 'http://dl.stream.qqmusic.qq.com/' + qqMedia + 'mockedSong1234mockedMedia123.' + (qqMedia === 'F000' ? 'flac' : 'mp3'),
        error: false, source: { kind: qqKind, quality: qqMedia === 'F000' ? 'flac' : '320' },
      } } } })
    }
    assert.equal(url.pathname, '/login/status')
    assert.equal(request.headers.get('X-QQ-Session'), 'QQ-upstream-credential')
    return Response.json({ code: 200, data: { profile: { musicid: 0, str_musicid: '456', nick: 'QQ 访客' } } })
  },
})

const { default: worker } = await import('./viewer-worker.mjs')
const { seal, sealingKey } = await import('./music-auth-worker.mjs')
const origin = 'https://viewer.example'
const env = { MUSIC_AUTH_SECRET: 'local-test-key-for-music-auth-only' }

function call(provider, action, { cookie = '', flow = '', query = '', from = origin } = {}) {
  return worker.fetch(new Request(`${origin}/api/music-auth/${provider}/${action}${query}`, {
    method: ['session', 'playback'].includes(action) ? 'GET' : 'POST',
    headers: { Origin: from, Cookie: cookie, 'X-Music-Login-Flow': flow },
  }), env)
}

function firstCookie(response) {
  const [cookie] = response.headers.getSetCookie()
  assert.match(cookie, /; HttpOnly; SameSite=Strict; Max-Age=\d+; Secure$/)
  return cookie.split(';', 1)[0]
}

test('music QR login isolates sessions and uses them only for playback with the same provider', async (t) => {
  let status = 801
  let neteaseTrial = false
  let neteaseLevel = 'lossless'
  let neteaseRequests = 0
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    assert.equal(init.method, 'POST')
    if (url.endsWith('/qrcode/unikey')) return Response.json({ code: 200, unikey: 'netease-qr-key' })
    if (url.endsWith('/qrcode/client/login')) {
      return Response.json({ code: status }, { headers: status === 803 ? { 'Set-Cookie': 'MUSIC_U=netease-upstream-credential; HttpOnly' } : {} })
    }
    if (url.endsWith('/eapi/song/enhance/player/url/v1')) {
      neteaseRequests++
      assert.match(init.headers.Cookie, /MUSIC_U=netease-upstream-credential/)
      const decipher = createDecipheriv('aes-128-ecb', 'e82ckenh8dichen8', null)
      const [path, body] = Buffer.concat([decipher.update(init.body.get('params'), 'hex'), decipher.final()])
        .toString('utf8').split('-36cd479b6b5-')
      const request = JSON.parse(body)
      assert.equal(path, '/api/song/enhance/player/url/v1')
      assert.equal(request.ids, '[123]')
      assert.equal(request.level, 'lossless')
      assert.equal(request.header.MUSIC_U, 'netease-upstream-credential')
      return Response.json({ code: 200, data: [{
        id: 123, code: 200, level: neteaseLevel,
        url: 'http://m1.music.126.net/full.flac', freeTrialInfo: neteaseTrial ? { end: 30 } : null,
      }] })
    }
    assert.equal(url, 'https://music.163.com/weapi/w/nuser/account/get')
    assert.match(init.headers.Cookie, /MUSIC_U=netease-upstream-credential/)
    return Response.json({ code: 200, profile: { userId: 123, nickname: '网易云访客' } })
  })

  const start = await call('netease', 'qr')
  const qr = await start.json()
  assert.equal(qr.value, 'https://music.163.com/login?codekey=netease-qr-key')
  const attempt = { cookie: firstCookie(start), flow: qr.flow }
  assert.deepEqual(await (await call('netease', 'check', { flow: qr.flow })).json(), { state: 'expired' })
  assert.deepEqual(await (await call('netease', 'check', attempt)).json(), { state: 'waiting' })
  status = 802
  assert.deepEqual(await (await call('netease', 'check', attempt)).json(), { state: 'scanned' })
  status = 803
  const login = await call('netease', 'check', attempt)
  const neteaseAccount = { id: '123', name: '网易云访客' }
  assert.deepEqual(await login.json(), { state: 'signed-in', account: neteaseAccount })
  const neteaseSession = firstCookie(login)
  assert.doesNotMatch(neteaseSession, /netease-upstream-credential/)
  assert.deepEqual(await (await call('netease', 'session', { cookie: neteaseSession })).json(), { account: neteaseAccount })
  assert.deepEqual(await (await call('netease', 'session')).json(), { account: null })

  const qqStart = await call('qq', 'qr', { query: '?channel=wechat' })
  const qqQr = await qqStart.json()
  assert.match(qqQr.image, /^data:image\/jpeg;base64,/)
  const qqBinding = firstCookie(qqStart)
  assert.deepEqual(await (await call('qq', 'check', { cookie: qqBinding, flow: qr.flow })).json(), { state: 'expired' })
  const qqLogin = await call('qq', 'check', { cookie: qqBinding, flow: qqQr.flow })
  const qqAccount = { id: '456', name: 'QQ 访客' }
  assert.deepEqual(await qqLogin.json(), { state: 'signed-in', account: qqAccount })
  const qqSession = firstCookie(qqLogin)
  assert.doesNotMatch(qqSession, /QQ-upstream-credential/)
  assert.deepEqual(await (await call('qq', 'session', { cookie: qqSession })).json(), { account: qqAccount })

  const neteaseQuery = '?id=123&quality=lossless'
  const qqQuery = '?id=mockedSong1234&quality=lossless'
  assert.equal((await call('netease', 'playback', { cookie: qqSession, query: neteaseQuery })).status, 401)
  assert.equal((await call('qq', 'playback', { cookie: neteaseSession, query: qqQuery })).status, 401)
  assert.equal(neteaseRequests + qqPlaybackRequests, 0)

  const neteaseAudio = await call('netease', 'playback', { cookie: neteaseSession, query: neteaseQuery })
  assert.equal(neteaseAudio.headers.get('Cache-Control'), 'private, no-store')
  assert.deepEqual(await neteaseAudio.json(), { url: 'https://m1.music.126.net/full.flac', quality: 'lossless' })
  neteaseTrial = true
  assert.equal((await call('netease', 'playback', { cookie: neteaseSession, query: neteaseQuery })).status, 404)
  neteaseTrial = false
  neteaseLevel = 'exhigh'
  assert.equal((await call('netease', 'playback', { cookie: neteaseSession, query: neteaseQuery })).status, 404)

  const qqAudio = await call('qq', 'playback', { cookie: qqSession, query: qqQuery })
  assert.deepEqual(await qqAudio.json(), { url: 'https://dl.stream.qqmusic.qq.com/F000mockedSong1234mockedMedia123.flac', quality: 'lossless' })
  qqKind = 'preview'
  assert.equal((await call('qq', 'playback', { cookie: qqSession, query: qqQuery })).status, 404)
  qqKind = 'full'
  qqMedia = 'M800'
  assert.equal((await call('qq', 'playback', { cookie: qqSession, query: qqQuery })).status, 404)
  qqExpired = true
  assert.equal((await call('qq', 'playback', { cookie: qqSession, query: qqQuery })).status, 401)

  const refused = await call('netease', 'logout', { cookie: neteaseSession, from: 'https://elsewhere.example' })
  assert.equal(refused.status, 403)
  const logout = await call('netease', 'logout', { cookie: neteaseSession })
  assert.equal(logout.headers.get('Cache-Control'), 'private, no-store')
  assert.equal(logout.headers.getSetCookie().filter((cookie) => /Max-Age=0/.test(cookie)).length, 2)
  assert.deepEqual(await (await call('qq', 'session', { cookie: qqSession })).json(), { account: qqAccount })
})

test('guest playback only resolves complete standard audio for collected public NetEase tracks', async (t) => {
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    assert.equal(url, 'https://interface3.music.163.com/eapi/song/enhance/player/url/v1')
    assert.doesNotMatch(init.headers.Cookie, /MUSIC_U/)
    return Response.json({ code: 200, data: [{ id: 123, code: 200, level: 'standard', url: 'https://m1.music.126.net/full.mp3' }] })
  })
  const guestEnv = { ...env, ASSETS: { fetch: async (url) => {
    assert.equal(url.pathname, '/library/musicdl-tracks.json')
    return Response.json({ tracks: [{ id: 'netease:123' }] })
  } } }
  const path = origin + '/api/music-auth/netease/playback?id='
  const old = await seal(await sealingKey(env.MUSIC_AUTH_SECRET), 'netease:session', {
    expiresAt: Date.now() + 60000, account: { id: '123', name: '旧会话' },
  })
  const legacy = await worker.fetch(new Request(path + '123', { headers: { Cookie: 'maers_music_netease=' + old } }), guestEnv)
  assert.equal(legacy.status, 401)
  assert.equal((await legacy.json()).code, 'music_session_expired')
  assert.equal((await worker.fetch(new Request(path + '456'), guestEnv)).status, 401)
  assert.equal((await worker.fetch(new Request(path + '123&quality=high'), guestEnv)).status, 401)
  assert.equal(globalThis.fetch.mock.callCount(), 0)
  const guest = await worker.fetch(new Request(path + '123'), guestEnv)
  assert.deepEqual(await guest.json(), { url: 'https://m1.music.126.net/full.mp3', quality: 'standard' })
  assert.equal(globalThis.fetch.mock.callCount(), 1)
})
