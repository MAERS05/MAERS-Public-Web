/** 协调列表封面到详情的共享图片动画，并在真实图片就绪后交接。 */

import { useCallback, useRef, useState } from 'react'

function visibleFrame(element: HTMLElement | null) {
  if (!element?.isConnected) return null
  const box = element.getBoundingClientRect()
  if (!box.width || !box.height || box.bottom <= 0 || box.top >= window.innerHeight || box.right <= 0 || box.left >= window.innerWidth) return null
  return {
    left: `${box.left}px`, top: `${box.top}px`, width: `${box.width}px`, height: `${box.height}px`,
    borderRadius: getComputedStyle(element).borderRadius,
  }
}

function imageInside(element: HTMLElement | null) {
  return element instanceof HTMLImageElement ? element : element?.querySelector('img') ?? null
}

function loadedImage(element: HTMLElement | null) {
  const image = imageInside(element)
  return image?.complete && image.naturalWidth > 0 ? image : null
}

function startImageTransfer(popup: HTMLDivElement, opener: HTMLElement | null, closing: boolean, options: KeyframeAnimationOptions) {
  const cover = opener?.querySelector<HTMLElement>('[data-detail-cover]') ?? opener
  const media = popup.querySelector<HTMLElement>('[data-detail-media]')
  const display = media?.querySelector<HTMLElement>('[data-detail-cover], :scope > img, :scope > iframe') ?? media
  const source = visibleFrame(cover)
  const destination = visibleFrame(display)
  const picture = (closing ? loadedImage(display) : null) ?? loadedImage(cover)
  if (!media || !source || !destination || !picture) return null

  const image = document.createElement('img')
  image.className = 'detail-motion-image'
  image.alt = ''
  image.setAttribute('aria-hidden', 'true')
  image.style.objectPosition = getComputedStyle(picture).objectPosition
  image.referrerPolicy = picture.referrerPolicy
  image.src = picture.currentSrc || picture.src
  const mediaStyle = media.style
  const originalVisibility = mediaStyle.visibility
  mediaStyle.visibility = 'hidden'
  document.body.append(image)
  const travel = image.animate(closing ? [destination, source] : [source, destination], options)
  const ready = closing ? undefined : imageInside(display)?.decode().catch(() => {})
  let dissolve: Animation | undefined
  let cancelled = false
  let hidden = true

  function reveal() {
    if (!hidden) return
    mediaStyle.visibility = originalVisibility
    hidden = false
  }

  function cancel() {
    if (cancelled) return
    cancelled = true
    reveal()
    image.remove()
    travel.cancel()
    dissolve?.cancel()
  }

  async function handoff() {
    if (cancelled) return
    if (!closing) reveal()
    // Keep the covering image opaque until the destination can paint behind it.
    await ready
    if (cancelled) return
    dissolve = image.animate({ opacity: [1, 0] }, { duration: 90, fill: 'forwards' })
    await dissolve.finished.catch(() => {})
    cancel()
  }

  return { travel, handoff, cancel }
}

function playDetailMotion(popup: HTMLDivElement, opener: HTMLElement | null, closing: boolean) {
  if (window.matchMedia('(prefers-reduced-motion: reduce)').matches) return null
  const frames = { opacity: closing ? [1, 0] : [0, 1] }
  const options = {
    duration: closing ? 220 : 300,
    easing: 'cubic-bezier(.22, 1, .36, 1)',
    fill: closing ? 'forwards' : 'none',
  } as const
  const transfer = startImageTransfer(popup, opener, closing, { ...options, fill: 'both' })
  const players = [popup.animate(frames, options)]
  const backdrop = popup.parentElement?.querySelector('[data-slot="dialog-overlay"]')
  if (backdrop) players.push(backdrop.animate(frames, options))
  const motion = Promise.allSettled([...players, ...(transfer ? [transfer.travel] : [])].map((player) => player.finished))
  const handoff = motion.then(() => transfer?.handoff())
  return {
    cancel: () => { transfer?.cancel(); players.forEach((player) => player.cancel()) },
    finished: closing ? handoff : motion,
  }
}

export function useDetailMotion(opener: HTMLElement | null) {
  const popup = useRef<HTMLDivElement>(null)
  const active = useRef<ReturnType<typeof playDetailMotion>>(null)
  const dismissing = useRef(false)
  const [closing, setClosing] = useState(false)

  const attach = useCallback((node: HTMLDivElement | null) => {
    if (!node) return
    popup.current = node
    if (dismissing.current) {
      dismissing.current = false
      setClosing(false)
    }
    active.current = playDetailMotion(node, opener, false)
    return () => {
      active.current?.cancel()
      popup.current = null
    }
  }, [opener])

  async function dismiss(complete: () => void, { target = opener, start }: { target?: HTMLElement | null; start?: () => void } = {}) {
    if (dismissing.current) return
    const node = popup.current
    if (!node) { complete(); return }
    dismissing.current = true
    setClosing(true)
    start?.()
    await active.current?.finished
    if (popup.current !== node) return
    active.current?.cancel()
    active.current = playDetailMotion(node, target, true)
    await active.current?.finished
    if (popup.current === node) complete()
  }

  const clear = useCallback(() => active.current?.cancel(), [])
  return { attach, closing, dismiss, clear, settled: () => active.current?.finished }
}
