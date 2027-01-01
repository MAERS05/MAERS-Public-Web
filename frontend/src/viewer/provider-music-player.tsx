/** 在共用播放器内承载 Apple Music 和 Spotify 来源的播放控制。 */

import { useCallback, useEffect, useRef, useState } from 'react'
import { ArrowUpRightIcon, SkipBackIcon, SkipForwardIcon } from 'lucide-react'
import { MediaTextContent } from '@/components/media-text'
import { Button } from '@/components/ui/button'
import { buttonVariants } from '@/components/ui/button-variants'
import { musicDLSources, type MusicProviderTrack } from '@/lib/audiovisual'
import type { MusicPlaybackDriver } from '@/lib/music-playback-sdks'
import { spotifyPlaybackClientId } from '@/lib/spotify-playback-auth'
import type { AudioPlayMode } from '@/lib/audio-play-mode'
import { AudioPlayer, type AudioTrack, type PlaybackOwnership, type StreamingAudio } from './audio-player'

type ProviderMusicPlayerProps = {
  track: AudioTrack; provider: MusicProviderTrack; canStep: boolean; onStep: (direction: -1 | 1) => void
  playMode?: AudioPlayMode; onTogglePlayMode?: () => void
} & PlaybackOwnership

const appleToken = import.meta.env.VITE_APPLE_MUSIC_DEVELOPER_TOKEN?.trim() ?? ''

export function ProviderMusicPlayer({ track, provider, canStep, onStep, pageVisible, ownsPlayback, onPlaybackStart, playMode, onTogglePlayMode }: ProviderMusicPlayerProps) {
  const { id, source } = provider
  const [driver, setDriver] = useState<MusicPlaybackDriver>()
  const [authorized, setAuthorized] = useState(false)
  const [stream, setStream] = useState<StreamingAudio>()
  const [signingIn, setSigningIn] = useState(false)
  const [notice, setNotice] = useState('')
  const embed = useRef<HTMLElement>(null)
  const fallBackToEmbed = useCallback(() => {
    setAuthorized(false)
    setStream(undefined)
    setNotice('自定义播放暂不可用，可使用平台播放器。')
  }, [])

  useEffect(() => {
    if (window.matchMedia('(max-width: 820px)').matches) embed.current?.scrollIntoView({ block: 'nearest' })
  }, [])

  useEffect(() => {
    if (!(source === 'apple' ? appleToken : spotifyPlaybackClientId)) return
    const controller = new AbortController()
    void import('@/lib/music-playback-sdks').then(({ musicPlaybackDriver }) => musicPlaybackDriver(source, appleToken))
      .then((value) => {
        if (controller.signal.aborted) return
        setDriver(value)
        setAuthorized(value.isAuthorized())
      }).catch(() => { if (!controller.signal.aborted) fallBackToEmbed() })
    return () => controller.abort()
  }, [source, fallBackToEmbed])

  useEffect(() => {
    if (!driver || !authorized) return
    const controller = new AbortController()
    let connected: StreamingAudio | undefined
    void driver.connect(id, controller.signal).then((value) => {
      if (controller.signal.aborted) { value.close(); return }
      connected = value
      setStream(value)
    }).catch(() => { if (!controller.signal.aborted) fallBackToEmbed() })
    return () => { controller.abort(); connected?.close() }
  }, [driver, authorized, id, fallBackToEmbed])

  async function signIn() {
    if (!driver || signingIn) return
    setSigningIn(true)
    setNotice('')
    try {
      if (!driver.isAuthorized()) await driver.signIn(id)
      setAuthorized(driver.isAuthorized())
    } catch { fallBackToEmbed() }
    finally { setSigningIn(false) }
  }

  if (stream) return <AudioPlayer sourceKey={`${source}:${id}`} track={track} playback={{ stream }} canStep={canStep} onStep={onStep}
    pageVisible={pageVisible} ownsPlayback={ownsPlayback} onPlaybackStart={onPlaybackStart} onStreamError={fallBackToEmbed}
    playMode={playMode} onTogglePlayMode={onTogglePlayMode} />

  const name = musicDLSources[provider.source]
  const apple = provider.source === 'apple'
  return <section ref={embed} className="audio-player flex flex-col gap-2 max-[324px]:-mx-1" aria-label={`${name} 播放器`}>
    <iframe src={provider.embedUrl} title={`${name} 播放器 · ${track.title}`} width="100%" height={apple ? 175 : 152}
      className="audio-provider-embed block w-full rounded-xl border-0" data-provider={source} allow="autoplay; encrypted-media; fullscreen; clipboard-write; picture-in-picture"
      sandbox={apple ? 'allow-forms allow-popups allow-same-origin allow-scripts allow-storage-access-by-user-activation allow-top-navigation-by-user-activation' : undefined}
      allowFullScreen referrerPolicy="strict-origin-when-cross-origin" />
    <div className="flex flex-wrap items-center justify-center gap-1">
      {canStep ? <Button type="button" variant="ghost" size="icon-touch" aria-label="上一首" onClick={() => onStep(-1)}><SkipBackIcon /></Button> : null}
      <a href={provider.url} target="_blank" rel="noopener noreferrer" className={buttonVariants({ variant: 'ghost', size: 'touch' })}>
        打开 {name} 或登录<ArrowUpRightIcon data-icon="inline-end" />
      </a>
      {canStep ? <Button type="button" variant="ghost" size="icon-touch" aria-label="下一首" onClick={() => onStep(1)}><SkipForwardIcon /></Button> : null}
    </div>
    {driver && !authorized ? <Button type="button" variant="outline" size="touch" disabled={signingIn} onClick={() => void signIn()}>
      {signingIn ? '正在授权…' : `授权 ${name} 自定义播放`}
    </Button> : null}
    {notice || authorized ? <p className="text-center text-xs text-muted-foreground" role="status">{notice || '正在连接自定义播放器…'}</p> : null}
    {track.customMarkdown?.trim() || track.description?.trim() ? <details className="rounded-xl border border-border px-4 py-3">
      <summary className="cursor-pointer text-sm">想法</summary>
      <div className="mt-3"><MediaTextContent customMarkdown={track.customMarkdown} description={track.description} /></div>
    </details> : null}
  </section>
}
