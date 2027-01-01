/** 管理 Spotify 站内播放器的登录回跳与本次播放会话。 */

const loginKey = 'maers:spotify-playback:login'
const scopes = ['streaming', 'user-read-email', 'user-read-private', 'user-modify-playback-state']
export const spotifyPlaybackClientId = import.meta.env.VITE_SPOTIFY_PLAYBACK_CLIENT_ID?.trim()

type Login = { state: string; verifier: string; track: string; started: number }
type Session = { token: string; refresh: string; expires: number }
let session: Session | undefined
let request: Promise<void> | undefined
let returnedTrack: string | undefined

function redirectUri() {
  return new URL(import.meta.env.BASE_URL, window.location.origin).href
}

function base64Url(bytes: Uint8Array) {
  return btoa(String.fromCharCode(...bytes)).replace(/=+$/, '').replaceAll('+', '-').replaceAll('/', '_')
}

async function exchange(params: Record<string, string>) {
  const result = await fetch('https://accounts.spotify.com/api/token', {
    method: 'POST', body: new URLSearchParams({ client_id: spotifyPlaybackClientId ?? '', ...params }),
    redirect: 'error', signal: AbortSignal.timeout(12_000),
  })
  if (!result.ok) throw new Error('Spotify 播放授权未完成')
  const data = await result.json()
  if (typeof data.access_token !== 'string' || !data.access_token || typeof data.expires_in !== 'number'
    || !Number.isFinite(data.expires_in) || data.expires_in <= 0
    || (typeof data.scope === 'string' && !scopes.every((scope) => data.scope.split(' ').includes(scope)))) {
    throw new Error('Spotify 未授予所需的播放权限')
  }
  session = { token: data.access_token, refresh: typeof data.refresh_token === 'string' ? data.refresh_token : session?.refresh ?? '',
    expires: Date.now() + Math.max(0, data.expires_in * 1000 - 30_000) }
}

function requestToken(params: Record<string, string>) {
  request ??= exchange(params).catch((error) => { session = undefined; throw error }).finally(() => { request = undefined })
  return request
}

export async function spotifyPlaybackToken() {
  if (request) await request
  if (session && Date.now() >= session.expires && session.refresh) {
    await requestToken({ grant_type: 'refresh_token', refresh_token: session.refresh })
  }
  if (!session || Date.now() >= session.expires) throw new Error('请重新授权 Spotify 播放')
  return session.token
}

export function hasSpotifyPlaybackSession() {
  return Boolean(session || request)
}

export async function signInToSpotifyPlayback(track: string) {
  if (!spotifyPlaybackClientId) throw new Error('Spotify 播放应用尚未配置')
  const verifier = base64Url(crypto.getRandomValues(new Uint8Array(48)))
  const state = base64Url(crypto.getRandomValues(new Uint8Array(24)))
  const challenge = base64Url(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier))))
  const url = new URL('https://accounts.spotify.com/authorize')
  url.search = new URLSearchParams({ client_id: spotifyPlaybackClientId, response_type: 'code',
    redirect_uri: redirectUri(), scope: scopes.join(' '), state, code_challenge_method: 'S256', code_challenge: challenge }).toString()
  sessionStorage.setItem(loginKey, JSON.stringify({ state, verifier, track, started: Date.now() } satisfies Login))
  window.location.assign(url.href)
}

export function restoreSpotifyPlaybackLogin() {
  const url = new URL(window.location.href)
  const state = url.searchParams.get('state')
  if (!spotifyPlaybackClientId || !state || (!url.searchParams.has('code') && !url.searchParams.has('error'))) return
  let login: Login | null
  try { login = JSON.parse(sessionStorage.getItem(loginKey) ?? 'null') as Login | null }
  catch { return }
  if (!login || state !== login.state || Date.now() - login.started > 15 * 60_000) return
  sessionStorage.removeItem(loginKey)
  const code = url.searchParams.get('code')
  for (const key of ['code', 'state', 'error', 'error_description']) url.searchParams.delete(key)
  url.hash = 'music'
  window.history.replaceState(window.history.state, '', url.href)
  if (/^spotify:[A-Za-z0-9]{22}$/.test(login.track)) returnedTrack = login.track
  if (code) void requestToken({ grant_type: 'authorization_code', code, redirect_uri: redirectUri(), code_verifier: login.verifier }).catch(() => {})
}

export function spotifyPlaybackReturnTrack() {
  return returnedTrack
}

export function clearSpotifyPlaybackReturnTrack() {
  returnedTrack = undefined
}
