/** 云端连接、待合并草稿、本机合并和存储发布的操作入口。 */

import { useCallback, useEffect, useId, useRef, useState, type Dispatch, type FormEvent, type SetStateAction } from 'react'
import { CloudIcon, LoaderCircleIcon, RefreshCwIcon, Trash2Icon } from 'lucide-react'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { Field, FieldGroup, FieldLabel } from '@/components/ui/field'
import { Input } from '@/components/ui/input'
import { AdminError, adminRequest, errorMessage, type StorageProgress } from './api'
import { AdminNotice } from './admin-ui'
import { collectionDraft, cloudScopes, draftLabel, resourceDraft } from './cloud-library'
import { CloudStorageSettings } from './cloud-storage-settings'
import { CloudSyncGuide } from './cloud-sync-guide'
import { acknowledgeRelayItem, canMergeRelay, connectRelay, isPrivateResourceDraft, mergeRelayItem, pullRelay, relayEndpoint,
  type ConnectedRelay, type RelayItem, type RelayQueue } from './cloud-relay'
import { appendDiscardedDraft, canAutoDiscard, canDiscard, draftFailure, readDiscardedDrafts, writeDiscardedDrafts,
  type DiscardedDraftReason, type DiscardedDraftRecord, type DraftFailure } from './discarded-draft-history'
import { forgetRelay, readSavedRelay, rememberRelay } from './saved-relay'
import { privateDraftLabel, type CloudPrivateContent } from './cloud-private-content'
import { StoragePauseButton } from './storage-pause-button'

type StudioProgress = { active: number; operation?: StorageProgress; storageSync?: StorageProgress | null; storagePaused?: boolean }
type DraftEntry = { item: RelayItem; label: string; failure?: DraftFailure }
type FailedDraft = DraftEntry & { failure: DraftFailure }
type PendingAction = 'refresh' | 'merge' | 'storage' | 'disconnect' | { discardKey: string }

function failureText(failure: DraftFailure) {
  return `HTTP ${failure.status} · ${failure.message}`
}

function ConnectCloud({ onConnect }: { onConnect: (value: ConnectedRelay, remembered: boolean) => void }) {
  const id = useId()
  const [endpoint, setEndpoint] = useState(relayEndpoint)
  const [pending, setPending] = useState(false)
  const [error, setError] = useState('')

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (pending) return
    const key = String(new FormData(event.currentTarget).get('key') ?? '')
    setPending(true); setError('')
    try {
      const connection = await connectRelay(endpoint, key)
      const queue = await pullRelay(connection)
      const remembered = await rememberRelay(connection).then(() => true, () => false)
      onConnect({ connection, queue }, remembered)
    } catch (reason) { setError(errorMessage(reason)) }
    finally { setPending(false) }
  }

  return <form className="grid max-w-lg gap-4" onSubmit={(event) => void submit(event)}>
    <FieldGroup>
      <Field><FieldLabel htmlFor={`${id}-endpoint`}>同步 Worker 地址</FieldLabel>
        <Input id={`${id}-endpoint`} type="url" value={endpoint} disabled={pending} required placeholder="https://你的站点域名"
          onChange={(event) => setEndpoint(event.target.value)} /></Field>
      <Field><FieldLabel htmlFor={`${id}-key`}>同步密钥</FieldLabel>
        <Input id={`${id}-key`} type="password" name="key" autoComplete="current-password" readOnly={pending} required /></Field>
    </FieldGroup>
    {error ? <AdminNotice title="连接未完成" error>{error}</AdminNotice> : null}
    <Button type="submit" size="touch" className="justify-self-start" disabled={pending}>
      <CloudIcon data-icon="inline-start" />{pending ? '正在连接…' : '连接云端同步'}
    </Button>
  </form>
}

