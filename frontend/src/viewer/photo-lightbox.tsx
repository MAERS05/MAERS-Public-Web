/** 把当前图库列表接入 PhotoSwipe，并在预览与原图之间切换。 */

import { useEffect } from 'react'
import { flushSync } from 'react-dom'
import PhotoSwipe, { type SlideData } from 'photoswipe'
import 'photoswipe/style.css'
import './photo-lightbox.css'
import { reportGalleryImageLoad } from '@/lib/gallery-image-retry'
import type { GalleryPhoto } from '@/lib/gallery-types'
import { photoDisplayName as displayName } from '@/lib/photo-name'
import { libraryAsset as asset } from '@/lib/use-library'

type PhotoSlide = SlideData & { originalLoaded: boolean; needsSize: boolean }
type MeasuredPhoto = { src: string; width: number; height: number; element: HTMLImageElement }
const photoLoadTimeout = 30_000

function measurePhoto(src: string, signal: AbortSignal): Promise<MeasuredPhoto> {
  return new Promise((resolve, reject) => {
    const image = new Image()
    image.fetchPriority = 'high'
    let finished = false
    const finish = (error?: Error) => {
      if (finished) return
      finished = true
      window.clearTimeout(timer)
      signal.removeEventListener('abort', cancel)
      image.onload = image.onerror = null
      if (error) { image.removeAttribute('src'); reject(error) }
      else resolve({ src, width: image.naturalWidth, height: image.naturalHeight, element: image })
    }
    const cancel = () => finish(new DOMException('Cancelled', 'AbortError'))
    const loaded = () => image.naturalWidth && image.naturalHeight ? finish() : finish(new Error('图片尺寸无效'))
    const timer = window.setTimeout(() => finish(new Error('图片加载超时')), photoLoadTimeout)
    image.onload = loaded
    image.onerror = () => finish(new Error('图片加载失败'))
    signal.addEventListener('abort', cancel, { once: true })
    if (signal.aborted) cancel()
    else {
      image.src = src
      if (image.complete && image.naturalWidth && image.naturalHeight) loaded()
    }
  })
}

