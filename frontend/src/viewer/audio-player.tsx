/** 共用音频播放状态、进度、控制栏和正文展示，适配主播放器与悬浮窗。 */

import { useCallback, useEffect, useEffectEvent, useLayoutEffect, useRef, useState, type CSSProperties, type MouseEvent as ReactMouseEvent, type RefObject } from 'react'
import { ArrowUpRightIcon, Disc3Icon, HeadphonesIcon, ListOrderedIcon, Music2Icon, PauseIcon, PlayIcon, Repeat1Icon, ShuffleIcon, SkipBackIcon, SkipForwardIcon, type LucideIcon } from 'lucide-react'
import { MediaTextContent } from '@/components/media-text'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { buttonVariants } from '@/components/ui/button-variants'
import { Select, SelectContent, SelectGroup, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { audioPlayModeLabels, type AudioPlayMode } from '@/lib/audio-play-mode'
import { audioTimeLabel, isMusicQuality, musicQualities, type MediaTextFields, type MusicQuality } from '@/lib/audiovisual'
import { proxiedImageSources } from '@/lib/image-proxy'
import { ruleForTag, tagRuleLabels, type TagRuleMode, type TagRules } from '@/lib/tag-categories'

export type AudioTrack = {
  title: string; url: string | null; artists: string; cover?: string; duration?: number
} & MediaTextFields

export type LyricLine = { time: number | null; text: string }
type ResolvedAudio = { url: string; quality?: MusicQuality }
export type StreamingState = { playing: boolean; elapsed: number; duration: number }
export type StreamingAudio = {
  play: () => Promise<void>; pause: () => Promise<void>; seek: (time: number) => Promise<void>
  subscribe: (update: (state: StreamingState) => void, unavailable: () => void) => () => void
  close: () => void
}
export type AudioPlayback = {
  url?: string
  resolve?: (signal: AbortSignal, quality?: MusicQuality) => Promise<ResolvedAudio | null>
  loadLyrics?: (signal: AbortSignal) => Promise<LyricLine[]>
  stream?: StreamingAudio
}
export type PlaybackOwnership = { pageVisible: boolean; ownsPlayback: boolean; onPlaybackStart: () => void }
const playModeIcons: Record<AudioPlayMode, LucideIcon> = {
  sequential: ListOrderedIcon, 'repeat-one': Repeat1Icon, shuffle: ShuffleIcon,
}
const qualityItems = (Object.keys(musicQualities) as MusicQuality[]).map((value) => ({ value, label: musicQualities[value] }))

export function AudioRowCover({ src, icon: Icon = Music2Icon }: { src?: string; icon?: LucideIcon }) {
  const [failed, setFailed] = useState<string[]>([])
  const current = proxiedImageSources(src).find((url) => !failed.includes(url))
  return <span aria-hidden="true" className="audio-row-cover grid shrink-0 place-items-center overflow-hidden rounded-md bg-muted text-muted-foreground">
    {current
      ? <img src={current} alt="" width={40} height={40} className="size-full object-cover" loading="lazy" decoding="async" referrerPolicy="no-referrer" onError={() => setFailed((urls) => [...urls, current])} />
      : <Icon className="size-5" />}
  </span>
}

export function AudioRowMetadata({ text, title, tags, rules, mode, onToggleTag }: {
  text: string; title: string; tags: string[]; rules: TagRules; mode: TagRuleMode; onToggleTag: (tag: string) => void
}) {
  return <div className="mt-[3px] flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1"
    role={tags.length ? 'group' : undefined} aria-label={tags.length ? `${title}的标签` : undefined}>
    {text ? <span className="audio-track-subtitle">{text}</span> : null}
    {tags.map((tag) => {
      const active = ruleForTag(rules, tag)
      return <Badge key={tag} variant="filter" render={<button type="button" />}
        className="max-w-full wrap-anywhere whitespace-normal data-[filter-active=true]:bg-primary data-[filter-active=true]:text-primary-foreground"
        data-filter-active={Boolean(active)} data-excluded={active === 'exclude'} aria-pressed={active === mode}
        aria-label={`${tagRuleLabels[mode]}标签：${tag}`} onClick={() => onToggleTag(tag)}>{tag}</Badge>
    })}
  </div>
}

type AudioPlayerProps = {
  track?: AudioTrack; playback?: AudioPlayback; title?: string; placeholder?: string
  artwork?: 'disc' | 'cover'; artworkIcon?: LucideIcon
  canStep?: boolean; onStep?: (direction: -1 | 1) => void; stepUnit?: '首' | '档节目'; onEnded?: () => void
  onStreamError?: () => void
  quality?: MusicQuality; onChangeQuality?: (quality: MusicQuality) => void
  playMode?: AudioPlayMode; onTogglePlayMode?: () => void
  lyricsOnly?: boolean; onToggleLyrics?: () => void
  floatingLyrics?: boolean; onToggleFloatingLyrics?: () => void
} & PlaybackOwnership

export function AudioPlayer({ sourceKey, ...props }: AudioPlayerProps & { sourceKey: string | number }) {
  const element = useRef<HTMLAudioElement>(null)
  const { ownsPlayback, playback } = props
  useEffect(() => {
    if (!ownsPlayback) return
    const session = (navigator as Navigator & { audioSession?: { type: string } }).audioSession
    if (!session) return
    const previous = session.type
    session.type = 'playback'
    return () => { session.type = previous }
  }, [ownsPlayback])

  function seek(time: number) {
    if (element.current) element.current.currentTime = time
  }

  const setSource = useCallback((url: string, position?: number) => {
    const audio = element.current
    if (!audio) return
    audio.src = url
    if (position !== undefined) audio.currentTime = position
  }, [])

  // The playback element stays mounted while the presentation resets for each track.
  return <>
    <AudioPlayerContent key={sourceKey} element={element} onSeek={seek} onSetSource={setSource} {...props} />
    {playback && !playback.stream ? <audio ref={element} preload="metadata" /> : null}
  </>
}

function AudioPlayerContent({ element, onSeek, onSetSource, track, playback, title = '音乐播放器', placeholder = '选择一首歌开始播放。', artwork = 'disc',
  artworkIcon: ArtworkIcon = Disc3Icon, canStep = false, lyricsOnly, onToggleLyrics, floatingLyrics = false, onToggleFloatingLyrics,
  quality, onChangeQuality, playMode, onTogglePlayMode, onStep, stepUnit = '首', onEnded, pageVisible, ownsPlayback, onPlaybackStart, onStreamError,
}: AudioPlayerProps & { element: RefObject<HTMLAudioElement | null>; onSeek: (time: number) => void; onSetSource: (url: string, position?: number) => void }) {
  const { url: directUrl, resolve, loadLyrics, stream } = playback ?? {}
  const canPlay = Boolean(directUrl || resolve || stream)
  const playerPanel = useRef<HTMLElement>(null)
  const lyricsViewport = useRef<HTMLDivElement>(null)
  const activeLyric = useRef<HTMLButtonElement>(null)
  const lyricScrollFrame = useRef<number | null>(null)
  const lyricDragCleanup = useRef<(() => void) | null>(null)
  const suppressLyricClick = useRef(false)
  const readingLyricsUntil = useRef(0)
  const textButton = useRef<HTMLButtonElement>(null)
  const playerButton = useRef<HTMLButtonElement>(null)
  const qualityRequest = useRef<AbortController>(null)
  const [showText, setShowText] = useState(false)
  const [playbackProblem, setPlaybackProblem] = useState('')
  const [state, setState] = useState<'loading' | 'ready' | 'unavailable'>(stream ? 'ready' : canPlay ? 'loading' : 'unavailable')
  const [playing, setPlaying] = useState(false)
  const [hasPlayed, setHasPlayed] = useState(false)
  const [playerVisible, setPlayerVisible] = useState(true)
  const [elapsed, setElapsed] = useState(0)
  const [duration, setDuration] = useState(0)
  const [coverFailed, setCoverFailed] = useState<string[]>([])
  const cover = proxiedImageSources(track?.cover).find((url) => !coverFailed.includes(url))
  const [revision, setRevision] = useState(0)
  const [lyrics, setLyrics] = useState<LyricLine[] | 'unavailable' | null>(null)
  const [activeQuality, setActiveQuality] = useState<MusicQuality>()
  const [availableQualities, setAvailableQualities] = useState<MusicQuality[]>([])
  const [switchingQuality, setSwitchingQuality] = useState(false)
  const canSeek = state === 'ready' && duration > 0
  const showLyrics = Boolean(loadLyrics && lyricsOnly)
  const lyricLines = Array.isArray(lyrics) ? lyrics : []
  const activeIndex = lyricLines.findLastIndex((line) => line.time !== null && line.time <= elapsed)
  const preview = lyricLines[activeIndex]?.text ?? (lyricLines[0]?.time === null ? lyricLines[0].text : '')
  const lyricsStatus = lyrics === 'unavailable' ? '暂时无法读取歌词' : loadLyrics && lyrics === null ? '正在读取歌词…' : '暂无歌词'
  const trackTitle = track?.title
  const heading = trackTitle?.trim() || title
  const artist = track?.artists
  const hasTrack = Boolean(track)
  const hasTrackControls = canStep && Boolean(onStep)
  const hasSystemControls = !stream && ownsPlayback && hasPlayed
  const notifyStarted = useEffectEvent(onPlaybackStart)
  const notifyEnded = useEffectEvent(() => onEnded?.())
  const notifyStreamError = useEffectEvent(() => onStreamError?.())
  const stepFromSystem = useEffectEvent((direction: -1 | 1) => onStep?.(direction))
  const preferredQuality = useEffectEvent(() => quality)

  // 在首次绘制前确定主播放器是否可见，再观察滚动造成的可见性变化。
  useLayoutEffect(() => {
    const panel = playerPanel.current
    if (!pageVisible || !hasTrack || !panel) return
    const bounds = panel.getBoundingClientRect()
    const viewport = panel.closest('.gallery-shell')?.getBoundingClientRect()
    const top = Math.max(0, viewport?.top ?? 0)
    const bottom = Math.min(window.innerHeight, viewport?.bottom ?? window.innerHeight)
    setPlayerVisible(bounds.width > 0 && bounds.height > 0 && bounds.bottom > top && bounds.top < bottom)
    let observing = true
    const observer = new IntersectionObserver(([entry]) => {
      if (observing && entry) setPlayerVisible(entry.isIntersecting && entry.intersectionRect.height > 0)
    })
    observer.observe(panel)
    return () => { observing = false; observer.disconnect() }
  }, [hasTrack, pageVisible])

  useEffect(() => {
    if (!stream) return
    // 来源 SDK 和原生音频共用进度显示，播放权在实际开始播放时更新。
    let wasPlaying = false
    return stream.subscribe(({ playing: nextPlaying, elapsed: nextElapsed, duration: nextDuration }) => {
      setPlaying(nextPlaying)
      setElapsed(nextElapsed)
      setDuration(nextDuration)
      if (nextPlaying && !wasPlaying) notifyStarted()
      wasPlaying = nextPlaying
    }, () => notifyStreamError())
  }, [stream])

  useEffect(() => {
    const audio = element.current
    if (!audio || (!directUrl && !resolve)) return
    const controller = new AbortController()
    // 已有地址先尝试播放。失败后重新解析音源，切歌时取消上一次解析。
    const useDirect = Boolean(directUrl && (!resolve || revision === 0))

    function unavailable(message = '') {
      if (controller.signal.aborted) return
      setPlaying(false)
      if (useDirect && resolve) {
        controller.abort()
        setState('loading')
        setRevision(1)
      } else {
        setPlaybackProblem(message)
        setState('unavailable')
      }
    }

    function mediaError() {
      if (audio?.getAttribute('src')) unavailable('已取得音源，但浏览器无法播放，请重试或到原站播放。')
    }

    const events = {
      error: mediaError,
      playing: () => { setPlaying(true); setHasPlayed(true); setState('ready'); notifyStarted() },
      pause: () => setPlaying(false),
      canplay: () => setState('ready'),
      timeupdate: () => setElapsed(audio.currentTime),
      durationchange: () => setDuration(Number.isFinite(audio.duration) ? audio.duration : 0),
      ended: () => { setPlaying(false); notifyEnded() },
    }
    for (const [name, listener] of Object.entries(events)) audio.addEventListener(name, listener)
    const initialQuality = preferredQuality()
    const loading: Promise<ResolvedAudio | null> | undefined = useDirect && directUrl
      ? Promise.resolve({ url: directUrl }) : resolve?.(controller.signal, initialQuality)
    void loading?.then(async (initialSource) => {
      if (controller.signal.aborted) return
      // A new track can start at its standard tier if the previous preference is unavailable.
      const source = initialSource ?? (initialQuality && initialQuality !== 'standard'
        ? await resolve?.(controller.signal, 'standard') : null)
      if (controller.signal.aborted) return
      if (!source) { unavailable(); return }
      setActiveQuality(source.quality)
      onSetSource(source.url)
      try { await audio.play() }
      catch (error) {
        if (controller.signal.aborted) return
        if (error instanceof DOMException && error.name === 'NotAllowedError') setState('ready')
        else unavailable('已取得音源，但浏览器无法播放，请重试或到原站播放。')
      }
    }).catch((error: unknown) => unavailable(error instanceof Error ? error.message : undefined))
    return () => {
      controller.abort()
      qualityRequest.current?.abort()
      qualityRequest.current = null
      for (const [name, listener] of Object.entries(events)) audio.removeEventListener(name, listener)
      audio.pause()
      audio.removeAttribute('src')
      audio.load()
    }
  }, [element, directUrl, resolve, revision, onSetSource])

  useEffect(() => {
    const audio = element.current
    if (!hasSystemControls || !audio || !trackTitle || !('mediaSession' in navigator)) return
    const session = navigator.mediaSession
    if (typeof MediaMetadata === 'function') {
      session.metadata = new MediaMetadata({ title: trackTitle, artist, artwork: cover ? [{ src: cover }] : [] })
    }
    session.playbackState = audio.paused ? 'paused' : 'playing'
    const actions: [MediaSessionAction, MediaSessionActionHandler][] = [
      ['play', () => { void audio.play().catch(() => { /* The browser handles media interruptions. */ }) }],
      ['pause', () => audio.pause()],
    ]
    if (hasTrackControls) {
      actions.push(['previoustrack', () => stepFromSystem(-1)], ['nexttrack', () => stepFromSystem(1)])
    }
    const registered: MediaSessionAction[] = []
    for (const [action, handler] of actions) {
      try { session.setActionHandler(action, handler); registered.push(action) }
      catch { /* A browser may omit individual media actions. */ }
    }
    return () => {
      for (const action of registered) session.setActionHandler(action, null)
      session.metadata = null
      session.playbackState = 'none'
    }
  }, [element, hasSystemControls, trackTitle, artist, cover, hasTrackControls])

  useEffect(() => {
    if (!hasSystemControls || !('mediaSession' in navigator)) return
    const session = navigator.mediaSession
    session.playbackState = playing ? 'playing' : 'paused'
  }, [hasSystemControls, playing])

  useEffect(() => {
    if (!loadLyrics) return
    const controller = new AbortController()
    void loadLyrics(controller.signal).then((lines) => {
      if (!controller.signal.aborted) setLyrics(lines)
    }).catch(() => { if (!controller.signal.aborted) setLyrics('unavailable') })
    return () => controller.abort()
  }, [loadLyrics])

  const stopLyricScroll = useCallback(() => {
    if (lyricScrollFrame.current === null) return
    cancelAnimationFrame(lyricScrollFrame.current)
    lyricScrollFrame.current = null
  }, [])

  function pauseLyricFollow() {
    readingLyricsUntil.current = performance.now() + 1500
    stopLyricScroll()
  }

  function startLyricDrag(event: ReactMouseEvent<HTMLDivElement>) {
    if (event.button !== 0) return
    const viewport = event.currentTarget
    const startY = event.clientY
    const startTop = viewport.scrollTop
    let moved = false
    pauseLyricFollow()
    const move = (moveEvent: MouseEvent) => {
      const dy = moveEvent.clientY - startY
      if (!moved && Math.abs(dy) <= 4) return
      moved = true
      viewport.scrollTop = startTop - dy
      pauseLyricFollow()
      moveEvent.preventDefault()
    }
    const end = () => {
      window.removeEventListener('mousemove', move)
      window.removeEventListener('mouseup', end)
      lyricDragCleanup.current = null
      if (!moved) return
      suppressLyricClick.current = true
      window.setTimeout(() => { suppressLyricClick.current = false }, 200)
    }
    lyricDragCleanup.current?.()
    lyricDragCleanup.current = end
    window.addEventListener('mousemove', move)
    window.addEventListener('mouseup', end)
  }

  useEffect(() => () => lyricDragCleanup.current?.(), [])

  useEffect(() => {
    const viewport = lyricsViewport.current
    if (!viewport || showText || performance.now() < readingLyricsUntil.current) return
    const line = activeLyric.current
    if (!line) {
      viewport.scrollTop = 0
      return
    }

    const center = line.offsetTop - (viewport.clientHeight - line.offsetHeight) / 2
    const target = Math.max(0, Math.min(center, viewport.scrollHeight - viewport.clientHeight))
    const from = viewport.scrollTop
    if (Math.abs(target - from) < 1 || window.matchMedia('(prefers-reduced-motion: reduce)').matches) {
      viewport.scrollTop = target
      return
    }

    const startedAt = performance.now()
    const scroll = (now: number) => {
      const progress = Math.min(1, (now - startedAt) / 320)
      const eased = 1 - (1 - progress) ** 3
      viewport.scrollTop = from + (target - from) * eased
      lyricScrollFrame.current = progress < 1 ? requestAnimationFrame(scroll) : null
    }
    lyricScrollFrame.current = requestAnimationFrame(scroll)
    return stopLyricScroll
  }, [showLyrics, showText, activeIndex, stopLyricScroll])

  function flip(toText: boolean) {
    setShowText(toText)
    const target = toText ? playerButton : textButton
    requestAnimationFrame(() => target.current?.focus({ preventScroll: true }))
  }

  function seek(time: number) {
    if (!canSeek) return
    if (stream) void stream.seek(time).catch(() => onStreamError?.())
    else onSeek(time)
    setElapsed(time)
  }

  function togglePlayback() {
    if (stream) {
      void (playing ? stream.pause() : stream.play()).catch(() => onStreamError?.())
      return
    }
    const audio = element.current
    if (!audio) return
    if (state === 'unavailable') {
      setElapsed(0); setDuration(0); setPlaybackProblem(''); setState('loading'); setRevision((value) => value + 1)
    } else if (audio.paused) playAudio(audio)
    else audio.pause()
  }

  function playAudio(audio: HTMLAudioElement) {
    void audio.play().catch((error) => {
      if (!(error instanceof DOMException && (error.name === 'AbortError' || error.name === 'NotAllowedError'))) setState('unavailable')
    })
  }

  function checkQualities(open: boolean) {
    if (!open || !resolve || qualityRequest.current) return
    const controller = new AbortController()
    qualityRequest.current = controller
    const checks = qualityItems.map(async ({ value }) => {
      if (state === 'ready' && value === activeQuality) return value
      const source = await resolve(controller.signal, value)
      return source?.quality === value ? value : null
    })
    void Promise.allSettled(checks).then((results) => {
      if (controller.signal.aborted) return
      setAvailableQualities(results.flatMap((result) => result.status === 'fulfilled' && result.value ? [result.value] : []))
    }).finally(() => {
      if (qualityRequest.current === controller) qualityRequest.current = null
    })
  }

  async function changeQuality(next: MusicQuality) {
    const audio = element.current
    if (!audio || !resolve || !availableQualities.includes(next) || switchingQuality) return
    const controller = new AbortController()
    qualityRequest.current?.abort()
    qualityRequest.current = controller
    setSwitchingQuality(true)
    try {
      const source = await resolve(controller.signal, next)
      if (controller.signal.aborted) return
      if (source?.quality !== next) {
        setAvailableQualities((values) => values.filter((value) => value !== next))
        return
      }
      onChangeQuality?.(next)
      setActiveQuality(next)
      const previous = audio.getAttribute('src')
      if (previous === source.url && state !== 'unavailable') return
      const position = audio.currentTime
      const resume = !previous || !audio.paused || state === 'unavailable'
      setState('loading')
      setPlaying(false)
      onSetSource(source.url, position)
      if (resume) playAudio(audio)
    } catch {
      if (!controller.signal.aborted) setAvailableQualities((values) => values.filter((value) => value !== next))
    } finally {
      if (qualityRequest.current === controller) qualityRequest.current = null
      if (!controller.signal.aborted) setSwitchingQuality(false)
    }
  }

  const PlayModeIcon = playMode ? playModeIcons[playMode] : null
  const playModeLabel = playMode ? audioPlayModeLabels[playMode] : ''
  const timeline = <div className="audio-player-timeline">
    <span>{audioTimeLabel(elapsed)}</span>
    <input aria-label="播放进度" type="range" min={0} max={duration || 1} step={0.1} value={Math.min(elapsed, duration)} disabled={!canSeek}
      style={{ '--audio-progress': `${duration ? Math.min(elapsed / duration, 1) * 100 : 0}%` } as CSSProperties}
      onChange={(event) => seek(event.currentTarget.valueAsNumber)} />
    <span>{audioTimeLabel(duration || track?.duration || 0)}</span>
  </div>
  const controls = <>
    {quality ? <Select items={qualityItems} value={activeQuality ?? null} onOpenChange={checkQualities}
      onValueChange={(next) => { if (isMusicQuality(next)) void changeQuality(next) }}>
      <SelectTrigger size="comfortable" className="audio-quality-trigger" aria-label="播放音质" disabled={state === 'loading' || switchingQuality}>
        <SelectValue className="justify-center" placeholder={musicQualities[quality]} />
      </SelectTrigger>
      <SelectContent align="start" alignItemWithTrigger={false}><SelectGroup>
        {qualityItems.map(({ value, label }) => <SelectItem key={value} value={value}
          disabled={!availableQualities.includes(value) && !(state === 'ready' && activeQuality === value)}>{label}</SelectItem>)}
      </SelectGroup></SelectContent>
    </Select> : null}
    {onStep ? <Button type="button" variant="ghost" size="icon-touch" className="audio-prev rounded-full" aria-label={`上一${stepUnit}`} disabled={!canStep} onClick={() => onStep(-1)}><SkipBackIcon /></Button> : null}
    <Button type="button" size="icon-touch" className="audio-play rounded-full" aria-label={playing ? '暂停' : state === 'unavailable' && canPlay ? '重试播放' : '播放'}
      disabled={!canPlay || state === 'loading' || (state === 'unavailable' && switchingQuality)} onClick={togglePlayback}>{playing ? <PauseIcon /> : <PlayIcon />}</Button>
    {onStep ? <Button type="button" variant="ghost" size="icon-touch" className="audio-next rounded-full" aria-label={`下一${stepUnit}`} disabled={!canStep} onClick={() => onStep(1)}><SkipForwardIcon /></Button> : null}
    {PlayModeIcon && onTogglePlayMode ? <Button type="button" variant="ghost" size="icon-touch"
      className="audio-mode-trigger rounded-full" title={`播放模式：${playModeLabel}`}
      aria-label={`播放模式：${playModeLabel}，点击切换`} onClick={onTogglePlayMode}>
      <PlayModeIcon aria-hidden="true" />
    </Button> : null}
  </>

  const player = <section ref={playerPanel} className="audio-player" aria-label={heading}>
    <div className="audio-player-card" data-flipped={showText}>
      <div className="audio-player-face" inert={showText} aria-hidden={showText}>
        <div className="audio-player-heading">
          <h2>{heading}</h2>
          {track ? <div className="flex shrink-0 items-center gap-1">
            {loadLyrics ? <button type="button" className="size-7 cursor-pointer text-sm text-muted-foreground aria-pressed:text-primary focus-visible:underline focus-visible:outline-none"
              aria-label="纯歌词" aria-pressed={showLyrics} onClick={onToggleLyrics}>词</button> : null}
            <Button ref={textButton} type="button" variant="ghost" size="icon-sm" aria-label="查看想法" onClick={() => flip(true)}>文</Button>
          </div> : <HeadphonesIcon aria-hidden="true" />}
        </div>
        <div className="audio-player-art" data-lyrics-only={showLyrics}>
          {showLyrics ? <div className="audio-player-lyrics" ref={lyricsViewport} data-empty={!lyricLines.length}
            role="region" aria-label="歌词" tabIndex={lyricLines.length ? 0 : undefined}
            onWheel={pauseLyricFollow} onTouchMove={pauseLyricFollow} onMouseDown={startLyricDrag}
            onClickCapture={(event) => {
              if (!suppressLyricClick.current) return
              suppressLyricClick.current = false
              event.preventDefault()
              event.stopPropagation()
            }}
            onKeyDown={(event) => {
              if (['ArrowUp', 'ArrowDown', 'PageUp', 'PageDown', 'Home', 'End'].includes(event.key)) pauseLyricFollow()
            }}>
            {lyricLines.length ? lyricLines.map(({ text, time }, index) => {
              if (!text) return null
              if (time === null) return <p key={index}>{text}</p>
              const current = index === activeIndex
              return <button key={index} type="button" disabled={!canSeek || time >= duration}
                aria-current={current ? 'true' : undefined} ref={current ? activeLyric : undefined}
                onClick={() => {
                  readingLyricsUntil.current = 0
                  seek(time)
                }}>{text}</button>
            })
              : <p role="status">{lyricsStatus}</p>}
          </div> : <div className={artwork === 'cover' && cover ? 'audio-player-cover' : 'audio-player-disc'} data-playing={playing}>
            {cover ? <img src={cover} alt="" decoding="async"
              onAnimationStart={(event) => {
                // 切换栏目或纯歌词会重建唱片动画，从当前播放位置接续旋转。
                const [rotation] = event.currentTarget.getAnimations()
                if (rotation) rotation.currentTime = (element.current?.currentTime ?? elapsed) * 1000
              }}
              onError={() => setCoverFailed((urls) => [...urls, cover])} /> : <ArtworkIcon aria-hidden="true" />}
          </div>}
          {track ? <div className="audio-player-track"><h3>{track.title}</h3>{track.artists ? <p>{track.artists}</p> : null}</div>
            : <p className="audio-player-empty">{placeholder}</p>}
          {loadLyrics && !showLyrics ? <p className="audio-lyric-preview">{preview}</p> : null}
        </div>
        {playback ? <>
          {timeline}
          <div className="audio-player-actions">{controls}</div>
          {state !== 'ready' ? <p className="audio-player-status" role="status">
            {state === 'loading' ? '正在加载音频…' : playbackProblem || '来源暂未提供可用的站内播放地址。'}
          </p> : null}
        </> : track ? <p className="audio-player-status">{placeholder}</p> : null}
        {track?.url ? <a href={track.url} target="_blank" rel="noopener noreferrer" className={buttonVariants({ variant: 'ghost', size: 'sm', className: 'audio-source-link' })}>打开原站<ArrowUpRightIcon data-icon="inline-end" /></a> : null}
      </div>
      {track ? <div className="audio-player-face audio-player-back" inert={!showText} aria-hidden={!showText}>
        <div className="audio-player-heading">
          <h2>想法</h2>
          <Button ref={playerButton} type="button" variant="ghost" size="sm" onClick={() => flip(false)}>返回播放器</Button>
        </div>
        <div className="audio-player-notes" role="region" aria-label={`${track.title}的文本`} tabIndex={0}>
          <MediaTextContent customMarkdown={track.customMarkdown} description={track.description} />
        </div>
      </div> : null}
    </div>
  </section>
  const floatingLyricIndex = activeIndex >= 0 ? activeIndex : 0
  const floatingCurrentLyric = lyricLines[floatingLyricIndex]?.text
  const floatingPreviousLyric = lyricLines.findLast((line, index) => index < floatingLyricIndex && line.text)?.text
  const floatingNextLyric = lyricLines.find((line, index) => index > floatingLyricIndex && line.text)?.text
  return <>
    {player}
    {track && pageVisible && !playerVisible ? <div className="audio-floating-player" role="group" aria-label="悬浮播放器">
      <div className="audio-floating-heading">
        <div className="audio-floating-track flex min-w-0 items-center gap-3" aria-hidden={floatingLyrics}>
          <AudioRowCover src={track?.cover} icon={ArtworkIcon} />
          <div className="min-w-0 flex-1">
            <p className="truncate text-sm font-medium" title={track.title}>{track.title}</p>
            {track.artists ? <p className="mt-0.5 truncate text-xs text-muted-foreground">{track.artists}</p> : null}
          </div>
        </div>
        {onToggleFloatingLyrics ? <>
          <div className="audio-floating-lyrics" aria-hidden={!floatingLyrics}>
            {lyricLines.length ? <div className="audio-floating-lyric-window">
              <div className="audio-floating-lyric-flow" key={floatingLyricIndex}
                data-advance={floatingLyrics && Boolean(floatingPreviousLyric)}>
                {floatingPreviousLyric ? <p className="audio-floating-lyric-previous truncate text-sm font-medium"
                  aria-hidden="true">{floatingPreviousLyric}</p> : null}
                <p className="min-h-5 truncate text-sm font-medium" title={floatingCurrentLyric}>{floatingCurrentLyric}</p>
                <p className="mt-0.5 min-h-4 truncate text-xs text-muted-foreground" title={floatingNextLyric}>{floatingNextLyric}</p>
              </div>
            </div> : <p className="truncate text-sm text-muted-foreground" role="status">{lyricsStatus}</p>}
          </div>
          <Button type="button" variant="ghost" size="icon-touch"
            className="audio-floating-lyrics-toggle size-10 text-muted-foreground aria-pressed:font-semibold aria-pressed:text-primary"
            aria-label="悬浮歌词" aria-pressed={floatingLyrics} onClick={onToggleFloatingLyrics}>词</Button>
        </> : null}
      </div>
      {playback ? timeline : null}
      <div className="audio-floating-actions">{controls}</div>
    </div> : null}
  </>
}
