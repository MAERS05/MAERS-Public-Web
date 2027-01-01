/** 影视、游戏和书单共用的海报列表、类别、筛选与详情入口。 */

import { useDeferredValue, useMemo, useRef, useState, useSyncExternalStore, type SetStateAction } from 'react'
import { ArrowLeftIcon, ArrowRightIcon, FilmIcon, JoystickIcon, LibraryBigIcon, XIcon } from 'lucide-react'
import { DotNavigation } from '@/components/dot-navigation'
import { GoogleBooksAttribution } from '@/components/google-books-attribution'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Dialog, DialogClose, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { Tabs, TabsContent } from '@/components/ui/tabs'
import { isWorkLibraryData, libraryWorks, workCoverSource, type Work, type WorkLibraryData } from '@/lib/library-types'
import { catalogSourceUrl, sourceNames } from '@/lib/catalog-source'
import { orderResources, sortResources, workTitleLabel as titleLabel, type ResourceSort } from '@/lib/resource-order'
import { workSearchLabel, workSearchText } from '@/lib/resource-search'
import { matchesSearch } from '@/lib/search'
import { libraryAsset, useLibrary, useLibraryFavorites } from '@/lib/use-library'
import { useAccessibleLibrary, useLibraryCategories } from '@/lib/use-library-categories'
import { groupTags, matchesTagRules, orderResourceTags, ruleForTag, tagRuleLabels, toggleTagRule, type TagRuleMode, type TagRules } from '@/lib/tag-categories'
import { workIcons } from '@/lib/viewer-pages'
import { workCollections, type WorkCollection } from '@/lib/work-collections'
import { LibraryBrowseToolbar, LibraryCategoryIndex, LibraryViewTabs } from './library-categories'
import { LibraryEmpty, LibraryFavoriteStatus, LibraryFooter, LibraryLoading, LibrarySearch, LibrarySort, PageSubtitle } from './library-ui'
import { ViewerHeader } from './viewer-header'
import { WorkCover, WorkDetails } from './work-details'
import { useDetailSwipe, type SwipeDirection } from './use-detail-swipe'
import { TagFilters } from './tag-filters'
import { useDetailMotion } from './detail-motion'

const emptyWorks: Work[] = []
const workCategoryIcons = { videos: FilmIcon, literature: LibraryBigIcon, games: JoystickIcon }
const mobileQuery = '(max-width: 760px)'
function subscribeToMobile(onChange: () => void) {
  const query = window.matchMedia(mobileQuery)
  query.addEventListener('change', onChange)
  return () => query.removeEventListener('change', onChange)
}
const mobileSnapshot = () => window.matchMedia(mobileQuery).matches
const desktopSnapshot = () => false

