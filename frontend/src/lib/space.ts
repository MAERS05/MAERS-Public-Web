/** 网站条目及发布数据的结构与链接校验。 */

import { isTagCategories, type TagCategory } from './tag-categories.ts'

export type WebsiteDraft = {
  name: string
  url: string
  content: string
  icon: string
  tags: string[]
}
export type Website = WebsiteDraft & { id: string }
export type SpaceIndex = { websites: Website[] }
export type SpaceLibraryData = SpaceIndex & { tagCategories: TagCategory[] }
export type SpaceSnapshot = { root: unknown[]; revision: string }

const record = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value)

export function websiteUrl(value: unknown): URL | null {
  if (typeof value !== 'string' || value.length > 2048) return null
  try {
    const url = new URL(value.trim())
    return (url.protocol === 'http:' || url.protocol === 'https:') && !url.username && !url.password ? url : null
  } catch { return null }
}

export function spaceIndex(tree: unknown): SpaceIndex {
  if (!record(tree) || !Array.isArray(tree.root)) throw new Error('网站收藏索引格式不正确')
  const websites = tree.root.map((node: unknown): Website => {
    if (!record(node) || node.type !== 'link' || typeof node.id !== 'string'
      || typeof node.name !== 'string' || typeof node.url !== 'string' || typeof node.icon !== 'string'
      || typeof node.content !== 'string' || !Array.isArray(node.tags) || node.tags.some((tag) => typeof tag !== 'string')) {
      throw new Error('网站资料格式不正确')
    }
    return { id: node.id, name: node.name.trim() || websiteUrl(node.url)?.hostname || '未命名',
      url: node.url, tags: [...new Set(node.tags as string[])], icon: node.icon, content: node.content }
  })
  return { websites }
}

export function isSpaceLibraryData(value: unknown): value is SpaceLibraryData {
  return record(value) && Array.isArray(value.websites) && isTagCategories(value.tagCategories)
}
