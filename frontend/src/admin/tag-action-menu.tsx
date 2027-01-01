/** 提供标签改名、删除或整理时所用的统一操作入口。 */

import { useEffect, useEffectEvent, useRef, type RefObject } from 'react'
import type { PopoverRootActions } from '@base-ui/react/popover'
import { flushSync } from 'react-dom'
import { EllipsisIcon, ListOrderedIcon, PencilIcon, Trash2Icon } from 'lucide-react'
import { SortIcon } from '@/components/sort-icon'
import { Button } from '@/components/ui/button'
import { Popover, PopoverClose, PopoverContent, PopoverTitle, PopoverTrigger } from '@/components/ui/popover'
import type { SortControl } from '@/lib/utils'
import { tagOrganizationOptions, type TagOrganization } from './tag-organization'

const menuClassName = 'w-max min-w-28 gap-0.5 p-1'

export function TagActionMenu({ label, sort, disabled, size = 'icon-xs', edit, organize, onDelete }: {
  label: string
  sort?: SortControl
  disabled: boolean
  size?: 'icon-xs' | 'icon-sm'
  edit?: { onClick: () => void; focus?: RefObject<HTMLInputElement | null> }
  organize?: { onSelect: (mode: TagOrganization) => void; disabled: boolean }
  onDelete?: () => void
}) {
  const more = `${label}的更多操作`
  const trigger = useRef<HTMLButtonElement>(null)
  const popup = useRef<HTMLDivElement>(null)
  const organizePopup = useRef<HTMLDivElement>(null)
  const editing = Boolean(edit?.focus)
  const menu = useRef<PopoverRootActions>(null)
  const finishOutside = useEffectEvent((event: MouseEvent) => {
    const target = event.target
    if (disabled || !edit?.focus?.current || !(target instanceof Node)) return
    if (edit.focus.current.contains(target) || trigger.current?.contains(target)
      || popup.current?.contains(target) || organizePopup.current?.contains(target)) return
    // Finish the draft before a click on Save submits the form.
    flushSync(edit.onClick)
  })
  useEffect(() => {
    if (!editing || disabled) return
    document.addEventListener('click', finishOutside, true)
    return () => document.removeEventListener('click', finishOutside, true)
  }, [editing, disabled])

  return <Popover actionsRef={menu}>
    <PopoverTrigger ref={trigger} disabled={disabled} data-tag-action data-sort-menu-trigger={Boolean(sort) || undefined} data-sort-selected={sort?.selected || undefined}
      aria-label={sort?.selected ? `${more}，已选中参与排序` : more} title="更多操作"
      render={<Button type="button" variant={sort?.selected ? 'default' : 'ghost'} size={size} />}>
      <EllipsisIcon aria-hidden="true" />
    </PopoverTrigger>
    <PopoverContent ref={popup} align="end" className={menuClassName} finalFocus={() => edit?.focus?.current ?? true}>
      <PopoverTitle className="sr-only">{more}</PopoverTitle>
      {sort ? <PopoverClose disabled={sort.disabled} aria-pressed={sort.selected} onClick={sort.toggle}
        render={<Button type="button" variant={sort.selected ? 'secondary' : 'ghost'} className="justify-start" />}>
        <SortIcon data-icon="inline-start" viewBox="2 2 20 20" />排序
      </PopoverClose> : null}
      {organize ? <Popover>
        <PopoverTrigger disabled={disabled || organize.disabled} render={<Button type="button" variant="ghost" className="justify-start" />}>
          <ListOrderedIcon data-icon="inline-start" />整理
        </PopoverTrigger>
        <PopoverContent ref={organizePopup} side="right" sideOffset={8} className={menuClassName}>
          <PopoverTitle className="sr-only">整理标签</PopoverTitle>
          {tagOrganizationOptions.map(({ value, label }) => <PopoverClose key={value} disabled={disabled || organize.disabled}
            onClick={() => { organize.onSelect(value); menu.current?.close() }}
            render={<Button type="button" variant="ghost" className="justify-start" />}>{label}</PopoverClose>)}
        </PopoverContent>
      </Popover> : null}
      {edit ? <PopoverClose onClick={edit.onClick} render={<Button type="button" variant="ghost" className="justify-start" />}>
        <PencilIcon data-icon="inline-start" />{editing ? '完成编辑' : '编辑'}
      </PopoverClose> : null}
      {onDelete ? <PopoverClose onClick={onDelete} render={<Button type="button" variant="ghost" className="justify-start" />}>
        <Trash2Icon data-icon="inline-start" />删除
      </PopoverClose> : null}
    </PopoverContent>
  </Popover>
}
