/** 音乐和电台共享的音频列表、筛选、播放队列及播放器承载。 */

import { useDeferredValue, useEffect, useMemo, useState } from 'react'
import { ListMusicIcon, Music2Icon } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table'
import { Tabs, TabsContent } from '@/components/ui/tabs'
import { audioCount, audioTimeLabel, musicDLPlaybackUrl, musicDLProviderTrack, type MusicQuality } from '@/lib/audiovisual'
import { orderResources, sortResources, type ResourceSort } from '@/lib/resource-order'
import { musicSearchText, searchLabels } from '@/lib/resource-search'
import { matchesSearch } from '@/lib/search'
import { groupTags, matchesTagRules, orderResourceTags, tagRuleModes, toggleTagRule, type TagCategory, type TagRuleMode, type TagRules } from '@/lib/tag-categories'
import { libraryAsset, type useLibraryFavorites } from '@/lib/use-library'
import { clearSpotifyPlaybackReturnTrack, spotifyPlaybackReturnTrack } from '@/lib/spotify-playback-auth'
import type { useLibraryCategories } from '@/lib/use-library-categories'
import { categoryPlaybackHeaders } from '@/lib/protected-category'
import { audioPlayModeOrder, nextAudioPlayMode, type AudioPlayMode } from '@/lib/audio-play-mode'
import { AudioPlayer, AudioRowCover, AudioRowMetadata, type AudioPlayback, type AudioTrack, type LyricLine, type PlaybackOwnership } from './audio-player'
import { LibraryBrowseToolbar, LibraryCategoryIndex, LibraryViewTabs } from './library-categories'
import { LibraryEmpty, LibraryFavoriteStatus, LibraryLoading, LibrarySearch, LibrarySort, PageSubtitle } from './library-ui'
import { MusicAccountDialog } from './music-account-dialog'
import { ProviderMusicPlayer } from './provider-music-player'
import { TagFilters } from './tag-filters'

export type AudioEntry = AudioTrack & { id: string; album?: string; source: string; tags: string[]; media?: string; playbackUrl?: string }

const emptyTagRules: TagRules = { all: [], any: [], exclude: [] }
const playModeKey = 'maers:audio-play-mode'

function readPlayMode(): AudioPlayMode {
  try {
    const saved = localStorage.getItem(playModeKey)
    return audioPlayModeOrder.includes(saved as AudioPlayMode) ? saved as AudioPlayMode : 'sequential'
  } catch {
    return 'sequential'
  }
}

