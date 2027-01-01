/** 浮动导航的展开、拖动和停靠行为，区分拖动与点击。 */

import { useEffect, useId, useLayoutEffect, useRef, useState } from 'react'
import type { CSSProperties, KeyboardEvent, MouseEvent, PointerEvent } from 'react'
import { HandIcon, ImageIcon } from 'lucide-react'
import type { LucideIcon } from 'lucide-react'

import { Button } from '@/components/ui/button'
import { buttonVariants } from '@/components/ui/button-variants'
import { cn } from '@/lib/utils'
import { viewerPages, type ViewerSection } from '@/lib/viewer-pages'

export type NavigationSection = ViewerSection

type NavigationLink = {
  href: string
  label: string
  Icon: LucideIcon
  section?: NavigationSection
  current?: boolean
  target?: '_blank'
}

const viewerLinks: readonly NavigationLink[] = viewerPages.map(({ id, label, Icon }) => ({
  section: id, href: `#${id}`, label, Icon: id === 'album' ? ImageIcon : Icon,
}))

type Side = 'left' | 'right'
type Drag = {
  pointerId: number
  startX: number
  startY: number
  startScrollTop: number
  scrollPerPixel: number
}
const sideKey = 'maers:dot-navigation-side'
const dotSize = 11

function readSide(): Side {
  try {
    if (localStorage.getItem(sideKey) === 'left') return 'left'
  } catch { /* Storage may be unavailable. */ }
  return 'right'
}

