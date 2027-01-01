/** 编辑影视、游戏和书单的正文、来源与自定义封面，并校验保存基线。 */

import { useEffect, useEffectEvent, useId, useRef, useState } from 'react'
import { FileTextIcon, ImagePlusIcon, LoaderCircleIcon, SaveIcon, XIcon } from 'lucide-react'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Field, FieldDescription, FieldGroup, FieldLabel, FieldTitle } from '@/components/ui/field'
import { Input } from '@/components/ui/input'
import { InputGroup, InputGroupAddon, InputGroupButton, InputGroupInput } from '@/components/ui/input-group'
import { Skeleton } from '@/components/ui/skeleton'
import { activeFilmProvider, sourceNames, sourceProviders } from '@/lib/catalog-source'
import type { Work } from '@/lib/library-types'
import { orderResourceTags, type TagCategory } from '@/lib/tag-categories'
import { workCollections, type WorkCollection } from '@/lib/work-collections'
import { workIcons } from '@/lib/viewer-pages'
import { errorMessage } from './api'
import { useCollectionBackend } from './collection-backend'
import { AdminImage, AdminNotice } from './admin-ui'
import { MarkdownEditor } from './markdown-editor'
import { CategoryMembershipField, ResourceEditTabs } from './resource-edit-layout'
import { useCategorySelection } from './use-category-selection'
import { ResourceEditorActions } from './resource-editor-pager'
import { ResourceTagEditor } from './resource-tag-editor'
import { tmdbImage } from './types'
import type { CustomDocument, WorkNode } from './types'
import type { ResourceCategoryBrowser } from './use-resource-categories'

