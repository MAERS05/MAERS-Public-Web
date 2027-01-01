/** 选择音乐来源、搜索并收录结果，显示自动标签建议。 */

import { useState, type ReactNode } from 'react'
import { ArrowUpRightIcon, Music2Icon, PlusIcon } from 'lucide-react'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { audioTimeLabel, musicDLEndpoint, musicDLPlaybackUrl, musicDLSources, musicDLSourceName, musicDLTrackUrl, type MusicDLSearchResult, type MusicDLSource, type MusicDLTrack } from '@/lib/audiovisual'
import { sourceEndpoint } from '@/lib/catalog-source'
import { AdminImage, AdminNotice, SourceLookupForm } from './admin-ui'
import { useCollectionBackend } from './collection-backend'
import { lookupLink, useSourceLookup, type SourceRequest } from './source-lookup'

const lookupSections: { label: string; providers: readonly MusicDLSource[] }[] = [
  { label: 'MusicDL(C)', providers: ['netease', 'qq'] },
  { label: 'MusicDL(G)', providers: ['apple', 'spotify'] },
]
const spotifyEndpoint = sourceEndpoint('spotify')
type MusicSearchSource = MusicDLSource | 'spotify-api'
type MusicSearchKey = 'musicdl' | 'spotify-api' | `${MusicSearchSource}:${number}`
type MusicSearchPage = { source: MusicSearchSource; page: number }

function requestMusicSearch(request: SourceRequest, endpoint: string, params: Record<string, string>, signal: AbortSignal) {
  return request<MusicDLSearchResult>(`${endpoint}/search?${new URLSearchParams(params)}`, undefined, signal)
}

export function MusicSourceLookup({ savedIds, pending, onCollect, onSearch, error, message }: {
  savedIds: ReadonlySet<string> | null; pending: boolean
  onCollect: (item: MusicDLTrack) => void; onSearch?: () => void; error?: string; message?: string
}) {
  const { request } = useCollectionBackend()
  const [query, setQuery] = useState('')
  const [submitted, setSubmitted] = useState('')
  const [lookupError, setLookupError] = useState('')
  const lookup = useSourceLookup<MusicSearchKey, MusicDLSearchResult>()
  const response = lookup.responses.musicdl
  const spotifyResponse = lookup.responses['spotify-api']
  const loading = response?.status === 'loading' || spotifyResponse?.status === 'loading'

  function search() {
    const input = query.trim()
    if (!input || pending || (loading && input === submitted)) return
    setLookupError(''); onSearch?.(); setSubmitted(input)
    if (lookupLink(input) !== undefined) {
      lookup.clear()
      setLookupError('请填写歌曲名、专辑名或艺人名。')
      return
    }
    lookup.search([
      { source: 'musicdl', load: (signal) => requestMusicSearch(request, musicDLEndpoint, { query: input }, signal) },
      { source: 'spotify-api', load: (signal) => requestMusicSearch(request, spotifyEndpoint, { query: input }, signal) },
    ])
  }

  function loadMore(pages: MusicSearchPage[]) {
    lookup.search(pages.map(({ source, page }) => {
      const endpoint = source === 'spotify-api' ? spotifyEndpoint : musicDLEndpoint
      const params: Record<string, string> = { query: submitted, page: String(page) }
      if (source !== 'spotify-api') params.source = source
      return { source: `${source}:${page}` as const, load: (signal: AbortSignal) => requestMusicSearch(request, endpoint, params, signal) }
    }), false)
  }

  function sourceResults(source: MusicDLSource) {
    const providers: MusicSearchSource[] = source === 'spotify' ? [source, 'spotify-api'] : [source]
    const lastPages = new Map<MusicSearchSource, MusicDLSearchResult>()
    const items = new Map<string, MusicDLTrack>()
    const fullAudioUrls: Record<string, string> = {}
    let available = false
    for (const [key, entry] of Object.entries(lookup.responses)) {
      if (entry?.status !== 'ready') continue
      const provider = providers.find((candidate) => key.startsWith(`${candidate}:`)
        || key === (candidate === 'spotify-api' ? candidate : 'musicdl'))
      if (!provider) continue
      lastPages.set(provider, entry.value)
      available ||= !entry.value.unavailable.includes(source)
      for (const item of entry.value.results) {
        if (item.id.startsWith(`${source}:`) && !items.has(item.id)) items.set(item.id, item)
      }
      Object.assign(fullAudioUrls, entry.value.fullAudioUrls)
    }
    const nextPages = providers.flatMap((provider) => {
      const page = lastPages.get(provider)?.nextPages?.[source]
      return page ? [{ source: provider, page }] : []
    })
    const moreResponses = nextPages.map(({ source, page }) => lookup.responses[`${source}:${page}`])
    const loadingFirstPage = source === 'spotify' && loading
    const loadingMore = moreResponses.some((entry) => entry?.status === 'loading')
    const moreError = moreResponses.find((entry) => entry?.status === 'error')
    const name = musicDLSources[source]
    return <section key={source} aria-label={`${name}查询结果`} className="flex min-w-0 flex-col gap-2">
      <h4 className="text-sm font-medium">{name}</h4>
      {items.size ? <AudioItemList items={[...items.values()]} fullAudioUrls={fullAudioUrls} action={(item) => {
        const saved = savedIds?.has(item.id)
        return <Button type="button" variant="outline" size="touch" disabled={saved || pending || !savedIds} onClick={() => onCollect(item)}>
          <PlusIcon data-icon="inline-start" />{saved ? '已收录' : '收录'}
        </Button>
      }} /> : !loadingFirstPage && <p className="admin-help" role="status">{available ? '没有查到匹配资料。' : '暂时无法查询。'}</p>}
      {moreError ? <p role="alert" className="text-xs text-destructive">{source === 'spotify' ? '部分结果加载失败，可点击「更多」重试。' : moreError.message}</p> : null}
      {nextPages.length ? <Button type="button" variant="link" size="touch" className="self-center text-muted-foreground underline hover:text-primary" aria-busy={loadingMore}
        aria-label={loadingMore ? `正在加载${name}结果` : `更多${name}结果`} disabled={pending || loadingFirstPage || loadingMore} onClick={() => loadMore(nextPages)}>
        {loadingMore ? '正在加载…' : '更多'}
      </Button> : null}
    </section>
  }

  return <>
    <SourceLookupForm id="music-source-query" label="歌曲名、专辑名或艺人名" query={query}
      onQuery={setQuery} onSearch={search} loading={loading} disabled={pending} />
    {loading ? <p className="admin-help" role="status">正在查询来源…</p> : null}
    {lookupError || error ? <AdminNotice title="操作未完成" error>{lookupError || error}</AdminNotice> : null}
    {message ? <AdminNotice title={message} /> : null}
    {response?.status === 'error' ? <AdminNotice title="MusicDL 查询未完成" error>{response.message}</AdminNotice> : null}
    {spotifyResponse?.status === 'error' && (response?.status !== 'ready' || response.value.unavailable.includes('spotify'))
      ? <AdminNotice title="Spotify 查询未完成" error>{spotifyResponse.message}</AdminNotice> : null}
    {lookupSections.map(({ label, providers }) => {
      const availableSources = response?.status === 'ready' ? providers
        : providers.filter((source) => source === 'spotify' && spotifyResponse?.status === 'ready')
      return availableSources.length ? <section key={label} aria-label={`${label} 查询结果`} className="flex min-w-0 flex-col gap-4">
        <h3 className="font-medium">{label}</h3>
        {availableSources.map(sourceResults)}
      </section> : null
    })}
  </>
}