export function WorkLibrary({ collection }: { collection: WorkCollection }) {
  const { label, titleField, allLabel, unit, itemName } = workCollections[collection]
  const Icon = workIcons[collection]
  const CategoryIcon = workCategoryIcons[collection]
  const isFilm = collection === 'videos'
  const coverLabel = isFilm ? '海报' : '封面'
  // 只复用成功加载过的代理地址。单次加载失败仍可在另一个视图中重试。
  const [loadedProxies, setLoadedProxies] = useState<ReadonlySet<string>>(() => new Set())
  const { data: publicData, error, retry } = useLibrary(`library/${collection}.json`, isWorkLibraryData)
  const { favorites, statusFavorites, error: favoriteError, retry: retryFavorites, loading: loadingFavorites } = useLibraryFavorites(collection)
  const categoryState = useLibraryCategories<WorkLibraryData>(collection)
  const data = useAccessibleLibrary(publicData, categoryState.unlockedData, libraryWorks)
  const works = data?.items ?? emptyWorks
  const { view, setView, showIndex, categoryLabel, category, categoryFilter, emptyCategory, isUncategorized, setCategory } = categoryState
  const [tagRules, setTagRules] = useState<TagRules>({ all: [], any: [], exclude: [] })
  const [tagMode, setTagMode] = useState<TagRuleMode>('all')
  const [sort, setSort] = useState<ResourceSort>('default')
  const [search, setSearch] = useState('')
  const query = useDeferredValue(showIndex ? '' : search.trim().toLowerCase())
  const [visibleCount, setVisibleCount] = useState(42)
  const [selectedId, setSelectedId] = useState<string | null>(null)
  const [detailOpen, setDetailOpen] = useState(false)
  const [entry, setEntry] = useState<{ id: string; trigger: HTMLButtonElement } | null>(null)
  const track = useRef<HTMLDivElement>(null)
  const mobile = useSyncExternalStore(subscribeToMobile, mobileSnapshot, desktopSnapshot)
  const { attach: motionRef, closing, dismiss, clear } = useDetailMotion(entry?.trigger ?? null)
  const favoriteCount = works.filter((work) => favorites.has(work.id)).length
  const categoryOrder = category?.itemOrder
  const scopedWorks = useMemo(() => categoryFilter
    ? orderResources(works.filter(({ id }) => categoryFilter(id)), categoryOrder) : works, [works, categoryFilter, categoryOrder])
  const categoryTags = category?.tagCategories
  const tagGroups = useMemo(() => groupTags(categoryTags ?? data?.tagCategories ?? [], scopedWorks.flatMap((work) => work.tags),
    Boolean(categoryTags)), [categoryTags, data?.tagCategories, scopedWorks])
  const filtered = useMemo(() => {
    const matches = scopedWorks.filter((work) => (view !== 'favorites' || favorites.has(work.id))
      && matchesTagRules(work.tags, tagRules)
      && (!query || matchesSearch(workSearchText(work), query)))
    return sortResources(matches, sort, (work) => titleLabel(work.title))
  }, [scopedWorks, view, favorites, tagRules, query, sort])
  const selectedIndex = filtered.findIndex((work) => work.id === selectedId)
  const selected = selectedIndex >= 0 ? filtered[selectedIndex] : null
  const canNavigate = !closing && selectedIndex >= 0 && filtered.length > 1
  const { handlers: swipeHandlers, reset: resetSwipe, surfaceRef } = useDetailSwipe({
    track, attach: motionRef, onNavigate: canNavigate && detailOpen ? changeWork : undefined,
  })
  const sourceUrl = selected?.tmdbUrl || (selected?.catalogSource ? catalogSourceUrl(selected.catalogSource) : null)
  const sourceName = sourceNames[selected?.catalogSource?.provider ?? 'tmdb']
  const sourceLinkLabel = selected?.catalogSource?.provider === 'wmdb' ? '在 WMDB 搜索' : `在 ${sourceName} 查看资料`
  const totalLabel = `${filtered.length}${isFilm ? ' ' : ''}${unit}${itemName}`

  function clearFilters() {
    setSearch('')
    setTagRules({ all: [], any: [], exclude: [] })
    setVisibleCount(42)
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

  function cover(work: Work, large: boolean, eager = false) {
    return <WorkCover work={work} label={coverLabel} icon={Icon} large={large} eager={eager} loadedProxies={loadedProxies}
      onProxyLoad={(url) => setLoadedProxies((urls) => urls.has(url) ? urls : new Set(urls).add(url))} />
  }

  function openWork(id: string, trigger?: HTMLButtonElement) {
    if (trigger) setEntry({ id, trigger })
    else if (id !== selectedId) clear()
    setSelectedId(id)
    setDetailOpen(true)
  }

  function changeWork(direction: SwipeDirection) {
    if (canNavigate) openWork(filtered[(selectedIndex + direction + filtered.length) % filtered.length].id)
  }

  function closeWork(target = entry && entry.id === selectedId ? entry.trigger : null) {
    void dismiss(() => setDetailOpen(false), { target, start: resetSwipe })
  }

  function filterByTag(tag: string) {
    updateTagRules((current) => toggleTagRule(current, tagMode, tag))
  }

  function updateTagRules(update: SetStateAction<TagRules>) {
    setTagRules(update)
    setVisibleCount(42)
  }

  return <div className="gallery-shell" data-gallery-view="works">
    {!selected ? <DotNavigation /> : null}
    <ViewerHeader section={collection} />
    <main className="gallery-main library-main">
      <section className="gallery-intro">
        <div><h1>我的{label}</h1><PageSubtitle section={collection} /></div>
        <div className="gallery-totals" aria-live="polite"><Icon aria-hidden="true" /><span>{data ? `${categoryLabel} · ${totalLabel}` : isFilm ? '正在翻开片单…' : '正在读取收藏…'}</span></div>
      </section>
      <Tabs value={view} onValueChange={(value) => changeView(String(value))} className="gallery-workspace">
        <div className="gallery-toolbar">
          <LibraryViewTabs allLabel={allLabel} icon={Icon} categoryIcon={CategoryIcon} />
          <LibrarySearch value={search} onChange={(value) => { setSearch(value); setVisibleCount(42) }} label={showIndex ? `搜索${label}类别` : workSearchLabel(titleField)} />
        </div>
        {!showIndex ? <LibraryBrowseToolbar section={collection} state={categoryState}
          onBack={() => changeView('categories')} onCategoryChange={() => updateTagRules({ all: [], any: [], exclude: [] })}>
          <TagFilters groups={tagGroups} rules={tagRules} mode={tagMode} onModeChange={setTagMode} onChange={updateTagRules} disabled={!data} />
          <LibrarySort value={sort} onChange={(value) => { setSort(value); setVisibleCount(42) }} label="作品排序" />
        </LibraryBrowseToolbar> : null}
        <TabsContent value={view} key={view}>
          {showIndex ? <LibraryCategoryIndex section={collection} state={categoryState} allLabel={allLabel} query={search}
            resources={works.map(({ id, poster }) => ({ id, cover: poster ? libraryAsset(workCoverSource(poster, true)) : null }))}
            onOpen={(next) => { clearFilters(); categoryState.openCategory(next) }} />
            : error ? <LibraryEmpty section={collection} error={error} onReset={retry} />
            : view === 'favorites' && favoriteError ? <LibraryEmpty section={collection} error={favoriteError} onReset={retryFavorites} />
            : !data || view === 'favorites' && loadingFavorites ? <LibraryLoading posters />
            : filtered.length === 0 ? <LibraryEmpty section={collection} emptyCategory={emptyCategory}
              favorites={view === 'favorites' && !favoriteCount} onReset={resetFilters} /> : <>
            <div className="film-grid">{filtered.slice(0, visibleCount).map((work, index) => <article className="film-card" key={work.id}>
              <Button variant="media" size="media" className="film-open" onClick={(event) => openWork(work.id, event.currentTarget)} aria-label={`查看${work.title}详情`} aria-haspopup="dialog" title={work.title}>
                <span className="film-poster">{cover(work, false, index < 6)}</span>
              </Button>
              <div className="film-caption"><strong>{titleLabel(work.title)}</strong></div>
              <LibraryFavoriteStatus scope={collection} id={work.id} saved={statusFavorites.has(work.id)} className="film-favorite" />
              <div className="film-list-tags" role="group" aria-label={`${titleLabel(work.title)}的标签`}>{orderResourceTags(work.tags, tagGroups).map((tag) => {
                const mode = ruleForTag(tagRules, tag)
                return <Badge key={tag} variant="filter" render={<button type="button" />}
                  className="data-[filter-active=true]:bg-primary data-[filter-active=true]:text-primary-foreground"
                  data-filter-active={Boolean(mode)} data-excluded={mode === 'exclude'} aria-pressed={mode === tagMode}
                  aria-label={`${tagRuleLabels[tagMode]}标签：${tag}`} onClick={() => filterByTag(tag)}>{tag}</Badge>
              })}</div>
            </article>)}</div>
            {visibleCount < filtered.length ? <div className="gallery-more"><Button variant="outline" size="touch" onClick={() => setVisibleCount((value) => value + 42)}>再看 {Math.min(42, filtered.length - visibleCount)} {unit}<ArrowRightIcon data-icon="inline-end" /></Button></div> : isFilm ? <p className="gallery-end">片尾之后，故事还在。</p> : null}
          </>}
        </TabsContent>
      </Tabs>
      {!showIndex && collection === 'literature' && filtered.some((work) => work.catalogSource?.provider === 'googlebooks')
        ? <div className="mt-5 flex justify-center"><GoogleBooksAttribution /></div> : null}
      <LibraryFooter label={`${collection === 'literature' ? itemName : label}收藏`} />
    </main>

    <Dialog open={detailOpen && Boolean(selected)} disablePointerDismissal={closing}
      onOpenChange={(open, details) => {
        if (open) return
        details.cancel()
        closeWork()
      }}
      onOpenChangeComplete={(open) => { if (!open) { setSelectedId(null); setEntry(null) } }}>
      <DialogContent ref={surfaceRef} className="film-dialog detail-motion-popup sm:max-w-none"
        overlayClassName="film-dialog-backdrop detail-motion-backdrop" inert={closing}
        data-swipe-enabled={(!mobile && canNavigate) || undefined}
        finalFocus={() => entry?.trigger ?? null} showCloseButton={false} {...(mobile ? undefined : swipeHandlers)}>
        {selected ? <>
          <DialogTitle className="sr-only">{titleLabel(selected.title)}</DialogTitle>
          <DialogDescription className="sr-only">作品详情与自定义文本</DialogDescription>
          <div ref={track} className="film-detail-track"><WorkDetails work={selected} tagCategories={tagGroups} cover={cover(selected, true)} key={selected.id} mobile={mobile}
            onDismiss={() => closeWork(null)}
            header={<DialogHeader className="film-dialog-header"><div><div className="film-dialog-title-row"><h2 className="film-detail-title line-clamp-2" title={titleLabel(selected.title)}>{titleLabel(selected.title)}</h2>{sourceUrl ? <a className="film-source-link" href={sourceUrl} target="_blank" rel="noopener noreferrer">{sourceLinkLabel}</a> : null}</div></div><DialogClose render={<Button variant="ghost" size="icon-touch" className="film-desktop-close rounded-full" aria-label="关闭作品详情" />}><XIcon /></DialogClose></DialogHeader>}
            actions={<div className="film-detail-footer" role="group" aria-label="作品操作">
              <LibraryFavoriteStatus scope={collection} id={selected.id} saved={statusFavorites.has(selected.id)} unsavedLabel={`收藏这${unit}${itemName}`} onSaved={(saved) => {
                if (!saved && view === 'favorites') { setDetailOpen(false); setSelectedId(null); setEntry(null); clear() }
              }} />
              <div className="detail-browse">
                <Button variant="ghost" size="icon-touch" className="rounded-full" disabled={filtered.length < 2} aria-label={`上一${unit}${itemName}`} onClick={() => changeWork(-1)}><ArrowLeftIcon /></Button>
                <span>{selectedIndex + 1} / {filtered.length}</span>
                <Button variant="ghost" size="icon-touch" className="rounded-full" disabled={filtered.length < 2} aria-label={`下一${unit}${itemName}`} onClick={() => changeWork(1)}><ArrowRightIcon /></Button>
              </div>
            </div>}
          /></div>
        </> : null}
      </DialogContent>
    </Dialog>
  </div>
}
