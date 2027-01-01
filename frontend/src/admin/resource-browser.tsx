/** 后台各栏目共用的类别列表、资源网格、搜索和自动标签开关。 */

import { useState, type ReactNode } from 'react'
import { ArrowRightIcon, LockKeyholeIcon, PencilIcon, SearchIcon, type LucideIcon } from 'lucide-react'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Empty, EmptyHeader, EmptyMedia, EmptyTitle } from '@/components/ui/empty'
import { InputGroup, InputGroupAddon, InputGroupInput } from '@/components/ui/input-group'
import { Switch } from '@/components/ui/switch'
import { uncategorizedCategoryId, type ResourceCategoryScope } from '@/lib/resource-categories'
import { matchesSearch } from '@/lib/search'
import { orderResourceTags, type TagCategory } from '@/lib/tag-categories'
import { viewerPages } from '@/lib/viewer-pages'

type CategoryRow = { id: string; title: string; count: number; locked?: boolean }

export type AutoTagPreference = { checked: boolean; onCheckedChange?: (checked: boolean) => void; error?: string }

export function AdminLibraryHeading({ id, title, count, autoTags, disabled }: {
  id: string; title: string; count: number; autoTags: AutoTagPreference; disabled: boolean
}) {
  return <>
    <div className="admin-film-list-heading gap-2">
      <h2 id={id}>{title}<small>{count}类</small></h2>
      <Switch aria-label="自动打标签" title="用于新上传的照片和新收录的音乐、电台、视频、影视、游戏、书籍"
        checked={autoTags.checked} disabled={disabled || !autoTags.onCheckedChange} onCheckedChange={autoTags.onCheckedChange} />
    </div>
    {autoTags.error ? <p role="alert" className="text-xs text-destructive">{autoTags.error}</p> : null}
  </>
}

export function AdminCategoryList({ allLabel, total, uncategorizedLabel, uncategorizedCount, unit, rows, selectedId, disabled, status, onSelect, onEdit }: {
  allLabel: string; total: number; uncategorizedLabel: string; uncategorizedCount: number | null
  unit: string; rows: CategoryRow[]; selectedId: string | null; disabled?: boolean
  status?: ReactNode; onSelect: (id: string | null) => void; onEdit?: (id: string) => void
}) {
  const [search, setSearch] = useState('')
  const query = search.trim()
  const showAll = matchesSearch(allLabel, query)
  const showUncategorized = matchesSearch(uncategorizedLabel, query)
  const visibleRows = rows.filter(({ title }) => matchesSearch(title, query))

  return <>
    <InputGroup className="h-11">
      <InputGroupInput type="search" aria-label="搜索类别" placeholder="搜索类别" title="支持中文、拼音全拼和拼音首字母"
        value={search} onChange={(event) => setSearch(event.target.value)} />
      <InputGroupAddon><SearchIcon aria-hidden="true" /></InputGroupAddon>
    </InputGroup>
    <nav key={query} className="admin-category-nav" aria-label="资源类别">
      {showAll ? <Button type="button" size="navigation" variant={selectedId === null ? 'secondary' : 'ghost'} className="admin-film-list-item"
        aria-current={selectedId === null ? 'true' : undefined} onClick={() => onSelect(null)}>
        <span>{allLabel}<small>{total} {unit}</small></span>
      </Button> : null}
      {showUncategorized ? <Button type="button" size="navigation" variant={selectedId === uncategorizedCategoryId ? 'secondary' : 'ghost'} className="admin-film-list-item"
        disabled={uncategorizedCount === null} aria-current={selectedId === uncategorizedCategoryId ? 'true' : undefined}
        onClick={() => onSelect(uncategorizedCategoryId)}>
        <span>{uncategorizedLabel}{uncategorizedCount !== null ? <small>{uncategorizedCount} {unit}</small> : null}</span>
      </Button> : null}
      {status}
      {visibleRows.length ? <div className="admin-film-list">
        {visibleRows.map(({ id, title, count, locked }) => <div key={id} className="admin-category-row" data-current={selectedId === id || undefined}>
          <Button type="button" variant="ghost" size="navigation" className="admin-film-list-item"
            aria-current={selectedId === id ? 'true' : undefined} onClick={() => onSelect(id)}>
            <span>
              {title}
              {locked ? <LockKeyholeIcon className="ms-1.5 inline-block size-3.5 align-middle" data-icon="inline-end" aria-label="已加密" /> : null}
              <small>{count} {unit}</small>
            </span>
          </Button>
          {onEdit ? <Button type="button" variant="ghost" size="icon-touch" disabled={disabled}
            className="admin-category-edit" aria-label={`编辑类别：${title}`} aria-haspopup="dialog" title="编辑类别" onClick={() => onEdit(id)}>
            <PencilIcon aria-hidden="true" />
          </Button> : null}
        </div>)}
      </div> : null}
      {query && !status && !showAll && !showUncategorized && !visibleRows.length ? <Empty className="p-3" role="status">
        <EmptyHeader><EmptyTitle>没有匹配的类别</EmptyTitle></EmptyHeader>
      </Empty> : null}
    </nav>
  </>
}

