/** 将遮罩起点的手势交给当前对话框，并在滑动结束后抑制误点击。 */

import { useEffectEvent, useLayoutEffect, useState } from 'react'

type BackdropHandlers = {
  start: (event: PointerEvent, backdrop: HTMLElement) => void
  move: (event: PointerEvent) => void
  end: (event: PointerEvent, cancelled: boolean) => void
}

export function useDialogBackdropSwipe(enabled: boolean, handlers: BackdropHandlers) {
  const [surface, setSurface] = useState<HTMLElement | null>(null)
  const startSwipe = useEffectEvent(handlers.start)
  const moveSwipe = useEffectEvent(handlers.move)
  const endSwipe = useEffectEvent(handlers.end)

  useLayoutEffect(() => {
    if (!enabled) return
    const popup = surface?.closest('[data-slot="dialog-content"]')
    const backdrop = popup?.parentElement?.querySelector<HTMLElement>(':scope > [data-slot="dialog-overlay"]')
    if (!popup || !backdrop) return

    let press: { id: number; x: number; y: number } | null = null
    let dragged = false
    const controller = new AbortController()
    const options = { signal: controller.signal }
    backdrop.dataset.swipeEnabled = 'true'

    const start = (event: PointerEvent) => {
      if (!event.isPrimary || event.button !== 0) return
      dragged = false
      if (popup.hasAttribute('data-nested-dialog-open')) return
      press = { id: event.pointerId, x: event.clientX, y: event.clientY }
      backdrop.setPointerCapture(event.pointerId)
      startSwipe(event, backdrop)
    }

    function moved(event: PointerEvent) {
      return press !== null && Math.hypot(event.clientX - press.x, event.clientY - press.y) > 8
    }

    function move(event: PointerEvent) {
      if (press?.id !== event.pointerId) return
      dragged ||= moved(event)
      moveSwipe(event)
    }

    function end(event: PointerEvent) {
      if (press?.id !== event.pointerId) return
      dragged ||= moved(event)
      press = null
      endSwipe(event, event.type !== 'pointerup')
    }

    function click(event: MouseEvent) {
      if (!dragged) return
      dragged = false
      event.preventDefault()
      event.stopImmediatePropagation()
    }

    backdrop.addEventListener('pointerdown', start, options)
    backdrop.addEventListener('pointermove', move, options)
    backdrop.addEventListener('pointerup', end, options)
    backdrop.addEventListener('pointercancel', end, options)
    backdrop.addEventListener('lostpointercapture', end, options)
    // Stop the click generated on release before the dialog handles outside presses.
    backdrop.addEventListener('click', click, { ...options, capture: true })
    return () => {
      controller.abort()
      if (press && backdrop.hasPointerCapture(press.id)) backdrop.releasePointerCapture(press.id)
      delete backdrop.dataset.swipeEnabled
    }
  }, [enabled, surface])

  return setSurface
}
