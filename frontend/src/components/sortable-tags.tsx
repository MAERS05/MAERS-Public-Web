/** 标签的选择和拖动排序交互，管理标签时共用。 */

import { useEffect, useEffectEvent, useRef, useState, type KeyboardEvent, type ReactNode } from 'react'
import { flushSync } from 'react-dom'
import { createSortPreview } from '@/lib/sort-preview'
import { moveSortGroup, scrollContainer, sortHoldDelay, type SortControl } from '@/lib/utils'

const moveTolerance = 7
const tagSelector = '[data-sortable-tag]'
const controlSelector = '[data-tag-action], input, textarea, select, a, [contenteditable="true"]'

type Point = { x: number; y: number }
type Preview = {
  slots: { element: HTMLElement; bounds: DOMRect; eligible: boolean }[]
  order: HTMLElement[]
  moving: ReadonlySet<HTMLElement>
  bounds: DOMRect
  from: number
  destination: number
}
type Gesture = {
  kind: 'pointer' | 'touch'; id: number; source: HTMLElement
  start: Point; point: Point; timer: number | null; preview: Preview | null
  scroll: HTMLElement | null
}

function moveTagGroup<T>(order: readonly T[], available: readonly T[], moving: ReadonlySet<T>, source: T, target: T) {
  const sorted = moveSortGroup(available, moving, source, available.indexOf(target))
  const group = new Set(available)
  let index = 0
  return order.map((item) => group.has(item) ? sorted[index++] : item)
}

function hasSortTarget(tags: string[], tag: string, group?: (tag: string) => string) {
  const category = group?.(tag)
  return tags.some((entry) => entry !== tag && group?.(entry) === category)
}

