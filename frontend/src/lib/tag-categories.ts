/** 标签分类、规则和顺序的数据格式，供后台写入及观看端校验。 */

export type TagCategory = { name: string; tags: string[] }
export type TagCatalog = { categories: TagCategory[] }
export type TagChange = { oldName: string; newName: string | null }
export type TagRuleMode = 'all' | 'any' | 'exclude'
export type TagRules = Record<TagRuleMode, string[]>

export const otherTagCategory = '其它'
export function transformCustomTags(tags: string[], changes: TagChange[]) {
  return changes.reduce((values, change) => [...new Set(values.flatMap((tag) => tag !== change.oldName ? [tag] : change.newName ? [change.newName] : []))], tags)
}
export const tagRuleModes: TagRuleMode[] = ['all', 'any', 'exclude']
export const tagRuleLabels: Record<TagRuleMode, string> = { all: '全部匹配', any: '任一匹配', exclude: '排除' }

export function isTagCategories(value: unknown): value is TagCategory[] {
  return Array.isArray(value) && value.every((group: unknown) => group !== null && typeof group === 'object'
    && 'name' in group && typeof group.name === 'string'
    && 'tags' in group && Array.isArray(group.tags) && group.tags.every((tag: unknown) => typeof tag === 'string'))
}

export function isTagCatalog(value: unknown): value is TagCatalog {
  return value !== null && typeof value === 'object' && 'categories' in value && isTagCategories(value.categories)
}

/** Both screens use the saved category/tag order; new tags always fall into Other. */
export function groupTags(categories: TagCategory[], availableTags: string[], keepEmpty = false): TagCategory[] {
  const available = new Set(availableTags.filter(Boolean))
  const assigned = new Set<string>()
  const groups: TagCategory[] = []
  for (const category of categories) {
    const name = category.name.trim()
    if (!name || name === otherTagCategory) continue
    const tags = category.tags.filter((tag) => {
      if (!available.has(tag) || assigned.has(tag)) return false
      assigned.add(tag)
      return true
    })
    if (tags.length || keepEmpty) {
      const existing = groups.find((group) => group.name === name)
      if (existing) existing.tags.push(...tags)
      else groups.push({ name, tags })
    }
  }
  const others = [...new Set([...categories.filter((group) => group.name === otherTagCategory).flatMap((group) => group.tags), ...available])]
    .filter((tag) => available.has(tag) && !assigned.has(tag))
  if (others.length) groups.push({ name: otherTagCategory, tags: others })
  return groups
}

/** Resource tags follow the saved category order and tag order inside each category. */
export function orderResourceTags(tags: readonly string[], categories: readonly TagCategory[]) {
  const remaining = new Set(tags)
  const ordered: string[] = []
  for (const category of categories) {
    for (const tag of category.tags) {
      if (remaining.delete(tag)) ordered.push(tag)
    }
  }
  for (const tag of tags) {
    if (remaining.delete(tag)) ordered.push(tag)
  }
  return ordered
}

export function matchesTagRules(tags: string[], rules: TagRules) {
  const values = new Set(tags)
  return rules.all.every((tag) => values.has(tag))
    && (!rules.any.length || rules.any.some((tag) => values.has(tag)))
    && !rules.exclude.some((tag) => values.has(tag))
}

export function setTagRule(rules: TagRules, mode: TagRuleMode, tags: string[]): TagRules {
  const selected = new Set(tags)
  return {
    all: mode === 'all' ? tags : rules.all.filter((tag) => !selected.has(tag)),
    any: mode === 'any' ? tags : rules.any.filter((tag) => !selected.has(tag)),
    exclude: mode === 'exclude' ? tags : rules.exclude.filter((tag) => !selected.has(tag)),
  }
}

export function toggleTagRule(rules: TagRules, mode: TagRuleMode, tag: string): TagRules {
  const tags = rules[mode]
  return setTagRule(rules, mode, tags.includes(tag) ? tags.filter((value) => value !== tag) : [...tags, tag])
}

export function ruleForTag(rules: TagRules, tag: string) {
  return tagRuleModes.find((mode) => rules[mode].includes(tag))
}

export const tagExpression = (mode: TagRuleMode, tags: string[]) => tags.join(mode === 'any' ? '/' : '·')
