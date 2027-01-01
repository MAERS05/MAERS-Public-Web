/** 管理后台共用的导航、当前模块标题和顶部工具操作。 */

import { useEffect, useRef, type ReactNode } from 'react'
import { ArrowUpRightIcon, PlugZapIcon } from 'lucide-react'
import { DotNavigation } from '@/components/dot-navigation'
import { ThemeSwitcher } from '@/components/theme-switcher'
import { Badge } from '@/components/ui/badge'
import { buttonVariants } from '@/components/ui/button-variants'
import { cn } from '@/lib/utils'
import { viewerPages } from '@/lib/viewer-pages'
import { adminPages, CollectionManagerIcon, collectionModules, collectionRoutes, defaultCollection, utilityPages, type AdminPage } from './admin-pages'

const autoTagNotes: Partial<Record<AdminPage, string>> = {
  music: '收录歌曲会自动添加类型和氛围（可识别时）。',
  radio: '收录节目会自动添加类型（可识别时）。',
  albums: '，自动标注明暗、色温、色彩和地点（可识别时）。',
  video: '收录视频会自动添加UP主（可识别时）。',
  games: '收录资料会自动添加开发商、类型和平台（可识别时）。',
  literature: '收录资料会自动添加作者和类型（可识别时）。',
  films: '收录资料会自动添加国家、语言和类型（可识别时）。',
}

function isStandaloneDisplay() {
  if (typeof window === 'undefined') return false
  const navigatorStandalone = (window.navigator as Navigator & { standalone?: boolean }).standalone
  const displayMode = typeof window.matchMedia === 'function'
    && ['standalone', 'minimal-ui', 'window-controls-overlay', 'fullscreen']
      .some((mode) => window.matchMedia(`(display-mode: ${mode})`).matches)
  return navigatorStandalone === true || displayMode
}

