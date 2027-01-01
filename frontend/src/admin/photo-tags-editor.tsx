/** 持久化单张照片的名称、标签、正文和类别归属，并携带编辑基线。 */

import { useEffect, useState } from 'react'
import { Field, FieldDescription, FieldError, FieldGroup, FieldLabel } from '@/components/ui/field'
import { InputGroup, InputGroupAddon, InputGroupInput } from '@/components/ui/input-group'
import { galleryPhotoDate, photoYearRange, type GalleryPhotoDetails } from '@/lib/gallery-types'
import { photoNameParts, validPhotoNameStem } from '@/lib/photo-name'
import { orderResourceTags, type TagCategory } from '@/lib/tag-categories'
import { errorMessage } from './api'
import { useCollectionBackend } from './collection-backend'
import { AdminNotice } from './admin-ui'
import { MediaTextEditor } from './markdown-editor'
import { CategoryMembershipField, ResourceEditTabs } from './resource-edit-layout'
import { useCategorySelection } from './use-category-selection'
import { ResourceTagEditor } from './resource-tag-editor'
import type { ResourceCategoryBrowser } from './use-resource-categories'

const parseTags = (value: string) => value.split(/[,，、;；\n]+/).map((tag) => tag.trim().replace(/^#+/, '')).filter(Boolean)

export function PhotoTagsEditor({ photo, tagGroups, formId, active, categoryBrowser, onSaved, onDirty, onSaving }: {
  photo: GalleryPhotoDetails & { id: string }; tagGroups: TagCategory[]; onSaved: (details: GalleryPhotoDetails) => void
  onDirty: (dirty: boolean) => void; onSaving: (saving: boolean) => void
  formId: string; active: boolean; categoryBrowser: ResourceCategoryBrowser
}) {
  const { request: adminRequest } = useCollectionBackend()
  const categorySelection = useCategorySelection(photo.id, categoryBrowser)
  const previousMarkdown = photo.customMarkdown ?? ''
  const { stem: previousStem, extension } = photoNameParts(photo.name)
  const [stem, setStem] = useState(previousStem)
  const [tags, setTags] = useState(photo.tags)
  const [markdown, setMarkdown] = useState(previousMarkdown)
  const [input, setInput] = useState('')
  const [pending, setPending] = useState(false)
  const [error, setError] = useState('')
  const [message, setMessage] = useState('')
  const nameDirty = stem !== previousStem
  const invalidName = nameDirty && !validPhotoNameStem(stem)
  const tagsDirty = JSON.stringify(tags) !== JSON.stringify(photo.tags) || Boolean(input.trim())
  const dirty = nameDirty || tagsDirty || markdown !== previousMarkdown || categorySelection.dirty
  useEffect(() => { if (active) onDirty(dirty) }, [active, dirty, onDirty])
  useEffect(() => { if (active) return () => onDirty(false) }, [active, onDirty])
  useEffect(() => {
    if (!active || !dirty) return
    const warn = (event: BeforeUnloadEvent) => { event.preventDefault(); event.returnValue = '' }
    window.addEventListener('beforeunload', warn)
    return () => window.removeEventListener('beforeunload', warn)
  }, [active, dirty])

  function merged(value: string) {
    const next = orderResourceTags([...new Set([...tags, ...parseTags(value)])], tagGroups)
    if (next.length > 100 || next.some((tag) => tag.length > 64)) throw new Error('每张照片最多添加 100 个标签，每个标签不超过 64 字。')
    return next
  }

  function add(value = input) {
    try { setTags(merged(value)); setInput(''); setError(''); setMessage('') }
    catch (reason) { setError(errorMessage(reason)) }
  }

  async function save() {
    if (pending) return
    if (invalidName) { setError('请在「名称」中填写有效的日期和时间。'); return }
    setPending(true); onSaving(true); setError(''); setMessage('')
    try {
      const next = tagsDirty ? merged(input) : photo.tags
      const name = nameDirty ? stem + extension.toLowerCase() : photo.name
      const customMarkdown = markdown.trim() ? markdown : ''
      const changes = {
        ...(nameDirty ? { name, previousName: photo.name } : {}),
        ...(JSON.stringify(next) !== JSON.stringify(photo.tags) ? { tags: next, previousTags: photo.tags } : {}),
        ...(customMarkdown !== previousMarkdown ? { customMarkdown, previousMarkdown } : {}),
      }
      if (categorySelection.dirty) await categorySelection.save()
      if (Object.keys(changes).length) {
        await adminRequest('/photos/update_tags', { id: photo.id, ...changes })
        setTags(next); setInput(''); setMarkdown(customMarkdown)
        onSaved({ name, date: nameDirty ? galleryPhotoDate(name, null) : photo.date, tags: next, customMarkdown })
      } else {
        setInput('')
      }
      setMessage('图片资料已保存。')
    } catch (reason) { setError(errorMessage(reason)) }
    finally { setPending(false); onSaving(false) }
  }

  return <form id={formId} className="admin-photo-tags-editor" onSubmit={(event) => { event.preventDefault(); void save() }}>
    <ResourceEditTabs
      name={<FieldGroup>
        <Field data-invalid={invalidName} data-disabled={pending}>
          <FieldLabel htmlFor={formId + '-name'}>图片名称</FieldLabel>
          <InputGroup className="h-11">
            <InputGroupInput id={formId + '-name'} value={stem} disabled={pending} aria-invalid={invalidName}
              aria-describedby={formId + '-name-help'} autoComplete="off" spellCheck={false} placeholder="20240229_183000"
              onChange={(event) => { setStem(event.target.value); setError(''); setMessage('') }} />
            <InputGroupAddon align="inline-end">{extension}</InputGroupAddon>
          </InputGroup>
          <FieldDescription id={formId + '-name-help'}>按 YYYYMMDD_HHMMSS 填写，年份为 {photoYearRange.min}–{photoYearRange.max}。照片日期随名称更新。</FieldDescription>
          {invalidName ? <FieldError>请填写有效的日期和时间，如 20240229_183000。</FieldError> : null}
        </Field>
      </FieldGroup>}
      tags={<ResourceTagEditor title="这张照片的标签" orderLabel="照片标签" tags={tags} input={input} groups={tagGroups} disabled={pending}
        onChange={(value) => { setTags(value); setMessage('') }} onInputChange={setInput} onAddInput={add} onAddTag={add} />}
      categories={<CategoryMembershipField browser={categoryBrowser} targetId={photo.id} selected={categorySelection.selection}
        onToggle={categorySelection.toggle} disabled={pending} />}
      text={<MediaTextEditor label="想法" value={markdown} disabled={pending}
        onChange={(value) => { setMarkdown(value); setMessage('') }} onSave={() => { if (dirty) void save() }} />}
    />
    {error ? <AdminNotice title="资料未能保存" error>{error}</AdminNotice> : null}
    {message ? <AdminNotice title="保存完成">{message}</AdminNotice> : null}
  </form>
}
