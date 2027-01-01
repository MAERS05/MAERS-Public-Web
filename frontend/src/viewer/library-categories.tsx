/** 观看端共用的三个浏览视图，以及类别索引和筛选工具栏。 */

import { ArrowLeftIcon, HeartIcon, type LucideIcon } from 'lucide-react'
import type { ReactNode } from 'react'
import { CategoryCover } from '@/components/category-cover'
import { Button } from '@/components/ui/button'
import { Empty, EmptyContent, EmptyHeader, EmptyTitle } from '@/components/ui/empty'
import { Select, SelectContent, SelectGroup, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { TabsList, TabsTrigger } from '@/components/ui/tabs'
import { useSiteViewText } from '@/lib/site-settings-context'
import type { BrowseView } from '@/lib/site-settings'
import { libraryAsset } from '@/lib/use-library'
import { categoryResourceCover, formatCategoryCount, uncategorizedCategoryId, type CategoryResource, type ResourceCategory } from '@/lib/resource-categories'
import { matchesSearch } from '@/lib/search'
import type { useLibraryCategories } from '@/lib/use-library-categories'
import type { ViewerSection } from '@/lib/viewer-pages'
import { CategoryIntroduction } from './category-introduction'
import { LibraryEmpty, LibraryEmptyMedia, LibraryLoading } from './library-ui'

const allCategories = '/'

export function LibraryViewTabs({ allLabel, icon: Icon, categoryIcon: CategoryIcon }: {
  allLabel: string; icon: LucideIcon; categoryIcon: LucideIcon
}) {
  return <TabsList size="comfortable" className="gallery-view-tabs" aria-label={`${allLabel}的浏览方式`}>
    <TabsTrigger value="categories" className="px-5"><CategoryIcon />所有类别</TabsTrigger>
    <TabsTrigger value="all" className="px-5"><Icon />{allLabel}</TabsTrigger>
    <TabsTrigger value="favorites" data-favorite-control className="px-5"><HeartIcon />我的收藏</TabsTrigger>
  </TabsList>
}

export function LibraryCategoryIndex({ section, state, allLabel, resources, onOpen = state.openCategory, query = '' }: {
  section: Exclude<ViewerSection, 'album'>; state: ReturnType<typeof useLibraryCategories>; allLabel: string; resources: readonly CategoryResource[]
  onOpen?: (category: ResourceCategory) => void; query?: string
}) {
  const heading = <LibraryViewHeading section={section} view="categories" />
  if (state.error) return <>{heading}<LibraryEmpty section={section} error={state.error} onReset={state.retry} /></>
  if (state.loading) return <>{heading}<LibraryLoading /></>
  if (!state.categories.length) return <>{heading}<Empty className="gallery-empty">
    <EmptyHeader><LibraryEmptyMedia section={section} /><EmptyTitle>还没有类别</EmptyTitle></EmptyHeader>
    <EmptyContent><Button variant="outline" size="touch" onClick={() => state.setView('all')}>查看{allLabel}</Button></EmptyContent>
  </Empty></>
  const visibleCategories = query.trim() ? state.categories.filter((category) => matchesSearch(category.title, query)) : state.categories
  if (!visibleCategories.length) return <>{heading}<Empty className="gallery-empty">
    <EmptyHeader><LibraryEmptyMedia section={section} /><EmptyTitle>没有匹配的类别</EmptyTitle></EmptyHeader>
  </Empty></>

  return <>{heading}<div className="album-grid">
    {visibleCategories.map((category) => {
      const automaticCover = categoryResourceCover(category, resources)
      const preferred = category.coverPreview ? libraryAsset(category.coverPreview)
        : category.cover ? libraryAsset(`library/media/${category.cover}`)
        : undefined
      const sources = [preferred, automaticCover]
      const count = category.items.length
      const countLabel = formatCategoryCount(section, count, 'detail')
      return <article className="album-card" key={category.id}>
        <CategoryIntroduction title={category.title} content={category.content} countLabel={countLabel}
          cover={<CategoryCover sources={sources} position={category.coverPosition} />}
          onEnter={() => onOpen(category)} trigger={<Button type="button" variant="media" size="media" className="album-card-button"
            aria-label={`打开${category.title}，${countLabel}`} />}>
          <CategoryCover sources={sources} position={category.coverPosition} countLabel={formatCategoryCount(section, count)} />
          <span className="album-caption block">{category.title}</span>
        </CategoryIntroduction>
      </article>
    })}
  </div></>
}

function focusCategoryHeading(heading: HTMLHeadingElement | null) {
  heading?.focus({ preventScroll: true })
}

export function LibraryViewHeading({ section, view, categoryTitle, onBack }: {
  section: ViewerSection
  view: BrowseView
  categoryTitle?: string
  onBack?: () => void
}) {
  const text = useSiteViewText(section, view)
  const heading = categoryTitle ?? text
  if (!heading) return null
  return <div className="gallery-section-heading">
    {categoryTitle && onBack ? <Button type="button" variant="ghost" size="icon-touch" aria-label="返回所有类别" onClick={onBack}><ArrowLeftIcon /></Button> : null}
    <div className="min-w-0">
      <h2 className="library-view-text" ref={categoryTitle ? focusCategoryHeading : undefined} tabIndex={categoryTitle ? -1 : undefined}>{heading}</h2>
      {categoryTitle && text ? <p className="library-view-text mt-1 text-sm text-muted-foreground">{text}</p> : null}
    </div>
  </div>
}

export function LibraryCategorySelect({ categories, value, ready, onValueChange }: {
  categories: readonly Pick<ResourceCategory, 'id' | 'title'>[]
  value?: string
  ready: boolean
  onValueChange: (id: string | undefined) => void
}) {
  const items = [
    { value: allCategories, label: '所有类别' },
    { value: uncategorizedCategoryId, label: '未分类' },
    ...categories.map(({ id, title }) => ({ value: id, label: title })),
  ]
  return <Select items={items} value={value ?? allCategories} onValueChange={(value) => {
    if (value) onValueChange(value === allCategories ? undefined : value)
  }}>
    <SelectTrigger size="comfortable" aria-label="筛选类别" className="gallery-category-select min-w-0"><SelectValue className="gallery-album-select-value" /></SelectTrigger>
    <SelectContent alignItemWithTrigger={false} className="gallery-category-menu"><SelectGroup>{items.map((item) => <SelectItem key={item.value} value={item.value}
      disabled={item.value === uncategorizedCategoryId && !ready}>{item.label}</SelectItem>)}</SelectGroup></SelectContent>
  </Select>
}

export function LibraryBrowseToolbar({ section, state, onBack, onCategoryChange, children }: {
  section: ViewerSection; state: ReturnType<typeof useLibraryCategories>; onBack: () => void; onCategoryChange: () => void; children: ReactNode
}) {
  const { categories, category, setCategory, isUncategorized, loading, error } = state
  const selection = isUncategorized ? uncategorizedCategoryId : category?.id
  return <div className="gallery-photo-toolbar">
    <LibraryViewHeading section={section} view={state.view} categoryTitle={isUncategorized ? '未分类' : category?.title} onBack={onBack} />
    <div className="gallery-filters" role="group" aria-label="筛选和排序">
      <LibraryCategorySelect categories={categories} value={selection} ready={!loading && !error} onValueChange={(id) => {
        setCategory(id)
        onCategoryChange()
      }} />
      {children}
    </div>
  </div>
}
