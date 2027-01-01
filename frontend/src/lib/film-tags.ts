/** 把影视来源的地区、语言和类型整理成项目标签。 */

import { activeFilmProvider } from './catalog-source.ts'

const regions = new Intl.DisplayNames(['zh-CN'], { type: 'region', fallback: 'none' })
const languages = new Intl.DisplayNames(['zh-CN'], { type: 'language', fallback: 'none' })
const neoDBGenres = new Map(Object.entries({
  action: '动作', adventure: '冒险', animation: '动画', anime: '动画',
  biography: '传记', comedy: '喜剧', crime: '犯罪', documentary: '纪录片', drama: '剧情',
  family: '家庭', fantasy: '奇幻', history: '历史', horror: '恐怖', kids: '儿童',
  music: '音乐', musical: '歌舞', mystery: '悬疑', romance: '爱情',
  'science fiction': '科幻', 'sci fi': '科幻', short: '短片', sport: '运动', sports: '运动',
  thriller: '惊悚', war: '战争', western: '西部',
  'action & adventure': '动作冒险', 'film noir': '黑色电影', 'game show': '游戏节目',
  'news': '新闻', 'reality': '真人秀', 'reality tv': '真人秀', 'sci fi & fantasy': '科幻奇幻',
  'soap': '肥皂剧', 'talk': '脱口秀', 'talk show': '脱口秀', 'tv movie': '电视电影', 'war & politics': '战争与政治',
}))
const genreSplits = new Map<string, string[]>([
  ['action & adventure', ['动作', '冒险']],
  ['动作冒险', ['动作', '冒险']],
  ['动作 & 冒险', ['动作', '冒险']],
  ['sci fi & fantasy', ['科幻', '奇幻']],
  ['科幻奇幻', ['科幻', '奇幻']],
  ['war & politics', ['战争']],
  ['战争与政治', ['战争']],
])
const languageAliases = new Map<string, string>([
  ['zh', '汉语'],
  ['cn', '粤语'],
  ['yue', '粤语'],
])
const regionAliases = new Map<string, string>([
  ['CN', '中国'],
  ['HK', '中国'],
  ['MO', '中国'],
  ['TW', '中国'],
])

type FilmTagFields = { countries: string[]; languages: string[]; genres: string[] }

function languageName(code: string) {
  // TMDB uses cn for Cantonese; its language tag is yue.
  const normalized = code === 'cn' ? 'yue' : code
  return languageAliases.get(normalized) ?? languages.of(normalized)
}

function filmGenreTags(names: string[]) {
  const result: string[] = []
  for (const raw of names) {
    const name = raw.trim()
    if (!name) continue
    const key = name.toLowerCase().replace(/[-_\s]+/g, ' ')
    const split = genreSplits.get(key) ?? genreSplits.get(name)
    if (split) result.push(...split)
    else if (key === 'kids' || name === '儿童') result.push('少儿')
    else if (key === 'documentary' || name === '纪录片') result.push('纪录')
    else result.push(neoDBGenres.get(key) ?? name)
  }
  return [...new Set(result)]
}

export function filmRegions(names: string[], codes: string[] = []) {
  const translated = codes.filter((code) => /^[A-Z]{2}$/.test(code)).map((code) => regionAliases.get(code) || regions.of(code) || code);
  return [...new Set(translated.length ? translated : names)]
}

export function filmLanguages(codes: string[] = []) {
  return [...new Set(codes.filter((code) => /^[a-z]{2,3}$/.test(code)).map((code) => languageName(code) || code))]
}

export function filmCatalogTagNames(source: FilmTagFields & { provider: string }): FilmTagFields {
  if (source.provider !== 'neodb') return source
  const genres = filmGenreTags(source.genres)
  const countries = source.countries.map((name) => /^(?:[a-z]{2}|[0-9]{3})$/i.test(name) ? regions.of(name.toUpperCase()) ?? name : name)
  const languageLabels = source.languages.map((name) => {
    const code = name.toLowerCase().replaceAll('_', '-')
    return /^[a-z]{2,3}(?:-[a-z]{4})?(?:-[a-z]{2}|-[0-9]{3})?$/.test(code) ? languageName(code) ?? name : name
  })
  return { genres: [...new Set(genres)], countries: [...new Set(countries)], languages: [...new Set(languageLabels)] }
}

const strings = (value: unknown): string[] => Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === 'string') : []
const record = (value: unknown): Record<string, unknown> => value && typeof value === 'object' ? value as Record<string, unknown> : {}

export function filmSourceTagNames(node: Record<string, unknown>) {
  const catalog = record(node.catalogSource)
  const tmdb = record(node.tmdb)
  const provider = activeFilmProvider({ ...node, catalogSource: catalog })
  const fields = provider === 'tmdb' ? {
    genres: filmGenreTags(strings(tmdb.genres)), countries: filmRegions(strings(tmdb.countries), strings(tmdb.countryCodes)), languages: filmLanguages(strings(tmdb.languages)),
  } : provider ? filmCatalogTagNames({ provider, genres: strings(catalog.genres), countries: strings(catalog.countries), languages: strings(catalog.languages) }) : null
  return fields ? [...new Set([...fields.countries, ...fields.languages, ...fields.genres].map((tag) => tag.trim()).filter(Boolean))] : []
}