export function SortableTags({ tags, onReorder, renderTag, label, className = '', disabled = false, group }: {
  tags: string[]; onReorder: (tags: string[]) => void; renderTag: (tag: string, sort: SortControl) => ReactNode
  label: string; className?: string; disabled?: boolean; group?: (tag: string) => string
}) {
  const list = useRef<HTMLDivElement>(null)
  const suppressClick = useRef(false)
  const [selectedTags, setSelectedTags] = useState(() => new Set<string>())
  const [announcement, setAnnouncement] = useState('')
  const options = useEffectEvent(() => ({ tags, onReorder, disabled, group, selectedTags }))

  useEffect(() => {
    if (!list.current) return
    const container = list.current
    let drag: Gesture | null = null
    let floating: ReturnType<typeof createSortPreview> | null = null
    let frame = 0
    const animations = new Map<HTMLElement, Animation>()
    const reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)')

    function stopAnimations() {
      for (const animation of animations.values()) animation.cancel()
      animations.clear()
    }

    function slideFrom(element: HTMLElement, previous: DOMRect) {
      if (reducedMotion.matches) return
      const current = element.getBoundingClientRect()
      const x = previous.left - current.left
      const y = previous.top - current.top
      if (Math.abs(x) < 1 && Math.abs(y) < 1) return
      const animation = element.animate(
        [{ transform: `translate3d(${x}px, ${y}px, 0)` }, { transform: 'translate3d(0, 0, 0)' }],
        { duration: 180, easing: 'cubic-bezier(.22,1,.36,1)' },
      )
      animations.set(element, animation)
    }

    function previewOrder(preview: Preview, destination: number) {
      if (destination === preview.destination) return
      const elements = preview.slots.map(({ element }) => element)
      const source = elements[preview.from]
      const available = preview.slots.filter(({ eligible }) => eligible).map(({ element }) => element)
      const next = destination === preview.from ? elements : moveTagGroup(elements, available, preview.moving, source, elements[destination])
      preview.destination = destination
      if (next.every((element, index) => element === preview.order[index])) return

      const neighbors = elements.filter((element) => element !== source)
      const positions = neighbors.map((element) => element.getBoundingClientRect())
      stopAnimations()

      // Flex order makes room for the chip while keeping the touch event's original target mounted.
      next.forEach((element, index) => {
        if (destination === preview.from) element.style.removeProperty('order')
        else element.style.order = String(index)
      })
      preview.order = next
      neighbors.forEach((element, index) => slideFrom(element, positions[index]))
    }

    function paint(autoScroll = true) {
      frame = 0
      if (!drag?.preview || !floating) return
      const { point, start, scroll, preview } = drag
      const dx = point.x - start.x
      const dy = point.y - start.y
      const bounds = scroll?.getBoundingClientRect() ?? { top: 0, bottom: window.innerHeight }
      const edge = 28
      const speed = point.y < bounds.top + edge ? -8 : point.y > bounds.bottom - edge ? 8 : 0
      const before = scroll?.scrollTop ?? window.scrollY
      if (autoScroll && speed) { if (scroll) scroll.scrollTop += speed; else window.scrollBy(0, speed) }

      // Original slots keep hit testing stable when the chips wrap and slide into their new positions.
      const listBounds = container.getBoundingClientRect()
      const { origin } = floating
      const x = origin.left + origin.width / 2 + dx + preview.bounds.left - listBounds.left
      const y = origin.top + origin.height / 2 + dy + preview.bounds.top - listBounds.top
      let destination = preview.from
      let distance = Infinity
      preview.slots.forEach(({ bounds, eligible }, index) => {
        if (!eligible) return
        const score = Math.hypot(Math.max(bounds.left - x, 0, x - bounds.right), Math.max(bounds.top - y, 0, y - bounds.bottom))
        if (score < distance) { destination = index; distance = score }
      })
      previewOrder(preview, destination)
      floating.move(dx, dy)
      if (before !== (scroll?.scrollTop ?? window.scrollY)) frame = requestAnimationFrame(() => paint())
    }

    function finish(cancel = false) {
      if (!drag) return
      if (frame) cancelAnimationFrame(frame)
      frame = 0
      const { timer, preview, point, start } = drag
      if (!cancel && preview && (preview.destination !== preview.from || point.x !== start.x || point.y !== start.y)) paint(false)
      drag = null
      if (timer !== null) window.clearTimeout(timer)
      if (!preview) return

      const { from, slots, order, moving } = preview
      const { tags, onReorder, disabled, selectedTags } = options()
      const unchanged = tags.length === slots.length && slots.every(({ element }, index) => element.dataset.sortableTag === tags[index])
      if (!cancel && !disabled && unchanged) {
        const next = order.map((element) => element.dataset.sortableTag!)
        if (next.some((tag, index) => tag !== tags[index])) {
          flushSync(() => onReorder(next))
          setAnnouncement(moving.size > 1 ? `已移动 ${moving.size} 个标签` : `${tags[from]}已移到第 ${next.indexOf(tags[from]) + 1} 位`)
        }
        slots.forEach(({ element }) => element.style.removeProperty('order'))
        if (selectedTags.size) setSelectedTags(new Set())
      } else {
        previewOrder(preview, from)
      }
      suppressClick.current = !cancel
      delete container.dataset.tagSorting
      floating?.settle()
    }

    function lift(current: Gesture) {
      const { source: grabbed } = current
      const { disabled, group, selectedTags } = options()
      const tag = grabbed.dataset.sortableTag
      if (drag !== current || !tag || grabbed.parentElement !== container || disabled) return
      stopAnimations()
      const slots = Array.from(container.querySelectorAll<HTMLElement>(`:scope > ${tagSelector}`), (element) => ({
        element, bounds: element.getBoundingClientRect(), eligible: group?.(element.dataset.sortableTag!) === group?.(tag),
      }))
      const members = selectedTags.has(tag)
        ? slots.filter(({ element, eligible }) => eligible && selectedTags.has(element.dataset.sortableTag!)).map(({ element }) => element)
        : [grabbed]
      const source = members[0]
      const from = slots.findIndex(({ element }) => element === source)
      if (from < 0) return
      const moving = new Set(members)
      floating?.remove()
      floating = createSortPreview(source, container, current.scroll, moving.size, grabbed)
      container.dataset.tagSorting = 'true'
      current.preview = { slots, order: slots.map(({ element }) => element), moving, bounds: container.getBoundingClientRect(), from, destination: from }
    }

    function begin(target: EventTarget | null, point: Point, kind: Gesture['kind'], id: number) {
      if (drag) return
      suppressClick.current = false
      const { disabled, tags, group } = options()
      if (!(target instanceof Element) || target.closest(controlSelector)) return
      const source = target.closest<HTMLElement>(tagSelector)
      const tag = source?.dataset.sortableTag
      if (disabled || !source || !tag || source.parentElement !== container || !hasSortTarget(tags, tag, group)) return
      const current: Gesture = { kind, id, start: point, point, source, preview: null, scroll: scrollContainer(container), timer: null }
      drag = current
      if (kind === 'touch') current.timer = window.setTimeout(() => { current.timer = null; lift(current) }, sortHoldDelay)
    }

    function move(point: Point) {
      const current = drag
      if (!current) return false
      current.point = point
      const distance = Math.hypot(point.x - current.start.x, point.y - current.start.y)
      if (current.timer !== null) {
        if (distance > moveTolerance) finish(true)
        return false
      }
      if (!current.preview) {
        if (current.kind !== 'pointer' || distance <= moveTolerance) return false
        lift(current)
        if (!current.preview) return false
      }
      if (!frame) frame = requestAnimationFrame(() => paint())
      return true
    }

    const pointerDown = (event: PointerEvent) => {
      if (event.pointerType !== 'touch' && event.isPrimary && event.button === 0) begin(event.target, { x: event.clientX, y: event.clientY }, 'pointer', event.pointerId)
    }
    const pointerMove = (event: PointerEvent) => {
      if (drag?.kind === 'pointer' && drag.id === event.pointerId && move({ x: event.clientX, y: event.clientY })) event.preventDefault()
    }
    const pointerEnd = (event: PointerEvent) => {
      if (drag?.kind === 'pointer' && drag.id === event.pointerId) {
        drag.point = { x: event.clientX, y: event.clientY }
        finish(event.type === 'pointercancel')
      }
    }
    const touchStart = (event: TouchEvent) => {
      if (event.touches.length !== 1) { finish(true); return }
      const touch = event.changedTouches[0]
      if (touch) begin(event.target, { x: touch.clientX, y: touch.clientY }, 'touch', touch.identifier)
    }
    const activeTouch = (event: TouchEvent) => drag?.kind === 'touch' ? Array.from(event.changedTouches).find((touch) => touch.identifier === drag?.id) : undefined
    const touchMove = (event: TouchEvent) => {
      const touch = activeTouch(event)
      if (touch && move({ x: touch.clientX, y: touch.clientY }) && event.cancelable) event.preventDefault()
    }
    const touchEnd = (event: TouchEvent) => {
      const touch = activeTouch(event)
      if (!drag || !touch) return
      drag.point = { x: touch.clientX, y: touch.clientY }
      if (drag.preview && event.cancelable) event.preventDefault()
      finish(event.type === 'touchcancel')
    }
    const cancel = () => finish(true)
    const scroll = () => { if (drag?.preview && !frame) frame = requestAnimationFrame(() => paint()) }
    const contextMenu = (event: MouseEvent) => { if (drag?.preview) event.preventDefault() }
    container.addEventListener('pointerdown', pointerDown)
    window.addEventListener('pointermove', pointerMove)
    window.addEventListener('pointerup', pointerEnd)
    window.addEventListener('pointercancel', pointerEnd)
    window.addEventListener('blur', cancel)
    window.addEventListener('resize', cancel)
    window.addEventListener('scroll', scroll, { capture: true, passive: true })
    container.addEventListener('touchstart', touchStart, { passive: true })
    container.addEventListener('touchmove', touchMove, { passive: false })
    container.addEventListener('touchend', touchEnd)
    container.addEventListener('touchcancel', touchEnd)
    container.addEventListener('contextmenu', contextMenu)
    return () => {
      cancel()
      floating?.remove()
      stopAnimations()
      container.removeEventListener('pointerdown', pointerDown)
      window.removeEventListener('pointermove', pointerMove)
      window.removeEventListener('pointerup', pointerEnd)
      window.removeEventListener('pointercancel', pointerEnd)
      window.removeEventListener('blur', cancel)
      window.removeEventListener('resize', cancel)
      window.removeEventListener('scroll', scroll, true)
      container.removeEventListener('touchstart', touchStart)
      container.removeEventListener('touchmove', touchMove)
      container.removeEventListener('touchend', touchEnd)
      container.removeEventListener('touchcancel', touchEnd)
      container.removeEventListener('contextmenu', contextMenu)
    }
  }, [])

  function toggleSelected(tag: string) {
    const next = new Set(selectedTags)
    if (next.has(tag)) next.delete(tag)
    else next.add(tag)
    setSelectedTags(next)
    setAnnouncement(`${next.has(tag) ? '已选中' : '已取消选择'}${tag}`)
  }

  function keyboard(event: KeyboardEvent<HTMLElement>, tag: string, fromControl = false) {
    if (event.key === 'Escape' && fromControl && selectedTags.size && !list.current?.dataset.tagSorting) {
      event.preventDefault(); event.stopPropagation(); setSelectedTags(new Set()); setAnnouncement('已清空排序选择')
      return
    }
    if (disabled || !event.altKey || !['ArrowLeft', 'ArrowRight'].includes(event.key)) return
    const available = tags.filter((entry) => group?.(entry) === group?.(tag))
    const next = available[available.indexOf(tag) + (event.key === 'ArrowLeft' ? -1 : 1)]
    if (!next) return
    event.preventDefault()
    const moving = selectedTags.has(tag) ? selectedTags : new Set([tag])
    const order = moveTagGroup(tags, available, moving, tag, next)
    if (order.every((entry, index) => entry === tags[index])) return
    onReorder(order)
    const count = available.filter((entry) => moving.has(entry)).length
    setAnnouncement(count > 1 ? `已移动 ${count} 个标签` : `${tag}已移到第 ${order.indexOf(tag) + 1} 位`)
  }

  return <div ref={list} role="list" aria-label={label} data-sortable-tags className={`sortable-tags ${className}`}
    onClickCapture={(event) => { if (suppressClick.current && event.detail > 0) { suppressClick.current = false; event.preventDefault(); event.stopPropagation() } }}
    onKeyDown={(event) => {
      const target = event.target as HTMLElement
      const control = target.closest('[data-sort-menu-trigger]')
      if (!control && target.closest(controlSelector)) return
      const tag = target.closest<HTMLElement>(tagSelector)?.dataset.sortableTag
      if (tag) keyboard(event, tag, Boolean(control))
    }}>
    {tags.map((tag) => {
      const control: SortControl = {
        selected: selectedTags.has(tag),
        disabled: disabled || !hasSortTarget(tags, tag, group),
        toggle: () => toggleSelected(tag),
      }
      return <div key={tag} role="listitem" data-sortable-tag={tag} tabIndex={control.disabled ? undefined : 0}
        aria-description={control.disabled ? undefined : '按住拖动排序，也可按 Alt 加左右方向键'}>
        {renderTag(tag, control)}
      </div>
    })}
    <span className="sr-only" aria-live="polite">{announcement}</span>
  </div>
}
