/** 编辑类别封面来源和裁切位置，保存前支持本地预览。 */

import { useEffect, useRef, useState, type KeyboardEvent, type PointerEvent } from 'react'
import { CheckIcon, LoaderCircleIcon, SaveIcon } from 'lucide-react'
import { CategoryCover } from '@/components/category-cover'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle, DialogTrigger } from '@/components/ui/dialog'
import type { CategoryResource, CoverPosition } from '@/lib/resource-categories'
import { AdminImage, AdminNotice } from './admin-ui'
import { errorMessage } from './api'
import { useCollectionBackend } from './collection-backend'

type CoverItem = CategoryResource & { title: string }
export type CoverUpdate = { coverPosition?: CoverPosition | null; coverItemId?: string; storedCover?: string; image?: string | null }
type CoverDraft = { coverItemId: string } | { storedCover: string } | { file: File; url: string } | { reset: true }
type CoverDrag = {
  pointerId: number; clientX: number; clientY: number; position: CoverPosition
  overflow: { width: number; height: number }
}

const imageLimit = 10 * 1024 * 1024
const centered: CoverPosition = { x: 50, y: 50 }
const arrowOffsets: Partial<Record<string, CoverPosition>> = {
  ArrowLeft: { x: -5, y: 0 }, ArrowRight: { x: 5, y: 0 }, ArrowUp: { x: 0, y: -5 }, ArrowDown: { x: 0, y: 5 },
}

function coverOverflow(frame: HTMLElement) {
  const image = frame.querySelector('img')
  if (!image?.naturalWidth || !image.naturalHeight) return
  const { width, height } = image.getBoundingClientRect()
  const scale = Math.max(width / image.naturalWidth, height / image.naturalHeight)
  const horizontal = image.naturalWidth * scale - width
  const vertical = image.naturalHeight * scale - height
  return { width: horizontal > 0.5 ? horizontal : 0, height: vertical > 0.5 ? vertical : 0 }
}

function percent(value: number) {
  return Math.round(Math.max(0, Math.min(100, value)) * 10) / 10
}

function encodeImage(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => {
      const value = typeof reader.result === 'string' ? reader.result.split(',')[1] : undefined
      if (value) resolve(value)
      else reject(new Error('无法读取封面图片。'))
    }
    reader.onerror = () => reject(new Error('无法读取封面图片。'))
    reader.readAsDataURL(file)
  })
}

function CoverOption({ src, name, selected, onChoose }: {
  src?: string | null; name: string; selected: boolean; onChoose: () => void
}) {
  return <Button type="button" variant="media" size="media" className="admin-album-option"
    aria-label={`选择 ${name} 的图片`} aria-pressed={selected} onClick={onChoose}>
    <AdminImage src={src ?? null} alt="" />
    {selected ? <Badge variant="secondary" className="admin-album-option-selected"><CheckIcon data-icon="inline-start" />已选</Badge> : null}
  </Button>
}

