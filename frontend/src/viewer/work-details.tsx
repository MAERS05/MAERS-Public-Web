/** 影视、游戏和书单共用的封面、正文、标签与详情翻页。 */

import { useEffect, useEffectEvent, useRef, useState, type CSSProperties, type KeyboardEvent, type ReactNode } from 'react'
import { XIcon, type LucideIcon } from 'lucide-react'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { DialogClose } from '@/components/ui/dialog'
import { MarkdownContent } from '@/components/markdown-content'
import { proxiedImageSources } from '@/lib/image-proxy'
import { workCoverSource, type Work } from '@/lib/library-types'
import { orderResourceTags, type TagCategory } from '@/lib/tag-categories'
import { libraryAsset } from '@/lib/use-library'

type SwipeGesture = { x: number; y: number; width: number; from: number; lastX: number; lastTime: number; velocity: number; locked: boolean; mode: 'paper' | 'dismiss' }
type DetailPanel = 'details' | 'reading'
const dismissDistance = 75

export function WorkCover({ work, label, icon: Icon, large, eager, loadedProxies, onProxyLoad }: {
  work: Work; label: string; icon: LucideIcon; large: boolean; eager: boolean
  loadedProxies: ReadonlySet<string>; onProxyLoad: (url: string) => void
}) {
  const [failed, setFailed] = useState<string[]>([])
  const source = work.poster ? libraryAsset(workCoverSource(work.poster, large)) : undefined
  const candidates = proxiedImageSources(source).filter((url) => !failed.includes(url))
  const current = candidates.find((url) => loadedProxies.has(url)) ?? candidates[0]
  if (!work.poster || !current) return <span className="film-poster-missing" role="img" aria-label={`${work.title}，暂无${label}`}><Icon aria-hidden="true" /><span>暂无{label}</span></span>
  return <img src={current} alt={`${work.title.replace(/^《|》$/g, '')}${label}`} data-detail-cover={!large || undefined}
    width={work.poster.width || undefined} height={work.poster.height || undefined}
    loading={large || eager ? 'eager' : 'lazy'} decoding="async"
    onLoad={current === source || loadedProxies.has(current) ? undefined : () => onProxyLoad(current)}
    onError={() => setFailed((urls) => [...urls, current])} />
}

