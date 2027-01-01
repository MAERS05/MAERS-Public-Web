/** 将 Apple Music 和 Spotify 的浏览器 SDK 适配为同一播放接口。 */

import type { StreamingAudio, StreamingState } from '@/viewer/audio-player'
import type { MusicProviderTrack } from './audiovisual'
import { defaultSiteName } from './site-settings'
import { hasSpotifyPlaybackSession, signInToSpotifyPlayback, spotifyPlaybackToken } from './spotify-playback-auth'

export type MusicPlaybackDriver = {
  isAuthorized: () => boolean
  signIn: (id: string) => Promise<void>
  connect: (id: string, signal: AbortSignal) => Promise<StreamingAudio>
}

type AppleMusic = {
  isAuthorized: boolean; isPlaying: boolean; currentPlaybackTime: number; currentPlaybackDuration: number
  authorize: () => Promise<string | undefined>; setQueue: (options: { song: string }) => Promise<unknown>
  play: () => Promise<unknown>; pause: () => Promise<unknown>; stop: () => Promise<unknown>; seekToTime: (time: number) => Promise<unknown>
  addEventListener: (name: string, callback: () => void) => void
  removeEventListener: (name: string, callback: () => void) => void
}
type MusicKit = {
  configure: (options: { developerToken: string; app: { name: string } }) => Promise<unknown>
  getInstance: () => AppleMusic
}

type SpotifyState = { paused: boolean; position: number; duration: number }
type SpotifyEvents = {
  ready: { device_id: string }; player_state_changed: SpotifyState | null
  initialization_error: unknown; authentication_error: unknown; account_error: unknown; playback_error: unknown; not_ready: unknown
}
type SpotifyPlayer = {
  addListener: <Event extends keyof SpotifyEvents>(event: Event, callback: (value: SpotifyEvents[Event]) => void) => void
  connect: () => Promise<boolean>; disconnect: () => void; activateElement: () => Promise<void>
  pause: () => Promise<void>; resume: () => Promise<void>; seek: (milliseconds: number) => Promise<void>
}
type SpotifySdk = { Player: new (options: { name: string; getOAuthToken: (callback: (token: string) => void) => void }) => SpotifyPlayer }

const browser = window as Window & { MusicKit?: MusicKit; Spotify?: SpotifySdk; onSpotifyWebPlaybackSDKReady?: () => void }
const idle: StreamingState = { playing: false, elapsed: 0, duration: 0 }
let appleInstance: Promise<AppleMusic> | undefined
let spotifySdk: Promise<SpotifySdk> | undefined
let appleCommand = Promise.resolve()

function loadSdk<Sdk>(url: string, get: () => Sdk | undefined, listen: (ready: () => void) => () => void) {
  const current = get()
  if (current) return Promise.resolve(current)
  return new Promise<Sdk>((resolve, reject) => {
    const script = document.createElement('script')
    const clearListener = listen(ready)
    const timer = window.setTimeout(fail, 12_000)
    script.src = url
    script.async = true
    script.onload = ready
    script.onerror = fail

    function cleanup() {
      clearListener()
      window.clearTimeout(timer)
      script.onload = script.onerror = null
    }
    function ready() {
      const sdk = get()
      if (!sdk) return
      cleanup()
      resolve(sdk)
    }
    function fail() {
      cleanup()
      script.remove()
      reject(new Error('暂时无法加载平台播放组件'))
    }
    document.head.append(script)
  })
}

function loadAppleMusic(developerToken: string) {
  appleInstance ??= loadSdk('https://js-cdn.music.apple.com/musickit/v3/musickit.js', () => browser.MusicKit?.configure ? browser.MusicKit : undefined, (ready) => {
    document.addEventListener('musickitloaded', ready)
    return () => document.removeEventListener('musickitloaded', ready)
  }).then(async (kit) => {
    await kit.configure({ developerToken, app: { name: defaultSiteName } })
    return kit.getInstance()
  }).catch((error) => { appleInstance = undefined; throw error })
  return appleInstance
}

function loadSpotifySdk() {
  spotifySdk ??= loadSdk('https://sdk.scdn.co/spotify-player.js', () => browser.Spotify?.Player ? browser.Spotify : undefined, (ready) => {
    browser.onSpotifyWebPlaybackSDKReady = ready
    return () => { if (browser.onSpotifyWebPlaybackSDKReady === ready) delete browser.onSpotifyWebPlaybackSDKReady }
  }).catch((error) => { spotifySdk = undefined; throw error })
  return spotifySdk
}

function runApple(command: () => Promise<void>) {
  const done = appleCommand.then(command)
  appleCommand = done.catch(() => {})
  return done
}

