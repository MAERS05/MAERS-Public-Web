/** 修改曲目标签，支持使用来源识别出的类型和氛围。 */

import { useEffect, useId, useState } from 'react'
import { LoaderCircleIcon, SaveIcon } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { musicDLEndpoint, type MusicDLTrack, type MusicDLTrackLibrary } from '@/lib/audiovisual'
import { orderResourceTags, type TagCategory } from '@/lib/tag-categories'
import { AdminNotice } from './admin-ui'
import { AdminError, errorMessage } from './api'
import { useCollectionBackend } from './collection-backend'
import { MediaTextEditor } from './markdown-editor'
import { CategoryMembershipField, ResourceEditTabs } from './resource-edit-layout'
import { useCategorySelection } from './use-category-selection'
import { ResourceEditorActions } from './resource-editor-pager'
import { ResourceTagEditor } from './resource-tag-editor'
import type { ResourceCategoryBrowser } from './use-resource-categories'

function parseTags(value: string) {
  return value.split(/[,，、;；\n]+/).map((tag) => tag.trim().replace(/^#+/, '')).filter(Boolean)
}

export function MusicTrackTags({ track, groups, categoryBrowser, saving, onSaving, onDirty, onSaved, onReload, onRemove }: {
  track: MusicDLTrack; groups: TagCategory[]; categoryBrowser: ResourceCategoryBrowser; saving: boolean; onSaving: (value: boolean) => void
  onDirty: (value: boolean) => void; onSaved: (tracks: MusicDLTrack[]) => void; onReload: () => void; onRemove: () => void
}) {
  const { request: adminRequest } = useCollectionBackend()
  const formId = useId()
  const categorySelection = useCategorySelection(track.id, categoryBrowser)
  const previous = track.tags ?? []
  const previousMarkdown = track.customMarkdown ?? ''
  const [tags, setTags] = useState(previous)
  const [markdown, setMarkdown] = useState(previousMarkdown)
  const [input, setInput] = useState('')
  const [error, setError] = useState('')
  const [conflict, setConflict] = useState(false)
  const disabled = saving || conflict
  const dirty = markdown !== previousMarkdown || JSON.stringify(tags) !== JSON.stringify(previous) || Boolean(input.trim()) || categorySelection.dirty
  useEffect(() => { onDirty(dirty) }, [onDirty, dirty])
  useEffect(() => () => onDirty(false), [onDirty])

  function merged(values: string[]) {
    const next = orderResourceTags([...new Set([...tags, ...values])], groups)
    if (next.length > 100 || next.some((tag) => tag.length > 64)) throw new Error('最多添加 100 个标签，每个标签不超过 64 字。')
    return next
  }

  function add(values = parseTags(input)) {
    if (!values.length) return
    try { setTags(merged(values)); setInput(''); setError('') }
    catch (reason) { setError(errorMessage(reason)) }
  }

  async function save() {
    if (disabled || !dirty) return
    onSaving(true); setError('')
    try {
      if (categorySelection.dirty) await categorySelection.save()
      const { tracks } = await adminRequest<MusicDLTrackLibrary>(`${musicDLEndpoint}/track-tags`, {
        id: track.id, tags: merged(parseTags(input)), previousTags: previous,
        ...(markdown !== previousMarkdown ? { customMarkdown: markdown, previousMarkdown } : {}),
      })
      onSaved(tracks)
    } catch (reason) {
      setError(errorMessage(reason))
      setConflict(reason instanceof AdminError && (reason.status === 409 || reason.status === 404))
    } finally { onSaving(false) }
  }

  return <form id={formId} className="flex min-w-0 flex-col gap-4" onSubmit={(event) => { event.preventDefault(); void save() }}>
    <ResourceEditTabs
      tags={<ResourceTagEditor title="这首单曲的标签" orderLabel="单曲标签" tags={tags} input={input} groups={groups} disabled={disabled}
        onChange={setTags} onInputChange={setInput} onAddInput={add} onAddTag={(tag) => add([tag])} />}
      categories={<CategoryMembershipField browser={categoryBrowser} targetId={track.id} selected={categorySelection.selection}
        onToggle={categorySelection.toggle} disabled={disabled} />}
      text={<MediaTextEditor value={markdown} description={track.description} disabled={disabled} onChange={setMarkdown} onSave={() => void save()} />}
    />
    {error ? <AdminNotice title="资料未能保存" error>{error}</AdminNotice> : null}
    <ResourceEditorActions>
      {conflict ? <Button type="button" variant="outline" size="touch" disabled={saving} onClick={onReload}>重新读取</Button>
        : <Button type="submit" form={formId} size="touch" disabled={disabled || !dirty}>
          {saving ? <LoaderCircleIcon data-icon="inline-start" className="animate-spin" /> : <SaveIcon data-icon="inline-start" />}
          保存资料
        </Button>}
      <Button type="button" variant="destructive-link" size="sm" disabled={saving} onClick={onRemove}>删除单曲</Button>
    </ResourceEditorActions>
  </form>
}