const pageSize = 48

export function AdminResourceList({ label, children }: { label: string; children: ReactNode }) {
  return <section className="admin-resource-list" aria-label={label} tabIndex={0}>{children}</section>
}

export function AdminResourceSearch({ label, value, onChange }: { label: string; value: string; onChange: (value: string) => void }) {
  return <InputGroup className="h-11 min-w-[min(100%,11rem)] flex-1 sm:max-w-xs">
    <InputGroupInput aria-label={label} placeholder={label} title="支持中文、拼音全拼和拼音首字母" value={value} onChange={(event) => onChange(event.target.value)} />
    <InputGroupAddon><SearchIcon aria-hidden="true" /></InputGroupAddon>
  </InputGroup>
}

export function AdminResourceGrid<T extends { id: string; tags?: readonly string[] }>({
  layout, items, title, cover, detail, onEdit, disabled, canEdit, empty, icon, unit, uncategorized, tagCategories,
}: {
  layout: 'photos' | ResourceCategoryScope
  items: readonly T[]; title: (item: T) => string; cover: (item: T) => ReactNode; detail?: (item: T) => string | readonly string[] | undefined
  onEdit: (item: T) => void; disabled?: boolean; canEdit?: (item: T) => boolean
  empty: string; icon: LucideIcon; unit: string; uncategorized?: boolean; tagCategories?: readonly TagCategory[]
}) {
  const [visibleCount, setVisibleCount] = useState(pageSize)
  if (!items.length) {
    const page = layout === 'photos' ? 'album' : layout
    const Icon = (uncategorized && viewerPages.find(({ id }) => id === page)?.Icon) || icon
    return <Empty>
      <EmptyHeader><EmptyMedia variant="icon"><Icon /></EmptyMedia><EmptyTitle>{empty}</EmptyTitle></EmptyHeader>
    </Empty>
  }
  return <>
    <div className="admin-resource-grid" data-layout={layout}>
      {items.slice(0, visibleCount).map((item) => {
        const name = title(item)
        const editDisabled = disabled || canEdit?.(item) === false
        const description = detail?.(item)
        const lines = typeof description === 'string' ? [description] : description
        const tags = orderResourceTags([...new Set(item.tags?.filter(Boolean))], tagCategories ?? [])
        const info = <span className="block w-full min-w-0">
          <span className="admin-resource-name" title={name}>{name}</span>
          {lines?.map((line, index) => line ? <span key={index} className="admin-resource-name" title={line}>{line}</span> : null)}
          {tags.length ? <span className="mt-1.5 flex flex-wrap gap-1" role="group" aria-label="已有标签">
            {tags.map((tag) => <Badge key={tag} variant="secondary" className="h-auto min-h-5 max-w-full wrap-anywhere whitespace-normal">{tag}</Badge>)}
          </span> : null}
        </span>

        if (layout === 'space') return <Button key={item.id} type="button" variant="media" size="media" className="admin-resource-item"
          disabled={editDisabled} aria-label={`编辑：${name}`} aria-haspopup="dialog" onClick={() => onEdit(item)}>
          <span className="admin-resource-thumbnail">{cover(item)}</span>
          {info}
          <span className="admin-website-edit"><PencilIcon aria-hidden="true" />编辑</span>
        </Button>

        return <article key={item.id} className="admin-resource-item">
          <Button type="button" variant="media" size="media" className="admin-resource-thumbnail" disabled={editDisabled}
            aria-label={`打开编辑：${name}`} aria-haspopup="dialog" onClick={() => onEdit(item)}>{cover(item)}</Button>
          {info}
          <Button type="button" variant="ghost" size="sm" disabled={editDisabled} aria-label={`编辑：${name}`} aria-haspopup="dialog"
            onClick={() => onEdit(item)}><PencilIcon data-icon="inline-start" />编辑</Button>
        </article>
      })}
    </div>
    {visibleCount < items.length ? <Button type="button" variant="outline" size="touch" className="self-center"
      onClick={() => setVisibleCount((current) => current + pageSize)}>
      再显示 {Math.min(pageSize, items.length - visibleCount)} {unit}<ArrowRightIcon data-icon="inline-end" />
    </Button> : null}
  </>
}