export function DotNavigation({ onSelect, links = viewerLinks }: {
  onSelect?: (section: NavigationSection) => void
  links?: readonly NavigationLink[]
}) {
  const [isOpen, setIsOpen] = useState(false)
  const [side, setSide] = useState(readSide)
  const panelId = useId()
  const rootRef = useRef<HTMLDivElement>(null)
  const dotRef = useRef<HTMLButtonElement>(null)
  const drag = useRef<Drag | null>(null)
  const moved = useRef(false)

  useLayoutEffect(() => {
    const root = rootRef.current
    const scrollArea = root?.parentElement
    if (!root || !scrollArea) return

    let visible = false
    let scrollRange = 0
    const syncProgress = () => {
      if (!visible) return
      const progress = scrollRange > 0
        ? Math.max(0, Math.min(1, scrollArea.scrollTop / scrollRange))
        : 0
      root.style.setProperty('--dot-progress', String(progress))
      const up = String(progress > 0.5)
      if (root.dataset.up !== up) root.dataset.up = up
    }
    const measure = () => {
      visible = root.clientWidth > 0
      if (!visible) return
      const height = scrollArea.clientHeight
      root.style.setProperty('--dot-viewport-height', height + 'px')
      scrollRange = scrollArea.scrollHeight - height
      syncProgress()
    }

    // Content can grow after the first page of photos or covers has loaded.
    const observer = new ResizeObserver(measure)
    observer.observe(scrollArea)
    for (const child of scrollArea.children) observer.observe(child)
    measure()
    scrollArea.addEventListener('scroll', syncProgress, { passive: true })
    return () => {
      observer.disconnect()
      scrollArea.removeEventListener('scroll', syncProgress)
    }
  }, [])

  useEffect(() => {
    if (!isOpen) return
    function closeOnOutsideClick(event: globalThis.MouseEvent) {
      if (event.target instanceof Node && !rootRef.current?.contains(event.target)) {
        if (rootRef.current?.contains(document.activeElement)) dotRef.current?.focus({ preventScroll: true })
        setIsOpen(false)
      }
    }
    function closeOnEscape(event: globalThis.KeyboardEvent) {
      if (event.key !== 'Escape' || event.defaultPrevented || !rootRef.current?.clientWidth) return
      event.preventDefault()
      setIsOpen(false)
      dotRef.current?.focus({ preventScroll: true })
    }
    document.addEventListener('click', closeOnOutsideClick)
    document.addEventListener('keydown', closeOnEscape)
    return () => {
      document.removeEventListener('click', closeOnOutsideClick)
      document.removeEventListener('keydown', closeOnEscape)
    }
  }, [isOpen])

  function startDrag(event: PointerEvent<HTMLButtonElement>) {
    if (!event.isPrimary || event.button !== 0) return
    const scrollArea = rootRef.current?.parentElement
    if (!scrollArea) return
    const height = scrollArea.clientHeight
    const scrollRange = Math.max(0, scrollArea.scrollHeight - height)
    moved.current = false
    drag.current = {
      pointerId: event.pointerId,
      startX: event.clientX,
      startY: event.clientY,
      startScrollTop: Math.min(scrollRange, Math.max(0, scrollArea.scrollTop)),
      scrollPerPixel: scrollRange / Math.max(1, height - dotSize),
    }
    event.currentTarget.setPointerCapture(event.pointerId)
  }

  function moveDrag(event: PointerEvent<HTMLButtonElement>) {
    const active = drag.current
    if (active?.pointerId !== event.pointerId) return
    const distance = event.clientY - active.startY
    if (!moved.current && Math.hypot(event.clientX - active.startX, distance) < 6) return
    moved.current = true
    rootRef.current?.parentElement?.scrollTo({
      top: active.startScrollTop + distance * active.scrollPerPixel,
      behavior: 'instant',
    })
  }

  function endDrag(event: PointerEvent<HTMLButtonElement>) {
    if (drag.current?.pointerId === event.pointerId) drag.current = null
  }

  function toggle(event: MouseEvent<HTMLButtonElement>) {
    if (moved.current && event.detail !== 0) return
    setIsOpen((open) => !open)
  }

  function scrollWithKeyboard(event: KeyboardEvent<HTMLButtonElement>) {
    if (event.key !== 'ArrowUp' && event.key !== 'ArrowDown') return
    event.preventDefault()
    rootRef.current?.parentElement?.scrollBy({
      top: event.key === 'ArrowUp' ? -40 : 40,
      behavior: 'instant',
    })
  }

  function switchSide() {
    const next = side === 'right' ? 'left' : 'right'
    setSide(next)
    try { localStorage.setItem(sideKey, next) } catch { /* The current page still retains the selection. */ }
  }

  function select(section?: NavigationSection) {
    setIsOpen(false)
    dotRef.current?.focus({ preventScroll: true })
    if (!section) return
    onSelect?.(section)
  }

  return (
    <div
      ref={rootRef}
      className="dot-navigation"
      data-open={isOpen}
      data-side={side}
      style={{ '--dot-size': dotSize + 'px' } as CSSProperties}
    >
      <Button
        ref={dotRef}
        type="button"
        variant="cursor"
        size="icon-touch"
        className="dot-navigation__dot"
        aria-label={isOpen ? '收起内容导航' : '展开内容导航'}
        aria-description="拖动圆点或使用上下方向键滚动页面。"
        aria-expanded={isOpen}
        aria-controls={panelId}
        onClick={toggle}
        onKeyDown={scrollWithKeyboard}
        onPointerDown={startDrag}
        onPointerMove={moveDrag}
        onLostPointerCapture={endDrag}
        onContextMenu={(event) => event.preventDefault()}
      />
      <nav id={panelId} className="dot-navigation__panel" aria-label="内容导航" inert={!isOpen}>
        <div className="dot-navigation__header">
          <Button
            type="button"
            variant="ghost"
            size="icon-touch"
            className="dot-navigation__hand"
            aria-label={side === 'right' ? '切换为左手操作' : '切换为右手操作'}
            onClick={switchSide}
          >
            <HandIcon strokeWidth={1.6} aria-hidden="true" />
          </Button>
        </div>
        <div className="dot-navigation__links">
          {links.map(({ href, label, Icon, section, current, target }) => (
            <a
              key={href}
              href={href}
              target={target}
              rel={target ? 'noopener noreferrer' : undefined}
              aria-current={current ? 'page' : undefined}
              className={cn(buttonVariants({ variant: current ? 'secondary' : 'ghost', size: 'navigation' }), 'dot-navigation__option')}
              onClick={() => select(section)}
            >
              <Icon data-icon="inline-start" strokeWidth={1.6} aria-hidden="true" />
              <span>{label}</span>
            </a>
          ))}
        </div>
      </nav>
    </div>
  )
}