function DraftList({ queue, openLabel, disabled, deletingKey, onDelete }: {
  queue: RelayQueue; openLabel: (item: RelayItem) => Promise<string | null>
  disabled: boolean; deletingKey: string | null; onDelete: (draft: DraftEntry) => void
}) {
  const [openedLabels, setOpenedLabels] = useState<Record<string, string>>({})
  useEffect(() => {
    let cancelled = false
    void Promise.all(queue.items.filter(isPrivateResourceDraft).map(async (item) => [item.key, await openLabel(item)] as const))
      .then((entries) => {
        if (cancelled) return
        const labels: Record<string, string> = {}
        for (const [key, label] of entries) if (label) labels[key] = label
        setOpenedLabels(labels)
      })
    return () => { cancelled = true }
  }, [queue, openLabel])
  if (!queue.items.length) return <p className="text-sm text-muted-foreground" role="status">暂无待合并草稿。</p>
  return <details className="rounded-xl border bg-card p-3">
    <summary className="cursor-pointer text-sm font-medium">待合并草稿（{queue.items.length}）</summary>
    <ul className="mt-3 grid max-h-64 overflow-y-auto divide-y">
      {queue.items.map((item) => {
        const action = collectionDraft(item)
        const draft = action ?? resourceDraft(item)
        const path = action?.payload.path ?? item.data.data.path
        const preview = typeof path === 'string' ? queue.media[path] : undefined
        const label = openedLabels[item.key] ?? draftLabel(item)
        const deleting = deletingKey === item.key
        return <li key={item.key} className="flex min-w-0 items-center gap-2 py-2 text-sm">
          {preview ? <img src={preview} alt="" className="size-10 shrink-0 rounded-md object-cover" loading="lazy" referrerPolicy="no-referrer" /> : null}
          <span className="min-w-0 flex-1 truncate" title={label}>{label}</span>
          <Badge variant="outline">{draft ? cloudScopes[draft.scope] : '加密'}</Badge>
          <Button type="button" variant="destructive-link" size="icon-touch" disabled={disabled}
            title={`删除草稿「${label}」`} aria-label={`删除草稿「${label}」`}
            aria-busy={deleting} onClick={() => onDelete({ item, label })}>
            {deleting ? <LoaderCircleIcon data-icon="inline-start" className="animate-spin" /> : <Trash2Icon data-icon="inline-start" />}
          </Button>
        </li>
      })}
    </ul>
  </details>
}

function DiscardHistory({ records, onClear }: { records: readonly DiscardedDraftRecord[]; onClear: () => void }) {
  if (!records.length) return null
  return <details className="rounded-xl border bg-card p-3">
    <summary className="cursor-pointer text-sm font-medium">已丢弃草稿记录（{records.length}）</summary>
    <div className="mt-3 flex flex-col gap-3">
      <ul className="grid max-h-64 divide-y overflow-y-auto">
        {records.map((record) => <li key={record.id} className="flex min-w-0 items-start gap-3 py-2 text-sm">
          <span className="flex min-w-0 flex-1 flex-col gap-0.5">
            <span className="truncate" title={record.label}>{record.label}</span>
            <span className="text-xs text-muted-foreground">{record.scope} · {new Date(record.discardedAt).toLocaleString('zh-CN', { hour12: false })}</span>
            {record.failure ? <span className="wrap-anywhere text-muted-foreground">{failureText(record.failure)}</span> : null}
          </span>
          <Badge variant="outline">{record.reason === 'manual' ? '手动丢弃' : '合并时丢弃'}</Badge>
        </li>)}
      </ul>
      <Button type="button" variant="ghost" size="sm" className="justify-self-start" onClick={onClear}>清空记录</Button>
    </div>
  </details>
}

