/** 按单集浏览电台，显示频道和出处，并协调音源获取、重试与播放控制。 */

import { useMemo, useState } from 'react'
import { DotNavigation } from '@/components/dot-navigation'
import { AllRadioIcon, RadioIcon, RadioReceiverIcon } from '@/components/radio-icon'
import { Button } from '@/components/ui/button'
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table'
import { Tabs, TabsContent } from '@/components/ui/tabs'
import { isRadioLibrary, radioEpisodeTitle, radioSources, type RadioEpisode, type RadioLibrary, type RadioShow } from '@/lib/radio'
import { orderResources, sortResources, type ResourceSort } from '@/lib/resource-order'
import { radioSearchText, searchLabels } from '@/lib/resource-search'
import { matchesSearch } from '@/lib/search'
import { websiteUrl } from '@/lib/space'
import { groupTags, matchesTagRules, orderResourceTags, tagRuleModes, toggleTagRule, type TagRuleMode, type TagRules } from '@/lib/tag-categories'
import { libraryAsset, useLibrary, useLibraryFavorites } from '@/lib/use-library'
import { useAccessibleLibrary, useLibraryCategories } from '@/lib/use-library-categories'
import { categoryPlaybackHeaders } from '@/lib/protected-category'
import { AudioPlayer, AudioRowCover, AudioRowMetadata, type AudioPlayback, type PlaybackOwnership } from './audio-player'
import { LibraryBrowseToolbar, LibraryCategoryIndex, LibraryViewTabs } from './library-categories'
import { LibraryEmpty, LibraryFavoriteStatus, LibraryFooter, LibraryLoading, LibrarySearch, LibrarySort, PageSubtitle } from './library-ui'
import { TagFilters } from './tag-filters'
import { ViewerHeader } from './viewer-header'

const emptyShows: RadioShow[] = []
const emptyTagRules: TagRules = { all: [], any: [], exclude: [] }

async function resolveRadioAudio(show: RadioShow, episode: RadioEpisode, signal: AbortSignal) {
  const params = new URLSearchParams({ id: show.id, episode: episode.id })
  const response = await fetch(libraryAsset(`api/library/radio/playback?${params}`), {
    cache: 'no-store', signal: AbortSignal.any([signal, AbortSignal.timeout(40000)]),
    headers: categoryPlaybackHeaders('radio', show.id), redirect: 'error',
  })
  const data: unknown = response.headers.get('Content-Type')?.includes('application/json')
    ? await response.json().catch(() => null) : null
  const error = data && typeof data === 'object' && 'error' in data && typeof data.error === 'string' ? data.error : ''
  if (!response.ok) throw new Error(error || '暂时无法读取播客播放地址，请稍后重试。')
  const url = data && typeof data === 'object' && 'url' in data ? websiteUrl(data.url)?.href : undefined
  if (!url) throw new Error(error || '当前部署缺少播客播放接口。')
  return { url }
}

const showsIn = (data: RadioLibrary) => data.shows

