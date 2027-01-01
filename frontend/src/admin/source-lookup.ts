/** 管理来源切换、输入校验与取消请求，供各模块的收录窗口共用。 */

import { useEffect, useRef, useState } from 'react'
import { adminRequest, errorMessage } from './api'

export const sourceSwitchingMessage = '正在尝试切换来源'
export type SourceSwitchingHandler = (switching: boolean) => void
export type SourceRequest = <T>(path: string, body?: object, signal?: AbortSignal) => Promise<T>

export async function sourceLookupRequest<Result>(path: string, signal: AbortSignal, onSwitching: SourceSwitchingHandler) {
  const id = crypto.randomUUID().replaceAll('-', '')
  const progress = new AbortController()
  const progressSignal = AbortSignal.any([signal, progress.signal])
  let switching = false
  const checkProgress = async () => {
    if (progressSignal.aborted) return
    try {
      const state = await adminRequest<{ state: string; message: string }>(`/studio/operation?id=${id}`, undefined, progressSignal)
      if (progressSignal.aborted) return
      const next = state.state === 'running' && state.message === sourceSwitchingMessage
      if (next !== switching) {
        switching = next
        onSwitching(next)
      }
      if (state.state !== 'running') return
    } catch { /* 进度请求可能先于查询到达后台。 */ }
    if (!progressSignal.aborted) timer = window.setTimeout(() => void checkProgress(), 250)
  }
  let timer = window.setTimeout(() => void checkProgress(), 250)
  const separator = path.includes('?') ? '&' : '?'
  try {
    return await adminRequest<Result>(`${path}${separator}_operation=${id}`, undefined, signal)
  } finally {
    progress.abort()
    window.clearTimeout(timer)
  }
}

type LookupResponse<Result> =
  | { status: 'loading'; switching?: boolean }
  | { status: 'ready'; value: Result }
  | { status: 'error'; message: string }

export function useSourceLookup<Source extends string, Result>() {
  const [responses, setResponses] = useState<Partial<Record<Source, LookupResponse<Result>>>>({})
  const reader = useRef<AbortController | null>(null)
  const requestsBySource = useRef(new Map<Source, symbol>())
  useEffect(() => () => reader.current?.abort(), [])

  function clear() {
    reader.current?.abort()
    reader.current = null
    setResponses({})
  }

  function search(requests: { source: Source; load: (signal: AbortSignal, onSwitching: SourceSwitchingHandler) => Promise<Result> }[], replace = true) {
    if (replace || !reader.current) {
      reader.current?.abort()
      reader.current = new AbortController()
    }
    const { signal } = reader.current
    setResponses((current) => {
      const next: Partial<Record<Source, LookupResponse<Result>>> = replace ? {} : { ...current }
      for (const { source } of requests) next[source] = { status: 'loading' }
      return next
    })
    for (const { source, load } of requests) {
      const request = Symbol()
      requestsBySource.current.set(source, request)
      const update = (response: LookupResponse<Result>) => {
        if (!signal.aborted && requestsBySource.current.get(source) === request) {
          setResponses((current) => ({ ...current, [source]: response }))
        }
      }
      void load(signal, (switching) => update({ status: 'loading', switching })).then((value) => update({ status: 'ready', value }),
        (reason) => update({ status: 'error', message: errorMessage(reason) }))
    }
  }

  return { responses, clear, search }
}

const linkSources = {
  'themoviedb.org': 'tmdb',
  'www.themoviedb.org': 'tmdb',
  'movie.douban.com': 'wmdb',
  'book.douban.com': 'douban',
  'store.steampowered.com': 'steam',
  'igdb.com': 'igdb',
  'www.igdb.com': 'igdb',
  'neodb.social': 'neodb',
  'eggplant.place': 'neodb',
  'film.upstairs.cn': 'neodb',
} as const

export function lookupLink(input: string) {
  if (!/^https?:\/\//i.test(input)) return undefined
  try {
    const url = new URL(input)
    if (url.username || url.password || url.port || !Object.hasOwn(linkSources, url.hostname)) return null
    return linkSources[url.hostname as keyof typeof linkSources]
  } catch {
    return null
  }
}
