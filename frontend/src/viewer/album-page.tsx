/** 照片观看入口，组合可见相册、照片网格、收藏与详情浏览。 */

import { lazy, startTransition, Suspense, useCallback, useDeferredValue, useMemo, useRef, useState, type SetStateAction } from 'react'
import {
  ArrowRightIcon,
  HeartIcon, ImageIcon,
  ImagesIcon, SearchIcon, XIcon,
} from 'lucide-react'

import { DotNavigation } from '@/components/dot-navigation'
import { AlbumCover } from '@/components/album-cover'
import { GalleryImage } from '@/components/gallery-image'
import type { NavigationSection } from '@/components/dot-navigation'
import { Button } from '@/components/ui/button'
import { Empty, EmptyContent, EmptyDescription, EmptyHeader, EmptyTitle } from '@/components/ui/empty'
import { InputGroup, InputGroupAddon, InputGroupButton, InputGroupInput } from '@/components/ui/input-group'
import { Select, SelectContent, SelectGroup, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { Skeleton } from '@/components/ui/skeleton'
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs'
import { comparePhotoDates, type GalleryAlbum, type GalleryData } from '@/lib/gallery-types'
import { formatCategoryCount, resourceCategoryFilter, uncategorizedCategoryId } from '@/lib/resource-categories'
import { orderResources } from '@/lib/resource-order'
import { photoSearchText, searchLabels } from '@/lib/resource-search'
import { matchesSearch } from '@/lib/search'
import { useLibrary } from '@/lib/use-library'
import { useViewerAccess } from '@/lib/viewer-access'
import { applyFavoriteOverrides, useViewerFavorites } from '@/lib/viewer-favorites'
import { mergeViewerCollections } from '@/lib/viewer-collections'
import { groupTags, matchesTagRules, tagRuleModes, type TagRuleMode, type TagRules } from '@/lib/tag-categories'
import { LibraryCategorySelect, LibraryViewHeading } from './library-categories'
import { LibraryEmptyMedia, LibraryFavoriteEmpty, LibraryFavoriteStatus, LibraryFooter, PageSubtitle } from './library-ui'
import { CategoryIntroduction } from './category-introduction'
import { PhotoDetails } from './photo-details'
import { ViewerHeader } from './viewer-header'
import { TagFilters } from './tag-filters'

type View = 'albums' | 'photos' | 'favorites'
type Sort = 'custom' | 'newest' | 'oldest'
type PhotoView = {
  photos: GalleryData['photos']
  index: number
  opener: HTMLButtonElement
  closing?: true
  large?: { index: number; origin: HTMLDivElement }
}
const galleryMessages = {
  unavailable: '暂时无法读取相册，请重试。',
  invalid: '相册数据格式不正确。',
  failed: '相册读取失败，请重试。',
}
const sortItems = [
  { value: 'custom', label: '默认排序' },
  { value: 'newest', label: '从新到旧' },
  { value: 'oldest', label: '从旧到新' },
]
const PhotoLightbox = lazy(() => import('./photo-lightbox').then((module) => ({ default: module.PhotoLightbox })))

function isGalleryData(value: unknown): value is GalleryData {
  return !!value && typeof value === 'object' && 'albums' in value && Array.isArray(value.albums)
    && 'photos' in value && Array.isArray(value.photos)
    && (!('favoriteIds' in value) || Array.isArray(value.favoriteIds) && value.favoriteIds.every((id) => typeof id === 'string'))
}

function dateLabel(date: string | null) {
  return date ? date.replaceAll('-', '.') : '日期未记录'
}

export function AlbumPage() {
  const { data: publicData, error, retry } = useLibrary('gallery/index.json', isGalleryData, galleryMessages)
  const [view, setView] = useState<View>('albums')
  const [category, setCategory] = useState<string>()
  const { access: { albums: unlockedAlbums } } = useViewerAccess()
  const { favorites: localFavorites, overrides } = useViewerFavorites()
  const unlockedById = useMemo(() => new Map(unlockedAlbums.map((data) => [data.albums[0].id, data])), [unlockedAlbums])
  const availableAlbums = useMemo(() => [
    ...(publicData?.albums.flatMap((album) => album.locked ? (unlockedById.get(album.id)?.albums ?? []) : [album]) ?? []),
  ], [publicData, unlockedById])
  const gallery = useMemo(() => mergeViewerCollections(publicData, unlockedAlbums, (data) => data.photos), [publicData, unlockedAlbums])
  const openedAlbum = category ? unlockedById.get(category) : undefined
  const photos = openedAlbum?.photos ?? gallery?.items
  const availableTags = openedAlbum?.tagCategories ?? gallery?.tagCategories
  const [search, setSearch] = useState('')
  const query = useDeferredValue(search.trim().toLowerCase())
  const [chosenSort, setSort] = useState<Sort | null>(null)
  const [tagRules, setTagRules] = useState<TagRules>({ all: [], any: [], exclude: [] })
  const [tagMode, setTagMode] = useState<TagRuleMode>('all')
  const favorites = useMemo(() => {
    const ids = applyFavoriteOverrides(localFavorites ? localFavorites.photos ?? [] : publicData?.favoriteIds ?? [], overrides.photos)
    return new Set(publicData?.photos.filter(({ id }) => ids.has(id)).map(({ id }) => id))
  }, [publicData, localFavorites, overrides.photos])
  const statusFavorites = useMemo(() => applyFavoriteOverrides(localFavorites ? localFavorites.photos ?? []
    : [...(publicData?.favoriteIds ?? []), ...unlockedAlbums.flatMap((album) => album.favoriteIds ?? [])], overrides.photos), [localFavorites, publicData, unlockedAlbums, overrides.photos])
  const [visibleCount, setVisibleCount] = useState(48)
  const [photoView, setPhotoView] = useState<PhotoView | null>(null)
  const scrollRef = useRef<HTMLDivElement>(null)
  const opener = photoView?.opener
  const large = photoView?.large

  const findThumbnail = useCallback((id: string) => {
    return scrollRef.current?.querySelector<HTMLButtonElement>(`[data-slot="tabs-content"]:not([hidden]) [data-photo-id="${CSS.escape(id)}"]`) ?? null
  }, [])

  const closePhotoView = useCallback(() => {
    setPhotoView(null)
    requestAnimationFrame(() => { if (opener?.isConnected) opener.focus({ preventScroll: true }) })
  }, [opener])

  const beginClosePhotoView = useCallback(() => {
    setPhotoView((current) => current ? { ...current, closing: true, large: undefined } : current)
  }, [])

  const selectPhoto = useCallback((index: number) => {
    setPhotoView((current) => current && !current.closing && current.index !== index ? { ...current, index } : current)
  }, [])

  const closeLargePhoto = useCallback((index: number) => {
    setPhotoView((current) => current ? { ...current, index, large: undefined } : current)
  }, [])

  const currentAlbum = availableAlbums.find((album) => album.id === category)
  const isUncategorized = category === uncategorizedCategoryId
  const categoryFilter = useMemo(() => resourceCategoryFilter(gallery ? availableAlbums : null, category), [gallery, availableAlbums, category])
  const sort = chosenSort ?? (currentAlbum?.itemOrder?.length || (openedAlbum ?? publicData)?.customPhotoOrder ? 'custom' : 'newest')
  const photoMap = useMemo(() => new Map(gallery?.items.map((photo) => [photo.id, photo])), [gallery])
  const albumNames = useMemo(() => {
    const result = new Map<string, string[]>()
    for (const album of availableAlbums) {
      for (const id of album.items) {
        const titles = result.get(id)
        if (titles) titles.push(album.title)
        else result.set(id, [album.title])
      }
    }
    return result
  }, [availableAlbums])
  const favoriteCount = useMemo(() => gallery?.items.filter((photo) => favorites.has(photo.id)).length ?? 0, [gallery, favorites])
  const scopedPhotos = useMemo(() => (photos ?? []).filter((photo) => {
      if (view === 'favorites' && !favorites.has(photo.id)) return false
      if (categoryFilter && !categoryFilter(photo.id)) return false
      return view === 'albums' || !query || matchesSearch(photoSearchText(photo), query)
    }), [photos, view, favorites, categoryFilter, query])

  const filteredPhotos = useMemo(() => {
    const matches = scopedPhotos.filter((photo) => matchesTagRules(photo.tags, tagRules))
    return sort === 'custom' ? orderResources(matches, currentAlbum?.itemOrder) : matches.toSorted((a, b) => comparePhotoDates(a, b, sort === 'oldest'))
  }, [scopedPhotos, tagRules, sort, currentAlbum?.itemOrder])

  const tagGroups = useMemo(() => {
    const matching = (photos ?? []).filter((photo) => (!categoryFilter || categoryFilter(photo.id)) && (view !== 'favorites' || favorites.has(photo.id)))
    const categories = currentAlbum?.tagCategories ?? availableTags ?? []
    return groupTags(categories, matching.flatMap((photo) => photo.tags), true)
  }, [photos, currentAlbum, availableTags, categoryFilter, view, favorites])
  const hasTagRules = tagRuleModes.some((mode) => tagRules[mode].length > 0)

  function updateTagRules(update: SetStateAction<TagRules>) {
    setTagRules(update)
    setVisibleCount(48)
  }

  const visibleAlbums = useMemo(() => {
    if (view === 'albums') return availableAlbums.filter((album) => !query || matchesSearch(album.title, query))
    const matching = new Set(filteredPhotos.map((photo) => photo.id))
    return availableAlbums.filter((album) => album.items.some((id) => matching.has(id)))
  }, [availableAlbums, view, query, filteredPhotos])

  function changeView(next: View) {
    setView(next)
    setSearch('')
    setCategory(undefined)
    setTagRules({ all: [], any: [], exclude: [] })
    setVisibleCount(48)
  }

  function enterAlbum(album: GalleryAlbum) {
    setCategory(album.id)
    setTagRules({ all: [], any: [], exclude: [] })
    setSearch('')
    setVisibleCount(48)
    setView('photos')
    scrollRef.current?.scrollTo({ top: 0, behavior: 'instant' })
  }

  function resetFilters() {
    setCategory(undefined)
    setTagRules({ all: [], any: [], exclude: [] })
    setSearch('')
    setVisibleCount(48)
  }

  function onNavigation(section: NavigationSection) {
    if (section === 'album') { changeView('albums'); setSearch(''); scrollRef.current?.scrollTo({ top: 0 }) }
  }

  function emptyState() {
    if (view === 'favorites' && !favoriteCount) return <LibraryFavoriteEmpty section="album" onBrowse={() => { resetFilters(); changeView('photos') }} />
    return (
      <Empty className="gallery-empty">
        <EmptyHeader>
          <LibraryEmptyMedia section="album" />
          <EmptyTitle>这里暂时没有照片</EmptyTitle>
          <EmptyDescription>试试其他相册，或者换一个搜索词。</EmptyDescription>
        </EmptyHeader>
        <EmptyContent><Button size="touch" variant="outline" onClick={() => { resetFilters(); changeView('albums') }}>查看所有类别</Button></EmptyContent>
      </Empty>
    )
  }

  const categoryLabel = isUncategorized ? '未分类' : `${currentAlbum ? 1 : visibleAlbums.length}类`

  return (
    <div className="gallery-shell" data-gallery-view={view} ref={scrollRef} inert={Boolean(large)}>
      {!photoView ? <DotNavigation onSelect={onNavigation} /> : null}
      <ViewerHeader section="album" onAlbumClick={() => { changeView('albums'); setSearch('') }} />

      <main className="gallery-main">
        <section className="gallery-intro">
          <div><h1>我的照片</h1><PageSubtitle section="album" /></div>
          <div className="gallery-totals" aria-live="polite"><ImageIcon aria-hidden="true" /><span>{gallery ? `${categoryLabel} · ${filteredPhotos.length} 张照片` : '正在翻开相册…'}</span></div>
        </section>

        <Tabs value={view} onValueChange={(value) => changeView(value as View)} className="gallery-workspace">
          <div className="gallery-toolbar">
            <TabsList size="comfortable" className="gallery-view-tabs" aria-label="相册视图">
              <TabsTrigger value="albums" className="px-5"><ImagesIcon />所有类别</TabsTrigger>
              <TabsTrigger value="photos" className="px-5"><ImageIcon />全部照片</TabsTrigger>
              <TabsTrigger data-favorite-control value="favorites" className="px-5"><HeartIcon />我的收藏</TabsTrigger>
            </TabsList>
            <InputGroup className="gallery-search h-11 rounded-full">
              <InputGroupInput value={search} aria-label={view === 'albums' ? '搜索照片类别' : searchLabels.photos} placeholder={view === 'albums' ? '搜索照片类别' : searchLabels.photos} title="支持中文、拼音全拼和拼音首字母" onChange={(event) => { setSearch(event.target.value); setVisibleCount(48) }} />
              <InputGroupAddon><SearchIcon aria-hidden="true" /></InputGroupAddon>
              {search ? <InputGroupAddon align="inline-end"><InputGroupButton size="icon-xs" aria-label="清空搜索" onClick={() => setSearch('')}><XIcon /></InputGroupButton></InputGroupAddon> : null}
            </InputGroup>
          </div>

          {error ? (
            <Empty className="gallery-empty" role="alert">
              <EmptyHeader><LibraryEmptyMedia section="album" /><EmptyTitle>相册暂时没能打开</EmptyTitle><EmptyDescription>{error}</EmptyDescription></EmptyHeader>
              <EmptyContent><Button size="touch" onClick={retry}>重新读取</Button></EmptyContent>
            </Empty>
          ) : !gallery ? (
            <div className="album-grid gallery-loading" aria-label="正在加载相册" aria-busy="true">{Array.from({ length: 6 }, (_, i) => <div key={i}><Skeleton className="aspect-4/3 rounded-3xl" /><Skeleton className="mt-5 h-5 w-1/2" /><Skeleton className="mt-3 h-3 w-1/3" /></div>)}</div>
          ) : (
            <>
              <TabsContent value="albums">
                <LibraryViewHeading section="album" view="categories" />
                {visibleAlbums.length === 0 ? emptyState() : <div className="album-grid">
                  {visibleAlbums.map((album, index) => {
                    const cover = album.coverPhotoId ? unlockedById.get(album.id)?.photos.find(({ id }) => id === album.coverPhotoId)
                      ?? photoMap.get(album.coverPhotoId) : undefined
                    const coverImage = album.coverPreview ?? album.coverImage
                    const countLabel = formatCategoryCount('photos', album.count, 'detail')
                    return (
                      <article className="album-card" key={album.id}>
                        <CategoryIntroduction title={album.title} content={album.content} countLabel={countLabel}
                          cover={<AlbumCover photo={cover} coverImage={coverImage} position={album.coverPosition} title={album.title} />}
                          onEnter={() => enterAlbum(album)} trigger={<Button variant="media" size="media" className="album-card-button"
                            aria-label={`打开${album.title}，${countLabel}`} />}>
                          <AlbumCover photo={cover} coverImage={coverImage} position={album.coverPosition} title={album.title} count={album.count} eager={index < 6} />
                        </CategoryIntroduction>
                        <h3 className="album-caption">{album.title}</h3>
                      </article>
                    )
                  })}
                </div>}
              </TabsContent>

              {(['photos', 'favorites'] as const).map((tab) => (
                <TabsContent key={tab} value={tab}>
                  <div className="gallery-photo-toolbar">
                    <LibraryViewHeading section="album" view={tab === 'favorites' ? 'favorites' : 'all'}
                      categoryTitle={isUncategorized ? '未分类' : currentAlbum?.title} onBack={() => changeView('albums')} />
                    <div className="gallery-filters" role="group" aria-label="照片筛选和排序">
                      <LibraryCategorySelect categories={availableAlbums} value={isUncategorized ? uncategorizedCategoryId : currentAlbum?.id}
                        ready={Boolean(gallery)} onValueChange={(id) => {
                          setCategory(id)
                          setTagRules({ all: [], any: [], exclude: [] })
                          setVisibleCount(48)
                        }} />
                      {tagGroups.length || hasTagRules ? <TagFilters groups={tagGroups} rules={tagRules} mode={tagMode} onModeChange={setTagMode} onChange={updateTagRules} disabled={!gallery} subject="照片" /> : null}
                      <Select items={sortItems} value={sort} onValueChange={(value) => { if (value) { setSort(value as Sort); setVisibleCount(48) } }}>
                        <SelectTrigger size="comfortable" aria-label="照片排序" className="shrink-0"><SelectValue /></SelectTrigger>
                        <SelectContent alignItemWithTrigger={false}><SelectGroup>{sortItems.map((item) => <SelectItem key={item.value} value={item.value}>{item.label}</SelectItem>)}</SelectGroup></SelectContent>
                      </Select>
                    </div>
                  </div>
                  {filteredPhotos.length === 0 ? emptyState() : <>
                    <div className="photo-masonry">
                      {filteredPhotos.slice(0, visibleCount).map((photo, index) => {
                        const title = `${currentAlbum?.title || albumNames.get(photo.id)?.[0] || '照片'} · ${dateLabel(photo.date)}`
                        return (
                          <article className="photo-card" key={photo.id}>
                            <div className="photo-frame" style={photo.width && photo.height ? { aspectRatio: `${photo.width} / ${photo.height}` } : undefined}>
                              <Button variant="media" size="media" className="photo-open" data-photo-id={photo.id} aria-label={`查看照片：${title}`} aria-haspopup="dialog" onClick={(event) => setPhotoView({ photos: filteredPhotos, index, opener: event.currentTarget })}><GalleryImage photo={photo} title={title} format="avif" eager={index < 8} /></Button>
                              <LibraryFavoriteStatus scope="photos" id={photo.id} saved={statusFavorites.has(photo.id)} className="photo-favorite" />
                            </div>
                            <div className="photo-caption"><time dateTime={photo.date || undefined}>{dateLabel(photo.date)}</time></div>
                          </article>
                        )
                      })}
                    </div>
                    {visibleCount < filteredPhotos.length ? <div className="gallery-more"><Button variant="outline" size="touch" onClick={() => setVisibleCount((value) => value + 48)}>再看 {Math.min(48, filteredPhotos.length - visibleCount)} 张<ArrowRightIcon data-icon="inline-end" /></Button></div> : <p className="gallery-end">这一页的风景，就看到这里。</p>}
                  </>}
                </TabsContent>
              ))}
            </>
          )}
        </Tabs>
        <LibraryFooter label="影像手记" />
      </main>

      {photoView ? <PhotoDetails photos={photoView.photos} index={photoView.index} favorites={statusFavorites} largeOpen={Boolean(large)} closing={Boolean(photoView.closing)} tagCategories={tagGroups}
        opener={photoView.opener} findThumbnail={findThumbnail} onClosing={beginClosePhotoView} onClose={closePhotoView}
        onNavigate={selectPhoto}
        onViewLarge={(origin) => startTransition(() => {
          setPhotoView((current) => current && !current.closing && !current.large
            ? { ...current, large: { index: current.index, origin } } : current)
        })} /> : null}
      <Suspense fallback={null}>
        {photoView && large ? <PhotoLightbox photos={photoView.photos} index={large.index} origin={large.origin}
          onNavigate={selectPhoto} onClose={closeLargePhoto} /> : null}
      </Suspense>
    </div>
  )
}