export function AudioLibrary({ entries, error, loading, retry, favoriteState, categoryState, tagCategories = [], pageVisible, ownsPlayback, onPlaybackStart }: {
  entries: AudioEntry[]; error: string; loading: boolean; retry: () => void
  favoriteState: ReturnType<typeof useLibraryFavorites>
  categoryState: ReturnType<typeof useLibraryCategories>
  tagCategories?: TagCategory[]
} & PlaybackOwnership) {
  const { favorites, statusFavorites } = favoriteState
  const { view, setView, showIndex, categoryLabel, category, categoryFilter, emptyCategory, isUncategorized, setCategory } = categoryState
  const [search, setSearch] = useState('')
  const [sort, setSort] = useState<ResourceSort>('default')
  const [playMode, setPlayMode] = useState(readPlayMode)
  const [tagMode, setTagMode] = useState<TagRuleMode>('all')
  const [tagRules, setTagRules] = useState<TagRules>(emptyTagRules)
  const [queue, setQueue] = useState<{ ids: string[]; index: number; revision: number } | null>(() => {
    const track = spotifyPlaybackReturnTrack()
    return track ? { ids: [track], index: 0, revision: 0 } : null
  })
  const [lyricsOnly, setLyricsOnly] = useState(false)
  const [floatingLyrics, setFloatingLyrics] = useState(false)
  const [audioQuality, setAudioQuality] = useState<MusicQuality>('standard')
  const query = useDeferredValue(showIndex ? '' : search.trim().toLowerCase())
  const scoped = entries.filter((entry) => (view !== 'favorites' || favorites.has(entry.id))
    && (!categoryFilter || categoryFilter(entry.id)))
  const tagGroups = groupTags(category?.tagCategories ?? tagCategories, scoped.flatMap((entry) => entry.tags), Boolean(category?.tagCategories))
  const hasTagRules = tagRuleModes.some((mode) => tagRules[mode].length > 0)
  const matches = scoped.filter((entry) => matchesTagRules(entry.tags, tagRules)
    && (!query || matchesSearch(musicSearchText(entry), query)))
  const filtered = sortResources(orderResources(matches, category?.itemOrder), sort, (entry) => entry.title)
  const hasFavorites = entries.some((entry) => favorites.has(entry.id))
  const current = entries.find((entry) => entry.id === queue?.ids[queue.index])
  const currentId = current?.id
  const currentMedia = current?.media
  const playbackUrl = current?.playbackUrl
  const providerTrack = currentId ? musicDLProviderTrack(currentId) : null
  const sourceKey = `${currentId ?? ''}:${queue?.revision ?? 0}`
  const playback = useMemo<AudioPlayback | undefined>(() => {
    if (!currentId) return undefined
    if (musicDLProviderTrack(currentId)) return undefined
    if (currentMedia) return { url: playbackUrl ?? libraryAsset(`library/${currentMedia}`) }
    return {
      resolve: (signal, quality) => resolveAudio(currentId, signal, quality ?? 'standard'),
      loadLyrics: (signal) => loadMusicLyrics(currentId, signal),
    }
  }, [currentId, currentMedia, playbackUrl])
  const canStep = Boolean(queue && queue.ids.length > 1)

  useEffect(() => { clearSpotifyPlaybackReturnTrack() }, [])
  useEffect(() => {
    try { localStorage.setItem(playModeKey, playMode) } catch { /* The current session still keeps the choice. */ }
  }, [playMode])

  function clearFilters() {
    setSearch('')
    setTagRules(emptyTagRules)
  }

  function changeView(next: string) {
    clearFilters()
    setView(next)
  }

  function play(entry: AudioEntry) {
    const source = musicDLProviderTrack(entry.id)?.source
    const ids = filtered.filter((item) => musicDLProviderTrack(item.id)?.source === source).map((item) => item.id)
    if (source) onPlaybackStart()
    setQueue((previous) => ({ ids, index: ids.indexOf(entry.id), revision: (previous?.revision ?? 0) + 1 }))
  }

  function stepOrder(direction: -1 | 1) {
    setQueue((session) => {
      if (!session || session.ids.length < 2) return session
      for (let offset = 1; offset < session.ids.length; offset++) {
        const next = session.index + direction * offset
        const index = (next + session.ids.length) % session.ids.length
        if (entries.some((entry) => entry.id === session.ids[index])) return { ...session, index }
      }
      return session
    })
  }

  function stepRandom() {
    setQueue((session) => {
      if (!session || session.ids.length < 2) return session
      const playable = session.ids.flatMap((id, index) => entries.some((entry) => entry.id === id) ? [index] : [])
      const choices = playable.filter((index) => index !== session.index)
      if (!choices.length) return session
      return { ...session, index: choices[Math.floor(Math.random() * choices.length)] }
    })
  }

  function step(direction: -1 | 1) {
    if (playMode === 'shuffle') stepRandom()
    else stepOrder(direction)
  }

  function finishTrack() {
    if (playMode === 'repeat-one') {
      setQueue((session) => session ? { ...session, revision: session.revision + 1 } : session)
      return
    }
    if (playMode === 'shuffle') stepRandom()
    else stepOrder(1)
  }

  function togglePlayMode() {
    setPlayMode((current) => nextAudioPlayMode(current))
  }

  const library = <Tabs value={view} onValueChange={(value) => changeView(String(value))} className="audio-layout music-library music-layout"
    data-category-index={showIndex || undefined} data-provider-player={providerTrack ? true : undefined}>
      <div className="gallery-toolbar music-toolbar">
        <LibraryViewTabs allLabel="全部音乐" icon={Music2Icon} categoryIcon={ListMusicIcon} />
        <div className="music-toolbar-actions flex min-w-0 flex-1 basis-64 items-center justify-end gap-2">
          <LibrarySearch value={search} onChange={setSearch} label={showIndex ? '搜索音乐类别' : searchLabels.music} />
          <MusicAccountDialog />
        </div>
      </div>
      {!showIndex ? <LibraryBrowseToolbar section="music" state={categoryState}
        onBack={() => changeView('categories')} onCategoryChange={() => setTagRules(emptyTagRules)}>
        {tagGroups.length || hasTagRules ? <TagFilters groups={tagGroups} rules={tagRules} mode={tagMode}
          onModeChange={setTagMode} onChange={setTagRules} disabled={loading} subject="音乐" /> : null}
        <LibrarySort value={sort} onChange={setSort} label="音乐排序" />
      </LibraryBrowseToolbar> : null}
      {current && providerTrack ? <ProviderMusicPlayer key={sourceKey} track={current} provider={providerTrack}
        canStep={canStep} onStep={step} pageVisible={pageVisible} ownsPlayback={ownsPlayback} onPlaybackStart={onPlaybackStart}
        playMode={playMode} onTogglePlayMode={togglePlayMode} />
        : <AudioPlayer sourceKey={sourceKey} track={current} playback={playback} canStep={canStep}
        pageVisible={pageVisible} ownsPlayback={ownsPlayback} onPlaybackStart={onPlaybackStart}
        quality={playback?.resolve ? audioQuality : undefined} onChangeQuality={setAudioQuality}
        playMode={playMode} onTogglePlayMode={togglePlayMode}
        lyricsOnly={lyricsOnly} onToggleLyrics={() => setLyricsOnly((value) => !value)}
        floatingLyrics={floatingLyrics} onToggleFloatingLyrics={() => setFloatingLyrics((value) => !value)}
        onStep={step} onEnded={finishTrack} />}
      <TabsContent value={view} key={view}>
        {showIndex ? <LibraryCategoryIndex section="music" state={categoryState} allLabel="全部音乐" query={search} resources={entries}
          onOpen={(next) => { clearFilters(); categoryState.openCategory(next) }} /> : <>
          {view === 'favorites' && favoriteState.error ? <LibraryEmpty section="music" error={favoriteState.error} onReset={favoriteState.retry} />
            : view === 'favorites' && favoriteState.loading ? <LibraryLoading />
            : loading && !entries.length ? <LibraryLoading /> : error && !entries.length ? <LibraryEmpty section="music" error={error} onReset={retry} /> : !entries.length && !category && view !== 'favorites'
            ? <p className="mt-4 text-sm text-muted-foreground" role="status">还没有音乐，可在后台音乐管理中收录。</p>
            : !filtered.length ? <LibraryEmpty section="music" emptyCategory={emptyCategory}
              favorites={view === 'favorites' && !hasFavorites} onReset={() => {
                clearFilters()
                if (emptyCategory) setView('categories')
                else if (view === 'favorites') setView('all')
                else if (isUncategorized) setCategory(undefined)
              }} /> : <>
              <Table className="music-table audio-table">
                <TableHeader><TableRow><TableHead className="audio-position" aria-label="曲目序号">#</TableHead><TableHead>曲目</TableHead><TableHead className="audio-album">专辑</TableHead><TableHead className="audio-duration">时长</TableHead><TableHead><span className="sr-only">收藏状态</span></TableHead></TableRow></TableHeader>
                <TableBody>{filtered.map((entry, index) => <TableRow key={entry.id} data-current={current?.id === entry.id} data-playable
                  onClick={(event) => {
                    if (event.target instanceof Element && event.target.closest('button, a, [data-favorite-status]')) return
                    play(entry)
                  }}>
                  <TableCell className="audio-position">{String(index + 1).padStart(2, '0')}</TableCell>
                  <TableCell className="music-title-cell">
                    <div className="flex items-center gap-3">
                      <AudioRowCover key={entry.cover} src={entry.cover} />
                      <div className="min-w-0 whitespace-normal break-words">
                        <Button type="button" variant="ghost" className="audio-track-title" aria-current={current?.id === entry.id ? 'true' : undefined} onClick={() => play(entry)}>{entry.title}</Button>
                        <AudioRowMetadata title={entry.title} text={[entry.artists, entry.source].filter(Boolean).join(' · ')}
                          tags={orderResourceTags(entry.tags, tagGroups)} rules={tagRules} mode={tagMode}
                          onToggleTag={(tag) => setTagRules((current) => toggleTagRule(current, tagMode, tag))} />
                      </div>
                    </div>
                  </TableCell>
                  <TableCell className="audio-album">{entry.album}</TableCell>
                  <TableCell className="audio-duration">{entry.duration ? audioTimeLabel(entry.duration) : '—'}</TableCell>
                  <TableCell><LibraryFavoriteStatus scope="music" id={entry.id} saved={statusFavorites.has(entry.id)} /></TableCell>
                </TableRow>)}</TableBody>
              </Table>
            </>}
          {error && entries.length ? <div className="flex items-center gap-2 py-3 text-sm text-muted-foreground" role="status">{error}<Button variant="outline" size="sm" onClick={retry}>重新读取</Button></div> : null}
        </>}
      </TabsContent>
  </Tabs>

  return <>
    <section className="gallery-intro">
      <div><h1>我的音乐</h1><PageSubtitle section="music" /></div>
      <div className="gallery-totals" aria-live="polite"><Music2Icon aria-hidden="true" />{entries.length || !loading ? `${categoryLabel} · ${audioCount(filtered)}` : null}</div>
    </section>
    {library}
  </>
}

