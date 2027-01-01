/** 列表和网格按资源标识排序，支持分组选中、拖放和键盘操作。 */

import { useEffect, useEffectEvent, useLayoutEffect, useRef, useState, type KeyboardEvent, type PointerEvent, type ReactNode } from 'react'
import { flushSync } from 'react-dom'
import { SortIcon } from '@/components/sort-icon'
import { Button } from '@/components/ui/button'
import { createSortPreview } from '@/lib/sort-preview'
import { closestGridSlot, moveSortGroup, scrollContainer, sortHoldDelay, type SortControl } from '@/lib/utils'

type SortGesture = {
  kind: 'pointer' | 'touch'; pointer: number; source: HTMLElement; grabbed: HTMLElement; preview: ReturnType<typeof createSortPreview> | null
  startX: number; startY: number; x: number; y: number
  scroll: HTMLElement | null; initial: HTMLElement[]; order: HTMLElement[]; moving: ReadonlySet<HTMLElement>
  time: number | null; hold: number | null
}

const moveTolerance = 7
const controlSelector = 'button, input, textarea, select, a[href], label, [contenteditable]:not([contenteditable="false"])'

export function SortableList<T>({ items, itemId, itemLabel, onReorder, renderItem, renderSortControl, disabled = false, className = '', label, layout = 'list', dragOnPress = false }: {
  items: T[]; itemId: (item: T) => string; itemLabel: (item: T) => string
  onReorder: (items: T[]) => void; renderItem: (item: T, handle: ReactNode) => ReactNode
  renderSortControl?: (item: T, control: SortControl) => ReactNode
  disabled?: boolean; className?: string; label: string; layout?: 'list' | 'grid'; dragOnPress?: boolean
}) {
  const grid = layout === 'grid'
  const list = useRef<HTMLDivElement>(null)
  const drag = useRef<SortGesture | null>(null)
  const frame = useRef<number | null>(null)
  const animations = useRef(new Map<HTMLElement, Animation>())
  const floating = useRef<SortGesture['preview']>(null)
  const suppressClick = useRef(false)
  const [selectedIds, setSelectedIds] = useState(() => new Set<string>())
  const [announcement, setAnnouncement] = useState('')
  const latest = useRef({ items, itemId, onReorder, disabled })
  useLayoutEffect(() => { latest.current = { items, itemId, onReorder, disabled } })
  const rows = () => Array.from(list.current?.children || []).filter((node): node is HTMLElement => node instanceof HTMLElement && node.hasAttribute('data-sort-id'))

  function animateReorder(update: () => void) {
    const positions = new Map(rows().map((row) => [row, row.getBoundingClientRect()]))
    for (const animation of animations.current.values()) animation.cancel()
    animations.current.clear()
    update()
    if (window.matchMedia('(prefers-reduced-motion: reduce)').matches) return
    for (const row of rows()) {
      const previous = positions.get(row)
      if (previous === undefined || row === drag.current?.source) continue
      const current = row.getBoundingClientRect()
      const x = previous.left - current.left
      const y = previous.top - current.top
      if (Math.abs(x) < 1 && Math.abs(y) < 1) continue
      const animation = row.animate([{ transform: `translate(${x}px, ${y}px)` }, { transform: 'translate(0, 0)' }], { duration: 180, easing: 'cubic-bezier(.22,1,.36,1)' })
      animations.current.set(row, animation)
    }
  }

  function commitOrder(ids: string[]) {
    const value = latest.current
    const lookup = new Map(value.items.map((item) => [value.itemId(item), item]))
    flushSync(() => value.onReorder(ids.map((id) => lookup.get(id)!)))
  }

  function drawFrame(time: number, autoScroll = true) {
    frame.current = null
    const current = drag.current
    const container = list.current
    if (!current?.preview || !container) return
    const { preview, startX, startY, x, y } = current
    const dx = grid ? x - startX : 0
    const dy = y - startY
    let scrolled = false
    if (current.scroll && autoScroll) {
      const bounds = current.scroll.getBoundingClientRect()
      const edge = Math.min(48, bounds.height / 4)
      const speed = current.y < bounds.top + edge ? -Math.min(1, (bounds.top + edge - current.y) / edge)
        : current.y > bounds.bottom - edge ? Math.min(1, (current.y - bounds.bottom + edge) / edge) : 0
      const before = current.scroll.scrollTop
      const elapsed = current.time === null ? 16 : Math.min(32, Math.max(1, time - current.time))
      current.scroll.scrollTop += speed * 260 * elapsed / 1000
      scrolled = before !== current.scroll.scrollTop
    }
    current.time = time
    preview.move(dx, dy)
    const bounds = container.getBoundingClientRect()
    const centerY = preview.origin.top + preview.origin.height / 2 + dy - bounds.top + container.scrollTop
    const existing = current.order
    const from = existing.indexOf(current.source)
    if (from < 0) return
    // Layout offsets ignore ongoing FLIP transforms, so items do not oscillate.
    let target: number
    if (grid) {
      const centerX = preview.origin.left + preview.origin.width / 2 + dx - bounds.left + container.scrollLeft
      target = closestGridSlot(existing, centerX, centerY)
    } else {
      const siblings = existing.filter((row) => row !== current.source)
      target = siblings.findIndex((row) => centerY < row.offsetTop + row.offsetHeight / 2)
      if (target < 0) target = siblings.length
    }
    if (target !== from) {
      const next = moveSortGroup(current.initial, current.moving, current.source, target)
      if (next.some((row, index) => row !== existing[index])) {
        animateReorder(() => {
          // Keep the original touch target mounted while the rows move visually.
          next.forEach((row, index) => { row.style.order = String(index) })
          current.order = next
        })
      }
    }
    if (scrolled) frame.current = requestAnimationFrame(drawFrame)
  }

  function pressableRow(target: EventTarget | null) {
    if (!(target instanceof Element) || target.closest('[data-sortable-tags]')) return null
    const control = target.closest(controlSelector)
    return control && !control.hasAttribute('data-sort-press') ? null : target.closest<HTMLElement>('[data-sort-id]')
  }

  function start(grabbed: HTMLElement | null, kind: SortGesture['kind'], pointer: number, x: number, y: number, hold: boolean) {
    const container = list.current
    if (!container || !grabbed || grabbed.parentElement !== container || disabled || items.length < 2 || drag.current) return
    const initial = rows()
    const members = selectedIds.has(grabbed.dataset.sortId!)
      ? initial.filter((row) => selectedIds.has(row.dataset.sortId!)) : [grabbed]
    const moving = new Set(members)
    const current: SortGesture = { kind, pointer, grabbed, source: members[0], preview: null,
      startX: x, startY: y, x, y, scroll: scrollContainer(container),
      initial, order: initial, moving, time: null, hold: null }
    drag.current = current
    if (hold) current.hold = window.setTimeout(() => { current.hold = null; lift(current) }, sortHoldDelay)
  }

  function lift(current: SortGesture) {
    const container = list.current
    if (drag.current !== current) return
    if (!container || current.source.parentElement !== container || current.grabbed.parentElement !== container || latest.current.disabled) {
      finish(true)
      return
    }
    if (current.kind === 'pointer' && !container.hasPointerCapture(current.pointer)) container.setPointerCapture(current.pointer)
    animations.current.get(current.source)?.cancel()
    animations.current.delete(current.source)
    floating.current?.remove()
    current.preview = createSortPreview(current.source, container, current.scroll, current.moving.size, current.grabbed)
    floating.current = current.preview
    suppressClick.current = true
  }

  function move(current: SortGesture, x: number, y: number) {
    current.x = x
    current.y = y
    const distance = Math.hypot(x - current.startX, y - current.startY)
    if (current.hold !== null) {
      if (distance > moveTolerance) finish(true)
      return false
    }
    if (!current.preview && distance >= 4) lift(current)
    if (!current.preview) return false
    if (frame.current === null) frame.current = requestAnimationFrame(drawFrame)
    return true
  }

  function finish(cancel = false) {
    const current = drag.current
    if (!current) return
    if (current.hold !== null) window.clearTimeout(current.hold)
    if (frame.current !== null) cancelAnimationFrame(frame.current)
    frame.current = null
    const { source, preview } = current
    if (preview) {
      const live = rows()
      cancel ||= latest.current.disabled || live.length !== current.initial.length || live.some((row, index) => row !== current.initial[index])
      const reset = () => current.initial.forEach((row) => row.style.removeProperty('order'))
      if (cancel) animateReorder(reset)
      else {
        reset()
        if (current.order.some((row, index) => row !== current.initial[index])) commitOrder(current.order.map((row) => row.dataset.sortId!))
      }
    }
    drag.current = null
    if (current.kind === 'pointer' && list.current?.hasPointerCapture(current.pointer)) list.current.releasePointerCapture(current.pointer)
    if (!preview) return
    if (!cancel && selectedIds.size) setSelectedIds(new Set())
    preview.settle()
    const index = rows().findIndex((row) => row === source)
    const item = items.find((entry) => itemId(entry) === source.dataset.sortId)
    setAnnouncement(cancel ? '已取消排序' : current.moving.size > 1 ? `已移动 ${current.moving.size} 项` : `${item ? itemLabel(item) : ''}已移到第 ${index + 1} 位`)
  }

  function end(current: SortGesture, x: number, y: number, cancel = false) {
    const moved = current.time !== null || x !== current.startX || y !== current.startY
    if (current.preview && !cancel && moved) {
      if (frame.current !== null) cancelAnimationFrame(frame.current)
      current.x = x
      current.y = y
      drawFrame(performance.now(), false)
    }
    finish(cancel)
  }

  function startPointer(event: PointerEvent<HTMLDivElement>) {
    if (!(event.target instanceof Element) || event.button !== 0 || !event.isPrimary || drag.current) return
    suppressClick.current = false
    const handle = event.target.closest<HTMLElement>('.sortable-handle')
    if (event.pointerType === 'touch' && !handle) return
    const source = handle ? handle.closest<HTMLElement>('[data-sort-id]') : pressableRow(event.target)
    start(source, 'pointer', event.pointerId, event.clientX, event.clientY, !handle && !dragOnPress)
  }

  function cancelPointer(event: PointerEvent<HTMLDivElement>) {
    if (drag.current?.kind === 'pointer' && drag.current.pointer === event.pointerId) finish(true)
  }

  const onTouchStart = useEffectEvent((event: TouchEvent) => {
    if (event.touches.length !== 1) { if (drag.current?.kind === 'touch') finish(true); return }
    if (drag.current) return
    suppressClick.current = false
    const touch = event.changedTouches[0]
    if (touch) start(pressableRow(event.target), 'touch', touch.identifier, touch.clientX, touch.clientY, true)
  })

  const onTouchMove = useEffectEvent((event: TouchEvent) => {
    const current = drag.current
    if (current?.kind !== 'touch') return
    const touch = Array.from(event.changedTouches).find(({ identifier }) => identifier === current.pointer)
    if (!touch) return
    if (current.preview && !event.cancelable) { finish(true); return }
    if (move(current, touch.clientX, touch.clientY) && event.cancelable) event.preventDefault()
  })

  const onTouchEnd = useEffectEvent((event: TouchEvent) => {
    const current = drag.current
    if (current?.kind !== 'touch') return
    const touch = Array.from(event.changedTouches).find(({ identifier }) => identifier === current.pointer)
    if (!touch) return
    if (current.preview && event.cancelable) event.preventDefault()
    end(current, touch.clientX, touch.clientY, event.type === 'touchcancel')
  })

  const cancelGesture = useEffectEvent(() => finish(true))

  function toggleSelected(item: T) {
    const id = itemId(item)
    const next = new Set(selectedIds)
    if (next.has(id)) next.delete(id)
    else next.add(id)
    setSelectedIds(next)
    setAnnouncement(`${next.has(id) ? '已选中' : '已取消选择'}${itemLabel(item)}`)
  }

  function keyboard(event: KeyboardEvent<HTMLElement>, id: string) {
    if (event.key === 'Escape' && !drag.current && selectedIds.size) {
      event.preventDefault()
      event.stopPropagation()
      setSelectedIds(new Set())
      setAnnouncement('已清空排序选择')
      return
    }
    const vertical = event.key === 'ArrowUp' || event.key === 'ArrowDown'
    if (disabled || drag.current || !event.altKey || !(vertical || (grid && ['ArrowLeft', 'ArrowRight'].includes(event.key)))) return
    event.preventDefault()
    event.stopPropagation()
    const ids = items.map(itemId)
    const index = ids.indexOf(id)
    const cells = grid && vertical ? rows() : []
    const stride = cells.filter((cell) => cell.offsetTop === cells[0].offsetTop).length || 1
    let destination = index + (event.key === 'ArrowUp' || event.key === 'ArrowLeft' ? -stride : stride)
    if (destination >= ids.length && cells[index] && cells[index].offsetTop < cells[cells.length - 1].offsetTop) destination = ids.length - 1
    if (destination < 0 || destination >= ids.length) return
    const moving = selectedIds.has(id) ? selectedIds : new Set([id])
    const next = moveSortGroup(ids, moving, id, destination)
    if (next.every((item, position) => item === ids[position])) return
    animateReorder(() => commitOrder(next))
    const control = event.target as HTMLElement
    control.focus({ preventScroll: true })
    const count = ids.filter((item) => moving.has(item)).length
    setAnnouncement(count > 1 ? `已移动 ${count} 项` : `${itemLabel(items[index])}已移到第 ${next.indexOf(id) + 1} 位`)
  }

  useEffect(() => {
    const container = list.current
    if (!container) return
    const running = animations.current
    container.addEventListener('touchstart', onTouchStart, { passive: true })
    container.addEventListener('touchmove', onTouchMove, { passive: false })
    container.addEventListener('touchend', onTouchEnd, { passive: false })
    container.addEventListener('touchcancel', onTouchEnd)
    window.addEventListener('blur', cancelGesture)
    window.addEventListener('resize', cancelGesture)
    return () => {
      container.removeEventListener('touchstart', onTouchStart)
      container.removeEventListener('touchmove', onTouchMove)
      container.removeEventListener('touchend', onTouchEnd)
      container.removeEventListener('touchcancel', onTouchEnd)
      window.removeEventListener('blur', cancelGesture)
      window.removeEventListener('resize', cancelGesture)
      if (drag.current?.hold != null) window.clearTimeout(drag.current.hold)
      drag.current?.initial.forEach((row) => row.style.removeProperty('order'))
      drag.current = null
      floating.current?.remove()
      floating.current = null
      if (frame.current !== null) cancelAnimationFrame(frame.current)
      for (const animation of running.values()) animation.cancel()
    }
  }, [])

  return <div ref={list} role="list" aria-label={label} data-layout={layout} data-sort-enabled={!disabled && items.length > 1 ? true : undefined} className={`sortable-list ${className}`}
    onPointerDown={startPointer}
    onPointerMove={(event) => {
      const current = drag.current
      if (current?.kind === 'pointer' && current.pointer === event.pointerId && move(current, event.clientX, event.clientY)) {
        event.preventDefault()
        event.stopPropagation()
      }
    }}
    onPointerUp={(event) => {
      const current = drag.current
      if (current?.kind === 'pointer' && current.pointer === event.pointerId) end(current, event.clientX, event.clientY)
    }}
    onPointerLeave={(event) => { if (!drag.current?.preview) cancelPointer(event) }}
    onPointerCancel={cancelPointer}
    onLostPointerCapture={(event) => {
      // Touch first captures the handle, then transfers capture to the list when it lifts.
      if (event.target === event.currentTarget) cancelPointer(event)
    }}
    onClickCapture={(event) => { if (suppressClick.current && event.detail > 0) { suppressClick.current = false; event.preventDefault(); event.stopPropagation() } }}
    onDragStart={(event) => { if (!disabled && pressableRow(event.target)) event.preventDefault() }}
    onContextMenu={(event) => { if (drag.current) event.preventDefault() }}
    onKeyDown={(event) => {
      const trigger = (event.target as HTMLElement).closest('[data-sort-menu-trigger]')
      if (!trigger || trigger.closest('[data-sortable-tags]')) return
      const row = trigger.closest<HTMLElement>('[data-sort-id]')
      if (row?.dataset.sortId && row.parentElement === list.current) keyboard(event, row.dataset.sortId)
    }}
    onKeyDownCapture={(event) => { if (event.key === 'Escape' && drag.current) { event.preventDefault(); event.stopPropagation(); finish(true) } }}>
    {items.map((item) => {
      const id = itemId(item)
      const control: SortControl = {
        selected: selectedIds.has(id),
        disabled: disabled || items.length < 2,
        toggle: () => toggleSelected(item),
      }
      const handle = renderSortControl ? renderSortControl(item, control) :
        <Button type="button" variant={control.selected ? 'default' : 'ghost'} size="icon-sm" className="sortable-handle" disabled={control.disabled}
          aria-pressed={control.selected} aria-label={`选择${itemLabel(item)}参与排序`} title="点按选择，拖动排序"
          aria-description="可点按选中多项，批量拖动以列表中最靠前的已选项定位。也可按 Alt 加方向键调整顺序。"
          onKeyDown={(event) => keyboard(event, id)} onClick={control.toggle}>
          <SortIcon aria-hidden="true" />
        </Button>
      return <div role="listitem" key={id} data-sort-id={id} className="sortable-item">
        {renderItem(item, handle)}
      </div>
    })}
    <span className="sr-only" aria-live="polite">{announcement}</span>
  </div>
}
