/** 把用户输入的新标签接入现有分类选择和去重逻辑。 */

import { useRef, useState } from 'react'
import { flushSync } from 'react-dom'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import type { SortControl } from '@/lib/utils'
import { TagActionMenu } from './tag-action-menu'

export function CustomTagOption({ tag, selected, onToggle, onChange, disabled, sort, menu = true }: {
  tag: string; selected: boolean; onToggle?: () => void
  onChange: (oldName: string, newName: string | null) => void; disabled: boolean
  sort?: SortControl; menu?: boolean
}) {
  const [renaming, setRenaming] = useState(false)
  const [name, setName] = useState(tag)
  const [error, setError] = useState('')
  const input = useRef<HTMLInputElement>(null)

  function startRename() {
    flushSync(() => { setName(tag); setError(''); setRenaming(true) })
    input.current?.focus({ preventScroll: true })
  }

  function finishRename() {
    const value = name.trim().replace(/^#+/, '').trim()
    if (!value || value.length > 64) { setError('标签名称请填写 1–64 字'); return }
    onChange(tag, value)
    setRenaming(false)
  }

  let content = <span className="truncate" title={tag}>{tag}</span>
  if (renaming) {
    const nameWidth = [...name].reduce((width, character) => width + (character.charCodeAt(0) <= 255 ? 1 : 2), 0)
    content = <Input ref={input} className="admin-tag-rename-input" value={name} size={Math.max(4, nameWidth)}
      maxLength={64} disabled={disabled} aria-label={`重命名自定义标签：${tag}`} aria-invalid={Boolean(error)} enterKeyHint="done"
      onFocus={(event) => { const node = event.currentTarget; node.setSelectionRange(node.value.length, node.value.length) }}
      onChange={(event) => { setName(event.target.value); setError('') }} onKeyDown={(event) => {
        if (event.nativeEvent.isComposing) return
        if (event.key === 'Enter') { event.preventDefault(); finishRename() }
        if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); setRenaming(false) }
      }} />
  } else if (onToggle) {
    content = <Button type="button" variant="ghost" size="xs" data-tag-label className="-ml-1.5 min-w-0 shrink px-1.5 font-normal"
      disabled={disabled} aria-pressed={selected} aria-label={`${selected ? '移出分类' : '归入分类'}：${tag}`} onClick={onToggle}>{content}</Button>
  }

  return <span className="inline-flex min-w-0 max-w-full flex-col gap-1">
    <Badge variant={selected ? 'default' : 'secondary'} className="h-auto min-h-[30px] max-w-full py-0.5 pr-1 pl-2.5 font-normal" data-tag-action={renaming || undefined}>
      {content}
      {menu ? <TagActionMenu label={`标签「${tag}」`} sort={sort} disabled={disabled}
        edit={renaming ? { onClick: finishRename, focus: input } : { onClick: startRename }}
        onDelete={() => onChange(tag, null)} /> : null}
    </Badge>
    {renaming && error ? <span className="admin-tag-rename-error" role="alert">{error}</span> : null}
  </span>
}