export function CategoryCoverEditor({ title, items, coverItemId, coverPosition, customCover, defaultCover, saving, onSaving, onDirty, onCancel, onSave }: {
  title: string; items: readonly CoverItem[]; coverItemId?: string; coverPosition?: CoverPosition; customCover: string | null; defaultCover?: string
  saving: boolean; onSaving: (saving: boolean) => void; onDirty: (dirty: boolean) => void
  onCancel: () => void; onSave: (update: CoverUpdate) => Promise<void>
}) {
  const { request: adminRequest, image: adminImageUrl, cover: categoryCoverUrl } = useCollectionBackend()
  const [picking, setPicking] = useState(false)
  const [stored, setStored] = useState<{ covers: string[] } | { error: string } | null>(null)
  const [draft, setDraft] = useState<CoverDraft | null>(null)
  const [positionDraft, setPositionDraft] = useState<CoverPosition>()
  const [error, setError] = useState('')
  const [message, setMessage] = useState('')
  const upload = useRef<HTMLInputElement>(null)
  const drag = useRef<CoverDrag | null>(null)
  const options = items.filter(({ cover }) => Boolean(cover))
  const selectedId = draft ? ('coverItemId' in draft ? draft.coverItemId : undefined) : coverItemId
  const selectedCover = draft ? ('storedCover' in draft ? draft.storedCover : undefined) : customCover
  const selected = options.find(({ id }) => id === selectedId)
  const uploadUrl = draft && 'url' in draft ? draft.url : undefined
  const preview = uploadUrl ?? categoryCoverUrl(selectedCover) ?? selected?.cover ?? defaultCover
  const basePosition = draft ? centered : coverPosition ?? centered
  const position = positionDraft ?? basePosition
  const dirty = draft !== null || positionDraft !== undefined
  useEffect(() => { onDirty(dirty) }, [dirty, onDirty])
  useEffect(() => () => { if (uploadUrl) URL.revokeObjectURL(uploadUrl) }, [uploadUrl])
  useEffect(() => {
    if (!picking) return
    const controller = new AbortController()
    adminRequest<{ covers: string[] }>('/catalog/resource-category-covers', undefined, controller.signal)
      .then((result) => { if (!controller.signal.aborted) setStored(result) })
      .catch((reason) => { if (!controller.signal.aborted) setStored({ error: errorMessage(reason) }) })
    return () => controller.abort()
  }, [adminRequest, picking])
  useEffect(() => {
    if (!dirty) return
    const warn = (event: BeforeUnloadEvent) => { event.preventDefault(); event.returnValue = '' }
    window.addEventListener('beforeunload', warn)
    return () => window.removeEventListener('beforeunload', warn)
  }, [dirty])

  function change(next: CoverDraft | null) {
    setDraft(next)
    setPositionDraft(undefined)
    setError('')
    setMessage('')
  }

  function moveTo(x: number, y: number) {
    const next = { x: percent(x), y: percent(y) }
    setPositionDraft(next.x === basePosition.x && next.y === basePosition.y ? undefined : next)
    setError('')
    setMessage('')
  }

  function startDrag(event: PointerEvent<HTMLDivElement>) {
    if (saving || !event.isPrimary || event.button !== 0) return
    const overflow = coverOverflow(event.currentTarget)
    if (!overflow || !(overflow.width || overflow.height)) return
    const { pointerId, clientX, clientY } = event
    event.currentTarget.setPointerCapture(pointerId)
    drag.current = { pointerId, clientX, clientY, position, overflow }
  }

  function moveDrag(event: PointerEvent<HTMLDivElement>) {
    const start = drag.current
    if (saving || !start || event.pointerId !== start.pointerId) return
    // Object position is a percentage of the image area that extends beyond the frame.
    const dx = start.overflow.width ? (event.clientX - start.clientX) / start.overflow.width * 100 : 0
    const dy = start.overflow.height ? (event.clientY - start.clientY) / start.overflow.height * 100 : 0
    moveTo(start.position.x - dx, start.position.y - dy)
  }

  function moveWithKeys(event: KeyboardEvent<HTMLDivElement>) {
    const offset = arrowOffsets[event.key]
    if (saving || !offset) return
    const overflow = coverOverflow(event.currentTarget)
    if (!overflow || !(offset.x && overflow.width || offset.y && overflow.height)) return
    event.preventDefault()
    moveTo(position.x + offset.x, position.y + offset.y)
  }

  function choose(next: CoverDraft) {
    change(next)
    setPicking(false)
  }

  function chooseFile(file: File | undefined) {
    if (!file) return
    if (file.size > imageLimit) { setError('请选择不超过 10 MB 的图片。'); setMessage(''); return }
    change({ file, url: URL.createObjectURL(file) })
  }

  async function save() {
    if (!dirty || saving) return
    onSaving(true)
    setError(''); setMessage('')
    try {
      const source = !draft ? {} : 'coverItemId' in draft || 'storedCover' in draft ? draft
        : { image: 'file' in draft ? await encodeImage(draft.file) : null }
      const nextPosition = position.x === centered.x && position.y === centered.y ? null : position
      await onSave({ ...source, coverPosition: positionDraft ? nextPosition : undefined })
      change(null)
      setMessage('封面已保存。')
    } catch (reason) { setError(errorMessage(reason)) }
    finally { onSaving(false) }
  }

  return <Dialog open={picking} onOpenChange={(open) => { if (open) setStored(null); setPicking(open) }}>
    <form className="flex min-w-0 flex-col gap-5" onSubmit={(event) => { event.preventDefault(); void save() }}>
      <div className="admin-album-editor admin-album-cover-width">
        <div className="admin-form-actions">
          <DialogTrigger render={<Button type="button" variant="outline" size="touch" disabled={saving} />}>
            选择封面
          </DialogTrigger>
          <input ref={upload} type="file" accept="image/*" hidden disabled={saving}
            onChange={(event) => { chooseFile(event.currentTarget.files?.[0]); event.currentTarget.value = '' }} />
          <Button type="button" variant="outline" size="touch" disabled={saving} onClick={() => upload.current?.click()}>自定义封面</Button>
          {customCover || coverItemId || coverPosition ? <Button type="button" variant="ghost" size="touch" disabled={saving}
            onClick={() => change({ reset: true })}>恢复默认封面</Button> : null}
          {dirty ? <Button type="button" variant="ghost" size="touch" disabled={saving} onClick={() => change(null)}>放弃修改</Button> : null}
        </div>
        <div className="space-y-2">
          <div key={preview} className={preview && !saving
            ? 'touch-none cursor-grab rounded-[10px] select-none outline-offset-4 focus-visible:outline focus-visible:outline-ring active:cursor-grabbing'
            : undefined}
            role={preview ? 'group' : undefined} aria-label={preview ? '调整封面显示区域，可使用方向键' : undefined}
            tabIndex={preview && !saving ? 0 : undefined}
            onDragStart={(event) => event.preventDefault()} onPointerDown={startDrag} onPointerMove={moveDrag}
            onLostPointerCapture={(event) => { if (event.pointerId === drag.current?.pointerId) drag.current = null }}
            onKeyDown={moveWithKeys}>
            <CategoryCover sources={preview ? [adminImageUrl(preview)] : []} position={position} />
          </div>
          {preview ? <p className="admin-help">图片超出预览框时，可拖动调整显示区域。</p> : null}
        </div>
        {error ? <AdminNotice title="封面未能保存" error>{error}</AdminNotice> : null}
        {message ? <p className="admin-help" role="status">{message}</p> : null}
      </div>
      <DialogFooter className="flex-row">
        <div className="admin-album-cover-width flex flex-wrap justify-end gap-2">
          <Button type="submit" size="touch" disabled={!dirty || saving}>
            {saving ? <LoaderCircleIcon data-icon="inline-start" className="animate-spin" /> : <SaveIcon data-icon="inline-start" />}
            {saving ? '正在保存' : '保存封面'}
          </Button>
          <Button type="button" variant="outline" size="touch" disabled={saving} onClick={onCancel}>取消</Button>
        </div>
      </DialogFooter>
    </form>
      <DialogContent className="admin-album-dialog sm:max-w-3xl">
      <DialogHeader><DialogTitle>选择封面</DialogTitle><DialogDescription className="wrap-anywhere">{title}</DialogDescription></DialogHeader>
      <div className="admin-dialog-scroll admin-album-picker-scroll" role="region" aria-label="封面图片" tabIndex={0}>
        <section className="space-y-3">
          <h3 className="font-medium">类别内图片</h3>
          {options.length ? <div className="admin-album-picker">
            {options.map(({ id, title, cover }) => <CoverOption key={id} src={cover} name={title}
              selected={selectedId === id} onChoose={() => choose({ coverItemId: id })} />)}
          </div> : <p className="admin-help">当前类别没有可用的图片。</p>}
        </section>
        <section className="mt-4 space-y-3">
          <h3 className="font-medium">已存自定义封面</h3>
          {!stored ? <p className="admin-help" role="status">正在读取自定义封面…</p>
            : 'error' in stored ? <AdminNotice title="无法读取自定义封面" error>{stored.error}</AdminNotice>
            : stored.covers.length ? <div className="admin-album-picker">
              {stored.covers.map((name) => <CoverOption key={name} src={categoryCoverUrl(name)} name={name}
                selected={selectedCover === name} onChoose={() => choose({ storedCover: name })} />)}
            </div> : <p className="admin-help">暂无已存的自定义封面。</p>}
        </section>
      </div>
    </DialogContent>
  </Dialog>
}
