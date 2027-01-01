/** 从电台来源搜索频道，在分页目录中查找并连续收录单集。 */

import { useEffect, useRef, useState } from 'react'
import { PlusIcon, SearchIcon, XIcon } from 'lucide-react'
import { RadioIcon } from '@/components/radio-icon'
import { Button } from '@/components/ui/button'
import { InputGroup, InputGroupAddon, InputGroupButton, InputGroupInput } from '@/components/ui/input-group'
import { Select, SelectContent, SelectGroup, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { radioSourceId, radioSources, sameRadioEpisode, type RadioEpisode, type RadioEpisodeSelection, type RadioShow, type RadioSourceEpisodes, type RadioSourceShow } from '@/lib/radio'
import { audioTimeLabel } from '@/lib/audiovisual'
import { matchesSearch } from '@/lib/search'
import { AdminImage, AdminNotice, SourceLookupForm } from './admin-ui'
import { errorMessage } from './api'
import { useCollectionBackend } from './collection-backend'
import { useSourceLookup } from './source-lookup'

const sources = ['ximalaya', 'neodb', 'itunes'] as const
type CollectionSource = (typeof sources)[number]
const kinds = [{ value: 'podcast', label: '播客' }, { value: 'audiobook', label: '有声书' }]
type EpisodeChoice = { episode: RadioEpisode; selection: RadioEpisodeSelection }
type EpisodeResults = { choices: EpisodeChoice[]; hasMore: boolean; loading: boolean; error: string }
const episodeResultLimit = 20
const loadingEpisodes: EpisodeResults = { choices: [], hasMore: false, loading: true, error: '' }

function RadioEpisodePicker({ show, savedEpisodes, busy, error, message, onBack, onLookup, onCollect }: {
  show: RadioSourceShow; savedEpisodes: readonly RadioEpisode[]; busy: boolean; error?: string; message?: string
  onBack: () => void; onLookup?: () => void
  onCollect: (item: RadioSourceShow, selection: RadioEpisodeSelection) => Promise<void>
}) {
  const { request } = useCollectionBackend()
  const pages = useRef(new Map<number, RadioSourceEpisodes>())
  const [page, setPage] = useState(1)
  const [query, setQuery] = useState('')
  const [revision, setRevision] = useState(0)
  const [result, setResult] = useState(loadingEpisodes)
  const [limit, setLimit] = useState(episodeResultLimit)
  const searching = Boolean(query.trim())
  const startPage = searching ? 1 : page
  // 搜索文字变更时复用已读页面。搜索模式按页补齐目录，并逐步展示匹配结果。
  const matches = searching ? result.choices.filter(({ episode }) => matchesSearch(episode.title, query)) : result.choices

  useEffect(() => {
    const controller = new AbortController()
    const { signal } = controller

    async function read() {
      const choices = new Map<string, EpisodeChoice>()
      for (let current = startPage; ; current++) {
        const catalog = pages.current.get(1)?.catalog
        const params = new URLSearchParams({ kind: show.kind, source: show.source, url: show.url, page: String(current) })
        if (catalog) params.set('catalog', catalog)
        const data = pages.current.get(current) ?? await request<RadioSourceEpisodes>(`/catalog/radio/episodes?${params}`, undefined, signal)
        if (signal.aborted) return
        pages.current.set(current, data)
        // 保存目录类型和原页码，提交时用相同来源核对单集。
        for (const episode of data.episodes) if (!choices.has(episode.id)) {
          choices.set(episode.id, { episode, selection: { id: episode.id, page: current, catalog: data.catalog } })
        }
        const loading = searching && data.hasMore
        setResult({ choices: [...choices.values()], hasMore: data.hasMore, loading, error: '' })
        if (!loading) return
      }
    }

    void read().catch((reason) => {
      if (!signal.aborted) setResult((current) => ({ ...current, loading: false, error: errorMessage(reason) }))
    })
    return () => controller.abort()
  }, [request, revision, searching, show, startPage])

  function changeQuery(value: string) {
    if (Boolean(value.trim()) !== searching) setResult(loadingEpisodes)
    setQuery(value)
    setLimit(episodeResultLimit)
    onLookup?.()
  }

  function goToPage(next: number) {
    setResult(loadingEpisodes)
    setPage(next)
    onLookup?.()
  }

  return <>
    <div className="flex items-center justify-between gap-3">
      <div className="min-w-0"><div className="font-medium wrap-anywhere">{show.title}</div>
        <p className="text-sm text-muted-foreground">选择要收录的单集</p></div>
      <Button type="button" variant="outline" size="touch" disabled={busy} onClick={onBack}>返回</Button>
    </div>
    <InputGroup className="h-11">
      <InputGroupAddon><SearchIcon aria-hidden="true" /></InputGroupAddon>
      <InputGroupInput aria-label="搜索单集" placeholder="搜索单集" value={query} maxLength={500} disabled={busy}
        onChange={(event) => changeQuery(event.target.value)} />
      {query ? <InputGroupAddon align="inline-end"><InputGroupButton size="icon-xs" aria-label="清空搜索" disabled={busy}
        onClick={() => changeQuery('')}><XIcon aria-hidden="true" /></InputGroupButton></InputGroupAddon> : null}
    </InputGroup>
    {error ? <AdminNotice title="操作未完成" error>{error}</AdminNotice> : null}
    {message ? <AdminNotice title={message} /> : null}
    {result.loading ? <p className="text-sm text-muted-foreground" role="status">{searching ? '正在搜索单集…' : '正在读取节目单…'}</p> : null}
    {result.error ? <AdminNotice title={searching ? '搜索未完成' : '无法读取节目单'} error>{result.error}
      <Button type="button" variant="outline" size="sm" disabled={busy}
        onClick={() => { setResult(loadingEpisodes); setRevision((value) => value + 1); onLookup?.() }}>重试</Button>
    </AdminNotice> : null}
    {matches.length ? <ul className="flex flex-col gap-3">
      {matches.slice(0, limit).map(({ episode, selection }) => {
        const saved = savedEpisodes.some((row) => sameRadioEpisode(row, episode))
        return <li key={episode.id} className="flex items-center gap-3">
          <div className="min-w-0 flex-1"><div className="font-medium wrap-anywhere">{episode.title}</div>
            {episode.duration ? <div className="text-sm text-muted-foreground">{audioTimeLabel(episode.duration)}</div> : null}</div>
          <Button type="button" variant="outline" size="touch" disabled={busy || saved}
            onClick={() => void onCollect({ ...show, episodes: [episode] }, selection)}>{saved ? '已收录' : '收录'}</Button>
        </li>
      })}
    </ul> : !result.loading && !result.error ? <p className="text-sm text-muted-foreground">{searching ? '没有匹配的单集' : '没有找到单集'}</p> : null}
    {searching ? matches.length > limit && <Button type="button" variant="outline" size="sm" className="justify-self-center" disabled={busy}
      onClick={() => setLimit((value) => value + episodeResultLimit)}>显示更多</Button>
      : page > 1 || result.hasMore ? <div className="flex items-center justify-center gap-3">
        <Button type="button" variant="outline" size="sm" disabled={busy || page === 1} onClick={() => goToPage(page - 1)}>上一页</Button>
        <Button type="button" variant="outline" size="sm" disabled={busy || !result.hasMore} onClick={() => goToPage(page + 1)}>下一页</Button>
      </div> : null}
  </>
}

export function RadioSourceLookup({ savedShows, busy, collect, onSearch, error, message }: {
  savedShows: readonly RadioShow[]; busy: boolean
  collect: (item: RadioSourceShow, selection?: RadioEpisodeSelection) => Promise<boolean>; onSearch?: () => void; error?: string; message?: string
}) {
  const { request } = useCollectionBackend()
  const [query, setQuery] = useState('')
  const [kind, setKind] = useState('podcast')
  const lookup = useSourceLookup<CollectionSource, { results: RadioSourceShow[] }>()
  const [choosing, setChoosing] = useState<RadioSourceShow | null>(null)
  const responses = sources.flatMap((source) => {
    const response = lookup.responses[source]
    return response ? [{ source, response }] : []
  })
  const results = responses.flatMap(({ response }) => response.status === 'ready' ? response.value.results : [])
  const loading = responses.some(({ response }) => response.status === 'loading')

  function search() {
    const input = query.trim()
    if (!input || busy) return
    onSearch?.()
    const providers = kind === 'audiobook' ? ['ximalaya'] as const : sources
    lookup.search(providers.map((source) => ({
      source, load: (signal) => request(`/catalog/radio/search?${new URLSearchParams({ source, query: input, kind })}`, undefined, signal),
    })))
  }

  function choose(show: RadioSourceShow | null) {
    setChoosing(show)
    onSearch?.()
  }

  async function save(show: RadioSourceShow, selection?: RadioEpisodeSelection) {
    // 单集收录后留在选集窗口，频道和当前查询可以继续使用。
    if (await collect(show, selection) && !selection) { lookup.clear(); setQuery('') }
  }

  if (choosing) {
    const sourceId = radioSourceId(choosing.id)
    const savedEpisodes = savedShows.filter((show) => radioSourceId(show.id) === sourceId).flatMap((show) => show.episodes)
    return <RadioEpisodePicker show={choosing} savedEpisodes={savedEpisodes} busy={busy} error={error} message={message}
      onBack={() => choose(null)} onLookup={onSearch} onCollect={save} />
  }

  return <>
    <Select items={kinds} value={kind} disabled={busy} onValueChange={(value) => {
      if (value) { setKind(value); lookup.clear(); onSearch?.() }
    }}>
      <SelectTrigger aria-label="节目类型"><SelectValue /></SelectTrigger>
      <SelectContent><SelectGroup>{kinds.map(({ value, label }) => <SelectItem key={value} value={value}>{label}</SelectItem>)}</SelectGroup></SelectContent>
    </Select>
    <SourceLookupForm id="radio-source-query" label={kind === 'audiobook' ? '有声书名称或喜马拉雅链接' : '节目名称、NeoDB 或 Apple 播客链接'}
      query={query} onQuery={setQuery} onSearch={search} loading={loading} disabled={busy} />
    {error ? <AdminNotice title="操作未完成" error>{error}</AdminNotice> : null}
    {responses.map(({ source, response }) => response.status === 'error' ?
      <AdminNotice key={source} title={`${radioSources[source]} 查询未完成`} error>{response.message}</AdminNotice> : null)}
    {message ? <AdminNotice title={message} /> : null}
    {results.length ? <ul className="flex flex-col gap-3">
      {results.map((show) => {
        const saved = show.kind === 'audiobook' && savedShows.some((row) => radioSourceId(row.id) === radioSourceId(show.id))
        return <li key={show.id} className="flex items-center gap-3">
          <div className="size-14 shrink-0 overflow-hidden rounded-lg [&_img]:size-full [&_img]:object-cover"><AdminImage src={show.cover || null} alt="" fallback={<RadioIcon className="m-4 text-muted-foreground" />} /></div>
          <div className="min-w-0 flex-1"><div className="font-medium wrap-anywhere">{show.title}</div>
            <div className="text-sm text-muted-foreground">{[show.author, radioSources[show.source]].filter(Boolean).join(' · ')}</div></div>
          <Button type="button" variant="outline" size="touch" disabled={busy || saved} onClick={() => show.kind === 'podcast' ? choose(show) : void save(show)}>
            {saved ? '已收录' : <><PlusIcon data-icon="inline-start" aria-hidden="true" />{show.kind === 'podcast' ? '选集' : '收录'}</>}
          </Button>
        </li>
      })}
    </ul> : !loading && responses.some(({ response }) => response.status === 'ready') ?
      <p className="text-sm text-muted-foreground">没有找到节目</p> : null}
  </>
}
