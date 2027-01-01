/** 本机与云端备份列表，以及创建、校验、导入和恢复操作。 */

import { useCallback, useEffect, useState } from 'react'
import { FolderOpenIcon, LoaderCircleIcon } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Dialog, DialogClose, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { Field, FieldDescription, FieldGroup, FieldLabel, FieldLegend, FieldSet } from '@/components/ui/field'
import { Input } from '@/components/ui/input'
import { RadioGroup, RadioGroupItem } from '@/components/ui/radio-group'
import { AdminNotice } from './admin-ui'
import { adminRequest, errorMessage } from './api'

const scopes = ['local', 'cloud'] as const
const scopeLabels = { local: '本机备份', cloud: '云端备份' }
const backupTime = new Intl.DateTimeFormat('zh-CN', { dateStyle: 'medium', timeStyle: 'short' })
type Scope = typeof scopes[number]
type Backup = { id: string; scope: Scope; created: number; files: number }
type Recovery = { backup_dir: string; is_custom_dir: boolean; backups: Backup[] }

export function BackupPanel() {
  const [recovery, setRecovery] = useState<Recovery | null>(null)
  const [readError, setReadError] = useState('')
  const [scope, setScope] = useState<Scope>('local')
  const [draft, setDraft] = useState<string | null>(null)
  const [pending, setPending] = useState('')
  const [notice, setNotice] = useState<{ title: string; detail?: string; error?: boolean } | null>(null)
  const [restoreTarget, setRestoreTarget] = useState<Backup | null>(null)
  const path = draft ?? recovery?.backup_dir ?? ''
  const changed = recovery !== null && path.trim() !== recovery.backup_dir
  const busy = Boolean(pending)

  const load = useCallback((signal?: AbortSignal) => adminRequest<Recovery>('/admin/recovery', undefined, signal)
    .then((settings) => {
      if (!signal?.aborted) {
        setRecovery(settings)
        setReadError('')
      }
    }).catch((reason: unknown) => {
      if (!signal?.aborted) setReadError(errorMessage(reason))
    }), [])

  useEffect(() => {
    const controller = new AbortController()
    void load(controller.signal)
    return () => controller.abort()
  }, [load])

  async function run(label: string, action: () => Promise<void>) {
    if (pending) return
    setPending(label)
    setNotice(null)
    try { await action() }
    catch (reason) { setNotice({ title: `${label}未完成`, detail: errorMessage(reason), error: true }) }
    finally { setPending('') }
  }

  function pickFolder() {
    return run('选择文件夹', async () => {
      const result = await adminRequest<{ cancelled: boolean; path: string }>('/admin/pick_directory', { title: '选择备份文件夹' }, undefined, 310_000)
      if (!result.cancelled) setDraft(result.path)
    })
  }

  async function saveFolder(next: string) {
    setRecovery(await adminRequest<Recovery>('/admin/backup_location', { path: next }))
    setReadError('')
    setDraft(null)
  }

  function saveLocation(next: string) {
    return run('保存备份位置', async () => {
      await saveFolder(next)
      setNotice({ title: '备份位置已保存' })
    })
  }

  function create() {
    if (!path.trim()) return
    return run('创建备份', async () => {
      if (changed) await saveFolder(path)
      const result = await adminRequest<{ id: string; files: number }>('/admin/backup', { scope }, undefined, null)
      setNotice({ title: `已创建${scopeLabels[scope]}，共 ${result.files} 个文件`, detail: `备份文件夹编号 ${result.id}` })
      await load()
    })
  }

  function verify(id: string) {
    return run('校验备份', async () => {
      const result = await adminRequest<{ files: number }>('/admin/verify_backup', { id }, undefined, null)
      setNotice({ title: `校验通过，共 ${result.files} 个文件` })
    })
  }

  function restore(backup: Backup) {
    setRestoreTarget(null)
    return run('恢复备份', async () => {
      const result = await adminRequest<{ restored: number }>('/admin/restore_backup', { id: backup.id }, undefined, null)
      setNotice({ title: `已恢复 ${result.restored} 个文件` })
      await load()
    })
  }

  return <section aria-labelledby="admin-backup-heading" className="max-w-2xl">
    <h2 id="admin-backup-heading" className="mb-4 text-base font-medium">备份与恢复</h2>
    {readError ? <>
      <AdminNotice title="备份列表读取失败" error>{readError}</AdminNotice>
      <Button type="button" variant="outline" size="touch" disabled={busy} onClick={() => void run('读取备份', () => load())}>
        {pending === '读取备份' ? '正在读取…' : '重新读取'}
      </Button>
    </> : !recovery ? <p className="admin-help" role="status">正在读取备份位置和记录…</p> : null}
    {recovery ? <>
      <form onSubmit={(event) => { event.preventDefault(); void create() }}>
        <FieldGroup>
          <FieldSet disabled={busy}>
            <FieldLegend id="backup-scope-label" variant="label">备份范围</FieldLegend>
            <RadioGroup value={scope} onValueChange={(value) => setScope(value as Scope)} aria-labelledby="backup-scope-label"
              aria-describedby="backup-scope-help" disabled={busy} className="flex flex-wrap gap-x-6 gap-y-3">
              {scopes.map((item) => <Field key={item} orientation="horizontal" className="w-auto">
                <RadioGroupItem id={`backup-${item}`} value={item} /><FieldLabel htmlFor={`backup-${item}`}>{scopeLabels[item]}</FieldLabel>
              </Field>)}
            </RadioGroup>
            <FieldDescription id="backup-scope-help">{scope === 'local' ? '备份本机索引（含正文）、图片、音频、视频和密钥环。' : '把已配置的 B2 或 R2 桶中的图片、音频、视频和权限记录保存到下方文件夹。'}</FieldDescription>
          </FieldSet>
          <Field data-disabled={busy}>
            <FieldLabel htmlFor="backup-path">备份位置</FieldLabel>
            <div className="flex flex-wrap items-center gap-2">
              <Input id="backup-path" className="h-11 min-w-40 flex-1" value={path} onChange={(event) => setDraft(event.target.value)}
                aria-describedby="backup-path-help" autoComplete="off" spellCheck={false} required disabled={busy} />
              <Button type="button" variant="outline" size="touch" disabled={busy} onClick={() => void pickFolder()}>
                <FolderOpenIcon data-icon="inline-start" />选择文件夹
              </Button>
            </div>
            <FieldDescription id="backup-path-help">两种备份共用此目录。自定义位置请选择项目目录之外的文件夹。</FieldDescription>
          </Field>
          <div className="admin-form-actions">
            <Button type="submit" size="touch" disabled={busy || !path.trim()}>创建备份</Button>
            {changed ? <Button type="button" variant="outline" size="touch" disabled={busy || !path.trim()} onClick={() => void saveLocation(path)}>保存位置</Button> : null}
            {recovery.is_custom_dir || changed ? <Button type="button" variant="ghost" size="touch" disabled={busy} onClick={() => void saveLocation('')}>使用默认位置</Button> : null}
          </div>
        </FieldGroup>
      </form>
      {pending ? <p role="status" className="admin-help flex items-center gap-2"><LoaderCircleIcon className="size-4 animate-spin" aria-hidden="true" />正在{pending}…</p> : null}
      {notice ? <AdminNotice title={notice.title} error={notice.error}>{notice.detail}</AdminNotice> : null}
      <section aria-labelledby="backup-records-heading" className="mt-6">
        <h3 id="backup-records-heading" className="text-sm font-medium">当前目录的备份</h3>
        {changed ? <p className="admin-help wrap-anywhere">记录来自已保存的目录 {recovery.backup_dir}</p> : null}
        {recovery.backups.length ? <ul className="divide-y divide-border">
          {recovery.backups.map((backup) => <li key={backup.id} className="flex flex-wrap items-center justify-between gap-2 py-3">
            <div className="min-w-0">
              <p className="text-sm font-medium" title={backup.id}>{scopeLabels[backup.scope]}</p>
              <p className="text-xs text-muted-foreground">{backupTime.format(backup.created * 1000)} · {backup.files} 个文件</p>
            </div>
            <div className="flex flex-wrap gap-2">
              <Button type="button" size="touch" variant="outline" disabled={busy} onClick={() => void verify(backup.id)}>校验</Button>
              <Button type="button" size="touch" variant="outline" disabled={busy} onClick={() => setRestoreTarget(backup)}>恢复备份</Button>
            </div>
          </li>)}
        </ul> : <p className="admin-help">此目录尚无备份。</p>}
      </section>
    </> : null}
    <Dialog open={Boolean(restoreTarget)} onOpenChange={(open) => { if (!open) setRestoreTarget(null) }}>
      <DialogContent showCloseButton={false}>
        <DialogHeader>
          <DialogTitle>恢复{restoreTarget?.scope === 'cloud' ? '云端' : '本机'}备份</DialogTitle>
          <DialogDescription>{restoreTarget?.scope === 'cloud'
            ? '将用此备份恢复云端文件，移除备份后新增的对象。恢复前会备份当前云端资料。'
            : '将用此备份恢复本机文件，备份后新增的文件会移入回收区。恢复前会备份当前本机资料。'}</DialogDescription>
        </DialogHeader>
        <DialogFooter>
          <DialogClose render={<Button type="button" variant="outline" size="touch" />}>取消</DialogClose>
          <Button type="button" variant="destructive" size="touch" disabled={!restoreTarget || busy} onClick={() => { if (restoreTarget) void restore(restoreTarget) }}>确认恢复</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  </section>
}
