/** 按网址片段切换观看模块，支持音乐和电台跨页面继续播放。 */

import { lazy, Suspense, useEffect, useState } from 'react'
import { LockOpenIcon } from 'lucide-react'
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert'
import { AboutPage } from '@/viewer/about-page'
import { AlbumPage } from '@/viewer/album-page'
import { LibraryLoading } from '@/viewer/library-ui'
import { ViewerHeader } from '@/viewer/viewer-header'
import { ViewerFavoritesProvider } from '@/viewer/viewer-favorites-provider'
import { SiteSettingsContext } from '@/lib/site-settings-context'
import { defaultSiteName, isSiteSettings, siteSettingsAsset } from '@/lib/site-settings'
import { useLibrary } from '@/lib/use-library'
import { viewerPages, type ViewerPage } from '@/lib/viewer-pages'
import { emptyViewerAccess, formatUnlockedGroups, openViewerAccess, ViewerAccessContext } from '@/lib/viewer-access'
import { isWorkCollection } from '@/lib/work-collections'

const MusicPage = lazy(() => import('@/viewer/music-page').then((module) => ({ default: module.MusicPage })))
const RadioPage = lazy(() => import('@/viewer/radio-page').then((module) => ({ default: module.RadioPage })))
const VideoPage = lazy(() => import('@/viewer/video-page').then((module) => ({ default: module.VideoPage })))
const SpacePage = lazy(() => import('@/viewer/space-page').then((module) => ({ default: module.SpacePage })))
const WorkLibrary = lazy(() => import('@/viewer/work-library').then((module) => ({ default: module.WorkLibrary })))
const audioPages = [
  { section: 'music', Page: MusicPage },
  { section: 'radio', Page: RadioPage },
] as const
type AudioSection = (typeof audioPages)[number]['section']

function currentSection(): ViewerPage {
  const hash = window.location.hash.slice(1)
  return hash === 'about' ? hash : viewerPages.find((page) => page.id === hash)?.id ?? 'album'
}

export default function App() {
  const [section, setSection] = useState(currentSection)
  const [retainedAudio, setRetainedAudio] = useState<AudioSection | null>(null)
  const [access, setAccess] = useState(emptyViewerAccess)
  const [unlockNotice, setUnlockNotice] = useState<ReadonlyMap<string, string> | null>(null)
  const { data: site } = useLibrary(siteSettingsAsset, isSiteSettings)
  const siteName = site?.name ?? defaultSiteName
  useEffect(() => {
    const onHashChange = () => setSection(currentSection())
    window.addEventListener('hashchange', onHashChange)
    return () => window.removeEventListener('hashchange', onHashChange)
  }, [])
  useEffect(() => {
    const title = section === 'about' ? '关于我' : `我的${viewerPages.find((page) => page.id === section)!.label}`
    document.title = `${title} · ${siteName}`
  }, [section, siteName])
  useEffect(() => {
    const refresh = () => window.location.reload()
    import.meta.hot?.on('maers:public-data-changed', refresh)
    return () => import.meta.hot?.off('maers:public-data-changed', refresh)
  }, [])
  useEffect(() => {
    if (!unlockNotice) return
    const timer = window.setTimeout(() => setUnlockNotice(null), 5000)
    return () => window.clearTimeout(timer)
  }, [unlockNotice])
  async function unlock(password: string) {
    const granted = await openViewerAccess(password, AbortSignal.timeout(25_000))
    setAccess((current) => ({
      categories: new Map([...current.categories, ...granted.categories]),
      albums: [...new Map([...current.albums, ...granted.albums].map((data) => [data.albums[0].id, data])).values()],
      passwordGroups: new Map([...current.passwordGroups, ...granted.passwordGroups]),
    }))
    setUnlockNotice(granted.passwordGroups)
  }
  const loading = <div className="gallery-shell"><ViewerHeader section={section} /><main className="gallery-main"><LibraryLoading posters={isWorkCollection(section)} /></main></div>
  return <ViewerAccessContext value={{ access, unlock }}><SiteSettingsContext value={site ?? { name: defaultSiteName }}><ViewerFavoritesProvider>
    {/* 切换页面时保留持有播放权的模块，浏览位置和播放进度由各自状态维护。 */}
    {audioPages.map(({ section: page, Page }) => page === section || page === retainedAudio ? <div hidden={section !== page} className="h-full" key={page}>
      <Suspense fallback={loading}><Page pageVisible={section === page} ownsPlayback={retainedAudio === page} onPlaybackStart={() => setRetainedAudio(page)} /></Suspense>
    </div> : null)}
    {section === 'about' ? <AboutPage /> : section === 'music' || section === 'radio' ? null : <Suspense fallback={loading}>
      {isWorkCollection(section) ? <WorkLibrary key={section} collection={section} />
        : section === 'video' ? <VideoPage />
        : section === 'space' ? <SpacePage /> : <AlbumPage />}
    </Suspense>}
    <div role="status" aria-atomic="true" className="pointer-events-none fixed inset-x-4 bottom-[max(1rem,env(safe-area-inset-bottom))] z-40 flex justify-center">
      {unlockNotice ? <Alert role="presentation" className="w-fit max-w-sm rounded-xl border-border bg-popover px-3 py-2 shadow-md">
        <LockOpenIcon aria-hidden="true" />
        <AlertTitle>已解锁</AlertTitle>
        <AlertDescription className="line-clamp-4 wrap-anywhere">{formatUnlockedGroups(unlockNotice)}</AlertDescription>
      </Alert> : null}
    </div>
  </ViewerFavoritesProvider></SiteSettingsContext></ViewerAccessContext>
}
