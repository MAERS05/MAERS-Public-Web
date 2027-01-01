/** 在所选相册中批量上传，独立记录每个文件的失败与重试。 */

import { useEffect, useRef, useState, type ReactNode } from 'react'
import { CheckIcon, ImagePlusIcon, LoaderCircleIcon, RefreshCwIcon } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { photoStorageAlbum } from '@/lib/gallery-types'
import { errorMessage } from './api'
import { useCollectionBackend } from './collection-backend'
import { AdminIconButton } from './admin-ui'

type UploadRow = { file: File; state: 'waiting' | 'uploading' | 'done' | 'error'; message: string }
const accepted = '.jpg,.jpeg,.png,.webp,.avif,.gif,.bmp,.heic,.heif'

export function PhotoUpload({ categoryId, disabled, onUploaded, onBusy, children }: {
  categoryId?: string; disabled: boolean; onUploaded: () => void; onBusy: (busy: boolean) => void
  children: ReactNode
}) {
  const { online, uploadPhoto } = useCollectionBackend()
  // Android 的系统照片选择器可能截断 JPEG。普通文件选择器交由下方的扩展名校验筛选图片。
  const useFilePicker = online && /Android/i.test(navigator.userAgent)
  const picker = useRef<HTMLInputElement>(null)
  const working = useRef(false)
  const [rows, setRows] = useState<UploadRow[]>([])
  const [pending, setPending] = useState(false)
  const completed = rows.filter((row) => row.state === 'done').length
  const failed = rows.filter((row) => row.state === 'error')
  useEffect(() => {
    if (!pending) return
    const warn = (event: BeforeUnloadEvent) => { event.preventDefault(); event.returnValue = '' }
    window.addEventListener('beforeunload', warn)
    return () => window.removeEventListener('beforeunload', warn)
  }, [pending])

  async function start(files: File[]) {
    if (!files.length || working.current || disabled) return
    working.current = true
    setPending(true); onBusy(true)
    setRows(files.map((file) => ({ file, state: 'waiting', message: '等待上传' })))
    const update = (index: number, state: UploadRow['state'], message: string) => setRows((current) => current.map((row, position) => position === index ? { ...row, state, message } : row))
    let succeeded = false
    try {
      for (const [index, file] of files.entries()) {
        if (!/\.(jpe?g|png|webp|avif|gif|bmp|heic|heif)$/i.test(file.name)) {
          update(index, 'error', '请选择支持的图片格式'); continue
        }
        update(index, 'uploading', online ? '上传到云端…' : '上传并生成预览图…')
        try {
          const value = await uploadPhoto(file, photoStorageAlbum, { categoryId })
          const message = online ? '已保存为云端草稿' : value.msg === 'duplicate_found' ? '已存在，已保留原照片' : '已上传'
          update(index, 'done', message)
          succeeded = true
        } catch (reason) { update(index, 'error', errorMessage(reason)) }
      }
    } finally {
      working.current = false; setPending(false); onBusy(false)
      if (succeeded) onUploaded()
    }
  }

  return <div>
    <div className="flex flex-wrap items-center gap-3">
      {children}
      <input ref={picker} type="file" multiple accept={useFilePicker ? undefined : accepted} className="sr-only" tabIndex={-1}
        onChange={(event) => { const files = Array.from(event.target.files || []); event.target.value = ''; void start(files) }} />
      <AdminIconButton variant="outline" label={pending ? `正在上传 ${completed} / ${rows.length}` : '上传图片'}
        className="ml-auto" disabled={disabled || pending} onClick={() => picker.current?.click()}>
        {pending ? <LoaderCircleIcon data-icon="inline-start" className="animate-spin" /> : <ImagePlusIcon data-icon="inline-start" />}
      </AdminIconButton>
    </div>
    {online ? <p className="mt-2 text-sm text-muted-foreground">手机浏览器上传可能因系统隐私安全保护导致本地合并时无法识别地点。</p> : null}
    {rows.length ? <><ul className="admin-photo-upload-list" aria-live="polite">{rows.map((row, index) => <li key={index} data-state={row.state}><span>{row.file.name}</span><small>{row.state === 'uploading' ? <LoaderCircleIcon className="animate-spin" aria-hidden="true" /> : row.state === 'done' ? <CheckIcon aria-hidden="true" /> : null}{row.message}</small></li>)}</ul>{!pending && failed.length ? <Button type="button" variant="ghost" size="sm" disabled={disabled} onClick={() => void start(failed.map((row) => row.file))}><RefreshCwIcon data-icon="inline-start" />重试失败的 {failed.length} 张</Button> : null}</> : null}
  </div>
}
