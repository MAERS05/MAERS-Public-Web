/** 管理页共用的标签查找、选择和列表展示。 */

import { useId, useState } from 'react'
import { Collapsible } from '@base-ui/react/collapsible'
import { ChevronRightIcon, PlusIcon, TagsIcon } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Field, FieldDescription, FieldLabel, FieldLegend, FieldSet } from '@/components/ui/field'
import { InputGroup, InputGroupAddon, InputGroupButton, InputGroupInput } from '@/components/ui/input-group'
import { matchesSearch } from '@/lib/search'
import { orderResourceTags, type TagCategory } from '@/lib/tag-categories'
import { EditableTags } from './editable-tags'

export function ResourceTagEditor({ title, orderLabel, tags, input, groups, disabled, emptyText, onChange, onInputChange, onAddInput, onAddTag }: {
  title: string; orderLabel: string; tags: string[]; input: string; groups: TagCategory[]; disabled: boolean; emptyText?: string
  onChange: (tags: string[]) => void; onInputChange: (value: string) => void; onAddInput: () => void; onAddTag: (tag: string) => void
}) {
  const inputId = useId()
  const [collapsed, setCollapsed] = useState(() => new Set<string>())
  const query = input.trim().toLocaleLowerCase()
  const selected = new Set(tags)
  const orderedTags = orderResourceTags(tags, groups)
  const suggestions = groups.map((group) => ({
    ...group, tags: group.tags.filter((tag) => !selected.has(tag) && (!query || matchesSearch(tag, query))),
  })).filter((group) => group.tags.length)

  return <Field data-resource-tags>
    <FieldLabel htmlFor={inputId}>{title}</FieldLabel>
    <div className="admin-tag-editor">
      <EditableTags tags={orderedTags} label={orderLabel} disabled={disabled} onChange={onChange} emptyText={emptyText} />
      <InputGroup className="h-11">
        <InputGroupInput id={inputId} value={input} disabled={disabled} placeholder="输入新标签，或搜索已有标签"
          onChange={(event) => onInputChange(event.target.value)} onKeyDown={(event) => {
            if (!event.nativeEvent.isComposing && ['Enter', ',', '，', ';', '；'].includes(event.key)) {
              event.preventDefault()
              onAddInput()
            }
          }} />
        <InputGroupAddon><TagsIcon aria-hidden="true" /></InputGroupAddon>
        <InputGroupAddon align="inline-end">
          <InputGroupButton type="button" size="sm" disabled={disabled || !query} onClick={() => onAddInput()}>
            <PlusIcon data-icon="inline-start" />添加
          </InputGroupButton>
        </InputGroupAddon>
      </InputGroup>
    </div>
    <FieldDescription className="admin-desktop-detail">标签顺序由「标签管理」中的「所有」统一决定。多个标签可用逗号分隔。</FieldDescription>
    {suggestions.length ? <div className="admin-tag-catalog" aria-label="按分类添加已有标签">
      {suggestions.map((group) => <Collapsible.Root key={group.name} open={Boolean(query) || !collapsed.has(group.name)} onOpenChange={(open) => {
        setCollapsed((current) => {
          const next = new Set(current)
          if (open) next.delete(group.name)
          else next.add(group.name)
          return next
        })
      }}>
        <Collapsible.Trigger disabled={disabled} render={<Button type="button" variant="ghost" size="sm" className="admin-tag-catalog-trigger" />}>
          <ChevronRightIcon className="admin-tag-chevron" /><span>{group.name}</span><small>{group.tags.length}</small>
        </Collapsible.Trigger>
        <Collapsible.Panel>
          <FieldSet><FieldLegend className="sr-only">{group.name}</FieldLegend>
            <div className="admin-tag-suggestions">
              {group.tags.map((tag) => <Button key={tag} type="button" variant="outline" size="sm" disabled={disabled} onClick={() => onAddTag(tag)}>
                {tag}<PlusIcon data-icon="inline-end" />
              </Button>)}
            </div>
          </FieldSet>
        </Collapsible.Panel>
      </Collapsible.Root>)}
    </div> : query ? <FieldDescription>没有匹配的已有标签。点击「添加」可新建标签。</FieldDescription> : null}
  </Field>
}