export function RadioPage({ pageVisible, ownsPlayback, onPlaybackStart }: PlaybackOwnership) {
  const library = useLibrary('library/radio.json', isRadioLibrary)
  const categories = useLibraryCategories<RadioLibrary>('radio')
  const data = useAccessibleLibrary(library.data, categories.unlockedData, showsIn)
  const { favorites, statusFavorites, error: favoriteError, retry: retryFavorites, loading: loadingFavorites } = useLibraryFavorites('radio')
  const [search, setSearch] = useState('')
  const [sort, setSort] = useState<ResourceSort>('default')
  const [tagMode, setTagMode] = useState<TagRuleMode>('all')
  const [tagRules, setTagRules] = useState(emptyTagRules)
  const [active, setActive] = useState<{ ids: string[]; index: number; revision: number } | null>(null)
  const shows = data?.items ?? emptyShows
  const allLabel = '全部电台'
  const query = categories.showIndex ? '' : search.trim().toLowerCase()
  const scoped = shows.filter((show) => (!categories.categoryFilter || categories.categoryFilter(show.id))
    && (categories.view !== 'favorites' || favorites.has(show.id)))
  const tagGroups = groupTags(categories.category?.tagCategories ?? data?.tagCategories ?? [], scoped.flatMap((show) => show.tags ?? []),
    Boolean(categories.category?.tagCategories))
  const hasTagRules = tagRuleModes.some((mode) => tagRules[mode].length > 0)
  const matches = scoped.filter((show) => matchesTagRules(show.tags ?? [], tagRules)
    && (!query || matchesSearch(radioSearchText(show), query)))
  const visible = sortResources(orderResources(matches, categories.category?.itemOrder), sort, radioEpisodeTitle)
  const favoriteCount = shows.filter((show) => favorites.has(show.id)).length
  const program = shows.find((show) => show.id === active?.ids[active.index])
  const canStep = Boolean(active && active.ids.filter((id) => shows.some((show) => show.id === id)).length > 1)
  const episode = program?.episodes[0]
  const playerTrack = program ? {
    title: radioEpisodeTitle(program),
    artists: episode && (program.source !== 'local' || program.title !== episode.title) ? program.title : program.author,
    cover: program.cover && libraryAsset(program.cover),
    duration: episode?.duration ?? undefined,
    customMarkdown: program.customMarkdown,
    url: episode?.url || program.url,
  } : undefined
  const playback = useMemo<AudioPlayback | undefined>(() => {
    if (!program) return undefined
    if (!episode) return {}
    return {
      url: episode.playbackUrl ?? (episode.audioUrl ? libraryAsset(episode.audioUrl) : undefined),
      resolve: program.source === 'ximalaya' && episode.playable ? (signal) => resolveRadioAudio(program, episode, signal) : undefined,
    }
  }, [program, episode])

  function clearFilters() {
    setSearch('')
    setTagRules(emptyTagRules)
  }

  function changeView(view: string) {
    clearFilters()
    categories.setView(view)
  }

  function play(show: RadioShow) {
    const ids = visible.map((item) => item.id)
    setActive((previous) => ({ ids, index: ids.indexOf(show.id), revision: (previous?.revision ?? 0) + 1 }))
  }

  function step(direction: -1 | 1) {
    setActive((previous) => {
      if (!previous || previous.ids.length < 2) return previous
      for (let offset = 1; offset < previous.ids.length; offset++) {
        const index = (previous.index + direction * offset + previous.ids.length) % previous.ids.length
        if (shows.some((show) => show.id === previous.ids[index])) return { ...previous, index, revision: previous.revision + 1 }
      }
      return previous
    })
  }

  return <div className="gallery-shell">
    <DotNavigation />
    <ViewerHeader section="radio" />
    <main className="gallery-main library-main">
      <section className="gallery-intro"><div><h1>我的电台</h1><PageSubtitle section="radio" /></div>
        <div className="gallery-totals" aria-live="polite"><RadioIcon aria-hidden="true" /><span>{categories.categoryLabel} · {visible.length} 档节目</span></div>
      </section>
      <Tabs value={categories.view} onValueChange={(view) => changeView(String(view))} className="audio-layout music-library music-layout"
        data-category-index={categories.showIndex || undefined}>
          <div className="gallery-toolbar music-toolbar">
            <LibraryViewTabs allLabel={allLabel} icon={RadioIcon} categoryIcon={AllRadioIcon} />
            <LibrarySearch value={search} onChange={setSearch} label={categories.showIndex ? '搜索电台类别' : searchLabels.radio} />
          </div>
          {!categories.showIndex ? <LibraryBrowseToolbar section="radio" state={categories} onBack={() => changeView('categories')} onCategoryChange={clearFilters}>
            {tagGroups.length || hasTagRules ? <TagFilters groups={tagGroups} rules={tagRules} mode={tagMode}
              onModeChange={setTagMode} onChange={setTagRules} disabled={!data} subject="节目" /> : null}
            <LibrarySort value={sort} onChange={setSort} label="节目排序" />
          </LibraryBrowseToolbar> : null}
          <AudioPlayer sourceKey={active?.revision ?? 0} track={playerTrack} playback={playback} artwork="cover" artworkIcon={RadioReceiverIcon}
            pageVisible={pageVisible} ownsPlayback={ownsPlayback} onPlaybackStart={onPlaybackStart}
            canStep={canStep} onStep={step} stepUnit="档节目"
            title="电台播放器" placeholder="选择一个节目开始收听。" />
          <TabsContent value={categories.view}>
            {categories.showIndex ? <LibraryCategoryIndex section="radio" state={categories} allLabel={allLabel} query={search}
              resources={shows} onOpen={(category) => { clearFilters(); categories.openCategory(category) }} /> : <>
              {library.error ? <LibraryEmpty section="radio" error={library.error} onReset={library.retry} />
                : categories.view === 'favorites' && favoriteError ? <LibraryEmpty section="radio" error={favoriteError} onReset={retryFavorites} />
                : !data || categories.view === 'favorites' && loadingFavorites ? <LibraryLoading />
                : !visible.length ? <LibraryEmpty section="radio" emptyCategory={Boolean(categories.category)} favorites={categories.view === 'favorites' && favoriteCount === 0}
                  onReset={() => changeView(categories.category ? 'categories' : 'all')} />
                : <Table className="music-table audio-table">
                  <TableHeader><TableRow><TableHead className="audio-position" aria-label="节目序号">#</TableHead>
                    <TableHead>节目</TableHead>
                    <TableHead className="audio-channel">频道</TableHead>
                    <TableHead><span className="sr-only">收藏状态</span></TableHead></TableRow></TableHeader>
                  <TableBody>{visible.map((show, index) => {
                    const title = radioEpisodeTitle(show)
                    return <TableRow key={show.id} data-current={program?.id === show.id} data-playable
                      onClick={(event) => {
                        if (event.target instanceof Element && !event.target.closest('button, a, [data-favorite-status]')) play(show)
                      }}>
                      <TableCell className="audio-position">{String(index + 1).padStart(2, '0')}</TableCell>
                      <TableCell className="music-title-cell"><div className="flex items-center gap-3">
                        <AudioRowCover key={show.cover} src={show.cover && libraryAsset(show.cover)} icon={AllRadioIcon} />
                        <div className="min-w-0 whitespace-normal break-words">
                          <Button type="button" variant="ghost" className="audio-track-title"
                            aria-current={program?.id === show.id ? 'true' : undefined} onClick={() => play(show)}>{title}</Button>
                          {show.title && show.title !== title ? <div className="audio-channel-compact audio-track-subtitle wrap-anywhere">{show.title}</div> : null}
                          <AudioRowMetadata title={title} text={[show.author, radioSources[show.source]].filter(Boolean).join(' · ')}
                            tags={orderResourceTags(show.tags ?? [], tagGroups)} rules={tagRules} mode={tagMode}
                            onToggleTag={(tag) => setTagRules((current) => toggleTagRule(current, tagMode, tag))} />
                        </div>
                      </div></TableCell>
                      <TableCell className="audio-channel">{show.title}</TableCell>
                      <TableCell><LibraryFavoriteStatus scope="radio" id={show.id} saved={statusFavorites.has(show.id)} /></TableCell>
                    </TableRow>
                  })}</TableBody>
                </Table>}
            </>}
          </TabsContent>
      </Tabs>
      <LibraryFooter label="电台收藏" />
    </main>
  </div>
}