const parseTags = (value: string) => value.split(/[,，、;；\n]+/).map((tag) => tag.trim().replace(/^#+/, '')).filter(Boolean)
const remoteCover = (value: string) => /^https?:\/\//i.test(value)
function imageUrl(input: string) {
  try {
    const value = new URL(input.trim())
    if (!['http:', 'https:'].includes(value.protocol) || value.username || value.password) throw new Error('Invalid URL')
    return value.href
  } catch { throw new Error('请填写完整的 http 或 https 图片链接') }
}

export function CustomContentEditor({ collection, target, poster, tagGroups, categoryBrowser, onSaved, onSaving, onDirty, onDelete }: {
  collection: WorkCollection; target: WorkNode | null; poster: Work['poster']; tagGroups: TagCategory[]
  categoryBrowser: ResourceCategoryBrowser
  onSaved: (id: string, title: string) => void; onSaving: (value: boolean) => void; onDirty: (value: boolean) => void; onDelete: () => void
}) {
  const { request: adminRequest, asset: adminLibraryAsset, uploadPhoto } = useCollectionBackend()
  const formId = useId()
  const categorySelection = useCategorySelection(target?.id ?? null, categoryBrowser)
  const markdownTitleId = `${formId}-markdown-title`
  const isFilm = collection === 'videos'
  const provider = target && (isFilm ? activeFilmProvider(target) : target.catalogSource?.provider)
  const sourceName = sourceNames[provider ?? sourceProviders[collection][0]]
  const tmdb = provider === 'tmdb' ? target?.tmdb : null
  const catalog = provider && provider !== 'tmdb' ? target?.catalogSource : null
  const sourceCover = tmdb?.cover ? tmdbImage(tmdb.cover) : catalog?.cover?.thumb || null
  const [baseline, setBaseline] = useState<CustomDocument | null>(null)
  const [title, setTitle] = useState(target?.title || '')
  const [tags, setTags] = useState<string[]>(target?.tags || [])
  const [tagInput, setTagInput] = useState('')
  const [content, setContent] = useState('')
  const [cover, setCover] = useState(target?.coverImage || '')
  const [urlInput, setUrlInput] = useState(remoteCover(target?.coverImage || '') ? target!.coverImage! : '')
  const [file, setFile] = useState<File | null>(null)
  const [objectUrl, setObjectUrl] = useState<string | null>(null)
  const [pending, setPending] = useState(false)
  const [error, setError] = useState('')
  const [loading, setLoading] = useState(Boolean(target))
  const [revision, setRevision] = useState(0)
  const [stage, setStage] = useState('')
  const fileInput = useRef<HTMLInputElement>(null)
  const creationId = useRef(`n_${crypto.randomUUID().replaceAll('-', '')}`)
  const base = baseline || { title: target?.title || '', tags: target?.tags || [], content: '', coverImage: target?.coverImage || '' }
  const tagLimit = Math.max(100, base.tags.length)
  const hasPendingUrl = Boolean(urlInput.trim() && urlInput.trim() !== (remoteCover(cover) ? cover : ''))
  const categoriesDirty = categorySelection.dirty
  const dirty = !loading && (title !== base.title || JSON.stringify(tags) !== JSON.stringify(base.tags) || content !== base.content || cover !== base.coverImage || Boolean(file) || Boolean(tagInput.trim()) || hasPendingUrl || categoriesDirty)
  const targetId = target?.id
  const targetCover = target?.coverImage
  const targetTmdb = target?.tmdb
  const targetCatalog = target?.catalogSource
  const canRead = useEffectEvent(() => !baseline || !dirty)
  const acceptDocument = useEffectEvent((value: CustomDocument) => {
    if (baseline && dirty) return
    setBaseline(value); setTitle(value.title); setTags(value.tags); setContent(value.content); setCover(value.coverImage)
    setUrlInput(remoteCover(value.coverImage) ? value.coverImage : ''); setFile(null); setObjectUrl(null); setTagInput(''); setLoading(false)
  })

  useEffect(() => {
    if (!targetId || !canRead()) return
    const controller = new AbortController()
    adminRequest<CustomDocument>(`/cms/document?${new URLSearchParams({ module: collection, id: targetId })}`, undefined, controller.signal)
      .then((value) => {
        if (controller.signal.aborted) return
        acceptDocument(value)
      }).catch((reason) => { if (!controller.signal.aborted) { setError(errorMessage(reason)); setLoading(false) } })
    return () => controller.abort()
  }, [adminRequest, collection, targetId, targetCover, targetTmdb, targetCatalog, revision])

  useEffect(() => () => { if (objectUrl) URL.revokeObjectURL(objectUrl) }, [objectUrl])
  useEffect(() => { onDirty(dirty) }, [dirty, onDirty])
  useEffect(() => {
    if (!dirty) return
    const warn = (event: BeforeUnloadEvent) => { event.preventDefault(); event.returnValue = '' }
    window.addEventListener('beforeunload', warn)
    return () => window.removeEventListener('beforeunload', warn)
  }, [dirty])

  function addTags(value = tagInput) {
    const values = parseTags(value)
    if (values.some((tag) => tag.length > 64)) { setError('每个标签不超过 64 字'); return }
    const next = orderResourceTags(Array.from(new Set([...tags, ...values])), tagGroups)
    if (next.length > tagLimit) { setError('最多添加 100 个标签'); return }
    setTags(next); setTagInput(''); setError('')
  }

  function pickFile(value?: File) {
    if (!value) return
    if (!/\.(jpe?g|png|webp|avif|gif|bmp|heic|heif)$/i.test(value.name)) { setError('请选择 JPG、PNG、WebP、AVIF、GIF、BMP 或 HEIF 图片'); return }
    if (value.size > 25 * 1024 * 1024) { setError('封面图片请控制在 25 MB 以内'); return }
    setFile(value); setObjectUrl(URL.createObjectURL(value)); setError('')
  }

  function applyUrl() {
    try {
      setCover(imageUrl(urlInput)); setFile(null); setObjectUrl(null); setError('')
    } catch { setError('请填写完整的 http 或 https 图片链接') }
  }

  function removeCover() { setCover(''); setFile(null); setObjectUrl(null); setUrlInput(''); setError('') }

  function retryLoad() {
    setError(''); setLoading(true); setRevision((value) => value + 1)
  }

  function discard() {
    if (!window.confirm('确定放弃尚未保存的修改吗？')) return
    setTitle(base.title); setTags(base.tags); setContent(base.content); setCover(base.coverImage)
    setUrlInput(remoteCover(base.coverImage) ? base.coverImage : '')
    setFile(null); setObjectUrl(null); setTagInput(''); setError('')
    categorySelection.reset()
    if (fileInput.current) fileInput.current.value = ''
  }

  async function save() {
    if (!title.trim() || pending || (target && !baseline)) return
    setPending(true); onSaving(true); setError('')
    try {
      const mergedTags = orderResourceTags(Array.from(new Set([...tags, ...parseTags(tagInput)])), tagGroups)
      if (mergedTags.length > tagLimit || mergedTags.some((tag) => tag.length > 64)) throw new Error('最多添加 100 个标签，每个标签不超过 64 字')
      let finalCover = cover
      if (!file && hasPendingUrl) finalCover = imageUrl(urlInput)
      if (file) { setStage('正在上传封面'); finalCover = (await uploadPhoto(file, workCollections[collection].coverCategory)).path }
      const data: Record<string, unknown> = {}
      if (!target || title !== base.title) data.title = title.trim()
      if (!target || JSON.stringify(mergedTags) !== JSON.stringify(base.tags)) data.tags = mergedTags
      if (!target || content !== base.content) data.content = content
      if (!target || finalCover !== base.coverImage) data.coverImage = finalCover
      const hasContentChanges = Boolean(Object.keys(data).length)
      if (!hasContentChanges && !categorySelection.dirty) { setTagInput(''); setFile(null); setUrlInput(remoteCover(finalCover) ? finalCover : ''); return }
      if (categorySelection.dirty) { setStage('正在更新类别'); await categorySelection.save() }
      let savedId = target?.id ?? ''
      let savedTitle = target?.title ?? ''
      if (hasContentChanges) {
        setStage('正在保存内容')
        const value = await adminRequest<CustomDocument>(`/cms/document?module=${collection}`, {
          id: target?.id || creationId.current, create: !target, data,
          previous: baseline ? { title: baseline.title, tags: baseline.tags, coverImage: baseline.coverImage, revision: baseline.revision } : null,
        })
        setBaseline(value); setTitle(value.title); setTags(value.tags); setContent(value.content); setCover(value.coverImage); setUrlInput(remoteCover(value.coverImage) ? value.coverImage : ''); setTagInput(''); setFile(null)
        savedId = value.id; savedTitle = value.title
      } else {
        setTagInput(''); setFile(null); setUrlInput(remoteCover(finalCover) ? finalCover : '')
      }
      onDirty(false); onSaved(savedId, savedTitle)
    } catch (reason) { setError(errorMessage(reason)) } finally { setPending(false); onSaving(false); setStage('') }
  }

  const existingPreview = poster ? adminLibraryAsset(poster.thumb) : null
  const effectivePreview = file || (objectUrl && cover) ? objectUrl : cover ? remoteCover(cover) ? cover : existingPreview : sourceCover

  if (loading) return <div className="admin-editor-loading" aria-busy="true" aria-label="正在读取自定义内容"><Skeleton className="h-11 rounded-xl" /><Skeleton className="h-24 rounded-xl" /><Skeleton className="h-96 rounded-xl" /></div>
  if (target && !baseline) return <AdminNotice title="正文未能读取" error>{error}<Button type="button" variant="outline" size="touch" className="mt-3" onClick={retryLoad}>重试</Button></AdminNotice>

  return <form id={formId} className="admin-custom-editor" onSubmit={(event) => { event.preventDefault(); void save() }}>
    <div className="admin-custom-heading"><div><h2>自定义内容</h2><p>自己写简介、添加标签和类别，也可以使用自己的封面。</p></div><div>{dirty ? <><Badge variant="secondary">未保存</Badge><Button type="button" variant="ghost" size="touch" disabled={pending} onClick={discard}>放弃修改</Button></> : null}</div></div>
    <FieldGroup>
      <Field><FieldLabel htmlFor="custom-film-title">作品标题</FieldLabel><Input id="custom-film-title" className="h-11" value={title} onChange={(event) => setTitle(event.target.value)} maxLength={200} disabled={pending} required /></Field>
      <Field>
        <FieldLabel>自定义封面</FieldLabel>
        <div className="admin-custom-cover">
          <div className="admin-custom-cover-preview"><AdminImage key={`${effectivePreview}`} src={effectivePreview} alt="当前封面预览" fallbackIcon={workIcons[collection]} /></div>
          <div className="admin-custom-cover-controls">
            <input ref={fileInput} type="file" accept=".jpg,.jpeg,.png,.webp,.avif,.gif,.bmp,.heic,.heif" className="sr-only" tabIndex={-1} onChange={(event) => { pickFile(event.target.files?.[0]); event.target.value = '' }} />
            <div className="admin-form-actions">
              <Button type="button" variant="outline" size="touch" disabled={pending} onClick={() => fileInput.current?.click()}><ImagePlusIcon data-icon="inline-start" />自定义封面</Button>
              {cover || file ? <Button type="button" variant="ghost" size="touch" disabled={pending} onClick={removeCover}><XIcon data-icon="inline-start" />清除自定义封面</Button> : null}
            </div>
            {file ? <p className="admin-help">已选择 {file.name}，点击下方保存后上传并绑定。</p>
              : cover || sourceCover ? <p className="admin-help">{cover ? remoteCover(cover) ? '当前使用图片链接，需要网络。' : '当前使用本地图片，清除自定义封面仅清除引用，原文件保留。' : `当前使用 ${sourceName} 封面。`}</p> : null}
            <Field>
              <FieldLabel htmlFor="custom-cover-url">或填写图片链接</FieldLabel>
              <InputGroup className="h-11"><InputGroupInput id="custom-cover-url" value={urlInput} disabled={pending} placeholder="https://…" onChange={(event) => setUrlInput(event.target.value)} onKeyDown={(event) => { if (event.key === 'Enter') { event.preventDefault(); applyUrl() } }} /><InputGroupAddon align="inline-end"><InputGroupButton type="button" size="sm" disabled={pending || !urlInput.trim()} onClick={applyUrl}>预览链接</InputGroupButton></InputGroupAddon></InputGroup>
            </Field>
          </div>
        </div>
        {isFilm || sourceCover ? <FieldDescription>自定义封面与图片链接优先于 {sourceName} 封面显示。</FieldDescription> : null}
      </Field>
    </FieldGroup>
    <ResourceEditTabs
      tags={
        <FieldGroup>
          <ResourceTagEditor title="自定义标签" orderLabel="自定义标签" tags={tags} input={tagInput} groups={tagGroups} disabled={pending}
            onChange={setTags} onInputChange={setTagInput} onAddInput={addTags} onAddTag={addTags} emptyText="还没有添加自定义标签，在下方输入即可添加" />
        </FieldGroup>
      }
      categories={<CategoryMembershipField browser={categoryBrowser} targetId={targetId ?? null} selected={categorySelection.selection}
        onToggle={categorySelection.toggle} disabled={pending} />}
      text={
        <FieldGroup>
          <Field>
            <FieldTitle id={markdownTitleId} className="leading-snug select-none">自定义文本</FieldTitle>
            <MarkdownEditor id="custom-markdown" aria-labelledby={markdownTitleId} value={content} disabled={pending} placeholder="写下作品介绍、感受或笔记。"
              onChange={(event) => setContent(event.target.value)} onKeyDown={(event) => {
                if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 's') { event.preventDefault(); void save() }
              }} />
            {target && isFilm ? <FieldDescription className="admin-desktop-detail">来源简介保存到自定义文本</FieldDescription> : null}
          </Field>
        </FieldGroup>
      } />
    {error ? <AdminNotice title="内容尚未保存" error>{error}</AdminNotice> : null}
    <ResourceEditorActions inline={(actions) => <div className="admin-save-bar">
      {isFilm ? <p><FileTextIcon aria-hidden="true" />来源简介保存到自定义文本</p> : null}
      <div className="admin-save-actions">{actions}</div>
    </div>}>
      <Button type="submit" form={formId} size="touch" disabled={pending || !title.trim() || (Boolean(target) && !dirty)}>
        {pending ? <LoaderCircleIcon data-icon="inline-start" className="animate-spin" /> : <SaveIcon data-icon="inline-start" />}
        {pending ? stage || '正在保存' : '保存资料'}
      </Button>
      {target ? <Button type="button" variant="destructive-link" size="sm" disabled={pending} onClick={onDelete} aria-label={`删除资料：${target.title}`}>删除资料</Button> : null}
    </ResourceEditorActions>
  </form>
}