export function CloudSync({ connected, setConnected, localReady, visible, privateContent }: {
  connected: ConnectedRelay | null; setConnected: Dispatch<SetStateAction<ConnectedRelay | null>>; localReady: boolean; visible: boolean
  privateContent?: CloudPrivateContent
}) {
  const [pending, setPending] = useState<PendingAction | null>(null)
  const [restoring, setRestoring] = useState(true)
  const [retrySaved, setRetrySaved] = useState(false)
  const [restoreAttempt, setRestoreAttempt] = useState(0)
  const [storageProgress, setStorageProgress] = useState<StorageProgress | null>(null)
  const [storagePaused, setStoragePaused] = useState(false)
  const storagePending = pending === 'storage'
  const storageRunning = localReady && (storagePending || storageProgress !== null)
  const busy = pending !== null || storageRunning
  const deletingKey = pending && typeof pending === 'object' ? pending.discardKey : null
  const [message, setMessage] = useState('')
  const [problem, setProblem] = useState('')
  const [failed, setFailed] = useState<FailedDraft | null>(null)
  const [confirmDiscard, setConfirmDiscard] = useState<DraftEntry | null>(null)
  const mergedTotal = useRef(0)
  const skippedTotal = useRef(0)
  const discardedTotal = useRef(0)
  const [discardedDrafts, setDiscardedDrafts] = useState<DiscardedDraftRecord[]>(() => readDiscardedDrafts())

  useEffect(() => { writeDiscardedDrafts(discardedDrafts) }, [discardedDrafts])

  function recordDiscardedDraft({ item, label, failure }: DraftEntry, reason: DiscardedDraftReason) {
    const draft = resourceDraft(item) ?? collectionDraft(item)
    const scope = draft ? cloudScopes[draft.scope] : isPrivateResourceDraft(item) ? '加密资料' : '云端草稿'
    setDiscardedDrafts((current) => appendDiscardedDraft(current, {
      id: item.data.requestId,
      key: item.key,
      label: label.slice(0, 500),
      scope,
      discardedAt: Date.now(),
      reason,
      failure,
    }))
  }

  const openLabel = useCallback(async (item: RelayItem): Promise<string | null> => {
    if (!isPrivateResourceDraft(item)) return null
    if (privateContent) return await privateDraftLabel(item, privateContent)
    if (!localReady) return null
    const { group, enc } = item.data.data
    if (typeof group !== 'string' || typeof enc !== 'string') return null
    try {
      const { draft } = await adminRequest<{ draft: Record<string, unknown> }>('/crypto/private-draft', { group, enc })
      const opened = { ...item, data: { ...item.data, action: 'save', data: draft } }
      return collectionDraft(opened) || resourceDraft(opened) ? draftLabel(opened) : null
    } catch { return null }
  }, [privateContent, localReady])

  useEffect(() => {
    const controller = new AbortController()
    void readSavedRelay().catch(() => null)
      .then(async (connection) => {
        if (!connection || controller.signal.aborted) return
        try {
          const queue = await pullRelay(connection, controller.signal)
          if (!controller.signal.aborted) setConnected({ connection, queue })
        } catch (reason) {
          if (controller.signal.aborted) return
          if (reason instanceof AdminError && reason.status === 401) {
            await forgetRelay().catch(() => undefined)
            if (!controller.signal.aborted) setProblem('保存的同步密钥已失效，请重新连接。')
          } else {
            setRetrySaved(true)
            setProblem(errorMessage(reason))
          }
        }
      }).finally(() => { if (!controller.signal.aborted) setRestoring(false) })
    return () => controller.abort()
  }, [restoreAttempt, setConnected])

  useEffect(() => {
    if (!localReady || !visible) return
    const controller = new AbortController()
    let timer: number
    let following = storagePending
    async function poll() {
      try {
        const status = await adminRequest<StudioProgress>('/studio/status', undefined, controller.signal, 4000)
        if (controller.signal.aborted) return
        setStoragePaused(Boolean(status.storagePaused))
        following = storagePending || (status.storageSync === undefined ? status.active > 0 : Boolean(status.storageSync))
        setStorageProgress((previous) => {
          if (status.storageSync !== undefined) return status.storageSync
          if (!status.active) return null
          const operation = status.operation
          const message = operation?.message
          if (message === '正在同步照片到对应存储桶' || message === '正在清理照片原存储位置'
            || (storagePending && message === '正在同步图片')) return operation ?? null
          return previous
        })
      } catch { /* 下一次轮询仍可读取本机任务。 */ }
      if (following && !controller.signal.aborted) timer = window.setTimeout(() => void poll(), 1000)
    }
    void poll()
    return () => { controller.abort(); window.clearTimeout(timer) }
  }, [localReady, visible, storagePending])

  async function disconnect() {
    setPending('disconnect'); setProblem(''); setMessage(''); setFailed(null)
    try {
      await forgetRelay()
    } catch {
      setProblem('本次已断开，浏览器未能清除保存的密钥。')
    } finally {
      setRetrySaved(false)
      setConnected(null)
      setPending(null)
    }
  }

  async function refresh() {
    if (!connected || busy) return
    setPending('refresh'); setProblem(''); setMessage(''); setFailed(null)
    try {
      const queue = await pullRelay(connected.connection)
      setConnected((current) => current === connected ? { connection: connected.connection, queue } : current)
    }
    catch (reason) { setProblem(errorMessage(reason)) }
    finally { setPending(null) }
  }

  function mergeSummary() {
    const parts: string[] = []
    if (mergedTotal.current) parts.push(`已合并 ${mergedTotal.current} 项到本机`)
    if (skippedTotal.current) parts.push(`跳过 ${skippedTotal.current} 张重复上传的照片`)
    if (discardedTotal.current) parts.push(`本轮自动丢弃 ${discardedTotal.current} 项问题草稿`)
    return parts.length ? parts.join('，') + '。' : ''
  }

  function removeFromQueue(key: string) {
    setConnected((current) => current && ({ ...current, queue: { ...current.queue,
      items: current.queue.items.filter((item) => item.key !== key) } }))
  }

  async function runMerge(resume?: FailedDraft) {
    if (!connected || !localReady) return
    setPending('merge'); setProblem(''); setMessage(''); setFailed(null)
    try {
      // 继续时沿用这一轮已拉取的队列，避免 KV 短暂返回刚确认过的草稿。
      const queue = resume ? connected.queue : await pullRelay(connected.connection)
      if (!resume) setConnected({ connection: connected.connection, queue })
      // 保持队列顺序，后续编辑和类别操作可能依赖前面刚收录的资料。
      for (const item of queue.items.filter(canMergeRelay)) {
        if (item.key === resume?.item.key) continue
        try {
          if (await mergeRelayItem(connected.connection, item)) skippedTotal.current++
          else mergedTotal.current++
        }
        catch (reason) {
          const label = (await openLabel(item).catch(() => null)) ?? draftLabel(item)
          if (!(reason instanceof AdminError) || reason.status < 400) throw new Error(`「${label}」${errorMessage(reason)}`)
          const failure = draftFailure(reason, connected.connection.key)
          const issue = { item, label, failure }
          const detail = `「${label}」${failureText(failure)}`
          if (resume && canAutoDiscard(failure, resume.failure)) {
            try { await acknowledgeRelayItem(connected.connection, item.key) }
            catch (discardReason) {
              setFailed(issue)
              throw new Error(`${detail}，自动丢弃失败。 ${errorMessage(discardReason)}`)
            }
            recordDiscardedDraft(issue, 'merge')
            discardedTotal.current++
            removeFromQueue(item.key)
            continue
          }
          if (canDiscard(failure)) setFailed(issue)
          throw new Error(detail)
        }
        removeFromQueue(item.key)
      }
      setMessage(mergeSummary() || (resume ? '已丢弃这项云端草稿。' : '没有待合并的新草稿。'))
    } catch (reason) {
      setMessage(mergeSummary())
      setProblem(errorMessage(reason))
    } finally { setPending(null) }
  }

  async function discardDraft(draft: DraftEntry, continueMerge = false) {
    if (!connected || busy) return
    const { item, label } = draft
    const issue = failed?.item.key === item.key ? failed : null
    setConfirmDiscard(null)
    setPending({ discardKey: item.key })
    try {
      await acknowledgeRelayItem(connected.connection, item.key)
    } catch (reason) {
      setProblem(`删除草稿「${label}」失败。 ${errorMessage(reason)}`)
      return
    } finally { setPending(null) }
    recordDiscardedDraft(issue ?? draft, 'manual')
    removeFromQueue(item.key)
    if (issue) setFailed(null)
    if (!failed || issue) setProblem('')
    setMessage(`已删除草稿「${label}」。`)
    if (continueMerge && issue) await runMerge(issue)
  }

  function clearDiscardedDrafts() {
    if (!discardedDrafts.length || !window.confirm('清空已丢弃草稿记录？')) return
    setDiscardedDrafts([])
  }

  async function syncStorage() {
    if (!localReady || busy || !connected) return
    setPending('storage'); setProblem(''); setMessage('')
    try {
      const { images, media, paused } = await adminRequest<{
        images: { completed: number; pending: number }
        media?: { completed: { audio: number; video: number }; pending: { audio: number; video: number }; errors: string[] }
        paused?: boolean
      }>('/relay/publish-storage', { worker: connected.connection.endpoint }, undefined, null)
      setStoragePaused(Boolean(paused))
      if (paused) { setMessage('同步已暂停，剩余文件可继续同步。'); return }
      const counts = (images: number, media?: { audio: number; video: number }) =>
        media ? `${images} 个图片文件、${media.audio} 个音频、${media.video} 个视频` : `${images} 个图片文件`
      const result = `已同步 ${counts(images.completed, media?.completed)}。`
      if (images.pending || media?.pending.audio || media?.pending.video) {
        const detail = media?.errors[0]
        setProblem(`${result}还有 ${counts(images.pending, media?.pending)} 待同步。${detail ? ' ' + detail : ''}`)
      }
      else setMessage(result)
    } catch (reason) { setProblem(errorMessage(reason)) }
    finally { setPending(null) }
  }

  const total = storageProgress?.total ?? 0
  const stage = storageProgress?.message
  const progress = storageRunning ? <div className="grid max-w-lg gap-2">
    <p className="flex flex-wrap justify-between gap-x-3 text-sm text-muted-foreground" role="status">
      <span>{stage && stage !== '正在处理' ? stage : '正在准备同步文件…'}</span>
      {total > 0 ? <span className="tabular-nums">已处理 {storageProgress?.done ?? 0} / {total} 个文件</span> : null}
    </p>
    <progress aria-label="云端存储同步进度" className="h-2 w-full accent-primary"
      max={total || undefined} value={total ? storageProgress?.done : undefined} />
    <StoragePauseButton progress={storageProgress} />
  </div> : null

  const storageSettings = localReady ? <CloudStorageSettings disabled={busy} /> : null
  const settings = !connected ? <section className="grid min-w-0 gap-4">
    {restoring ? <p className="text-sm text-muted-foreground" role="status">正在恢复云端连接…</p> :
      <ConnectCloud onConnect={(value, remembered) => {
        setProblem(''); setRetrySaved(false); setFailed(null)
        setMessage(remembered ? '' : '当前浏览器未能保存云端连接。')
        setConnected(value)
      }} />}
    {problem ? <AdminNotice title="连接未完成" error>{problem}</AdminNotice> : null}
    {retrySaved && !restoring ? <Button type="button" variant="outline" size="touch" className="justify-self-start" onClick={() => {
      setProblem(''); setRetrySaved(false); setRestoring(true); setRestoreAttempt((value) => value + 1)
    }}>重试已保存的连接</Button> : null}
    {progress}
    {storageSettings}
  </section> : <section className="grid min-w-0 gap-4">
    <p className="text-sm text-muted-foreground break-all">已连接 {connected.connection.endpoint}</p>
    <div className="flex flex-wrap items-center gap-2">
      {localReady ? <Button size="touch" disabled={busy || !connected.queue.items.some(canMergeRelay)} onClick={() => {
        mergedTotal.current = 0
        skippedTotal.current = 0
        discardedTotal.current = 0
        void runMerge()
      }}>
        {pending === 'merge' ? '正在合并…' : '合并云端内容'}
      </Button> : null}
      <Button variant="outline" size="touch" disabled={busy} onClick={() => void refresh()}>
        <RefreshCwIcon data-icon="inline-start" />{pending === 'refresh' ? '正在刷新…' : '刷新云端草稿'}
      </Button>
      {localReady ? <Button variant="outline" size="touch" disabled={busy} onClick={() => void syncStorage()}>
        {storageRunning ? '正在同步到云端存储…' : storagePaused ? '继续同步' : '同步到云端存储'}
      </Button> : null}
      {storageSettings}
      <Button variant="ghost" size="touch" disabled={busy} onClick={() => void disconnect()}>断开连接</Button>
    </div>
    {progress}
    <p className="text-sm text-muted-foreground">{localReady
      ? '手动同步时，图片和自建音视频会写入存储配置指定的桶。正文随 GitHub 源码提交和站点发布。'
      : '在电脑的本机后台连接同一个 Worker，即可合并草稿并同步到云端存储。'}</p>
    {message ? <AdminNotice title={message} /> : null}
    {problem ? <AdminNotice title="同步未完成" error>{problem}</AdminNotice> : null}
    {failed ? <Button variant="destructive" size="touch" className="justify-self-start" disabled={busy}
      onClick={() => setConfirmDiscard(failed)}>丢弃这项草稿</Button> : null}
    <DraftList queue={connected.queue} openLabel={openLabel} disabled={busy} deletingKey={deletingKey} onDelete={setConfirmDiscard} />
    <DiscardHistory records={discardedDrafts} onClear={clearDiscardedDrafts} />
    {confirmDiscard ? <Dialog open onOpenChange={(open) => { if (!open && !busy) setConfirmDiscard(null) }}>
      <DialogContent className="sm:max-w-md" showCloseButton={!busy}>
        <DialogHeader>
          <DialogTitle>{confirmDiscard.failure ? '丢弃云端草稿' : '删除云端草稿'}</DialogTitle>
          <DialogDescription className="max-h-[50dvh] overflow-y-auto wrap-anywhere">
            {confirmDiscard.failure ? <>
              将丢弃「{confirmDiscard.label}」。{failureText(confirmDiscard.failure)}
              {canAutoDiscard(confirmDiscard.failure) ? ' 继续合并时，本轮遇到相同错误的草稿也会自动丢弃。' : ' 继续合并时，后续失败的草稿会保留供你核对。'}
            </> : <>确定从云端删除「{confirmDiscard.label}」？删除后无法撤销。</>}
          </DialogDescription>
        </DialogHeader>
        <DialogFooter className="flex-row flex-wrap justify-end">
          <Button type="button" variant="outline" size="touch" disabled={busy} onClick={() => setConfirmDiscard(null)}>取消</Button>
          {confirmDiscard.failure ? <>
            <Button type="button" variant="secondary" size="touch" disabled={busy}
              onClick={() => void discardDraft(confirmDiscard)}>仅丢弃，停止合并</Button>
            <Button type="button" size="touch" disabled={busy}
              onClick={() => void discardDraft(confirmDiscard, true)}>丢弃并继续合并</Button>
          </> : <Button type="button" variant="destructive" size="touch" disabled={busy}
            onClick={() => void discardDraft(confirmDiscard)}>删除</Button>}
        </DialogFooter>
      </DialogContent>
    </Dialog> : null}
  </section>
  return <div className="admin-settings-layout">
    {settings}
    <CloudSyncGuide />
  </div>
}