export function AdminLayout({ page, siteName, connectionStatus, autoTags, sessionAction, children }: {
  page: AdminPage; siteName: string; connectionStatus: string; autoTags: boolean; sessionAction?: ReactNode; children: ReactNode
}) {
  const mainRef = useRef<HTMLElement>(null)
  useEffect(() => {
    const main = mainRef.current
    if (!main) return
    let frame = 0
    const updateLayout = () => {
      main.style.setProperty('--admin-main-height', `${main.clientHeight}px`)
      for (const panel of main.querySelectorAll<HTMLElement>('.admin-films-workspace > .admin-resource-panel')) {
        const heading = panel.querySelector<HTMLElement>(':scope > .admin-album-heading')
        const controls = heading?.nextElementSibling as HTMLElement | null | undefined
        if (!heading || !controls?.getClientRects().length) {
          panel.style.removeProperty('--admin-resource-content-offset')
          continue
        }
        const offset = controls.getBoundingClientRect().top - panel.getBoundingClientRect().top
        panel.style.setProperty('--admin-resource-content-offset', `${Math.max(0, offset)}px`)
      }
    }
    const scheduleUpdate = () => {
      if (frame) return
      frame = requestAnimationFrame(() => {
        frame = 0
        updateLayout()
      })
    }
    updateLayout()
    const resizeObserver = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(scheduleUpdate)
    resizeObserver?.observe(main)
    const mutationObserver = new MutationObserver(scheduleUpdate)
    mutationObserver.observe(main, { childList: true, subtree: true, characterData: true })
    window.addEventListener('resize', scheduleUpdate)
    void document.fonts?.ready.then(scheduleUpdate)
    return () => {
      if (frame) cancelAnimationFrame(frame)
      resizeObserver?.disconnect()
      mutationObserver.disconnect()
      window.removeEventListener('resize', scheduleUpdate)
    }
  }, [])
  const collection = Object.hasOwn(collectionModules, page)
  const tagNote = autoTags ? (autoTagNotes[page] ?? '') : ''
  const baseDescription = adminPages[page].description ?? ''
  const description = baseDescription + (tagNote || (baseDescription && !baseDescription.endsWith('。') ? '。' : ''))
  const home = `#${defaultCollection}`
  const viewerLink = {
    href: './#album', label: '打开观看端', Icon: ArrowUpRightIcon,
    target: isStandaloneDisplay() ? undefined : '_blank',
  } as const
  const collectionLink = {
    href: `#${collection ? page : defaultCollection}`,
    label: '收藏管理',
    Icon: CollectionManagerIcon,
    current: collection,
  }
  const navigationLinks = [
    collectionLink,
    ...Object.entries(utilityPages).map(([item, { title, Icon }]) => ({ href: `#${item}`, label: title, Icon, current: page === item })),
  ]
  const mobileLinks = [...navigationLinks, { ...viewerLink, current: false }]
  const moduleLinks = viewerPages.map(({ id, label, Icon }) => ({
    href: `#${collectionRoutes[id]}`, label, Icon, current: page === collectionRoutes[id],
  }))

  return <div className="admin-shell">
    <aside className="admin-sidebar">
      <a href={home} className="admin-brand">
        <span className="site-wordmark-name">{siteName}</span><span className="admin-brand-caption">管理后台</span>
      </a>
      <div className="admin-sidebar-label">内容管理</div>
      <nav aria-label="后台页面" className="admin-sidebar-nav">
        {navigationLinks.map(({ href, label, Icon, current }) => (
          <a key={label} href={href} aria-current={current ? 'page' : undefined}
            className={cn(buttonVariants({ variant: current ? 'secondary' : 'ghost', size: 'touch' }), 'admin-nav-link')}>
            <Icon data-icon="inline-start" />{label}
          </a>
        ))}
      </nav>
      <div className="admin-sidebar-bottom">
        <div className="admin-sidebar-status"><PlugZapIcon aria-hidden="true" /><span>管理连接</span><Badge variant="outline">{connectionStatus}</Badge></div>
        <a href={viewerLink.href} target={viewerLink.target} rel="noopener noreferrer" className={cn(buttonVariants({ variant: 'ghost', size: 'touch' }), 'admin-nav-link')}>{viewerLink.label}<ArrowUpRightIcon data-icon="inline-end" /></a>
      </div>
    </aside>

    <div className="admin-content">
      <header className="admin-topbar">
        <div>
          <strong>{collection ? collectionLink.label : adminPages[page].title}</strong>
          <a className="admin-mobile-brand site-wordmark-name" href={home}>{siteName}</a>
        </div>
        <div className="admin-topbar-actions">
          {sessionAction}
          <ThemeSwitcher />
        </div>
      </header>
      <nav className="admin-mobile-navigation" aria-label="后台模块切换">
        {mobileLinks.map(({ href, label, Icon, current, ...link }) => (
          <a key={label} href={href} target={'target' in link ? viewerLink.target : undefined}
            rel={'target' in link ? 'noopener noreferrer' : undefined} aria-label={label} title={label}
            aria-current={current ? 'page' : undefined} className={buttonVariants({ variant: current ? 'secondary' : 'ghost', size: 'touch' })}>
            <Icon aria-hidden="true" />
          </a>
        ))}
      </nav>
      {collection ? <div className="admin-collection-header">
        <nav className="admin-collection-navigation mb-5 flex flex-wrap gap-2" aria-label="收藏管理模块">
          {moduleLinks.map(({ href, label, Icon, current }) => (
            <a key={href} href={href} aria-current={current ? 'page' : undefined}
              className={buttonVariants({ variant: current ? 'secondary' : 'ghost', size: 'touch' })}>
              <Icon data-icon="inline-start" />{label}
            </a>
          ))}
        </nav>
      </div> : null}
      <main className="admin-main" data-collection={collection || undefined} ref={mainRef}>
        <DotNavigation links={[...moduleLinks, viewerLink]} />
        <div className="admin-page-heading"><div><h1>{adminPages[page].title}</h1>{description ? <p>{description}</p> : null}</div></div>
        {children}
      </main>
    </div>
  </div>
}