async function resolveAudio(id: string, signal: AbortSignal, quality: MusicQuality) {
  const [provider, trackId] = id.split(':')
  const timeout = AbortSignal.any([signal, AbortSignal.timeout(40_000)])
  const local = ['localhost', '127.0.0.1', '[::1]'].includes(window.location.hostname)
  const lookup = async (path: string) => {
    const response = await fetch(libraryAsset(path), {
      signal: timeout, credentials: 'same-origin', cache: 'no-store',
      headers: categoryPlaybackHeaders('music', id), redirect: 'error',
    })
    const data = response.headers.get('Content-Type')?.includes('application/json') ? await response.json() : null
    return { response, data }
  }
  try {
    const path = `api/music-auth/${provider}/playback?${new URLSearchParams({ id: trackId, quality })}`
    const signedIn = await lookup(path)
    const useLocal = local && (signedIn.data?.code === 'music_login_required' || signedIn.response.status === 503 || !signedIn.data)
    const { response, data } = useLocal
      ? await lookup(`api/library/musicdl/playback?${new URLSearchParams({ id, quality })}`) : signedIn
    if (!response.ok) {
      if (quality !== 'standard' && [401, 404].includes(response.status)) return null
      throw new Error(typeof data?.error === 'string' ? data.error : '播放服务暂时无法提供音源，请稍后重试。')
    }
    if (!data) throw new Error('当前部署缺少音乐播放接口。')
    const url = musicDLPlaybackUrl(data.url, id)
    if (!url || (data.quality !== quality && !(local && quality === 'standard' && data.quality === undefined))) return null
    return { url, quality }
  } catch (error) {
    if (signal.aborted) throw error
    if (timeout.aborted) throw new Error('读取音源超时，请稍后重试。')
    if (error instanceof TypeError) throw new Error('无法连接播放服务，请检查网络后重试。')
    throw error
  }
}

async function loadMusicLyrics(id: string, signal: AbortSignal) {
  const path = `api/library/musicdl/lyrics?${new URLSearchParams({ id })}`
  const response = await fetch(libraryAsset(path), { signal, headers: categoryPlaybackHeaders('music', id), redirect: 'error' })
  if (!response.ok) throw new Error('暂时无法读取歌词')
  const data: { lines?: LyricLine[] } = await response.json()
  if (!Array.isArray(data?.lines)) throw new Error('歌词格式不正确')
  return data.lines
}
