/** 把来源的播客和听书分类转换成收录时可添加的标签。 */

import rules from './radio-tag-types.json' with { type: 'json' }
import type { RadioSourceShow } from './radio'

const keyOf = (value: string) => value.normalize('NFKC').trim().toLowerCase().replace(/\s+/g, ' ')
const ignored = new Set(rules.ignored.map(keyOf))
const types = new Map(Object.entries(rules.types).flatMap(([name, aliases]) =>
  [name, ...aliases].map((value) => [keyOf(value), name] as const)))
const audiobookTypes = new Set(rules.audiobookTypes)

export function radioTagSuggestions(show: Pick<RadioSourceShow, 'kind' | 'sourceGenres' | 'sourceTags'>) {
  const tags = new Set<string>()
  for (const [values, official] of [[show.sourceGenres, true], [show.sourceTags, false]] as const) {
    if (!Array.isArray(values)) continue
    for (const value of values) {
      if (typeof value !== 'string') continue
      const name = value.trim()
      const key = keyOf(name)
      if (!name || name.length > 64 || /[\p{C}]/u.test(name) || ignored.has(key) || /^\d+(?:s|年|年代)?$/.test(key)) continue
      const label = types.get(key) ?? (official ? name : '')
      if (label && (official || show.kind !== 'audiobook' || audiobookTypes.has(label))) tags.add(label)
    }
  }
  return [...tags].slice(0, 100)
}
