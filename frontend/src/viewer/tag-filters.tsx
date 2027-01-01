/** 共用标签筛选器，按标签分类提供多个匹配条件。 */

import type { Dispatch, SetStateAction } from 'react'
import { Toggle } from '@base-ui/react/toggle'
import { ToggleGroup } from '@base-ui/react/toggle-group'
import { ChevronDownIcon, XIcon } from 'lucide-react'
import { TagCategoryOptions } from '@/components/tag-category-options'
import { Button } from '@/components/ui/button'
import { Popover, PopoverClose, PopoverContent, PopoverDescription, PopoverTitle, PopoverTrigger } from '@/components/ui/popover'
import { setTagRule, tagExpression, tagRuleLabels, tagRuleModes, toggleTagRule, type TagCategory, type TagRuleMode, type TagRules } from '@/lib/tag-categories'

const descriptions: Record<TagRuleMode, string> = {
  all: '作品必须包含每一个选中的标签',
  any: '作品包含任意一个选中的标签即可',
  exclude: '隐藏包含任意一个选中标签的作品',
}

export function TagFilters({ groups, rules, mode, onModeChange, onChange, disabled, subject = '作品' }: {
  groups: TagCategory[]
  rules: TagRules
  mode: TagRuleMode
  onModeChange: (mode: TagRuleMode) => void
  onChange: Dispatch<SetStateAction<TagRules>>
  disabled: boolean
  subject?: string
}) {
  const selected = rules[mode]
  const description = descriptions[mode].replaceAll('作品', subject)
  const summaries = tagRuleModes
    .filter((option) => option === mode || rules[option].length > 0)
    .map((option) => ({ mode: option, label: tagRuleLabels[option], expression: tagExpression(option, rules[option]) }))
  const conditions = summaries.filter(({ expression }) => expression).map(({ label, expression }) => `${label} ${expression}`)
  const hasRules = conditions.length > 0
  if (!groups.length && !hasRules) return null

  return <Popover>
    <PopoverTrigger disabled={disabled || (!groups.length && !hasRules)} render={<Button type="button" variant="outline" size="touch" className="film-tag-rule-trigger" />}
      aria-label={`标签筛选，当前模式 ${tagRuleLabels[mode]}${hasRules ? `，${conditions.join('，')}` : ''}`} title={description} data-filter-active={hasRules}>
      <span className="film-tag-rule-value">
        {summaries.map(({ mode: option, label, expression }) => (
          <span key={option} className="film-tag-rule-summary">
            <span className={option === mode && summaries.length > 1 ? 'font-semibold' : undefined}>{label}</span>
            {expression ? <span className="film-tag-expression" data-excluded={option === 'exclude'}>{expression}</span> : null}
          </span>
        ))}
      </span>
      <ChevronDownIcon data-icon="inline-end" />
    </PopoverTrigger>
    <PopoverContent className="film-tag-filter-popup">
      <div className="film-tag-filter-heading"><PopoverTitle>标签筛选</PopoverTitle><PopoverClose render={<Button variant="ghost" size="icon-sm" aria-label="关闭标签筛选" />}><XIcon /></PopoverClose></div>
      <ToggleGroup value={[mode]} onValueChange={([next]) => { if (next) onModeChange(next) }} aria-label="筛选模式" className="my-1 grid shrink-0 grid-cols-3 gap-1">
        {tagRuleModes.map((option) => <Toggle key={option} value={option}
          render={<Button type="button" variant="ghost" size="touch" className="gap-1 px-1.5 text-xs aria-pressed:bg-secondary" />}>
          {tagRuleLabels[option]}
          {rules[option].length > 0 ? <small className="text-[11px] text-muted-foreground tabular-nums">{rules[option].length}</small> : null}
        </Toggle>)}
      </ToggleGroup>
      <PopoverDescription className="film-tag-filter-description">{description}</PopoverDescription>
      <TagCategoryOptions groups={groups} selected={selected} excluded={mode === 'exclude'} selectionLabel={`${tagRuleLabels[mode]}标签`}
        onToggle={(tag) => onChange((current) => toggleTagRule(current, mode, tag))} />
      <div className="film-tag-filter-footer"><Button type="button" variant="ghost" size="sm" disabled={!selected.length}
        onClick={() => onChange((current) => setTagRule(current, mode, []))}>清除此条件</Button><PopoverClose render={<Button variant="outline" size="sm" />}>完成</PopoverClose></div>
    </PopoverContent>
  </Popover>
}
