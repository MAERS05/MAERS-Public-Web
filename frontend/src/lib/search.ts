/** 关键词匹配同时覆盖原文、全拼和拼音首字母。 */

import { pinyin } from 'pinyin-pro'

const CACHE_LIMIT = 12000
const cache = new Map<string, string>()

function searchIndex(value: string) {
  const text = value.trim().toLocaleLowerCase()
  if (!text) return ''
  const cached = cache.get(text)
  if (cached !== undefined) return cached

  let full = ''
  let initials = ''
  try {
    full = pinyin(text, { toneType: 'none', type: 'array', nonZh: 'consecutive' }).join('')
    initials = pinyin(text, { pattern: 'first', toneType: 'none', type: 'array', nonZh: 'consecutive' }).join('')
  } catch {
    // Keep the original text searchable if pinyin conversion fails.
  }

  const index = `${text}\n${full}\n${initials}`
  if (cache.size >= CACHE_LIMIT) cache.clear()
  cache.set(text, index)
  return index
}

/** Case-insensitive substring search with full-pinyin and pinyin-initials support. */
export function matchesSearch(value: string | null | undefined, query: string) {
  const needle = query.trim().toLocaleLowerCase()
  if (!needle) return true
  const index = searchIndex(value ?? '')
  if (!index) return false
  if (index.includes(needle)) return true
  const compact = needle.replace(/[\s'’·・._-]+/g, '')
  return Boolean(compact) && compact !== needle && index.includes(compact)
}

/** Search several fields without letting pinyin run across field boundaries. */
export function matchesAnySearch(values: readonly (string | null | undefined)[], query: string) {
  return values.some((value) => matchesSearch(value, query))
}
