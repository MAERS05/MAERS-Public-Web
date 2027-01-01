/** 搜索影视、游戏和书单资料，预览来源条目后收录。 */

import { useEffect, useRef, useState } from 'react'
import { ArrowLeftIcon, ArrowRightIcon, Settings2Icon } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { filmCatalogKinds, isFilmCatalogSource, sourceEndpoint, sourceNames, sourceProviders, type CatalogProvider, type CatalogSource, type SourceProvider, type TokenProvider } from '@/lib/catalog-source'
import { libraryAsset } from '@/lib/use-library'
import { workIcons } from '@/lib/viewer-pages'
import type { WorkCollection } from '@/lib/work-collections'
import { AdminImage, AdminNotice, SourceLookupForm } from './admin-ui'
import { adminRequest, errorMessage } from './api'
import { CatalogEditor } from './catalog-editor'
import { lookupLink, sourceLookupRequest, sourceSwitchingMessage, useSourceLookup, type SourceRequest, type SourceSwitchingHandler } from './source-lookup'
import { TmdbEditor } from './tmdb-editor'
import type { CatalogDetailResponse, DetailResponse, SearchResponse } from './types'

const labels = {
  videos: '片名、豆瓣影视编号或支持的来源官方详情页链接',
  literature: '书名、ISBN 或支持的来源官方详情页链接',
  games: '游戏名或支持的来源官方详情页链接',
}
const languageFor = (title: string) => /\p{Script=Han}/u.test(title) ? 'zh-CN' : 'en-US'

type Selection =
  | { provider: 'tmdb'; detail: DetailResponse }
  | { provider: CatalogProvider; detail: CatalogDetailResponse }

type Candidate = {
  id: string; title: string; meta: string; cover: string | null
  reference: { params: Record<string, string> } | { provider: 'wmdb' | 'douban'; detail: CatalogDetailResponse }
}
type ResultPage = { candidates: Candidate[]; page?: number; totalPages?: number }

function endpointPath(provider: SourceProvider, action: 'search' | 'details', collection: WorkCollection, params: Record<string, string>) {
  return `${sourceEndpoint(provider)}/${action}?${new URLSearchParams(provider === 'neodb' ? { ...params, module: collection } : params)}`
}

async function findCandidates(provider: SourceProvider, collection: WorkCollection, query: string, signal: AbortSignal,
  onSwitching: SourceSwitchingHandler, page = 1, request?: SourceRequest): Promise<ResultPage> {
  if (provider === 'tmdb') {
    const language = languageFor(query)
    const params = { query, language, type: 'multi', page: String(page) }
    const path = endpointPath(provider, 'search', collection, params)
    const value = request ? await request<SearchResponse>(path, undefined, signal)
      : await sourceLookupRequest<SearchResponse>(path, signal, onSwitching)
    return { page: value.page, totalPages: Math.min(500, value.totalPages), candidates: value.results.map((item) => ({
      id: `${item.mediaType}:${item.id}`, title: item.title || item.originalTitle, cover: item.coverUrl,
      meta: [filmCatalogKinds[item.mediaType], item.releaseDate].filter(Boolean).join(' · '),
      reference: { params: { id: String(item.id), type: item.mediaType, language } },
    })) }
  }
  const path = endpointPath(provider, 'search', collection, { query })
  const value = !request && provider === 'neodb'
    ? await sourceLookupRequest<{ results: CatalogSource[] }>(path, signal, onSwitching)
    : await (request ?? adminRequest)<{ results: CatalogSource[] }>(path, undefined, signal)
  return { candidates: value.results.map((item): Candidate => {
    const params: Record<string, string> = item.provider === 'neodb' ? { url: item.url } : { id: item.id }
    return {
      id: item.id, title: item.title, cover: item.cover?.thumb ?? null,
      meta: [isFilmCatalogSource(item) && filmCatalogKinds[item.mediaType], ...item.authors, item.date,
        ...('publisher' in item ? [item.publisher, item.isbn && `ISBN ${item.isbn}`] : []),
        ...('platforms' in item ? item.platforms : [])].filter(Boolean).join(' · '),
      reference: item.provider === 'wmdb' || (item.provider === 'douban' && item.isbn)
        ? { provider: item.provider, detail: { item, covers: item.cover ? [item.cover] : [] } } : { params },
    }
  }) }
}

