/** 观看端列表共用的搜索、排序、加载状态和收藏反馈。 */

import { HeartIcon, SearchIcon, XIcon } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Empty, EmptyContent, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from '@/components/ui/empty'
import { useSiteViewText } from '@/lib/site-settings-context'
import { viewerPages, type ViewerPage, type ViewerSection } from '@/lib/viewer-pages'
import { InputGroup, InputGroupAddon, InputGroupButton, InputGroupInput } from '@/components/ui/input-group'
import { Select, SelectContent, SelectGroup, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { Skeleton } from '@/components/ui/skeleton'
import type { ResourceSort } from '@/lib/resource-order'
import type { ResourceCategoryScope } from '@/lib/resource-categories'
import { cn } from '@/lib/utils'
import { useViewerFavorites } from '@/lib/viewer-favorites'

export function PageSubtitle({ section }: { section: ViewerPage }) {
  const text = useSiteViewText(section, 'subtitle')
  return text ? <p className="whitespace-pre-wrap wrap-anywhere">{text}</p> : null
}

const librarySortItems: { value: ResourceSort; label: string }[] = [
  { value: 'default', label: '默认排序' },
  { value: 'name', label: '按名称排序' },
]

export function LibrarySort({ value, onChange, label }: { value: ResourceSort; onChange: (value: ResourceSort) => void; label: string }) {
  return <Select items={librarySortItems} value={value} onValueChange={(next) => { if (next) onChange(next) }}>
    <SelectTrigger size="comfortable" aria-label={label} className="shrink-0">
      <SelectValue />
    </SelectTrigger>
    <SelectContent alignItemWithTrigger={false}>
      <SelectGroup>{librarySortItems.map((item) => <SelectItem key={item.value} value={item.value}>{item.label}</SelectItem>)}</SelectGroup>
    </SelectContent>
  </Select>
}

export function LibrarySearch({ value, onChange, label }: { value: string; onChange: (value: string) => void; label: string }) {
  return <InputGroup className="gallery-search h-11 rounded-full">
    <InputGroupInput value={value} aria-label={label} placeholder={label} title="支持中文、拼音全拼和拼音首字母" onChange={(event) => onChange(event.target.value)} />
    <InputGroupAddon><SearchIcon aria-hidden="true" /></InputGroupAddon>
    {value ? <InputGroupAddon align="inline-end"><InputGroupButton size="icon-xs" aria-label="清空搜索" onClick={() => onChange('')}><XIcon /></InputGroupButton></InputGroupAddon> : null}
  </InputGroup>
}

export function LibraryFavoriteStatus({ scope, id, saved, className, unsavedLabel, onSaved }: {
  scope: ResourceCategoryScope; id: string; saved: boolean; className?: string; unsavedLabel?: string; onSaved?: (saved: boolean) => void
}) {
  const { save } = useViewerFavorites()
  return <Button data-favorite-status type="button" variant={unsavedLabel && !saved ? 'default' : 'secondary'} size={unsavedLabel ? 'touch' : 'icon-touch'}
    className={cn('rounded-full', className)} aria-label={saved ? '取消收藏' : unsavedLabel ?? '收藏'} title={saved ? '取消收藏' : unsavedLabel ?? '收藏'} aria-pressed={saved}
    onClick={(event) => { event.stopPropagation(); save({ scope, id, saved: !saved }, () => onSaved?.(!saved)) }}>
    <HeartIcon aria-hidden="true" data-icon="inline-start" fill={saved ? 'currentColor' : 'none'} />
    {unsavedLabel ? saved ? '已收藏' : unsavedLabel : null}
  </Button>
}

export function LibraryEmptyMedia({ section }: { section: ViewerSection }) {
  const Icon = viewerPages.find(({ id }) => id === section)?.Icon
  return Icon ? <EmptyMedia variant="icon"><Icon aria-hidden="true" /></EmptyMedia> : null
}

export function LibraryFavoriteEmpty({ section, onBrowse }: { section: ViewerSection; onBrowse: () => void }) {
  return <Empty className="gallery-empty">
    <EmptyHeader>
      <LibraryEmptyMedia section={section} />
      <EmptyDescription>点一下内容旁边的爱心，就能在这里找到它。</EmptyDescription>
    </EmptyHeader>
    <EmptyContent><Button variant="outline" size="touch" onClick={onBrowse}>去看看</Button></EmptyContent>
  </Empty>
}

export function LibraryEmpty({ section, error, favorites, emptyCategory, onReset }: {
  section: ViewerSection
  error?: string
  favorites?: boolean
  emptyCategory?: boolean
  onReset: () => void
}) {
  if (favorites && !error) return <LibraryFavoriteEmpty section={section} onBrowse={onReset} />
  return <Empty className="gallery-empty" role={error ? 'alert' : undefined}>
    <EmptyHeader>
      <LibraryEmptyMedia section={section} />
      <EmptyTitle>{error ? '内容暂时没能打开' : emptyCategory ? '这个类别还没有资源' : '没有找到匹配的内容'}</EmptyTitle>
      {!emptyCategory || error ? <EmptyDescription>{error || '试试其他分类，或者换一个搜索词。'}</EmptyDescription> : null}
    </EmptyHeader>
    <EmptyContent><Button variant="outline" size="touch" onClick={onReset}>{error ? '重新读取' : emptyCategory ? '返回所有类别' : '清除筛选'}</Button></EmptyContent>
  </Empty>
}

export function LibraryLoading({ posters = false }: { posters?: boolean }) {
  return <div className={posters ? 'film-grid' : 'library-loading'} aria-busy="true" aria-label="正在读取内容">
    {Array.from({ length: posters ? 12 : 6 }, (_, index) => <div key={index}><Skeleton className={posters ? 'aspect-2/3 rounded-2xl' : 'h-16 rounded-xl'} /><Skeleton className="mt-4 h-4 w-2/3" /></div>)}
  </div>
}

export function LibraryFooter({ label }: { label: string }) {
  return <footer className="gallery-footer">
    <span>maers · {label}</span>
    <span className="dot-navigation-hint">拖动圆点滚动页面，轻点打开导航</span>
  </footer>
}
