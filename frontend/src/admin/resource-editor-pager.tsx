/** 复用资源编辑弹窗的上一项、下一项、手势和操作栏。 */

import { createContext, useCallback, useContext, useEffect, useRef, useState, type ReactNode } from 'react'
import { createPortal, flushSync } from 'react-dom'
import { ArrowLeftIcon, ArrowRightIcon } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { useDialogBackdropSwipe } from '@/components/ui/use-dialog-backdrop-swipe'

type Direction = -1 | 1
type Drag = { pointerId: number; x: number; y: number; started: number; width: number; locked: boolean; surface: HTMLElement }
const interactive = 'a, input, textarea, select, label, [role="textbox"], [contenteditable]:not([contenteditable="false"]), [data-slot="input-group"], [data-sortable-tags], .admin-markdown-preview .markdown-content'
const ActionsTarget = createContext<HTMLDivElement | null | undefined>(undefined)

export function ResourceEditorActions({ children, inline }: { children: ReactNode; inline?: (actions: ReactNode) => ReactNode }) {
  const target = useContext(ActionsTarget)
  if (target === undefined) return inline ? inline(children) : children
  return target ? createPortal(children, target) : null
}

export function ResourceEditorPager({ items, itemId, label, unit, disabled, onBeforeNavigate, onNavigate, children }: {
  items: readonly { id: string }[]; itemId: string; label: string; unit: string; disabled?: boolean
  onBeforeNavigate: () => boolean; onNavigate: (id: string) => void; children: ReactNode
}) {
  const viewport = useRef<HTMLDivElement>(null)
  const track = useRef<HTMLDivElement>(null)
  const drag = useRef<Drag | null>(null)
  const suppressClick = useRef(false)
  const shift = useRef(0)
  const frame = useRef<number | null>(null)
  const animation = useRef<Animation | null>(null)
  const [motion, setMotion] = useState<'idle' | 'dragging' | 'settling'>('idle')
  const [actions, setActions] = useState<HTMLDivElement | null>(null)
  const index = items.findIndex(({ id }) => id === itemId)
  const hasNeighbor = items.length > (index === -1 ? 0 : 1)
  const canNavigate = hasNeighbor && !disabled
  const offsets = hasNeighbor ? [-1, 0, 1] : [0]

  useEffect(() => () => {
    if (frame.current !== null) cancelAnimationFrame(frame.current)
    animation.current?.cancel()
  }, [])

  function paintShift() {
    frame.current = null
    track.current?.style.setProperty('--editor-swipe-offset', `${shift.current}px`)
  }

  function settle(direction: Direction | null) {
    if (direction && (!canNavigate || !onBeforeNavigate())) direction = null
    const from = index === -1 && direction === -1 ? 0 : index
    const id = direction ? items[(from + direction + items.length) % items.length].id : null
    if (frame.current !== null) cancelAnimationFrame(frame.current)
    paintShift()
    const node = track.current
    if (!node || window.matchMedia('(prefers-reduced-motion: reduce)').matches || !direction && shift.current === 0) {
      shift.current = 0; paintShift(); setMotion('idle')
      if (id) onNavigate(id)
      return
    }
    setMotion('settling')
    const end = direction ? -direction * (viewport.current?.clientWidth || 0) : 0
    const player = node.animate([
      { transform: `translate3d(${shift.current}px, 0, 0)` },
      { transform: `translate3d(${end}px, 0, 0)` },
    ], { duration: 180, easing: 'cubic-bezier(.16, 1, .3, 1)', fill: 'forwards' })
    animation.current = player
    void player.finished.then(() => {
      flushSync(() => { setMotion('idle'); if (id) onNavigate(id) })
      shift.current = 0; paintShift()
      animation.current = null; player.cancel()
    }, () => { /* Closing the dialog cancels the animation. */ })
  }

  function start(event: PointerEvent, surface: HTMLElement, fromBackdrop = false) {
    if (!event.isPrimary || event.button !== 0) return
    suppressClick.current = false
    if (!canNavigate || motion !== 'idle') return
    const target = event.target
    if (!(target instanceof Element) || !surface.contains(target) || target.closest(interactive)) return
    const button = target.closest('button, [role="button"]')
    if (button && !button.closest('[data-resource-tags]')) return
    const bounds = viewport.current?.getBoundingClientRect()
    if (!bounds || (!fromBackdrop && event.clientX >= bounds.right - 12)) return
    const selection = surface.ownerDocument.getSelection()
    if (selection && !selection.isCollapsed) selection.removeAllRanges()
    drag.current = { pointerId: event.pointerId, x: event.clientX, y: event.clientY, started: performance.now(), width: bounds.width, locked: false, surface }
  }

  function move(event: PointerEvent) {
    const current = drag.current
    if (!current || current.pointerId !== event.pointerId) return
    const x = event.clientX - current.x
    const y = event.clientY - current.y
    if (!current.locked) {
      if (Math.abs(y) > 8 && Math.abs(y) > Math.abs(x)) { drag.current = null; return }
      if (Math.abs(x) < (event.pointerType === 'touch' ? 12 : 8) || Math.abs(x) < Math.abs(y) * 1.5) return
      current.locked = true
      suppressClick.current = true
      current.surface.setPointerCapture(event.pointerId)
      setMotion('dragging')
    }
    event.preventDefault()
    shift.current = Math.max(-current.width * .95, Math.min(current.width * .95, x))
    if (frame.current === null) frame.current = requestAnimationFrame(paintShift)
  }

  function end(event: PointerEvent, cancelled = false) {
    const current = drag.current
    if (!current || current.pointerId !== event.pointerId) return
    drag.current = null
    if (current.surface.hasPointerCapture(event.pointerId)) current.surface.releasePointerCapture(event.pointerId)
    if (!current.locked) return
    const x = event.clientX - current.x
    const distance = Math.abs(x)
    const committed = !cancelled && (distance > Math.min(90, current.width * .2) || distance > 24 && distance / Math.max(1, performance.now() - current.started) > .5)
    settle(committed ? x < 0 ? 1 : -1 : null)
  }

  const setBackdropSurface = useDialogBackdropSwipe(canNavigate, {
    start: (event, backdrop) => start(event, backdrop, true), move, end,
  })
  const viewportRef = useCallback((node: HTMLDivElement | null) => {
    viewport.current = node
    setBackdropSurface(node)
  }, [setBackdropSurface])

  return <ActionsTarget.Provider value={actions}>
    <div ref={viewportRef} className="admin-resource-editor-pager" data-swipe-enabled={canNavigate || undefined} data-motion={motion}
      onPointerDownCapture={(event) => start(event.nativeEvent, event.currentTarget)} onPointerMoveCapture={(event) => move(event.nativeEvent)}
      onPointerUp={(event) => end(event.nativeEvent)} onPointerCancel={(event) => end(event.nativeEvent, true)}
      onPointerLeave={(event) => {
        if (drag.current?.pointerId === event.pointerId && !drag.current.locked) drag.current = null
      }}
      onClickCapture={(event) => {
        if (!suppressClick.current) return
        suppressClick.current = false
        if (event.detail === 0) return
        event.preventDefault(); event.stopPropagation()
      }}
      onDragStart={(event) => { if (event.target instanceof HTMLImageElement) event.preventDefault() }}>
      <div ref={track} className="admin-resource-editor-track">
        {offsets.map((offset) => {
          const active = offset === 0
          return <div key={active ? `editor:${itemId}` : offset} className="admin-resource-editor-page" inert={!active || motion === 'settling'} aria-hidden={!active || undefined} style={{ transform: `translate3d(${offset * 100}%, 0, 0)` }}>
            {active ? <div className="admin-resource-editor-body">
              {items.length > 1 ? <p className="swipe-hint">左右滑动切换{label}</p> : null}
              {children}
            </div> : null}
          </div>
        })}
      </div>
    </div>
    <div className="admin-resource-editor-actions">
      <nav className="admin-resource-editor-navigation" aria-label={`切换${label}`}>
        <Button type="button" variant="ghost" size="icon-touch" aria-label={`上一${unit}${label}`} disabled={!canNavigate || motion !== 'idle'} onClick={() => settle(-1)}><ArrowLeftIcon /></Button>
        <Button type="button" variant="ghost" size="icon-touch" aria-label={`下一${unit}${label}`} disabled={!canNavigate || motion !== 'idle'} onClick={() => settle(1)}><ArrowRightIcon /></Button>
      </nav>
      <div ref={setActions} className="admin-resource-editor-buttons" inert={motion !== 'idle'} />
    </div>
  </ActionsTarget.Provider>
}