export function WorkSourceLookup({ collection, configured, saving, autoTags, onSaved, onSaving, onSettings, request }: {
  collection: WorkCollection
  autoTags: boolean
  configured: Record<SourceProvider, boolean>; saving: boolean
  onSaved: (id: string, title: string) => Promise<void>; onSaving: (value: boolean) => void
  onSettings?: (provider: TokenProvider) => void
  request?: SourceRequest
}) {
  const providers: readonly SourceProvider[] = sourceProviders[collection]
  const Icon = workIcons[collection]
  const [query, setQuery] = useState('')
  const [submitted, setSubmitted] = useState('')
  const [selected, setSelected] = useState<(Selection & { revision: number }) | null>(null)
  const [readingDetail, setReadingDetail] = useState(false)
  const [switchingDetail, setSwitchingDetail] = useState(false)
  const [missing, setMissing] = useState<TokenProvider | null>(null)
  const [error, setError] = useState('')
  const revision = useRef(0)
  const reader = useRef<AbortController | null>(null)
  const lookup = useSourceLookup<SourceProvider, ResultPage>()
  useEffect(() => () => reader.current?.abort(), [])

  const groups = providers.flatMap((provider) => {
    const response = lookup.responses[provider]
    return response ? [{ provider, response }] : []
  })
  const loading = readingDetail || groups.some(({ response }) => response.status === 'loading')
  const switching = readingDetail ? switchingDetail : groups.some(({ response }) => response.status === 'loading' && response.switching)
  const showResults = groups.length > 0 && !selected && !readingDetail

  function select(selection: Selection) {
    setSelected({ ...selection, revision: ++revision.current })
  }

  async function loadDetail(provider: SourceProvider, params: Record<string, string>) {
    if (!configured[provider]) {
      if (provider === 'tmdb' || provider === 'weread') setMissing(provider)
      return
    }
    reader.current?.abort()
    const controller = new AbortController()
    reader.current = controller
    setError(''); setMissing(null); setSelected(null); setReadingDetail(true); setSwitchingDetail(false)
    const { signal } = controller
    try {
      if (provider === 'tmdb') {
        const path = endpointPath(provider, 'details', collection, { language: 'zh-CN', ...params })
        const detail = request ? await request<DetailResponse>(path, undefined, signal)
          : await sourceLookupRequest<DetailResponse>(path, signal, setSwitchingDetail)
        if (!signal.aborted) select({ provider, detail })
      } else {
        const detail = await (request ?? adminRequest)<CatalogDetailResponse>(endpointPath(provider, 'details', collection, params), undefined, signal)
        if (!signal.aborted) select({ provider, detail })
      }
    } catch (reason) {
      if (!signal.aborted) setError(errorMessage(reason))
    } finally {
      if (!signal.aborted) setReadingDetail(false)
    }
  }

  function search() {
    const input = query.trim()
    if (!input || saving || (loading && input === submitted)) return
    reader.current?.abort()
    setReadingDetail(false); setSelected(null); setMissing(null); setError(''); setSubmitted(input)
    const source = lookupLink(input)
    if (source !== undefined) {
      lookup.clear()
      if (source && providers.includes(source)) void loadDetail(source, { url: input })
      else setError('请粘贴当前分类支持的资料链接，或按名称查询。')
      return
    }
    lookup.search(providers.filter((provider) => configured[provider]).map((source) => ({
      source, load: (signal, onSwitching) => findCandidates(source, collection, input, signal, onSwitching, 1, request),
    })))
  }

  function selectCandidate(provider: SourceProvider, candidate: Candidate) {
    const { reference } = candidate
    if ('detail' in reference) {
      setError('')
      select({ provider: reference.provider, detail: reference.detail })
    } else void loadDetail(provider, reference.params)
  }

  return <>
    <SourceLookupForm id="work-source-query" label={labels[collection]} query={query} onQuery={setQuery}
      onSearch={search} loading={loading} disabled={saving} className="admin-source-search" />

    {missing ? <div className="admin-setup-callout">
      <AdminNotice title={`配置 ${sourceNames[missing]} 后可查阅该来源`} />
      {onSettings ? <Button size="touch" onClick={() => onSettings(missing)}><Settings2Icon data-icon="inline-start" />连接配置</Button> : null}
    </div> : null}
    {error ? <AdminNotice title="查询未完成" error>{error}</AdminNotice> : null}
    {loading ? <p className="admin-help" role="status">
      {readingDetail ? '正在读取资料与封面…' : '正在查询来源…'}{switching ? ` ${sourceSwitchingMessage}…` : null}
    </p> : null}

    {showResults ? <div className="flex flex-col gap-4" aria-label="查询结果">
      {groups.map(({ provider, response }) => {
        if (response.status === 'loading') return null
        const results = response.status === 'ready' ? response.value : null
        const candidates = results?.candidates ?? []
        const { page, totalPages } = results ?? {}
        return <section key={provider} aria-label={`${sourceNames[provider]} 查询结果`} className="flex flex-col gap-2">
          <h3>{sourceNames[provider]}</h3>
          {candidates.length ? <div className="grid gap-2 md:grid-cols-2">
            {candidates.map((candidate) => <Button key={candidate.id} variant="ghost" size="touch" disabled={saving}
              className="h-auto min-h-12 min-w-0 max-w-full justify-start rounded-xl px-3 py-2 text-left whitespace-normal"
              onClick={() => selectCandidate(provider, candidate)}>
              <span
                className={`h-14 ${collection === 'games' ? 'w-16' : 'w-10'} shrink-0 overflow-hidden rounded-md [&>img]:size-full [&>img]:object-contain`}>
                <AdminImage key={candidate.cover} src={candidate.cover} alt="" asset={request ? libraryAsset : undefined} fallback={
                  <span className="grid size-full place-items-center bg-muted text-muted-foreground" aria-hidden="true"><Icon /></span>
                } />
              </span>
              <span className="min-w-0 break-words">{candidate.title}{candidate.meta ? <small className="block text-muted-foreground">{candidate.meta}</small> : null}</span>
            </Button>)}
          </div> : <p className="admin-help">{response.status === 'error' ? response.message : '没有查到匹配资料。'}</p>}
          {page && totalPages && totalPages > 1 ? <div className="admin-results-pagination">
            <Button variant="outline" size="icon-touch" aria-label="上一页查询结果" disabled={page <= 1 || saving} onClick={() =>
              lookup.search([{ source: provider, load: (signal, onSwitching) => findCandidates(provider, collection, submitted, signal, onSwitching, page - 1, request) }], false)}><ArrowLeftIcon /></Button>
            <span>第 {page} / {totalPages} 页</span>
            <Button variant="outline" size="icon-touch" aria-label="下一页查询结果" disabled={page >= totalPages || saving} onClick={() =>
              lookup.search([{ source: provider, load: (signal, onSwitching) => findCandidates(provider, collection, submitted, signal, onSwitching, page + 1, request) }], false)}><ArrowRightIcon /></Button>
          </div> : null}
        </section>
      })}
    </div> : null}

    {selected ? <>
      {groups.length ? <Button variant="ghost" size="touch" className="justify-self-start" disabled={saving} onClick={() => setSelected(null)}><ArrowLeftIcon data-icon="inline-start" />返回查询结果</Button> : null}
      {selected.provider === 'tmdb'
        ? <TmdbEditor key={selected.revision} detail={selected.detail} autoTags={autoTags} onSaved={onSaved} onSaving={onSaving} />
        : <CatalogEditor key={selected.revision} provider={selected.provider} details={selected.detail}
            collection={collection} autoTags={autoTags} onSaved={onSaved} onSaving={onSaving} />}
    </> : null}
  </>
}
