/** 用可折叠的分类组织标签，各标签可选择或只读查看。 */

import { Collapsible } from '@base-ui/react/collapsible'
import { CheckIcon, ChevronRightIcon } from 'lucide-react'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import type { TagCategory } from '@/lib/tag-categories'
import { cn } from '@/lib/utils'

type TagOptionsProps = {
  tags: string[]; selected: string[]; onToggle?: (tag: string) => void
  showCheck?: boolean; excluded?: boolean; selectionLabel?: string; disabled?: boolean
  className?: string; label?: string
}

export function TagOptions({ tags, selected, onToggle, showCheck = false, excluded = false, selectionLabel = '标签', disabled = false, className, label = '标签' }: TagOptionsProps) {
  const classes = cn('film-tag-filter-options', className)
  function renderTag(tag: string) {
    const active = selected.includes(tag)
    const label = onToggle ? `${active ? '取消' : '添加'}${selectionLabel}：${tag}` : undefined
    const check = showCheck && active ? <CheckIcon data-icon="inline-end" /> : null
    return <Badge key={tag} variant="filter" render={onToggle ? <button type="button" disabled={disabled} /> : undefined} aria-pressed={onToggle ? active : undefined} data-excluded={excluded && active} data-readonly={!onToggle}
      aria-label={label} onClick={onToggle ? () => onToggle(tag) : undefined}><span>{tag}</span>{check}</Badge>
  }
  return <div className={classes} role="group" aria-label={label}>{tags.map(renderTag)}{!tags.length ? <p className="film-tag-empty">暂无可选标签</p> : null}</div>
}

export function TagCategoryOptions({ groups, defaultOpen = false, ...options }: Omit<TagOptionsProps, 'tags'> & { groups: TagCategory[]; defaultOpen?: boolean }) {
  return <div className="film-tag-filter-groups">{groups.map((group) => (
    <Collapsible.Root key={group.name} defaultOpen={defaultOpen} className="film-tag-filter-category">
      <Collapsible.Trigger disabled={options.disabled} render={<Button type="button" variant="ghost" className="film-tag-category-trigger" />}><ChevronRightIcon className="film-tag-category-chevron" /><span>{group.name}</span><small>{group.tags.length}</small></Collapsible.Trigger>
      <Collapsible.Panel><TagOptions {...options} tags={group.tags} label={`${group.name}标签`} /></Collapsible.Panel>
    </Collapsible.Root>
  ))}</div>
}