export function WorkDetails({ work, tagCategories, cover, header, actions, onDismiss, mobile }: {
  work: Work; tagCategories: readonly TagCategory[]; cover: ReactNode; header: ReactNode; actions: ReactNode
  onDismiss: () => void; mobile: boolean
}) {
  const [panel, setPanel] = useState<DetailPanel>('details')
  const workspace = useRef<HTMLDivElement>(null)
  const viewport = useRef<HTMLDivElement>(null)
  const sourcePage = useRef<HTMLElement>(null)
  const dismissTarget = useRef<HTMLElement | null>(null)
  const dismissState = useRef<'idle' | 'dragging' | 'returning' | 'closing'>('idle')
  const dismissTimer = useRef<number | null>(null)
  const dismissEnd = useRef<((event: TransitionEvent) => void) | null>(null)
  const dismissGeometry = useRef({ width: 1, height: 1, pointerX: 0, pointerY: 0, startX: 0, startY: 0, progress: 0 })
  const gesture = useRef<SwipeGesture | null>(null)
  const progress = useRef(0)
  const motion = useRef<'idle' | 'dragging' | 'settling'>('idle')
  const destination = useRef<DetailPanel | null>(null)
  const completionTimer = useRef<number | null>(null)
  const tags = orderResourceTags(work.tags, tagCategories)

  function beginDismiss(x: number, y: number) {
    const node = workspace.current?.closest<HTMLElement>('.film-dialog')
    if (!node) return
    dismissTarget.current = node
    dismissState.current = 'dragging'
    node.dataset.dismissState = 'dragging'
    dismissGeometry.current = { width: Math.max(1, node.offsetWidth), height: Math.max(1, node.offsetHeight), pointerX: x, pointerY: y, startX: x, startY: y, progress: 0 }
  }

  function writeDismissShape(value: number) {
    const node = dismissTarget.current
    const geometry = dismissGeometry.current
    const amount = Math.max(0, Math.min(1, value))
    const minimum = Math.min(1, 40 / Math.max(geometry.width, geometry.height))
    const scale = 1 + (minimum - 1) * amount
    node?.style.setProperty('--film-dismiss-x', `${geometry.pointerX - geometry.startX}px`)
    node?.style.setProperty('--film-dismiss-y', `${geometry.pointerY - geometry.startY}px`)
    node?.style.setProperty('--film-dismiss-scale', String(scale))
    geometry.progress = amount
  }

  function shouldDismiss() {
    const geometry = dismissGeometry.current
    return Math.abs(geometry.pointerX - geometry.startX) >= dismissDistance
  }

  function dragDismiss(dx: number, dy: number, width: number) {
    const geometry = dismissGeometry.current
    geometry.pointerX = geometry.startX + dx
    geometry.pointerY = geometry.startY + dy
    writeDismissShape(Math.abs(dx) / (width * .5))
  }

  function clearDismissCompletion() {
    if (dismissTimer.current !== null) window.clearTimeout(dismissTimer.current)
    if (dismissEnd.current) dismissTarget.current?.removeEventListener('transitionend', dismissEnd.current)
    dismissTimer.current = null
    dismissEnd.current = null
  }

  function finishDismiss(close: boolean) {
    const node = dismissTarget.current
    if (!node) { if (close) onDismiss(); return }
    clearDismissCompletion()
    if (close) {
      dismissState.current = 'closing'
      node.dataset.dismissState = 'closing'
      onDismiss()
      return
    }
    const duration = window.matchMedia('(prefers-reduced-motion: reduce)').matches ? 100 : 200
    node.style.setProperty('--film-dismiss-duration', `${duration}ms`)
    dismissState.current = 'returning'
    node.dataset.dismissState = 'returning'
    const complete = () => {
      clearDismissCompletion()
      node.dataset.dismissState = 'idle'
      dismissState.current = 'idle'
    }
    const geometry = dismissGeometry.current
    if (geometry.progress === 0 && geometry.pointerX === geometry.startX && geometry.pointerY === geometry.startY) { complete(); return }
    dismissEnd.current = (event) => { if (event.target === node && event.propertyName === 'transform') complete() }
    node.addEventListener('transitionend', dismissEnd.current)
    geometry.pointerX = geometry.startX
    geometry.pointerY = geometry.startY
    writeDismissShape(0)
    dismissTimer.current = window.setTimeout(complete, duration + 20)
  }

  function writeProgress(value: number) {
    progress.current = Math.max(0, Math.min(1, value))
    workspace.current?.style.setProperty('--film-progress', String(progress.current))
  }

  function setMotion(value: typeof motion.current) {
    motion.current = value
    if (workspace.current) workspace.current.dataset.motion = value
  }

  function clearCompletion() {
    if (completionTimer.current !== null) window.clearTimeout(completionTimer.current)
    completionTimer.current = null
  }

  function completeSwitch() {
    const next = destination.current
    if (next === null) return
    clearCompletion()
    destination.current = null
    setMotion('idle')
    writeProgress(next === 'reading' ? 1 : 0)
    setPanel(next)
  }

  function settle(next: DetailPanel) {
    clearCompletion()
    destination.current = next
    const value = next === 'reading' ? 1 : 0
    if (motion.current !== 'settling' && Math.abs(progress.current - value) < .001) { completeSwitch(); return }
    setMotion('settling')
    writeProgress(value)
    const duration = window.matchMedia('(prefers-reduced-motion: reduce)').matches ? 120 : 320
    completionTimer.current = window.setTimeout(completeSwitch, duration + 40)
  }

  function cancelSwipe() {
    if (gesture.current?.mode === 'dismiss') finishDismiss(false)
    gesture.current = null
    if (motion.current === 'dragging') settle(panel)
  }

  const startSwipe = useEffectEvent((event: TouchEvent) => {
    if (event.touches.length !== 1) { cancelSwipe(); return }
    gesture.current = null
    if (!mobile || dismissState.current !== 'idle' || !(event.target instanceof Element)
      || event.target.closest('input, select, textarea, [contenteditable], pre, .markdown-table-scroll')) return
    const touch = event.touches[0]
    gesture.current = { x: touch.clientX, y: touch.clientY, width: viewport.current?.clientWidth || 1,
      from: progress.current, lastX: touch.clientX, lastTime: performance.now(), velocity: 0, locked: false,
      mode: 'paper' }
  })

  const moveSwipe = useEffectEvent((event: TouchEvent) => {
    const drag = gesture.current
    if (!drag) return
    if (!mobile || event.touches.length !== 1 || window.getSelection()?.toString()) { cancelSwipe(); return }
    const touch = event.touches[0]
    const dx = touch.clientX - drag.x
    const dy = touch.clientY - drag.y
    if (!drag.locked) {
      if (Math.abs(dy) > 8 && Math.abs(dy) > Math.abs(dx)) { gesture.current = null; return }
      if (Math.abs(dx) < 8 || Math.abs(dx) < Math.abs(dy) * 1.2) return
      if (panel === 'reading' && dx < 0) drag.mode = 'dismiss'
      if (drag.mode === 'paper' && motion.current === 'settling') {
        const style = sourcePage.current ? getComputedStyle(sourcePage.current) : null
        const offset = style && style.transform !== 'none' ? new DOMMatrixReadOnly(style.transform).m41 : 0
        const clipped = style?.clipPath.match(/^inset\(\S+\s+([\d.]+)(%|px)/)
        drag.from = clipped ? Number(clipped[1]) / (clipped[2] === '%' ? 100 : drag.width) : -offset / drag.width
        drag.x = touch.clientX
      }
      if (drag.mode === 'paper' && drag.from < .01 && dx > 0) drag.mode = 'dismiss'
      if (drag.mode === 'dismiss') beginDismiss(drag.x, drag.y)
      if (drag.mode === 'paper') {
        clearCompletion()
        destination.current = null
        setMotion('dragging')
      }
      drag.locked = true
    }
    if (event.cancelable) event.preventDefault()
    const now = performance.now()
    if (now > drag.lastTime) drag.velocity = (drag.lastX - touch.clientX) / (now - drag.lastTime)
    drag.lastX = touch.clientX
    drag.lastTime = now
    if (drag.mode === 'dismiss') dragDismiss(dx, dy, drag.width)
    else writeProgress(drag.from + (drag.x - touch.clientX) / drag.width)
  })

  const endSwipe = useEffectEvent((event: TouchEvent) => {
    const start = gesture.current
    gesture.current = null
    if (!start?.locked) return
    if (!mobile || event.touches.length || window.getSelection()?.toString()) {
      if (start.mode === 'dismiss') finishDismiss(false)
      else if (start.mode === 'paper') settle(panel)
      return
    }
    const distance = progress.current - start.from
    const velocity = performance.now() - start.lastTime < 100 ? start.velocity : 0
    if (start.mode === 'dismiss') {
      const touch = event.changedTouches[0]
      if (touch) dragDismiss(touch.clientX - start.x, touch.clientY - start.y, start.width)
      finishDismiss(shouldDismiss())
      return
    }
    const toReading = Math.abs(velocity) > .45 ? velocity > 0 : Math.abs(distance) > .22 ? distance > 0 : progress.current >= .5
    settle(toReading ? 'reading' : 'details')
  })

  const cancelTouch = useEffectEvent(cancelSwipe)
  const transitionFinished = useEffectEvent((event: TransitionEvent) => {
    if (event.target === sourcePage.current && (event.propertyName === 'transform' || event.propertyName === 'clip-path')) completeSwitch()
  })
  const resetForDesktop = useEffectEvent(() => {
    clearCompletion()
    gesture.current = null
    destination.current = null
    setMotion('idle')
    writeProgress(panel === 'reading' ? 1 : 0)
  })

  useEffect(() => {
    const node = workspace.current
    if (!mobile || !node) return
    node.addEventListener('touchstart', startSwipe, { passive: true })
    // Cancel native scrolling only after a horizontal gesture is established.
    node.addEventListener('touchmove', moveSwipe, { passive: false })
    node.addEventListener('touchend', endSwipe)
    node.addEventListener('touchcancel', cancelTouch)
    node.addEventListener('transitionend', transitionFinished)
    return () => {
      node.removeEventListener('touchstart', startSwipe)
      node.removeEventListener('touchmove', moveSwipe)
      node.removeEventListener('touchend', endSwipe)
      node.removeEventListener('touchcancel', cancelTouch)
      node.removeEventListener('transitionend', transitionFinished)
      if (completionTimer.current !== null) window.clearTimeout(completionTimer.current)
      clearDismissCompletion()
      const dialog = dismissTarget.current
      if (dialog && !dialog.hasAttribute('data-closed')) {
        delete dialog.dataset.dismissState
        for (const name of ['--film-dismiss-x', '--film-dismiss-y', '--film-dismiss-scale', '--film-dismiss-duration']) dialog.style.removeProperty(name)
      }
      dismissState.current = 'idle'
    }
  }, [mobile])

  useEffect(() => { if (!mobile) resetForDesktop() }, [mobile])

  function switchWithKeyboard(event: KeyboardEvent<HTMLDivElement>) {
    if (!mobile || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey || !(event.target instanceof Element)
      || event.target.closest('a, button, input, select, textarea, [contenteditable], pre, .markdown-table-scroll')) return
    if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
      event.preventDefault()
      if (dismissState.current !== 'idle') return
      const forward = event.key === 'ArrowLeft'
      if (panel === 'details' && !forward || panel === 'reading' && forward) {
        const bounds = viewport.current?.getBoundingClientRect()
        if (bounds) beginDismiss(bounds.left + bounds.width / 2, bounds.top + bounds.height / 2)
        finishDismiss(true)
      } else settle(forward ? 'reading' : 'details')
    }
  }

  const markdown = work.customMarkdown.trim()
  const body = markdown ? <MarkdownContent>{markdown}</MarkdownContent> : null

  if (!mobile) return <div ref={workspace} className="film-desktop-workspace">
    {header}
    <div className="film-desktop-layout">
      <aside className="film-desktop-aside" aria-label="封面与标签" tabIndex={0}>
        <div className="film-detail-poster" data-detail-media>{cover}</div>
        {tags.length ? <div className="film-tags">{tags.map((tag) => <Badge variant="secondary" key={tag}>{tag}</Badge>)}</div> : null}
      </aside>
      <section className="film-desktop-copy" aria-label="作品正文" tabIndex={markdown ? 0 : undefined}>
        {body}
      </section>
    </div>
    {actions}
  </div>

  return <div ref={workspace} className="film-detail-workspace" data-motion="idle"
    style={{ '--film-progress': panel === 'reading' ? 1 : 0 } as CSSProperties}>
    <div className="film-mobile-navigation">
      <DialogClose render={<Button variant="ghost" size="icon-touch" className="rounded-full" aria-label="关闭作品详情" />}><XIcon /></DialogClose>
    </div>
    <div ref={viewport} className="film-detail-body" onKeyDown={switchWithKeyboard}>
      <section ref={sourcePage} className="film-detail-sheet" aria-hidden={mobile && panel !== 'details'} inert={mobile && panel !== 'details'} aria-label="作品详情">
        <div className="film-detail-paper">
          <div>
            {header}
            <p className="swipe-hint mt-2">左滑查看正文 · 向右滑出屏幕关闭</p>
          </div>
          <div className="film-detail-source" role="region" aria-label="封面与标签" tabIndex={panel !== 'details' ? -1 : 0}>
            <div className="film-detail-poster" data-detail-media={panel === 'details' || undefined}>{cover}</div>
            {tags.length ? <div className="film-tags">{tags.map((tag) => <Badge variant="secondary" key={tag}>{tag}</Badge>)}</div> : null}
          </div>
          {actions}
        </div>
      </section>
      <section className="film-detail-writing" aria-hidden={mobile && panel !== 'reading'} inert={mobile && panel !== 'reading'} aria-label="自定义文本" tabIndex={mobile && panel !== 'reading' ? -1 : 0}>
        <p className="swipe-hint mb-3">右滑返回详情 · 向左滑出屏幕关闭</p>
        {body}
      </section>
    </div>
  </div>

}
