/** 为已有作品绑定资料来源，并选择来源提供的封面。 */

import { useRef, useState } from 'react'
import { ArrowUpRightIcon, CheckIcon, LoaderCircleIcon, SaveIcon } from 'lucide-react'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { buttonVariants } from '@/components/ui/button-variants'
import { catalogSourceUrl, filmCatalogKinds, isFilmCatalogSource, sourceEndpoint, sourceNames, type CatalogProvider, type CoverAsset } from '@/lib/catalog-source'
import { workIcons } from '@/lib/viewer-pages'
import type { WorkCollection } from '@/lib/work-collections'
import { AdminImage, AdminNotice } from './admin-ui'
import { errorMessage } from './api'
import { useCollectionBackend } from './collection-backend'
import { sourceTags } from './cloud-library'
import { SourceTagPreview } from './source-tag-preview'
import type { CatalogDetailResponse } from './types'

export function CatalogEditor({ provider, collection, details, autoTags, onSaved, onSaving }: {
  provider: CatalogProvider
  collection: WorkCollection
  details: CatalogDetailResponse
  autoTags: boolean
  onSaved: (id: string, title: string) => Promise<void>
  onSaving: (value: boolean) => void
}) {
  const { request: adminRequest } = useCollectionBackend()
  const name = sourceNames[provider]
  const [item, setItem] = useState(details.item)
  const title = item.title.trim().slice(0, 200)
  const [pending, setPending] = useState(false)
  const [error, setError] = useState('')
  const creationId = useRef<string | null>(null)

  function chooseCover(cover: CoverAsset | null) {
    setItem((current) => ({ ...current, cover }))
  }

  async function save() {
    if (pending || !title) return
    setError(''); setPending(true); onSaving(true)
    try {
      creationId.current ??= `n_${crypto.randomUUID().replaceAll('-', '')}`
      const { id } = await adminRequest<{ id: string }>(`${sourceEndpoint(provider)}/save`, {
        id: creationId.current, create: true, title, item, coverMode: 'keep',
        ...(collection === 'videos' ? { importTags: true } : {}),
        ...(provider === 'neodb' ? { module: collection } : {}),
        previous: null,
      })
      await onSaved(id, title)
    } catch (reason) { setError(errorMessage(reason)) }
    finally { setPending(false); onSaving(false) }
  }

  const sourceUrl = catalogSourceUrl(item)
  const metadata = [
    ...(isFilmCatalogSource(item) ? [filmCatalogKinds[item.mediaType], item.originalTitle !== item.title && item.originalTitle] : []),
    ...item.authors, item.date,
    ...('platforms' in item ? item.platforms : []),
    ...('publisher' in item ? [item.publisher, item.isbn && `ISBN ${item.isbn}`] : []),
  ].filter(Boolean).join(' · ')
  const tagPreview = sourceTags(collection, item, undefined).filter((tag) => tag.length <= 64)

  return <section aria-label={`${name} 资料`}>
    {error ? <AdminNotice title="操作未完成" error>{error}</AdminNotice> : null}
    <div className="admin-source-heading">
      <div><h3>{item.title}<Badge variant="secondary">{name}</Badge></h3>{metadata ? <p>{metadata}</p> : null}</div>
      {sourceUrl ? <a href={sourceUrl} target="_blank" rel="noopener noreferrer" className={buttonVariants({ variant: 'ghost', size: 'touch' })}>{provider === 'wmdb' ? '在 WMDB 搜索' : '查看来源'}<ArrowUpRightIcon data-icon="inline-end" /></a> : null}
    </div>
    <SourceTagPreview tags={tagPreview} autoTags={autoTags} />
    {item.overview ? <section className="admin-source-overview"><h4>来源简介</h4><p className="whitespace-pre-wrap">{item.overview}</p></section> : null}

    <section className="admin-cover-browser space-y-3" aria-label="来源封面">
      <div className="admin-cover-heading"><h3>选择来源封面</h3>
        {item.cover ? <Button variant="ghost" size="sm" disabled={pending} onClick={() => chooseCover(null)}>取消选中的封面</Button> : null}
      </div>
      {details.covers.length ? <div className="admin-cover-grid">
        {details.covers.map((cover, index) => {
          const selected = item.cover?.src === cover.src
          return <Button key={cover.src} variant="media" size="media" className="admin-cover-candidate" data-selected={selected}
            aria-pressed={selected} aria-label={`选择第 ${index + 1} 张封面`} disabled={pending} onClick={() => chooseCover(cover)}>
            <span className="admin-candidate-image"><AdminImage src={cover.thumb} alt="" width={cover.width ?? undefined}
              height={cover.height ?? undefined} fallbackIcon={workIcons[collection]} />
              {selected ? <span className="admin-cover-check"><CheckIcon aria-hidden="true" /></span> : null}
            </span>
            {cover.width && cover.height ? <span className="admin-candidate-label">{cover.width} × {cover.height}</span> : null}
          </Button>
        })}
      </div> : <p className="admin-help">来源暂时没有封面。</p>}
    </section>

    <div className="admin-save-bar"><div className="admin-save-actions">
      <Button size="touch" disabled={pending || !title} onClick={() => void save()}>{pending ? <LoaderCircleIcon data-icon="inline-start" className="animate-spin" /> : <SaveIcon data-icon="inline-start" />}{pending ? '正在保存' : '保存资料'}</Button>
    </div></div>
  </section>
}
