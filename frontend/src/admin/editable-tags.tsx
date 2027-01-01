/** 按分类顺序显示编辑中的标签，并提供移除入口。 */

import { Badge } from '@/components/ui/badge'

export function EditableTags({ tags, label, onChange, disabled, emptyText = '还没有标签。' }: {
  tags: string[]; label: string; onChange: (tags: string[]) => void; disabled: boolean; emptyText?: string
}) {
  if (!tags.length) return <span className="admin-help">{emptyText}</span>
  return <div role="list" aria-label={label} className="sortable-tags admin-editable-tags">
    {tags.map((tag) => <div key={tag} role="listitem" data-sortable-tag={tag}>
      <Badge variant="secondary" className="max-w-full cursor-pointer transition-colors hover:bg-secondary/80 disabled:cursor-default disabled:opacity-50"
        render={<button type="button" disabled={disabled} title={`点击移除标签：${tag}`}
          aria-label={`移除标签：${tag}`} onClick={() => onChange(tags.filter((value) => value !== tag))} />}>
        <span className="truncate" title={tag}>{tag}</span>
      </Badge>
    </div>)}
  </div>
}