function appleStream(music: AppleMusic, id: string, signal: AbortSignal): StreamingAudio {
  signal.throwIfAborted()
  let queued = false
  let used = false
  return {
    play: () => runApple(async () => {
      signal.throwIfAborted()
      used = true
      if (!queued) {
        await music.setQueue({ song: id })
        signal.throwIfAborted()
        queued = true
      }
      await music.play()
    }),
    pause: async () => { await music.pause() },
    seek: async (time) => { await music.seekToTime(time) },
    subscribe(update, unavailable) {
      const events = ['playbackStateDidChange', 'playbackTimeDidChange', 'playbackDurationDidChange']
      const report = () => update(queued ? { playing: music.isPlaying, elapsed: music.currentPlaybackTime || 0,
        duration: music.currentPlaybackDuration || 0 } : idle)
      const checkAuthorization = () => { if (!music.isAuthorized) unavailable() }
      for (const event of events) music.addEventListener(event, report)
      music.addEventListener('mediaPlaybackError', unavailable)
      music.addEventListener('authorizationStatusDidChange', checkAuthorization)
      report()
      return () => {
        for (const event of events) music.removeEventListener(event, report)
        music.removeEventListener('mediaPlaybackError', unavailable)
        music.removeEventListener('authorizationStatusDidChange', checkAuthorization)
      }
    },
    close: () => { if (used) void runApple(async () => { await music.stop() }).catch(() => {}) },
  }
}

async function spotifyStream(id: string, signal: AbortSignal): Promise<StreamingAudio> {
  const [sdk] = await Promise.all([loadSpotifySdk(), spotifyPlaybackToken()])
  signal.throwIfAborted()
  let closed = false
  let failed = false
  let listener: { update: (state: StreamingState) => void; unavailable: () => void } | undefined
  let snapshot = idle
  let receivedAt = 0
  let frame = 0
  let publishedElapsed = -1
  let deviceId = ''
  let started = false
  const player = new sdk.Player({ name: defaultSiteName, getOAuthToken: (callback) => {
    void spotifyPlaybackToken().then((token) => { if (!closed) callback(token) }, fail)
  } })

  function fail() {
    if (closed) return
    failed = true
    listener?.unavailable()
  }
  function close() {
    if (closed) return
    closed = true
    window.cancelAnimationFrame(frame)
    player.disconnect()
  }
  function report(now: number) {
    if (closed) return
    const elapsed = snapshot.playing ? Math.min(snapshot.duration, snapshot.elapsed + (now - receivedAt) / 1000) : snapshot.elapsed
    if (Math.floor(elapsed) !== publishedElapsed) {
      publishedElapsed = Math.floor(elapsed)
      listener?.update({ ...snapshot, elapsed })
    }
    if (snapshot.playing && elapsed < snapshot.duration) frame = window.requestAnimationFrame(report)
  }

  player.addListener('player_state_changed', (value) => {
    if (closed) return
    window.cancelAnimationFrame(frame)
    snapshot = value ? { playing: !value.paused, elapsed: value.position / 1000, duration: value.duration / 1000 } : idle
    receivedAt = performance.now()
    publishedElapsed = -1
    report(receivedAt)
  })
  const errors = ['initialization_error', 'authentication_error', 'account_error', 'playback_error', 'not_ready'] as const
  try {
    deviceId = await new Promise<string>((resolve, reject) => {
      const abort = () => stop(signal.reason)
      const timer = window.setTimeout(() => stop(new Error('Spotify 播放设备连接超时')), 12_000)
      function cleanup() { window.clearTimeout(timer); signal.removeEventListener('abort', abort) }
      function stop(error: unknown) { cleanup(); reject(error) }
      signal.addEventListener('abort', abort, { once: true })
      player.addListener('ready', ({ device_id }) => { cleanup(); resolve(device_id) })
      for (const event of errors) player.addListener(event, () => {
        fail()
        stop(new Error('Spotify 未能开启站内播放'))
      })
      void player.connect().then((ready) => { if (!ready) stop(new Error('Spotify 播放设备连接失败')) }, stop)
    })
    signal.throwIfAborted()
  } catch (error) { close(); throw error }

  return {
    async play() {
      await player.activateElement()
      signal.throwIfAborted()
      if (started) { await player.resume(); return }
      const token = await spotifyPlaybackToken()
      const response = await fetch(`https://api.spotify.com/v1/me/player/play?${new URLSearchParams({ device_id: deviceId })}`, {
        method: 'PUT', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ uris: [`spotify:track:${id}`] }), signal: AbortSignal.any([signal, AbortSignal.timeout(12_000)]), redirect: 'error',
      })
      if (!response.ok) throw new Error('Spotify 未授予此曲目的站内播放权限')
      started = true
    },
    pause: () => player.pause(),
    seek: (time) => player.seek(Math.round(time * 1000)),
    subscribe(update, unavailable) {
      listener = { update, unavailable }
      update(snapshot)
      if (failed) unavailable()
      return () => { listener = undefined }
    },
    close,
  }
}

export async function musicPlaybackDriver(source: MusicProviderTrack['source'], appleToken: string): Promise<MusicPlaybackDriver> {
  if (source === 'spotify') return {
    isAuthorized: hasSpotifyPlaybackSession,
    signIn: (id) => signInToSpotifyPlayback(`spotify:${id}`),
    connect: spotifyStream,
  }
  const music = await loadAppleMusic(appleToken)
  return {
    isAuthorized: () => music.isAuthorized,
    async signIn() {
      await music.authorize()
      if (!music.isAuthorized) throw new Error('Apple Music 授权未完成')
    },
    connect: async (id, signal) => appleStream(music, id, signal),
  }
}