function AudioItemList({ items, fullAudioUrls, action }: {
  items: MusicDLTrack[]; fullAudioUrls?: MusicDLSearchResult['fullAudioUrls']; action: (item: MusicDLTrack) => ReactNode
}) {
  return <ul className="divide-y divide-border">
    {items.map((item) => {
      const url = musicDLTrackUrl(item.id)
      const audioUrl = item.id.startsWith('netease:') || item.id.startsWith('qq:')
        ? musicDLPlaybackUrl(fullAudioUrls?.[item.id], item.id)
        : null
      const cover = item.cover
      const meta = [item.artist, item.album, musicDLSourceName(item.id), item.duration ? audioTimeLabel(item.duration) : '']
      return <li key={item.id} className="flex items-center gap-3 py-3">
        <div className="size-12 shrink-0 overflow-hidden rounded-md [&>img]:size-full [&>img]:object-cover">
          <AdminImage key={cover} src={cover || null} alt="" fallback={
            <span className="grid size-full place-items-center bg-muted text-muted-foreground" aria-hidden="true">
              <Music2Icon className="size-5" />
            </span>
          } />
        </div>
        <div className="min-w-0 flex-1 wrap-anywhere">
          <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1 text-sm">
            {url ? <a href={url} target="_blank" rel="noopener noreferrer" className="inline-flex min-w-0 items-center gap-1.5 font-medium hover:underline">
              <span className="min-w-0">{item.title}</span><ArrowUpRightIcon aria-hidden="true" className="size-3.5 shrink-0" />
            </a> : <span className="min-w-0 font-medium">{item.title}</span>}
            {fullAudioUrls && !item.id.startsWith('spotify:') && (audioUrl
              ? <a href={audioUrl} target="_blank" rel="noopener noreferrer" className="hover:underline">可听</a>
              : <span role="link" aria-disabled="true" className="text-muted-foreground/70">不可听</span>)}
          </div>
          {meta.some(Boolean) ? <p className="mt-1 text-xs text-muted-foreground">{meta.filter(Boolean).join(' · ')}</p> : null}
          {item.tags?.length ? <div className="mt-2 flex flex-wrap gap-1">
            {item.tags.map((tag) => <Badge variant="outline" key={tag}>{tag}</Badge>)}
          </div> : null}
        </div>
        {action(item)}
      </li>
    })}
  </ul>
}
