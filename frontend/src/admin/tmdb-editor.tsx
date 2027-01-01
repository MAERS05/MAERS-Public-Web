/** 为作品查询 TMDB 资料，并在保存前选择影视来源和封面。 */

import { useRef, useState } from 'react'
import { ArrowUpRightIcon, CheckIcon, ImageIcon, LoaderCircleIcon, SaveIcon } from 'lucide-react'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { buttonVariants } from '@/components/ui/button-variants'
import { Empty, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from '@/components/ui/empty'
import { Field, FieldLabel } from '@/components/ui/field'
import { Select, SelectContent, SelectGroup, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs'
import { workIcons } from '@/lib/viewer-pages'
import { errorMessage } from './api'
import { useCollectionBackend } from './collection-backend'
import { AdminImage, AdminNotice } from './admin-ui'
import { sourceTags } from './cloud-library'
import { SourceTagPreview } from './source-tag-preview'
import { tmdbImage, type DetailResponse, type TmdbCover } from './types'

const sizeLabel = (size: string) => size === 'original' ? '原始尺寸' : `${size.startsWith('w') ? '宽' : '高'} ${size.slice(1)} px`
const thumbnail = (cover: TmdbCover) => cover.variants.find((variant) => ['w342', 'w300', 'w500'].includes(variant.size))

export function TmdbEditor({ detail, autoTags, onSaved, onSaving }: {
  detail: DetailResponse
  autoTags: boolean
  onSaved: (id: string, title: string) => Promise<void>; onSaving: (value: boolean) => void
}) {
  const { request: adminRequest } = useCollectionBackend()
  const [item, setItem] = useState(() => {
    const { item, covers } = detail
    const selected = covers.find((cover) => cover.filePath === item.cover?.filePath)
    return item.cover && selected ? { ...item, cover: { ...item.cover, previewSize: thumbnail(selected)?.size || selected.previewSize } } : item
  })
  const title = (item.title.trim() || item.originalTitle.trim()).slice(0, 200)
  const [coverType, setCoverType] = useState(detail.covers.some((cover) => cover.kind === 'poster') ? 'poster' : 'backdrop')
  const [coverCount, setCoverCount] = useState(24)
  const [pending, setPending] = useState(false)
  const [error, setError] = useState('')
  const creationId = useRef(`n_${crypto.randomUUID().replaceAll('-', '')}`)

  function chooseCover(cover: TmdbCover) {
    const size = cover.variants.some((variant) => variant.size === item.cover?.size) ? item.cover!.size : 'original'
    setItem({ ...item, cover: { filePath: cover.filePath, kind: cover.kind, width: cover.width, height: cover.height, size, previewSize: thumbnail(cover)?.size || cover.previewSize } })
  }

  async function save() {
    if (pending || !title) return
    setPending(true); onSaving(true); setError('')
    try {
      const { id } = await adminRequest<{ id: string }>('/tmdb/save', {
        id: creationId.current, create: true, title, item,
        coverMode: item.cover ? 'tmdb' : 'keep', importTags: true, previous: null,
      })
      await onSaved(id, title)
    } catch (reason) { setError(errorMessage(reason)) } finally { setPending(false); onSaving(false) }
  }

  const selectedCover = detail.covers.find((cover) => cover.filePath === item.cover?.filePath)
  const variants = selectedCover?.variants.map((variant) => ({ value: variant.size, label: sizeLabel(variant.size) })) || []
  const covers = detail.covers.filter((cover) => cover.kind === coverType)
  const tagPreview = sourceTags('videos', undefined, item).filter((tag) => tag.length <= 64)

  return <section aria-label="TMDB 资料">
    {error ? <AdminNotice title="操作未完成" error>{error}</AdminNotice> : null}
    <div className="admin-source-heading"><div><h3>{item.title || item.originalTitle}<Badge variant="secondary">{item.mediaType === 'movie' ? '电影' : '剧集'}</Badge></h3><p>{[item.originalTitle !== item.title ? item.originalTitle : '', item.releaseDate, item.duration ? `${item.duration} 分钟` : ''].filter(Boolean).join(' · ')}</p></div><a href={item.url} target="_blank" rel="noopener noreferrer" className={buttonVariants({ variant: 'ghost', size: 'touch' })}>TMDB 原页<ArrowUpRightIcon data-icon="inline-end" /></a></div>
    <SourceTagPreview tags={tagPreview} autoTags={autoTags} />
    {item.overview ? <section className="admin-source-overview" aria-label="来源简介"><h4>来源简介</h4><p>{item.overview}</p></section> : <p className="admin-help">来源暂未提供简介。</p>}

    <Tabs value={coverType} onValueChange={(value) => { setCoverType(String(value)); setCoverCount(24) }} className="admin-cover-browser"><div className="admin-cover-heading"><h3>选择来源封面</h3><TabsList variant="line" aria-label="封面类型"><TabsTrigger value="poster" className="px-3">海报 {detail.covers.filter((cover) => cover.kind === 'poster').length}</TabsTrigger><TabsTrigger value="backdrop" className="px-3">横版图 {detail.covers.filter((cover) => cover.kind === 'backdrop').length}</TabsTrigger></TabsList></div>
      {['poster', 'backdrop'].map((kind) => <TabsContent key={kind} value={kind}>{covers.length ? <div className="admin-cover-grid" data-kind={kind}>{covers.slice(0, coverCount).map((cover) => <Button variant="media" size="media" className="admin-cover-candidate" data-selected={item.cover?.filePath === cover.filePath} aria-pressed={item.cover?.filePath === cover.filePath} key={cover.filePath} disabled={pending} onClick={() => chooseCover(cover)} aria-label={`选择${cover.kind === 'poster' ? '海报' : '横版图'}，${cover.width}乘${cover.height}像素，${cover.language || '无语言文字'}`}><span className="admin-candidate-image"><AdminImage src={thumbnail(cover)?.url || cover.previewUrl} alt="TMDB 封面候选" width={cover.width} height={cover.height} fallbackIcon={workIcons.videos} />{item.cover?.filePath === cover.filePath ? <span className="admin-cover-check"><CheckIcon aria-hidden="true" /></span> : null}</span><span className="admin-candidate-label">{cover.width} × {cover.height}<small>{cover.language?.toUpperCase() || '无文字'} · {cover.format.toUpperCase()}</small></span></Button>)}</div> : <Empty className="admin-no-covers"><EmptyHeader><EmptyMedia variant="icon"><ImageIcon /></EmptyMedia><EmptyTitle>暂时没有{kind === 'poster' ? '海报' : '横版图'}</EmptyTitle><EmptyDescription>可以仅保存作品资料，继续沿用现有封面。</EmptyDescription></EmptyHeader></Empty>}{coverCount < covers.length ? <Button variant="outline" size="touch" className="mt-5" onClick={() => setCoverCount((value) => value + 24)}>再看 {Math.min(24, covers.length - coverCount)} 张</Button> : null}</TabsContent>)}
    </Tabs>

    <div className="admin-cover-selection"><div className="admin-selected-preview"><AdminImage key={item.cover?.filePath || 'no-cover'} src={item.cover ? tmdbImage(item.cover, selectedCover?.variants.find((variant) => variant.size === 'w500')?.size || item.cover.previewSize) : null} alt="选定的来源封面" fallbackIcon={workIcons.videos} /></div><div><h4>{item.cover ? '已选封面' : '未选择封面'}</h4><p>{item.cover ? `${item.cover.width} × ${item.cover.height} px · ${item.cover.kind === 'poster' ? '海报' : '横版图'}` : '本次只保存作品资料'}</p>{item.cover && variants.length ? <Field><FieldLabel htmlFor="tmdb-image-size">观看端使用的图片尺寸</FieldLabel><Select items={variants} value={item.cover.size} onValueChange={(value) => { if (value && item.cover) setItem({ ...item, cover: { ...item.cover, size: value } }) }} disabled={pending}><SelectTrigger id="tmdb-image-size" size="comfortable"><SelectValue /></SelectTrigger><SelectContent alignItemWithTrigger={false}><SelectGroup>{variants.map((variant) => <SelectItem key={variant.value} value={variant.value}>{variant.label}</SelectItem>)}</SelectGroup></SelectContent></Select></Field> : null}<p className="admin-help">TMDB 封面是网络来源，断网时无法加载。本机自定义封面继续使用自己的存储。</p></div></div>

    <div className="admin-save-bar"><div className="admin-save-actions"><Button size="touch" disabled={pending || !title} onClick={() => void save()}>{pending ? <LoaderCircleIcon data-icon="inline-start" className="animate-spin" /> : <SaveIcon data-icon="inline-start" />}{pending ? '正在保存' : '保存资料'}</Button></div></div>
  </section>
}
