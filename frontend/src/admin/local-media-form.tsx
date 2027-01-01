/** 自建音乐、视频和电台录音的文件、封面与资料输入。 */

import { useId, useRef, useState, type FormEvent } from 'react'
import { LoaderCircleIcon, SaveIcon } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { DialogFooter } from '@/components/ui/dialog'
import { Field, FieldGroup, FieldLabel } from '@/components/ui/field'
import { FileInput } from '@/components/ui/file-input'
import { Input } from '@/components/ui/input'
import { Textarea } from '@/components/ui/textarea'
import { localMediaTypes, type LocalMediaKind } from '@/lib/audiovisual'
import { AdminNotice } from './admin-ui'
import { errorMessage } from './api'
import { useCollectionBackend } from './collection-backend'

const coverLabels = { audio: '专辑封面', video: '视频封面', radio: '节目封面' }

export function LocalMediaForm({ kind, categoryId, onCancel, onDirty, onSaving, onSaved }: {
  kind: LocalMediaKind | 'radio'; categoryId?: string; onCancel: () => void; onDirty: (dirty: boolean) => void
  onSaving: (saving: boolean) => void; onSaved: (id: string) => void | Promise<void>
}) {
  const { uploadLocalMedia } = useCollectionBackend()
  const isSong = kind === 'audio'
  const isAudio = kind !== 'video'
  const authorField = isSong ? 'artist' : 'author'
  const formats = localMediaTypes[isAudio ? 'audio' : 'video']
  const fieldId = useId()
  const requestId = useRef<string | null>(null)
  const [pending, setPending] = useState(false)
  const [error, setError] = useState('')

  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (pending) return
    const fields = new FormData(event.currentTarget)
    const title = String(fields.get('title') ?? '').trim()
    const file = fields.get('media')
    const image = fields.get('cover')
    const cover = image instanceof File && image.name ? image : undefined
    const extension = file instanceof File ? file.name.split('.').at(-1)?.toLowerCase() ?? '' : ''
    if (!title || !(file instanceof File) || !file.size || !Object.hasOwn(formats, extension)) {
      setError('请填写标题并选择支持的媒体文件。')
      return
    }
    if (cover && (!cover.size || cover.size > 10 * 1024 * 1024)) {
      setError('请选择有效且不超过 10 MB 的封面图片。')
      return
    }
    requestId.current ??= crypto.randomUUID().replaceAll('-', '')
    const metadata = { kind, id: requestId.current, extension, title }
    const details: Record<string, string> = isAudio
      ? { [authorField]: String(fields.get(authorField) ?? '').trim() }
      : { description: String(fields.get('description') ?? '').trim() }
    if (isSong) details.album = String(fields.get('album') ?? '').trim()
    if (kind === 'radio') {
      details.channel = String(fields.get('channel') ?? '').trim()
      if (categoryId) details.categoryId = categoryId
    }
    setPending(true); onSaving(true); setError('')
    try {
      const { id } = await uploadLocalMedia(file, { ...metadata, ...details }, cover)
      await onSaved(id)
    } catch (reason) { setError(errorMessage(reason)) }
    finally { setPending(false); onSaving(false) }
  }

  return <form className="flex flex-col gap-5" onSubmit={(event) => void save(event)} onChange={() => {
    requestId.current = null
    onDirty(true)
    setError('')
  }}>
    <FieldGroup>
      <Field>
        <FieldLabel htmlFor={`${fieldId}-title`}>{kind === 'radio' ? '单集名称' : '标题'}</FieldLabel>
        <Input id={`${fieldId}-title`} name="title" autoFocus required maxLength={isAudio ? 300 : 500} disabled={pending} />
      </Field>
      {isAudio ? <Field>
        <FieldLabel htmlFor={`${fieldId}-${authorField}`}>{isSong ? '歌手' : '作者'}</FieldLabel>
        <Input id={`${fieldId}-${authorField}`} name={authorField} maxLength={500} disabled={pending} />
      </Field> : <Field>
        <FieldLabel htmlFor={`${fieldId}-description`}>简介</FieldLabel>
        <Textarea id={`${fieldId}-description`} name="description" rows={4} maxLength={20000} disabled={pending} />
      </Field>}
      {isSong ? <Field><FieldLabel htmlFor={`${fieldId}-album`}>专辑</FieldLabel><Input id={`${fieldId}-album`} name="album" maxLength={300} disabled={pending} /></Field> : null}
      {kind === 'radio' ? <Field><FieldLabel htmlFor={`${fieldId}-channel`}>频道</FieldLabel><Input id={`${fieldId}-channel`} name="channel" maxLength={300} disabled={pending} /></Field> : null}
      <Field>
        <FieldLabel htmlFor={`${fieldId}-cover`}>{coverLabels[kind]}</FieldLabel>
        <FileInput id={`${fieldId}-cover`} name="cover" accept=".jpg,.jpeg,.png,.webp,.avif,.gif,.bmp,.heic,.heif" disabled={pending} />
      </Field>
      <Field>
        <FieldLabel htmlFor={`${fieldId}-media`}>{isAudio ? '音频文件' : '视频文件'}</FieldLabel>
        <FileInput id={`${fieldId}-media`} name="media" accept={Object.keys(formats).map((extension) => '.' + extension).join(',')}
          required disabled={pending} />
      </Field>
    </FieldGroup>
    {error ? <AdminNotice title="保存未完成" error>{error}</AdminNotice> : null}
    <DialogFooter>
      <Button type="submit" size="touch" disabled={pending}>
        {pending ? <LoaderCircleIcon data-icon="inline-start" className="animate-spin" /> : <SaveIcon data-icon="inline-start" />}
        {pending ? '正在上传' : '保存资料'}
      </Button>
      <Button type="button" variant="outline" size="touch" disabled={pending} onClick={onCancel}>取消</Button>
    </DialogFooter>
  </form>
}