export function PhotoLightbox({ photos, index, origin, onNavigate, onClose }: {
  photos: GalleryPhoto[]; index: number; origin: HTMLDivElement
  onNavigate: (index: number) => void; onClose: (index: number) => void
}) {
  useEffect(() => {
    const thumbnail = (position: number) => origin.dataset.photoDetailId === photos[position].id ? origin.querySelector('img') : null
    const preview = thumbnail(index)
    const slides: PhotoSlide[] = photos.map((photo, position) => {
      const width = photo.width || (position === index ? preview?.naturalWidth : undefined)
      const height = photo.height || (position === index ? preview?.naturalHeight : undefined)
      return { src: asset(photo.src), width: width || 960, height: height || 720, needsSize: !width || !height,
        alt: displayName(photo.name), originalLoaded: false }
    })
    slides[index].msrc = preview?.currentSrc || slides[index].src
    const viewer = new PhotoSwipe({
      dataSource: slides, index, mainClass: 'maers-photoswipe', bgOpacity: 0.85,
      showHideAnimationType: 'zoom', showAnimationDuration: 320, hideAnimationDuration: 260,
      easing: 'cubic-bezier(0.22, 1, 0.36, 1)', zoom: false, wheelToZoom: true, returnFocus: false,
      bgClickAction: 'toggle-controls',
      paddingFn: (viewport) => {
        const side = Math.max(16, Math.round(viewport.x * .05))
        return { top: viewport.x <= 760 ? 100 : 56, bottom: 156, left: side, right: side }
      },
      errorMsg: '图片加载失败，请重试', closeTitle: '关闭', arrowPrevTitle: '上一张', arrowNextTitle: '下一张',
    })
    // PhotoSwipe accepts null for unmounted thumbnails; its filter declaration omits null.
    viewer.addFilter('thumbEl', (_element, _data, position) => {
      const image = thumbnail(position)
      const bounds = image?.getBoundingClientRect()
      return (bounds && bounds.width > 0 && bounds.bottom > 0 && bounds.top < window.innerHeight ? image : null)!
    })
    let disposed = false
    let initialized = false
    let destroyed = false
    let controller: AbortController | null = null
    let originalMode = false
    let request = 0
    let currentIndex = index
    let busy = false
    let failure: { index: number; original: boolean; message: string } | null = null
    let qualityButton: HTMLButtonElement | null = null
    let caption: HTMLElement | null = null
    let preparedImage: { index: number; photo: MeasuredPhoto } | null = null
    const reusedImages = new WeakSet<HTMLImageElement>()

    function update() {
      const position = viewer.currIndex
      const slide = slides[position]
      if (caption) caption.textContent = displayName(photos[position].name)
      if (!qualityButton) return
      const failed = failure?.index === position
      qualityButton.disabled = busy || !photos[position].original
      qualityButton.textContent = busy ? '加载中…' : `${slide.originalLoaded ? '原图' : '预览'}${failed ? ' · 重试' : ''}`
      const label = !photos[position].original ? '当前照片暂无可用原图' : busy ? '正在切换画质，可关闭灯箱或切换图片取消' : failed ? `${failure?.message ?? '画质切换失败'}，当前图片已保留，点击重试` : slide.originalLoaded ? '当前为原图，点击切换预览图' : '当前为预览图，点击加载原图'
      qualityButton.title = label
      qualityButton.setAttribute('aria-label', label)
      qualityButton.setAttribute('aria-pressed', String(slide.originalLoaded))
      qualityButton.setAttribute('aria-busy', String(busy))
    }

    async function refresh(original: boolean) {
      controller?.abort()
      const active = controller = new AbortController()
      const position = viewer.currIndex
      const generation = ++request
      const photo = photos[position]
      const source = asset(original && photo.original ? photo.original : photo.src)
      const isCurrent = () => !disposed && !active.signal.aborted && generation === request && viewer.currIndex === position
      failure = null
      if (slides[position].src === source && !slides[position].needsSize) { busy = false; update(); return }
      busy = true
      update()
      try {
        const image = await measurePhoto(source, active.signal)
        if (!isCurrent()) return
        originalMode = original && Boolean(photo.original)
        const { src, width, height } = image
        Object.assign(slides[position], { src, width, height, originalLoaded: originalMode, needsSize: false })
        preparedImage = { index: position, photo: image }
        try { viewer.refreshSlideContent(position) }
        finally { preparedImage = null }
      } catch (error) {
        if (!isCurrent() || error instanceof DOMException && error.name === 'AbortError') return
        failure = { index: position, original, message: error instanceof Error ? error.message : '画质切换失败' }
      } finally {
        if (isCurrent()) { busy = false; update() }
      }
    }

    // The measured image already holds the original bytes, including images served with no-store.
    viewer.on('contentLoad', (event) => {
      if (preparedImage?.index !== event.content.index || preparedImage.photo.src !== event.content.data.src) return
      const { element } = preparedImage.photo
      element.className = 'pswp__img'
      element.alt = event.content.data.alt ?? ''
      event.content.element = element
      reusedImages.add(element)
      preparedImage = null
      event.preventDefault()
    })
    viewer.on('contentLoadImage', (event) => {
      const image = event.content.element
      if (!(image instanceof HTMLImageElement) || !reusedImages.has(image)) return
      event.preventDefault()
      event.content.onLoaded()
    })

    viewer.on('uiRegister', () => {
      viewer.ui?.registerElement({
        name: 'caption', appendTo: 'root', className: 'maers-photo-caption pswp__hide-on-close',
        onInit: (element) => { caption = element; caption.setAttribute('aria-live', 'polite'); update() },
      })
      viewer.ui?.registerElement({
        name: 'quality', order: 9, isButton: true, title: '切换预览／原图', html: '预览',
        onInit: (element) => { qualityButton = element as HTMLButtonElement; update() },
        onClick: () => { if (!busy) void refresh(failure?.index === viewer.currIndex ? failure.original : !slides[viewer.currIndex].originalLoaded) },
      })
    })
    viewer.on('loadComplete', ({ content, isError }) => {
      if (!isError && content.data.src) reportGalleryImageLoad(content.data.src)
    })
    viewer.on('change', () => {
      update()
      if (currentIndex === viewer.currIndex) return
      currentIndex = viewer.currIndex
      onNavigate(currentIndex)
      void refresh(originalMode)
    })
    viewer.on('initialLayout', () => {
      viewer.element?.setAttribute('aria-modal', 'true')
      viewer.element?.setAttribute('aria-label', '照片大图')
    })
    viewer.on('close', () => {
      request++
      controller?.abort()
      // Reveal the detail dialog for the closing animation; PhotoSwipe has no closing-state class.
      viewer.element?.classList.add('maers-photoswipe--closing')
      // PhotoSwipe reads the closing bounds as soon as this event returns.
      if (!disposed && origin.dataset.photoDetailId !== photos[viewer.currIndex].id) {
        flushSync(() => onNavigate(viewer.currIndex))
      }
    })
    viewer.on('destroy', () => { destroyed = true; controller?.abort(); if (!disposed) onClose(viewer.currIndex) })
    viewer.on('openingAnimationEnd', () => {
      // PhotoSwipe ignores destroy while opening; wait until its own opening handlers finish.
      if (disposed) queueMicrotask(() => { if (!destroyed) viewer.destroy() })
    })
    // StrictMode replays effects synchronously; only the surviving effect opens a viewer.
    const openFrame = requestAnimationFrame(() => {
      if (disposed) return
      initialized = viewer.init()
      if (initialized && slides[index].needsSize) void refresh(false)
    })
    return () => {
      disposed = true
      request++
      controller?.abort()
      cancelAnimationFrame(openFrame)
      if (initialized && !destroyed) {
        if (viewer.element) viewer.element.style.display = 'none'
        viewer.events.removeAll()
        viewer.destroy()
      }
    }
  }, [photos, index, origin, onNavigate, onClose])
  return null
}
