/** 后台查看清理结果，并从回收区恢复或永久清除照片。 */

import { useState } from 'react'
import { LoaderCircleIcon } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Dialog, DialogClose, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle, DialogTrigger } from '@/components/ui/dialog'
import { adminRequest, errorMessage } from './api'
import { AdminNotice } from './admin-ui'

const failureTitles = { clean: '清理未完成', restore: '恢复未完成' }
type Action = keyof typeof failureTitles

export function ImageCleanup({ emptyingTrash, onEmptyTrash }: { emptyingTrash: boolean; onEmptyTrash: () => void }) {
  const [pending, setPending] = useState<Action | null>(null)
  const [notice, setNotice] = useState<{ title: string; error?: string } | null>(null)
  const busy = pending !== null || emptyingTrash

  async function run(action: Action, perform: () => Promise<string>) {
    if (busy) return
    setPending(action)
    setNotice(null)
    try {
      setNotice({ title: await perform() })
    } catch (reason) {
      setNotice({ title: failureTitles[action], error: errorMessage(reason) })
    } finally {
      setPending(null)
    }
  }

  function clean(permanent: boolean) {
    return run('clean', async () => {
      const path = permanent ? '/admin/delete_unused_images' : '/admin/clean_unused_images'
      const { deleted_files_count: count } = await adminRequest<{ deleted_files_count: number }>(path, {})
      if (!count) return '没有未引用的图片'
      return permanent ? `已永久删除 ${count} 个图片文件` : `已将 ${count} 个图片文件移入回收区`
    })
  }

  function restore() {
    return run('restore', async () => {
      const { restored, skipped } = await adminRequest<{ restored: number; skipped: number }>('/admin/restore_cleaned_images', {})
      if (skipped) return `已恢复 ${restored} 个图片文件，跳过 ${skipped} 个原路径已占用或受保护的文件`
      return restored ? `已恢复 ${restored} 个图片文件` : '回收区没有可恢复的图片'
    })
  }

  return <div className="max-w-xl" aria-busy={pending !== null}>
    <div className="admin-form-actions">
      <Dialog>
        <DialogTrigger render={<Button type="button" size="touch" disabled={busy} />}>
          {pending === 'clean' ? <LoaderCircleIcon data-icon="inline-start" className="animate-spin" /> : null}
          {pending === 'clean' ? '正在清理' : '清理未引用图片'}
        </DialogTrigger>
        <DialogContent showCloseButton={false}>
          <DialogHeader>
            <DialogTitle>清理未引用图片</DialogTitle>
            <DialogDescription>请选择清理方式。直接删除的图片将无法从回收区恢复。</DialogDescription>
          </DialogHeader>
          <DialogFooter className="flex-col">
            <DialogClose onClick={() => void clean(false)} render={<Button size="touch" />}>移入回收区</DialogClose>
            <DialogClose render={<Button variant="outline" size="touch" />}>不清了</DialogClose>
            <DialogClose onClick={() => void clean(true)} render={<Button variant="destructive-link" size="touch" />}>直接删除</DialogClose>
          </DialogFooter>
        </DialogContent>
      </Dialog>
      <Button type="button" variant="outline" size="touch" disabled={busy} onClick={() => void restore()}>
        {pending === 'restore' ? '正在恢复' : '恢复已清理图片'}
      </Button>
      <Button type="button" variant="destructive-link" size="touch" disabled={busy} onClick={() => { setNotice(null); onEmptyTrash() }}>
        清空回收区
      </Button>
    </div>
    {notice ? <AdminNotice title={notice.title} error={Boolean(notice.error)}>{notice.error}</AdminNotice> : null}
  </div>
}
