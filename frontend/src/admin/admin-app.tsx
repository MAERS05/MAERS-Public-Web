/** 在验证通过后组装后台页面，并为本机和云端选择相应的资料读写方式。 */

import { useCallback, useEffect, useMemo, useRef, useState, type SetStateAction } from 'react'
import { KeyRoundIcon, LockKeyholeIcon, XIcon } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { buttonVariants } from '@/components/ui/button-variants'
import { sourceEndpoint, type TokenProvider } from '@/lib/catalog-source'
import { defaultSiteName, isSiteSettings, siteSettingsAsset, type SiteSettings } from '@/lib/site-settings'
import { useLibrary } from '@/lib/use-library'
import type { LocalAdminEntry } from './admin-entry'
import { adminRequest, errorMessage } from './api'
import { AdminLayout } from './admin-layout'
import { adminPages, collectionModules, defaultCollection, type AdminPage, type CollectionPage } from './admin-pages'
import { AdminIconButton, AdminNotice } from './admin-ui'
import { ConnectionSettings } from './connection-settings'
import { WorksManager } from './works-manager'
import { AlbumsManager } from './albums-manager'
import { MusicManager } from './music-manager'
import { RadioManager } from './radio-manager'
import { VideoManager } from './video-manager'
import { SpaceManager } from './space-manager'
import { SiteSettingsForm } from './site-settings-form'
import { CleanupAndBackup } from './utility-pages'
import { CloudSync } from './cloud-sync'
import { cloudCollectionBackend } from './cloud-collection-backend'
import type { CloudPrivateContent } from './cloud-private-content'
import { CollectionBackendContext, localCollectionBackend } from './collection-backend'
import { emptyQueue, type ConnectedRelay } from './cloud-relay'
import { EncryptionSettings } from './encryption-settings'
import type { AutoTagPreference } from './resource-browser'
import type { TmdbStatus, TokenConnection, TokenStatus } from './types'
import { closePublishedSession } from './unlock'

type CatalogTokenProvider = Exclude<TokenProvider, 'tmdb'>
type TrashNotice = { phase: 'undo' | 'emptying' | 'complete' | 'error'; message: string }
const trashUndoDuration = 5000

function currentPage(): AdminPage {
  const hash = window.location.hash.slice(1)
  return Object.hasOwn(adminPages, hash) ? hash as AdminPage : defaultCollection
}

