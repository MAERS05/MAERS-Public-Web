/** 观看端视频列表、视频详情和来源播放器。 */

import { useDeferredValue, useMemo, useRef, useState, useSyncExternalStore, type SetStateAction } from 'react'
import { ArrowRightIcon, ArrowUpRightIcon, ListVideoIcon, PlayIcon, SkipBackIcon, SkipForwardIcon, VideoIcon } from 'lucide-react'
import { DotNavigation } from '@/components/dot-navigation'
import { MediaTextContent } from '@/components/media-text'
import { VideoCover } from '@/components/video-cover'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Dialog, DialogContent, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { Tabs, TabsContent } from '@/components/ui/tabs'
import { bilibiliName, bilibiliVideoUrl, douyinVideoUrl, videoTags, youtubeVideoId, youtubeVideoUrl } from '@/lib/audiovisual'
import type { LibraryVideo, MusicData } from '@/lib/library-types'
import { categoryVideoItems, videoCategoryItemId } from '@/lib/resource-categories'
import { orderResources, resourceTitleForSort, sortResources, type ResourceSort } from '@/lib/resource-order'
import { searchLabels, videoSearchText } from '@/lib/resource-search'
import { matchesSearch } from '@/lib/search'
import { groupTags, matchesTagRules, orderResourceTags, ruleForTag, tagRuleLabels, toggleTagRule, type TagRuleMode, type TagRules } from '@/lib/tag-categories'
import { libraryAsset, useLibrary, useLibraryFavorites } from '@/lib/use-library'
import { useAccessibleLibrary, useLibraryCategories } from '@/lib/use-library-categories'
import { LibraryBrowseToolbar, LibraryCategoryIndex, LibraryViewTabs } from './library-categories'
import { LibraryEmpty, LibraryFavoriteStatus, LibraryFooter, LibraryLoading, LibrarySearch, LibrarySort, PageSubtitle } from './library-ui'
import { TagFilters } from './tag-filters'
import { useDetailMotion } from './detail-motion'
import { useDetailSwipe, type SwipeDirection } from './use-detail-swipe'
import { ViewerHeader } from './viewer-header'

const validVideoLibrary = (value: unknown): value is MusicData =>
  Boolean(value) && typeof value === 'object' && Array.isArray((value as MusicData).tracks)

const tagsForVideo = (video: LibraryVideo) => videoTags(video.tags)
const emptyVideos: LibraryVideo[] = []
const touchPlayerQuery = '(pointer: coarse)'

function subscribeToTouchPlayer(onChange: () => void) {
  const query = window.matchMedia(touchPlayerQuery)
  query.addEventListener('change', onChange)
  return () => query.removeEventListener('change', onChange)
}

const touchPlayerSnapshot = () => window.matchMedia(touchPlayerQuery).matches
const desktopPlayerSnapshot = () => false

function videoPlayer(video: LibraryVideo) {
  if (video.bvid) {
    const parameters = new URLSearchParams({ bvid: video.bvid, p: '1', autoplay: '1', muted: '0', danmaku: '0' })
    return { frame: `https://player.bilibili.com/player.html?${parameters}`, url: bilibiliVideoUrl(video.bvid), site: bilibiliName }
  }
  const youtubeId = youtubeVideoId(video.url)
  if (youtubeId) {
    return { frame: `https://www.youtube.com/embed/${youtubeId}?playsinline=1`, url: youtubeVideoUrl(youtubeId), site: 'YouTube' }
  }
  const url = douyinVideoUrl(video.url)
  if (!url) return null
  const id = url.slice(url.lastIndexOf('/') + 1)
  return { frame: `https://open.douyin.com/player/video?vid=${id}&autoplay=0`, url, site: '抖音' }
}

const tracksIn = (data: MusicData) => data.tracks

