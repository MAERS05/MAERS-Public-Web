/** 为标签归类操作提供选项，并按项目分类顺序排列表单标签。 */

import { sortResources } from '@/lib/resource-order'

export const tagOrganizationOptions = [
  { value: 'az', label: '按 A-Z' },
  { value: 'length', label: '按名称短-长' },
  { value: 'reverse', label: '反转' },
] as const

export type TagOrganization = typeof tagOrganizationOptions[number]['value']

export function orderTagNames(tags: string[], mode: TagOrganization) {
  if (mode === 'az') return sortResources(tags, 'name', (tag) => tag)
  if (mode === 'reverse') return [...tags].reverse()
  return tags.map((tag) => ({ tag, length: [...tag.normalize()].length }))
    .sort((a, b) => a.length - b.length).map(({ tag }) => tag)
}
