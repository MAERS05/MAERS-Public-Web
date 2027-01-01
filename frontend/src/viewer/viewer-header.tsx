/** 观看端顶部导航、站名、快捷菜单和加密类别入口。 */

import { useEffect, useLayoutEffect, useRef, useState, type PointerEvent } from 'react'
import { EyeIcon, EyeOffIcon } from 'lucide-react'
import { PasswordPrompt } from '@/components/password-prompt'
import { ThemeSwitcher } from '@/components/theme-switcher'
import { Button } from '@/components/ui/button'
import { buttonVariants } from '@/components/ui/button-variants'
import { Dialog, DialogContent, DialogTitle } from '@/components/ui/dialog'
import { cn } from '@/lib/utils'
import { useSiteName } from '@/lib/site-settings-context'
import { viewerPages, type ViewerPage } from '@/lib/viewer-pages'
import { formatUnlockedGroups, useViewerAccess } from '@/lib/viewer-access'
import { ViewerWeather } from './viewer-weather'

const autoHideKey = 'maers:viewer-navigation-auto-hide'

function readAutoHide() {
  try { return sessionStorage.getItem(autoHideKey) === 'true' } catch { return false }
}

export function ViewerHeader({ section, onAlbumClick }: { section: ViewerPage; onAlbumClick?: () => void }) {
  const siteName = useSiteName()
  const { access, unlock } = useViewerAccess()
  const slotRef = useRef<HTMLDivElement>(null)
  const navigationRef = useRef<HTMLElement>(null)
  const [autoHide, setAutoHide] = useState(readAutoHide)
  const [hoverReveal, setHoverReveal] = useState(false)
  const [accessStep, setAccessStep] = useState<'choose' | 'content' | null>(null)
  const wordmarkRef = useRef<HTMLAnchorElement>(null)
  const wordmarkNameRef = useRef<HTMLSpanElement>(null)
  const wordmarkCaptionRef = useRef<HTMLSpanElement>(null)
  const [compactWordmark, setCompactWordmark] = useState(false)
  const press = useRef<{ id: number; x: number; y: number; timer: number } | null>(null)
  const suppressClick = useRef(false)

  function cancelPress() {
    if (press.current) window.clearTimeout(press.current.timer)
    press.current = null
  }

  useEffect(() => cancelPress, [])

  useLayoutEffect(() => {
    const wordmark = wordmarkRef.current
    const name = wordmarkNameRef.current
    const caption = wordmarkCaptionRef.current
    if (!wordmark || !name || !caption) return
    const update = () => {
      const style = getComputedStyle(wordmark)
      const gap = Number.parseFloat(style.columnGap) || Number.parseFloat(style.gap) || 0
      const available = wordmark.getBoundingClientRect().width
      const required = name.scrollWidth + gap + caption.getBoundingClientRect().width
      setCompactWordmark(required > available + 0.5)
    }
    update()
    const resize = new ResizeObserver(update)
    resize.observe(wordmark)
    resize.observe(caption)
    window.addEventListener('resize', update)
    void document.fonts?.ready.then(update)
    return () => {
      resize.disconnect()
      window.removeEventListener('resize', update)
    }
  }, [siteName])

  function startPress(event: PointerEvent<HTMLAnchorElement>) {
    if (!event.isPrimary || event.button !== 0) return
    cancelPress()
    suppressClick.current = false
    if (!(event.target instanceof Element) || !event.target.closest('.site-wordmark-name')) return
    const { pointerId: id, clientX: x, clientY: y } = event
    press.current = { id, x, y, timer: window.setTimeout(() => {
      suppressClick.current = true
      setAccessStep('choose')
    }, 1000) }
  }

  function movePress(event: PointerEvent<HTMLAnchorElement>) {
    const active = press.current
    if (active?.id === event.pointerId && Math.hypot(event.clientX - active.x, event.clientY - active.y) > 8) cancelPress()
  }

  function closeAccess() {
    setAccessStep(null)
    requestAnimationFrame(() => wordmarkRef.current?.focus())
  }

  useLayoutEffect(() => {
    const slot = slotRef.current
    const navigation = navigationRef.current
    const scrollArea = slot?.closest('.gallery-shell')
    if (!slot || !navigation || !scrollArea) return

    let pinAt = 0
    const syncNavigation = () => {
      const scrollTop = scrollArea.scrollTop
      const progress = Math.max(0, Math.min(1, scrollTop / Math.max(1, pinAt)))
      slot.style.setProperty('--viewer-nav-progress', String(progress))
      slot.toggleAttribute('data-pinned', scrollTop > pinAt)
    }

    // The slot stays in the original header row when the links are pinned.
    const measure = () => {
      const { width, height } = navigation.getBoundingClientRect()
      slot.style.setProperty('--viewer-nav-width', width + 'px')
      slot.style.setProperty('--viewer-nav-height', height + 'px')
      const bounds = slot.getBoundingClientRect()
      slot.style.setProperty('--viewer-nav-center', (bounds.left + bounds.width / 2) + 'px')
      pinAt = scrollArea.scrollTop + bounds.top - scrollArea.getBoundingClientRect().top
      syncNavigation()
    }

    const resize = new ResizeObserver(measure)
    measure()
    scrollArea.addEventListener('scroll', syncNavigation, { passive: true })
    resize.observe(navigation)
    resize.observe(scrollArea)
    return () => {
      scrollArea.removeEventListener('scroll', syncNavigation)
      resize.disconnect()
    }
  }, [])

  function toggleAutoHide() {
    const next = !autoHide
    setAutoHide(next)
    setHoverReveal(false)
    try { sessionStorage.setItem(autoHideKey, String(next)) } catch { /* Keep the choice in the current view. */ }
  }

  const toggleLabel = autoHide ? '固定显示导航' : '隐藏导航'

  return (
    <header className="gallery-header viewer-header" data-brand-compact={compactWordmark ? '' : undefined}>
      <a ref={wordmarkRef} className="gallery-wordmark" href="#about" aria-label={`${siteName}，关于我`} aria-current={section === 'about' ? 'page' : undefined}
        aria-keyshortcuts="Space" draggable={false} onPointerDown={startPress} onPointerMove={movePress}
        onPointerUp={cancelPress} onPointerCancel={cancelPress} onPointerLeave={cancelPress}
        onContextMenu={(event) => { if (press.current || suppressClick.current) event.preventDefault() }}
        onClick={(event) => {
          if (suppressClick.current) { event.preventDefault(); suppressClick.current = false }
        }}
        onKeyDown={(event) => {
          if (event.key === ' ') { event.preventDefault(); if (!event.repeat) setAccessStep('choose') }
        }}>
        <span ref={wordmarkNameRef} className="site-wordmark-name">{siteName}</span>
        <span ref={wordmarkCaptionRef} className="gallery-wordmark-caption">私人收藏馆</span>
      </a>
      {accessStep === 'choose' ? <Dialog open onOpenChange={(open) => { if (!open) setAccessStep(null) }}>
        <DialogContent showCloseButton={false} finalFocus={() => wordmarkRef.current} className="viewer-compact-dialog viewer-access-dialog sm:max-w-xs">
          <DialogTitle className="sr-only">选择访问方式</DialogTitle>
          <div className="grid grid-cols-2 gap-3">
            <a href={import.meta.env.BASE_URL + 'admin.html'} className={buttonVariants({ size: 'touch' })}>进入后台</a>
            <Button type="button" variant="outline" size="touch" onClick={() => setAccessStep('content')}>查看内容</Button>
          </div>
        </DialogContent>
      </Dialog> : null}
      {accessStep === 'content' ? <PasswordPrompt key="content" onCancel={closeAccess}
        description={access.passwordGroups.size ? `已解锁 ${formatUnlockedGroups(access.passwordGroups)}` : undefined}
        onUnlock={async (password) => { await unlock(password); closeAccess() }} /> : null}
      <div ref={slotRef} className="viewer-navigation-slot" data-auto-hide={autoHide ? '' : undefined}>
        <nav ref={navigationRef} className="viewer-navigation" aria-label="观看端页面"
          data-concealed={autoHide && !hoverReveal ? '' : undefined}
          onMouseEnter={() => { if (autoHide) setHoverReveal(true) }}
          onMouseLeave={() => setHoverReveal(false)}>
          {viewerPages.map(({ id, label, Icon }) => <a key={id} href={`#${id}`} aria-current={section === id ? 'page' : undefined}
            onClick={id === 'album' ? onAlbumClick : undefined}
            className={cn(buttonVariants({ variant: section === id ? 'secondary' : 'ghost', size: 'touch' }), 'viewer-navigation-link')}>
            <Icon data-icon="inline-start" aria-hidden="true" />{label}
          </a>)}
          <Button type="button" variant="ghost" size="icon-touch" className="viewer-navigation-toggle rounded-full"
            aria-label={toggleLabel} title={toggleLabel} onClick={toggleAutoHide}>
            {autoHide ? <EyeOffIcon aria-hidden="true" /> : <EyeIcon aria-hidden="true" />}
          </Button>
        </nav>
      </div>
      <div className="gallery-header-right viewer-header-action">
        {section === 'about' ? <span className="gallery-motto">把喜欢的，留在这里。</span> : null}
        <ThemeSwitcher />
        <ViewerWeather />
      </div>
    </header>
  )
}