export function VideoPage() {
  const { data: publicData, error, retry } = useLibrary('library/music.json', validVideoLibrary)
  const categoryState = useLibraryCategories<MusicData>('video')
  const data = useAccessibleLibrary(publicData, categoryState.unlockedData, tracksIn)
  const { view, setView, showIndex, categoryLabel, category: activeCategory, categoryFilter, emptyCategory, isUncategorized, setCategory } = categoryState
  const [tagMode, setTagMode] = useState<TagRuleMode>('all')
  const [tagRules, setTagRules] = useState<TagRules>({ all: [], any: [], exclude: [] })
  const [search, setSearch] = useState('')
  const [sort, setSort] = useState<ResourceSort>('default')
  const query = useDeferredValue(showIndex ? '' : search.trim().toLowerCase())
  const [visibleCount, setVisibleCount] = useState(30)
  const [current, setCurrent] = useState<LibraryVideo | null>(null)
  const [queue, setQueue] = useState<LibraryVideo[]>([])
  const [entry, setEntry] = useState<{ id: string; trigger: HTMLButtonElement } | null>(null)
  const [playingVideoId, setPlayingVideoId] = useState<string | null>(null)
  const touchPlayer = useSyncExternalStore(subscribeToTouchPlayer, touchPlayerSnapshot, desktopPlayerSnapshot)
  const playerTrack = useRef<HTMLDivElement>(null)
  const { attach: motionRef, closing, dismiss, clear } = useDetailMotion(entry?.trigger ?? null)
  const videos = data?.items ?? emptyVideos
  const { favorites, statusFavorites, error: favoriteError, retry: retryFavorites, loading: loadingFavorites } = useLibraryFavorites('video')
  const categoryVideos = useMemo(() => Array.from(categoryVideoItems(videos), ([id, video]) => ({ id, video })), [videos])
  const categoryOrder = activeCategory?.itemOrder
  const scopedVideos = useMemo(() => categoryFilter
    ? orderResources(categoryVideos.filter(({ id }) => categoryFilter(id)), categoryOrder).map(({ video }) => video)
    : videos, [categoryVideos, videos, categoryFilter, categoryOrder])
  const isFavorite = (video: LibraryVideo) => favorites.has(videoCategoryItemId(video))
  const favoriteCount = videos.filter(isFavorite).length
  const categoryTags = activeCategory?.tagCategories
  const tagGroups = useMemo(() => groupTags(categoryTags ?? data?.tagCategories ?? [], scopedVideos.flatMap(tagsForVideo),
    Boolean(categoryTags)), [categoryTags, data?.tagCategories, scopedVideos])
  const matches = scopedVideos.filter((video) => {
    const tags = tagsForVideo(video)
    return (view !== 'favorites' || isFavorite(video))
      && matchesTagRules(tags, tagRules)
      && (!query || matchesSearch(videoSearchText(video), query))
  })
  const filtered = sortResources(matches, sort, (video) => resourceTitleForSort('video', video.title))
  const currentIndex = queue.findIndex((video) => video.id === current?.id)
  const canNavigate = currentIndex >= 0 && queue.length > 1
  const adjacentOffsets: readonly SwipeDirection[] = canNavigate ? [-1, 1] : []
  const player = current ? videoPlayer(current) : null
  const currentTags = current ? orderResourceTags(tagsForVideo(current), tagGroups) : []
  const touchPlayback = touchPlayer && Boolean(current?.media || player)
  const showPlayCover = touchPlayback && playingVideoId !== current?.id
  const { handlers: swipeHandlers, surfaceRef, reset: resetSwipe } = useDetailSwipe({
    track: playerTrack, attach: motionRef, onNavigate: canNavigate && !closing ? changeVideo : undefined,
  })

  function play(video: LibraryVideo, trigger: HTMLButtonElement) {
    setEntry({ id: video.id, trigger })
    setQueue(filtered)
    setPlayingVideoId(null)
    setCurrent(video)
  }

  function videoAt(direction: SwipeDirection) {
    return queue[(currentIndex + direction + queue.length) % queue.length]
  }

  function changeVideo(direction: SwipeDirection) {
    if (!closing && canNavigate) {
      clear()
      setPlayingVideoId(null)
      setCurrent(videoAt(direction))
    }
  }

  function clearFilters() {
    setSearch('')
    setTagRules({ all: [], any: [], exclude: [] })
    setVisibleCount(30)
  }

  function resetFilters() {
    clearFilters()
    if (emptyCategory) setView('categories')
    else if (view === 'favorites') setView('all')
    else if (isUncategorized) setCategory(undefined)
  }

  function changeView(next: string) {
    clearFilters()
    setView(next)
  }

  function updateTagRules(update: SetStateAction<TagRules>) {
    setTagRules(update)
    setVisibleCount(30)
  }

  return <div className="gallery-shell">
    <DotNavigation />
    <ViewerHeader section="video" />
    <main className="gallery-main library-main">
      <section className="gallery-intro">
        <div><h1>我的视频</h1><PageSubtitle section="video" /></div>
        <div className="gallery-totals" aria-live="polite"><VideoIcon aria-hidden="true" />{data ? `${categoryLabel} · ${filtered.length} 个视频` : null}</div>
      </section>

      <Tabs value={view} onValueChange={(value) => changeView(String(value))} className="music-library">
        <div className="gallery-toolbar music-toolbar">
          <LibraryViewTabs allLabel="全部视频" icon={VideoIcon} categoryIcon={ListVideoIcon} />
          <LibrarySearch value={search} onChange={(value) => { setSearch(value); setVisibleCount(30) }} label={showIndex ? '搜索视频类别' : searchLabels.video} />
        </div>
        {!showIndex ? <LibraryBrowseToolbar section="video" state={categoryState}
          onBack={() => changeView('categories')} onCategoryChange={() => updateTagRules({ all: [], any: [], exclude: [] })}>
          <TagFilters groups={tagGroups} rules={tagRules} mode={tagMode} onModeChange={setTagMode} onChange={updateTagRules} disabled={!data} subject="视频" />
          <LibrarySort value={sort} onChange={(value) => { setSort(value); setVisibleCount(30) }} label="视频排序" />
        </LibraryBrowseToolbar> : null}
        <TabsContent value={view} key={view}>
          {showIndex ? <LibraryCategoryIndex section="video" state={categoryState} allLabel="全部视频" query={search}
            resources={categoryVideos.map(({ id, video: { cover } }) => ({ id, cover: cover && libraryAsset(cover) }))}
            onOpen={(next) => { clearFilters(); categoryState.openCategory(next) }} />
            : error ? <LibraryEmpty section="video" error={error} onReset={retry} />
            : view === 'favorites' && favoriteError ? <LibraryEmpty section="video" error={favoriteError} onReset={retryFavorites} />
            : !data || view === 'favorites' && loadingFavorites ? <LibraryLoading />
            : filtered.length === 0 ? <LibraryEmpty section="video" emptyCategory={emptyCategory}
              favorites={view === 'favorites' && !favoriteCount} onReset={resetFilters} /> : <>
            <div className="grid grid-cols-2 gap-x-3 gap-y-6 md:grid-cols-3 lg:gap-x-5 xl:grid-cols-4">
              {filtered.slice(0, visibleCount).map((video) => {
                const tags = orderResourceTags(tagsForVideo(video), tagGroups)
                return <article key={video.id} className="relative min-w-0">
                  <Button type="button" variant="media" size="media" className="text-left whitespace-normal" onClick={(event) => play(video, event.currentTarget)} aria-label={`播放 ${video.title}`} aria-haspopup="dialog">
                    <VideoCover cover={video.cover} />
                    <span className="mt-2 line-clamp-2 text-sm leading-snug font-medium break-words" title={video.title}>{video.title}</span>
                  </Button>
                  <LibraryFavoriteStatus scope="video" id={videoCategoryItemId(video)} saved={statusFavorites.has(videoCategoryItemId(video))} className="absolute right-1.5 top-1.5" />
                  {tags.length ? <div className="mt-2 flex flex-wrap gap-1" role="group" aria-label={`${video.title}的标签`}>{tags.map((tag) => {
                    const mode = ruleForTag(tagRules, tag)
                    return <Badge key={tag} variant="filter" render={<button type="button" />}
                      className="data-[filter-active=true]:bg-primary data-[filter-active=true]:text-primary-foreground"
                      data-filter-active={Boolean(mode)} data-excluded={mode === 'exclude'} aria-pressed={mode === tagMode}
                      aria-label={`${tagRuleLabels[tagMode]}标签：${tag}`} onClick={() => updateTagRules((rules) => toggleTagRule(rules, tagMode, tag))}>{tag}</Badge>
                  })}</div> : null}
                </article>
              })}
            </div>
            {visibleCount < filtered.length ? <div className="gallery-more"><Button variant="outline" size="touch" onClick={() => setVisibleCount((value) => value + 30)}>再看 {Math.min(30, filtered.length - visibleCount)} 个<ArrowRightIcon data-icon="inline-end" /></Button></div> : null}
          </>}
        </TabsContent>
      </Tabs>

      <Dialog open={Boolean(current)} disablePointerDismissal={closing} onOpenChange={(open, details) => {
        if (open) return
        details.cancel()
        void dismiss(() => { setCurrent(null); setEntry(null) }, {
          target: entry && entry.id === current?.id ? entry.trigger : null,
          start: resetSwipe,
        })
      }}>
        {current ? <DialogContent ref={surfaceRef} className="video-player-dialog detail-motion-popup overflow-y-auto sm:max-w-none"
          data-swipe-enabled={canNavigate || undefined}
          overlayClassName="detail-motion-backdrop" inert={closing} finalFocus={() => entry?.trigger ?? null} {...swipeHandlers}>
          <div className="video-player-pager">
            <DialogHeader className="pr-8">
              <DialogTitle className="leading-snug break-words">
                {player ? <a href={player.url} target="_blank" rel="noopener noreferrer"
                  className="group/video-title text-popover-foreground/75 no-underline transition-colors hover:text-popover-foreground focus-visible:text-popover-foreground">
                  {current.title}{'\u00a0'}<ArrowUpRightIcon aria-hidden="true"
                    className="relative -top-px inline-block size-3.5 align-middle text-muted-foreground transition-colors group-hover/video-title:text-popover-foreground group-focus-visible/video-title:text-popover-foreground" />
                </a> : current.title}
              </DialogTitle>
            </DialogHeader>
            <div className="video-player-viewport">
              <div ref={playerTrack} className="video-player-track">
                <div className="video-player-layout">
                  <div className="video-player-media">
                    <div data-detail-media>
                      {showPlayCover ? <Button type="button" variant="media" size="media" className="relative rounded-[10px]" aria-label={`播放${current.title}`}
                        onClick={() => setPlayingVideoId(current.id)}>
                        <VideoCover cover={current.cover} eager />
                        <span className="pointer-events-none absolute inset-0 grid place-items-center" aria-hidden="true">
                          <span className="grid size-12 place-items-center rounded-full bg-black/65 text-white"><PlayIcon className="size-5" /></span>
                        </span>
                      </Button>
                        : current.media ? <video key={current.id} className="block aspect-video w-full bg-muted" src={current.playbackUrl ?? libraryAsset(`library/${current.media}`)}
                        poster={current.cover ? libraryAsset(current.cover) : undefined} aria-label={current.title}
                        controls playsInline autoPlay={touchPlayback} preload="metadata" />
                        : player ? <iframe key={current.id} className="block aspect-video w-full bg-muted" src={player.frame} title={`${player.site}播放器 ${current.title}`} allow="autoplay; fullscreen; picture-in-picture" allowFullScreen referrerPolicy="strict-origin-when-cross-origin" />
                        : <VideoCover cover={current.cover} />}
                    </div>
                    {currentTags.length ? <ul key={current.id} className="video-player-tags" aria-label="视频标签" tabIndex={0}>
                      {currentTags.map((tag) => <li key={tag} className="min-w-0 max-w-full">
                        <Badge variant="secondary" className="h-auto min-h-5 max-w-full wrap-anywhere whitespace-normal">{tag}</Badge>
                      </li>)}
                    </ul> : null}
                  </div>
                  <section key={current.id} className="video-player-notes" aria-label="自定义文本" tabIndex={0}>
                    {canNavigate ? <p className="swipe-hint mb-1.5">{touchPlayback && !showPlayCover ? '在播放器外左右滑动切换视频' : '左右滑动切换视频'}</p> : null}
                    <MediaTextContent customMarkdown={current.customMarkdown} />
                  </section>
                  <div className="video-player-actions flex flex-wrap items-center justify-between gap-2">
                    <LibraryFavoriteStatus scope="video" id={videoCategoryItemId(current)} saved={statusFavorites.has(videoCategoryItemId(current))} />
                    {touchPlayback && !showPlayCover ? <Button type="button" variant="ghost" size="touch" className="max-[760px]:px-2" onClick={() => setPlayingVideoId(null)}>收起播放器</Button> : null}
                    {queue.length > 1 ? <nav className="detail-browse shrink-0" aria-label="切换视频">
                      <Button type="button" variant="outline" size="icon-touch" className="rounded-full" aria-label="上一个" disabled={!canNavigate} onClick={() => changeVideo(-1)}><SkipBackIcon /></Button>
                      <span aria-live="polite">{currentIndex + 1}/{queue.length}</span>
                      <Button type="button" variant="outline" size="icon-touch" className="rounded-full" aria-label="下一个" disabled={!canNavigate} onClick={() => changeVideo(1)}><SkipForwardIcon /></Button>
                    </nav> : null}
                  </div>
                </div>
                {adjacentOffsets.map((direction) => <div key={direction} className="video-player-layout video-player-preview"
                  aria-hidden="true" inert style={{ transform: `translateX(${direction * 100}%)` }}>
                  <div className="video-player-media"><VideoCover cover={videoAt(direction).cover} eager /></div>
                </div>)}
              </div>
            </div>
          </div>
        </DialogContent> : null}
      </Dialog>
      <LibraryFooter label="视频收藏" />
    </main>
  </div>
}
