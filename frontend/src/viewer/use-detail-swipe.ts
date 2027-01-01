/** 详情弹窗共享的滑动手势、翻页和滑出关闭。 */

import { useCallback, useLayoutEffect, useRef, type DragEvent, type MouseEvent, type PointerEvent as ReactPointerEvent, type RefObject } from 'react'
import { flushSync } from 'react-dom'
import { useDialogBackdropSwipe } from '@/components/ui/use-dialog-backdrop-swipe'

export type SwipeDirection = -1 | 1

type Gesture = {
  pointerId: number; x: number; y: number; started: number; width: number; offset: number; locked: boolean
  surface: HTMLElement; fromBackdrop: boolean
}

const nativeControls = 'input, select, textarea, [contenteditable], video, iframe, pre, .markdown-table-scroll'
const touchSlop = 12

export function useDetailSwipe({ track, attach, onNavigate }: {
  track: RefObject<HTMLElement | null>
  attach: (node: HTMLDivElement | null) => void | (() => void)
  onNavigate?: (direction: SwipeDirection) => void
}) {
  const gesture = useRef<Gesture | null>(null)
  const animation = useRef<Animation | null>(null)
  const suppressClick = useRef(false)
  const enabled = Boolean(onNavigate)

  const preventNativeSwipe = useCallback((event: TouchEvent) => {
    const current = gesture.current
    if (!current || event.touches.length !== 1 || !event.cancelable) return
    const touch = event.touches[0]
    const x = Math.abs(touch.clientX - current.x)
    const y = Math.abs(touch.clientY - current.y)
    if (current.locked || (x >= touchSlop && x >= y * 1.5)) event.preventDefault()
  }, [])

  const stopTracking = useCallback(() => {
    const current = gesture.current
    gesture.current = null
    if (current && !current.fromBackdrop && current.surface.hasPointerCapture(current.pointerId)) {
      current.surface.releasePointerCapture(current.pointerId)
    }
  }, [])

  const reset = useCallback(() => {
    stopTracking()
    animation.current?.cancel()
    animation.current = null
    const node = track.current
    if (node) {
      node.style.removeProperty('transform')
      node.removeAttribute('data-detail-swiping')
    }
  }, [stopTracking, track])

  useLayoutEffect(() => {
    if (!enabled) reset()
    return reset
  }, [enabled, reset])

  function start(event: PointerEvent, surface: HTMLElement, fromBackdrop = false) {
    if (!event.isPrimary || event.button !== 0) return
    stopTracking()
    suppressClick.current = false
    const { target } = event
    const touch = event.pointerType === 'touch'
    if (!enabled || animation.current || !(target instanceof Element) || !surface.contains(target)
      || target.closest(nativeControls) || (!touch && target.closest('a, button'))) return
    const width = track.current?.clientWidth
    if (!width || (!fromBackdrop && !touch && event.clientX >= surface.getBoundingClientRect().right - 12)) return
    if (!target.closest('.markdown-content, a, button')) {
      const selection = surface.ownerDocument.getSelection()
      if (selection && !selection.isCollapsed) selection.removeAllRanges()
    }
    gesture.current = {
      pointerId: event.pointerId, x: event.clientX, y: event.clientY, started: performance.now(),
      width, offset: 0, locked: false, surface, fromBackdrop,
    }
  }

  function move(event: PointerEvent) {
    const current = gesture.current
    const node = track.current
    if (!node || !current || current.pointerId !== event.pointerId) return
    const x = event.clientX - current.x
    const y = event.clientY - current.y
    if (!current.locked) {
      if ((Math.abs(y) > 8 && Math.abs(y) > Math.abs(x)) || current.surface.ownerDocument.getSelection()?.toString()) {
        stopTracking()
        return
      }
      if (Math.abs(x) < (event.pointerType === 'touch' ? touchSlop : 8) || Math.abs(x) < Math.abs(y) * 1.5) return
      current.locked = true
      suppressClick.current = true
      // Touch keeps implicit capture on the pressed element, so later taps still reach it normally.
      if (!current.fromBackdrop && event.pointerType !== 'touch') current.surface.setPointerCapture(event.pointerId)
      node.setAttribute('data-detail-swiping', '')
    }
    event.preventDefault()
    current.offset = Math.max(-current.width, Math.min(current.width, x))
    node.style.setProperty('transform', `translate3d(${current.offset}px, 0, 0)`)
  }

  function end(event: PointerEvent, cancelled = false) {
    const current = gesture.current
    if (!current || current.pointerId !== event.pointerId) return
    stopTracking()
    if (!current.locked) return

    const node = track.current
    const distance = Math.abs(event.clientX - current.x)
    const duration = Math.max(1, performance.now() - current.started)
    const turned = !cancelled && (distance > Math.min(90, current.width * .2) || distance > 24 && distance / duration > .5)
    const direction = event.clientX < current.x ? 1 : -1
    if (!node || window.matchMedia('(prefers-reduced-motion: reduce)').matches) {
      reset()
      if (turned) onNavigate?.(direction)
      return
    }

    const endOffset = turned ? -direction * current.width : 0
    const player = node.animate([
      { transform: `translate3d(${current.offset}px, 0, 0)` },
      { transform: `translate3d(${endOffset}px, 0, 0)` },
    ], { duration: 180, easing: 'cubic-bezier(.16, 1, .3, 1)', fill: 'forwards' })
    animation.current = player
    player.onfinish = () => {
      if (animation.current !== player) return
      animation.current = null
      if (turned) flushSync(() => onNavigate?.(direction))
      node.style.removeProperty('transform')
      node.removeAttribute('data-detail-swiping')
      player.cancel()
    }
  }

  const setBackdropSurface = useDialogBackdropSwipe(enabled, {
    start: (event, backdrop) => start(event, backdrop, true), move, end,
  })
  const surfaceRef = useCallback((node: HTMLDivElement | null) => {
    setBackdropSurface(node)
    if (!node) return
    const detach = attach(node)
    // Chrome decides whether touch moves can be cancelled when the touch starts.
    node.addEventListener('touchmove', preventNativeSwipe, { passive: false })
    return () => {
      setBackdropSurface(null)
      node.removeEventListener('touchmove', preventNativeSwipe)
      detach?.()
    }
  }, [attach, preventNativeSwipe, setBackdropSurface])

  return {
    surfaceRef,
    reset,
    isBusy: () => Boolean(gesture.current?.locked || animation.current),
    handlers: {
      onPointerDown: (event: ReactPointerEvent<HTMLElement>) => start(event.nativeEvent, event.currentTarget),
      onPointerMove: (event: ReactPointerEvent<HTMLElement>) => move(event.nativeEvent),
      onPointerUp: (event: ReactPointerEvent<HTMLElement>) => end(event.nativeEvent),
      onPointerCancel: (event: ReactPointerEvent<HTMLElement>) => end(event.nativeEvent, true),
      onLostPointerCapture: (event: ReactPointerEvent<HTMLElement>) => end(event.nativeEvent, true),
      onPointerLeave: (event: ReactPointerEvent<HTMLElement>) => {
        if (gesture.current?.pointerId === event.pointerId && !gesture.current.locked) stopTracking()
      },
      onClickCapture: (event: MouseEvent<HTMLElement>) => {
        const block = animation.current || suppressClick.current && event.detail > 0
        suppressClick.current = false
        if (block) { event.preventDefault(); event.stopPropagation() }
      },
      onDragStart: (event: DragEvent<HTMLElement>) => {
        if (event.target instanceof HTMLImageElement) event.preventDefault()
      },
    },
  }
}