export function AdminApp({ localEntry, onOpenLocal, onLocked, privateContent, privateError, onUnlockContent }: {
  localEntry: LocalAdminEntry; onOpenLocal: () => void; onLocked: () => void
  privateContent?: CloudPrivateContent; privateError: string; onUnlockContent: () => void
}) {
  const [page, setPage] = useState(currentPage)
  const [site, setSite] = useState<SiteSettings | null>(null)
  const [siteLoadError, setSiteLoadError] = useState('')
  const [savingAutoTags, setSavingAutoTags] = useState(false)
  const [autoTagsSaveError, setAutoTagsSaveError] = useState('')
  const { data: publishedSite } = useLibrary(siteSettingsAsset, isSiteSettings)
  const siteName = site?.name ?? publishedSite?.name ?? defaultSiteName
  const autoTags = (site ?? publishedSite)?.autoTags !== false
  const [tmdbStatus, setTmdbStatus] = useState<TmdbStatus | null>(null)
  const [connected, setConnectedState] = useState<ConnectedRelay | null>(null)
  const relay = useRef<ConnectedRelay | null>(null)
  const setConnected = useCallback((update: SetStateAction<ConnectedRelay | null>) => {
    const next = typeof update === 'function' ? update(relay.current) : update
    relay.current = next
    setConnectedState(next)
  }, [])
  const localReady = localEntry.phase === 'ready'
  const status = localReady ? tmdbStatus ?? localEntry.status : null
  const [catalogConnections, setCatalogConnections] = useState<Partial<Record<CatalogTokenProvider, TokenConnection>>>({})
  const [settingsProvider, setSettingsProvider] = useState<TokenProvider | null>(null)
  const [error, setError] = useState('')
  const [unsaved, setUnsaved] = useState(false)
  const [cloudSaved, setCloudSaved] = useState(false)
  const [trashNotice, setTrashNotice] = useState<TrashNotice | null>(null)
  const trashTimer = useRef<number | null>(null)
  const emptyingTrash = trashNotice?.phase === 'undo' || trashNotice?.phase === 'emptying'
  const connection = connected?.connection ?? null
  const backend = useMemo(() => cloudCollectionBackend(connection, () =>
    relay.current?.connection === connection ? relay.current?.queue ?? emptyQueue : emptyQueue,
  (item, image) => {
    setConnected((current) => {
      if (!current || current.connection !== connection) return current
      const items = item ? [...current.queue.items.filter(({ key }) => key !== item.key), item] : current.queue.items
      const media = image ? { ...current.queue.media, [image[0]]: image[1] } : current.queue.media
      return { ...current, queue: { items, media } }
    })
    if (item && relay.current?.connection === connection) setCloudSaved(true)
  }, privateContent, autoTags), [connection, setConnected, privateContent, autoTags])

  useEffect(() => () => {
    if (trashTimer.current !== null) window.clearTimeout(trashTimer.current)
  }, [])

  useEffect(() => {
    const onHash = () => {
      const next = currentPage()
      if (next !== page && unsaved && !window.confirm('有尚未保存的自定义内容，确定离开吗？')) {
        window.history.replaceState(null, '', `#${page}`)
        return
      }
      if (next !== 'settings') setSettingsProvider(null)
      setCloudSaved(false)
      setPage(next)
    }
    window.addEventListener('hashchange', onHash)
    return () => window.removeEventListener('hashchange', onHash)
  }, [page, unsaved])

  useEffect(() => {
    if (!localReady) return
    const controller = new AbortController()
    adminRequest<unknown>('/admin/site-settings', undefined, controller.signal)
      .then((value) => {
        if (!isSiteSettings(value)) throw new Error('站点设置格式不正确。')
        if (!controller.signal.aborted) setSite(value)
      })
      .catch((reason) => { if (!controller.signal.aborted) setSiteLoadError(errorMessage(reason)) })
    return () => controller.abort()
  }, [localReady])

  useEffect(() => { document.title = `管理后台 · ${siteName}` }, [siteName])

  useEffect(() => {
    if (!localReady || (page !== 'settings' && page !== 'literature')) return
    const controller = new AbortController()
    const providers: CatalogTokenProvider[] = page === 'settings' ? ['spotify', 'igdb', 'weread', 'netease', 'qq', 'amap'] : ['weread']
    for (const provider of providers) {
      const update = (value: TokenConnection) => {
        if (!controller.signal.aborted) setCatalogConnections((current) => ({ ...current, [provider]: value }))
      }
      adminRequest<TokenStatus>(`${sourceEndpoint(provider)}/status`, undefined, controller.signal)
        .then((value) => update({ status: value }))
        .catch((reason) => update({ status: null, error: errorMessage(reason) }))
    }
    return () => controller.abort()
  }, [localReady, page])

  function localLocked() {
    setTmdbStatus(null)
    setCatalogConnections({})
    setSite(null)
    setSiteLoadError('')
    setAutoTagsSaveError('')
    onLocked()
  }

  function keyringConfigured(unlocked: boolean) {
    if (!unlocked) localLocked()
  }

  async function lock() {
    if (unsaved && !window.confirm('有尚未保存的自定义内容，确定放弃修改并锁定吗？')) return
    undoEmptyTrash()
    setError('')
    try {
      if (localReady) await adminRequest('/crypto/admin-session/close', {})
      else await closePublishedSession()
      localLocked()
    }
    catch (reason) { setError(errorMessage(reason)) }
  }

  function scheduleEmptyTrash() {
    if (emptyingTrash || trashTimer.current !== null) return
    setTrashNotice({ phase: 'undo', message: '即将清空回收区' })
    trashTimer.current = window.setTimeout(async () => {
      trashTimer.current = null
      setTrashNotice({ phase: 'emptying', message: '正在清空回收区…' })
      try {
        const { deleted_files_count: count } = await adminRequest<{ deleted_files_count: number }>('/admin/empty_trash', {})
        setTrashNotice({ phase: 'complete', message: `回收区已清空 ${count} 张图片` })
      } catch (reason) {
        setTrashNotice({ phase: 'error', message: `清空未完成。${errorMessage(reason)}` })
      }
    }, trashUndoDuration)
  }

  function undoEmptyTrash() {
    if (trashTimer.current === null) return
    window.clearTimeout(trashTimer.current)
    trashTimer.current = null
    setTrashNotice({ phase: 'complete', message: '已撤销清空' })
  }

  function goSettings(provider: TokenProvider) {
    setSettingsProvider(provider)
    window.location.hash = 'settings'
  }

  function saveConnection(provider: TokenProvider, value: TokenStatus) {
    if (provider === 'tmdb') setTmdbStatus(value)
    else setCatalogConnections((current) => ({ ...current, [provider]: { status: value } }))
  }

  async function saveAutoTags(checked: boolean) {
    setSavingAutoTags(true)
    setAutoTagsSaveError('')
    try {
      const { autoTags: savedAutoTags } = await adminRequest<SiteSettings>('/admin/site-settings', { autoTags: checked })
      setSite((current) => current ? { ...current, autoTags: savedAutoTags } : null)
    } catch (reason) {
      setAutoTagsSaveError(errorMessage(reason))
    } finally {
      setSavingAutoTags(false)
    }
  }

  const configured = {
    tmdb: localReady ? Boolean(status?.configured) : Boolean(connected), wmdb: true, douban: true, neodb: true, igdb: true, steam: true,
    weread: localReady ? Boolean(catalogConnections.weread?.status?.configured) : Boolean(connected),
  }
  const autoTagPreference: AutoTagPreference = {
    checked: autoTags,
    onCheckedChange: localReady && site && !savingAutoTags ? (checked) => void saveAutoTags(checked) : undefined,
    error: localReady ? siteLoadError || autoTagsSaveError : undefined,
  }
  const collection = Object.hasOwn(collectionModules, page) ? page as CollectionPage : null
  const work = collection ? collectionModules[collection].work : null
  const canOpenLocal = localEntry.phase === 'password' || localEntry.phase === 'setup'
  const localAction = localEntry.phase === 'setup' ? '设置管理主密码'
    : localEntry.phase === 'password' ? '解锁本机后台' : '重新连接本机'
  const connectionStatus = status ? '本机已连接' : connected ? '云端已连接'
    : canOpenLocal ? '本机待验证' : localEntry.phase === 'checking' ? '正在检测本机' : '未连接'

  function pageContent() {
    if (page === 'cloud') return null
    if (collection) return <CollectionBackendContext.Provider value={localReady ? localCollectionBackend : backend}
      key={localReady ? 'local' : connection?.endpoint ?? 'offline'}>
      {!localReady && !connected ? <AdminNotice title="连接云端同步后可编辑">
        <a href="#cloud" className={buttonVariants({ variant: 'outline', size: 'touch' })}>配置云端同步</a>
      </AdminNotice> : null}
      {!localReady && cloudSaved ? <AdminNotice title="已保存云端草稿">可继续编辑。合并并发布后，观看端会更新。</AdminNotice> : null}
      {work ? <WorksManager key={page} collection={work} configured={configured} onSettings={goSettings} onDirty={setUnsaved}
        autoTags={autoTagPreference} />
        : page === 'music' ? <MusicManager onDirty={setUnsaved} autoTags={autoTagPreference} />
        : page === 'radio' ? <RadioManager onDirty={setUnsaved} autoTags={autoTagPreference} />
        : page === 'video' ? <VideoManager onDirty={setUnsaved} autoTags={autoTagPreference} />
        : page === 'space' ? <SpaceManager onDirty={setUnsaved} />
        : <AlbumsManager onDirty={setUnsaved} autoTags={autoTagPreference} />}
      </CollectionBackendContext.Provider>
    if (!status) return <AdminNotice title={localEntry.phase === 'checking' ? '正在检测本机服务…' : '此设置由本机后台管理'}>
      {localEntry.phase !== 'checking' ? <>
        {localEntry.phase === 'offline' ? <p>{localEntry.error}</p> : null}
        <Button type="button" variant="outline" size="touch" className="mt-2" onClick={onOpenLocal}>{localAction}</Button>
      </> : null}
    </AdminNotice>
    if (page === 'encryption') return <EncryptionSettings onKeyringConfigured={keyringConfigured} />
    if (page === 'site') return <SiteSettingsForm settings={site} loadError={siteLoadError} onSaved={setSite} />
    if (page === 'cleanup') return <CleanupAndBackup emptyingTrash={emptyingTrash} onEmptyTrash={scheduleEmptyTrash} />
    return <ConnectionSettings initialProvider={settingsProvider} connections={{ tmdb: { status }, ...catalogConnections }} onSaved={saveConnection} />
  }

  return <>
    <AdminLayout page={page} siteName={siteName} connectionStatus={connectionStatus} autoTags={autoTags}
      sessionAction={<>{!localReady && !privateContent && localEntry.phase === 'offline' ? <AdminIconButton
        variant="outline" label="解锁加密资料" disabled={unsaved} onClick={onUnlockContent}>
        <KeyRoundIcon data-icon="inline-start" />
      </AdminIconButton> : null}{canOpenLocal ? <AdminIconButton variant="outline" label={localAction} disabled={unsaved} onClick={onOpenLocal}>
        <KeyRoundIcon data-icon="inline-start" />
      </AdminIconButton> : <AdminIconButton variant="outline" label="锁定后台" onClick={() => void lock()}>
        <LockKeyholeIcon data-icon="inline-start" />
      </AdminIconButton>}</>}>
      {error ? <AdminNotice title="操作未完成" error>{error}</AdminNotice> : null}
      {privateError && !localReady ? <AdminNotice title="加密资料未能打开" error>{privateError}</AdminNotice> : null}
      <div hidden={page !== 'cloud'}><CloudSync connected={connected} setConnected={setConnected} localReady={localReady} visible={page === 'cloud'} privateContent={privateContent} /></div>
      {pageContent()}
    </AdminLayout>
    {trashNotice ? <div className="admin-trash-snackbar" data-complete={trashNotice.phase === 'complete'}
      onAnimationEnd={(event) => {
        if (event.target !== event.currentTarget || event.animationName !== 'admin-trash-snackbar-exit') return
        setTrashNotice((current) => current === trashNotice ? null : current)
      }}>
      <span role={trashNotice.phase === 'error' ? 'alert' : 'status'}>{trashNotice.message}</span>
      {trashNotice.phase === 'undo' ? <>
        <Button type="button" variant="ghost" size="touch" className="admin-trash-snackbar-action" autoFocus onClick={undoEmptyTrash}>撤销</Button>
        <span aria-hidden="true" className="admin-trash-snackbar-progress" style={{ animationDuration: `${trashUndoDuration}ms` }} />
      </> : null}
      {trashNotice.phase === 'error' ? <Button type="button" variant="ghost" size="icon-touch" className="admin-trash-snackbar-action" aria-label="关闭提示" onClick={() => setTrashNotice(null)}><XIcon /></Button> : null}
    </div> : null}
  </>
}
