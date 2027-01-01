/** 拖动排序时在原位置之外绘制预览，并在操作结束后清理。 */

export function createSortPreview(source: HTMLElement, container: HTMLElement, scroll: HTMLElement | null, count = 1, grabbed = source) {
  const sourceBounds = source.getBoundingClientRect()
  const grabbedBounds = grabbed === source ? sourceBounds : grabbed.getBoundingClientRect()
  // Draw the first selected item at the slot where the gesture began.
  const origin = new DOMRect(
    grabbedBounds.left + (grabbedBounds.width - sourceBounds.width) / 2,
    grabbedBounds.top + (grabbedBounds.height - sourceBounds.height) / 2,
    sourceBounds.width,
    sourceBounds.height,
  )
  const reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches
  const preview = source.cloneNode(true) as HTMLElement
  preview.classList.add('sortable-preview')
  preview.removeAttribute('data-sort-id')
  preview.removeAttribute('data-sortable-tag')
  preview.removeAttribute('id')
  preview.querySelectorAll('[id]').forEach((child) => child.removeAttribute('id'))
  preview.inert = true
  preview.setAttribute('aria-hidden', 'true')
  preview.style.width = `${origin.width}px`
  preview.style.height = `${origin.height}px`
  if (count > 1) {
    const label = document.createElement('span')
    label.className = 'sortable-preview-count'
    label.textContent = `${count} 项`
    preview.appendChild(label)
  }
  container.appendChild(preview)
  source.dataset.sortSource = 'true'

  let animation: Animation | undefined
  let removed = false

  function transform(x: number, y: number, scale: number, bounds: DOMRect) {
    const left = x - bounds.left - container.clientLeft + container.scrollLeft
    const top = y - bounds.top - container.clientTop + container.scrollTop
    return `translate3d(${left}px, ${top}px, 0) scale(${scale})`
  }

  function move(dx: number, dy: number) {
    const bounds = container.getBoundingClientRect()
    const clip = scroll?.getBoundingClientRect()
    const left = Math.max(0, bounds.left, clip?.left ?? 0)
    const top = Math.max(0, bounds.top, clip?.top ?? 0)
    const right = Math.min(window.innerWidth, bounds.right, clip?.right ?? window.innerWidth)
    const bottom = Math.min(window.innerHeight, bounds.bottom, clip?.bottom ?? window.innerHeight)
    if (right <= left || bottom <= top) return

    const lift = reducedMotion ? 1 : 1.025
    const scale = Math.max(1, Math.min(lift, (right - left) / origin.width, (bottom - top) / origin.height))
    const width = origin.width * scale
    const height = origin.height * scale
    const x = Math.max(left, Math.min(right - width, origin.left + dx + (origin.width - width) / 2))
    const y = Math.max(top, Math.min(bottom - height, origin.top + dy + (origin.height - height) / 2))
    preview.style.transform = transform(x, y, scale, bounds)
  }

  function remove() {
    if (removed) return
    removed = true
    animation?.cancel()
    preview.remove()
    delete source.dataset.sortSource
  }

  function settle() {
    if (reducedMotion || source.parentElement !== container) { remove(); return }
    const destination = source.getBoundingClientRect()
    const target = transform(destination.left, destination.top, 1, container.getBoundingClientRect())
    animation?.cancel()
    animation = preview.animate([{ transform: preview.style.transform }, { transform: target }],
      { duration: 175, easing: 'cubic-bezier(.22,1,.36,1)', fill: 'forwards' })
    void animation.finished.then(remove, remove)
  }

  move(0, 0)
  if (!reducedMotion) animation = preview.animate([{ opacity: .78 }, { opacity: 1 }], { duration: 100, easing: 'ease-out' })

  return { origin, move, settle, remove }
}
