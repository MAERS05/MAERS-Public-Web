/** 先完成本机或线上入口验证，再加载管理页面和私密内容。 */

import { lazy, Suspense, useEffect, useRef, useState } from 'react'
import { PasswordPrompt } from '@/components/password-prompt'
import { Button } from '@/components/ui/button'
import { clearProtectedAssetAccess } from '@/lib/protected-category'
import { errorMessage, type StorageProgress } from './api'
import type { CloudPrivateContent } from './cloud-private-content'
import { StoragePauseButton } from './storage-pause-button'
import { checkPublishedSession, openAdminEntry, verifyPublishedMaster, type AdminEntryResult } from './unlock'

const AdminApp = lazy(() => import('./admin-app').then(({ AdminApp }) => ({ default: AdminApp })))
const ResetMasterPasswordDialog = lazy(() => import('./encryption-dialog').then(({ ResetMasterPasswordDialog }) => ({ default: ResetMasterPasswordDialog })))
const SetupMasterPasswordDialog = lazy(() => import('./encryption-dialog').then(({ SetupMasterPasswordDialog }) => ({ default: SetupMasterPasswordDialog })))

export type LocalAdminEntry = { phase: 'checking' } | { phase: 'offline'; error: string } | AdminEntryResult
const opening = <p className="admin-opening" role="status">{document.title}</p>
const entryUrl = new URL(window.location.href)
const localAddress = ['127.0.0.1', 'localhost', '[::1]'].includes(entryUrl.hostname)
const launchTicket = localAddress ? /^#launch=([A-Za-z0-9_-]{43})$/.exec(entryUrl.hash)?.[1] : undefined
if (entryUrl.hash.startsWith('#launch=')) entryUrl.hash = ''
if (entryUrl.href !== window.location.href) {
  window.history.replaceState(window.history.state, '', entryUrl)
}

export function AdminEntry() {
  const [entry, setEntry] = useState<LocalAdminEntry>({ phase: 'checking' })
  const [storageSync, setStorageSync] = useState<StorageProgress | null>(null)
  const pendingLaunch = useRef(launchTicket)
  const [revision, setRevision] = useState(0)
  const [dialog, setDialog] = useState<'setup' | 'password' | 'recover' | null>(null)
  const [privateContent, setPrivateContent] = useState<CloudPrivateContent>()
  const [privateError, setPrivateError] = useState('')
  const [gate, setGate] = useState<'session' | 'password' | 'verified'>(() =>
    entryUrl.searchParams.get('unlock') === '1' ? 'password' : 'session')
  const authorized = gate === 'verified' || (gate === 'session' && entry.phase === 'ready')
  const canVerifyLocal = entry.phase === 'password' || entry.phase === 'ready'

  useEffect(() => {
    const controller = new AbortController()
    void openAdminEntry({ launchTicket: pendingLaunch.current, signal: controller.signal,
      onStorageSync: localAddress ? setStorageSync : undefined }).then((result) => {
      if (controller.signal.aborted) return
      pendingLaunch.current = undefined
      setEntry(result)
      if (revision > 0 && result.phase !== 'ready') setDialog(result.phase)
    }).catch(async (error: unknown) => {
      if (controller.signal.aborted) return
      const remembered = !localAddress && entryUrl.searchParams.get('unlock') !== '1' && await checkPublishedSession(controller.signal)
      if (controller.signal.aborted) return
      setStorageSync(null)
      setEntry({ phase: 'offline', error: errorMessage(error) })
      if (remembered) setGate('verified')
    })
    return () => controller.abort()
  }, [revision])

  function retry() {
    setDialog(null)
    setEntry({ phase: 'checking' })
    setRevision((value) => value + 1)
  }

  function locked() {
    clearProtectedAssetAccess()
    setPrivateContent(undefined)
    setPrivateError('')
    setGate('password')
    setEntry((current) => current.phase === 'ready' ? { phase: 'password' } : current)
    setDialog(null)
  }

  function openLocal() {
    if (entry.phase === 'setup' || entry.phase === 'password') setDialog(entry.phase)
    else if (entry.phase === 'offline') retry()
  }

  async function unlock(password: string) {
    if (canVerifyLocal) {
      const result = await openAdminEntry({ password })
      setEntry(result)
      if (result.phase !== 'ready') { setDialog(result.phase); return }
    } else if (!localAddress) {
      const { index, raw } = await verifyPublishedMaster(password)
      try {
        const { openCloudPrivateContent } = await import('./cloud-private-content')
        setPrivateContent(await openCloudPrivateContent(index, raw))
        setPrivateError('')
      } catch (reason) { setPrivateError(errorMessage(reason)) }
    } else return
    setGate('verified')
    setDialog(null)
    const url = new URL(window.location.href)
    if (url.searchParams.get('unlock') === '1') {
      url.searchParams.delete('unlock')
      window.history.replaceState(window.history.state, '', url)
    }
  }

  function closeVerification() {
    if (authorized) setDialog(null)
    else window.location.replace(import.meta.env.BASE_URL)
  }

  if (entry.phase === 'checking' && (localAddress || gate === 'session')) {
    return storageSync ? <main className="grid min-h-dvh place-content-center justify-items-center gap-3 px-4 text-center">
      <p role="status" className="grid gap-2 text-sm text-muted-foreground">
        <span>{storageSync.message}{storageSync.total > 0 ? `（${storageSync.done}/${storageSync.total}）` : ''}</span>
        <span>同步完成后自动连接本机后台。</span>
      </p>
      <StoragePauseButton progress={storageSync} />
    </main> : opening
  }
  if (localAddress && entry.phase === 'offline') return <main className="grid min-h-dvh place-items-center px-4">
    <section className="max-w-md space-y-3 text-center" role="alert">
      <h1 className="text-base font-semibold">无法连接本机后台</h1>
      <p className="text-sm text-muted-foreground">{entry.error}</p>
      <p className="text-sm text-muted-foreground">请确认已运行当前项目的 Maersy.exe。</p>
      <Button type="button" variant="outline" onClick={retry}>重新连接</Button>
    </section>
  </main>
  const verification = dialog === 'recover' ? <ResetMasterPasswordDialog locked
    onClose={() => setDialog('password')} onRecovered={() => { setGate('session'); retry() }} />
    : dialog === 'setup' || (!authorized && entry.phase === 'setup')
      ? <SetupMasterPasswordDialog onClose={closeVerification} onCreated={retry} />
      : !authorized || dialog === 'password' ? <PasswordPrompt title="验证管理主密码" label="主密码"
        submitLabel={!authorized ? '进入后台' : canVerifyLocal ? '解锁本机后台' : '解锁加密资料'} dismissOnOutsidePress={authorized}
        onCancel={closeVerification} onRecover={canVerifyLocal ? () => setDialog('recover') : undefined}
        onUnlock={unlock} /> : null

  return <Suspense fallback={opening}>
    {authorized ? <AdminApp localEntry={entry} onOpenLocal={openLocal} onLocked={locked}
      privateContent={privateContent} privateError={privateError} onUnlockContent={() => setDialog('password')} /> : null}
    <Suspense fallback={authorized ? null : opening}>{verification}</Suspense>
  </Suspense>
}
