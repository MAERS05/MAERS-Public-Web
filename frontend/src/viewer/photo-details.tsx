/** 照片详情内的预览、标签、正文、前后切换和打开原图。 */

import { useLayoutEffect, useRef, useState, type CSSProperties } from 'react'
import { ArrowLeftIcon, ArrowRightIcon, XIcon } from 'lucide-react'
import { GalleryImage } from '@/components/gallery-image'
import { MediaTextContent } from '@/components/media-text'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Dialog, DialogClose, DialogContent, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import type { GalleryPhoto } from '@/lib/gallery-types'
import { photoDisplayName } from '@/lib/photo-name'
import { orderResourceTags, type TagCategory } from '@/lib/tag-categories'
import { LibraryFavoriteStatus } from './library-ui'
import { useDetailMotion } from './detail-motion'
import { useDetailSwipe, type SwipeDirection } from './use-detail-swipe'
import './photo-details.css'

type PhotoDimensions = Pick<GalleryPhoto, 'width' | 'height'>

function photoSize({ width, height }: PhotoDimensions): CSSProperties {
  return {
    '--photo-aspect': width && height ? width / height : 4 / 3,
  } as CSSProperties
}

export function PhotoDetails({ photos, index, favorites, largeOpen, closing, opener, findThumbnail, onNavigate, onClosing, onClose, onViewLarge, tagCategories }: {
  photos: GalleryPhoto[]; index: number; favorites: ReadonlySet<string>; largeOpen: boolean; closing: boolean; tagCategories: readonly TagCategory[]
  opener: HTMLButtonElement; findThumbnail: (id: string) => HTMLButtonElement | null
  onNavigate: (index: number) => void; onClosing: () => void; onClose: () => void
  onViewLarge: (origin: HTMLDivElement) => void
}) {
  const { attach: motionRef, closing: motionClosing, dismiss: animateClose, clear, settled } = useDetailMotion(opener)
  const isClosing = closing || motionClosing
  const lastIndex = useRef(index)
  const track = useRef<HTMLDivElement>(null)
  const activeImage = useRef<HTMLDivElement>(null)
  const [sizes, setSizes] = useState<Record<string, PhotoDimensions>>({})
  const viewLargeButton = useRef<HTMLButtonElement>(null)
  const wasLargeOpen = useRef(false)
  const canNavigate = photos.length > 1
  const offsets = canNavigate ? [-1, 0, 1] : [0]
  const at = (offset: number) => (index + offset + photos.length) % photos.length
  const currentPhoto = photos[index]
  const title = photoDisplayName(currentPhoto.name)
  const { handlers: swipeHandlers, surfaceRef, reset: resetSwipe, isBusy: isSwipeBusy } = useDetailSwipe({
    track,
    attach: motionRef,
    onNavigate: canNavigate && !isClosing && !largeOpen ? (direction) => onNavigate(at(direction)) : undefined,
  })

  useLayoutEffect(() => {
    if (lastIndex.current !== index) clear()
    lastIndex.current = index
  }, [clear, index])
  useLayoutEffect(() => {
    if (wasLargeOpen.current && !largeOpen) viewLargeButton.current?.focus({ preventScroll: true })
    wasLargeOpen.current = largeOpen
  }, [largeOpen])

  function dismiss() {
    void animateClose(onClose, {
      target: findThumbnail(currentPhoto.id),
      start: () => {
        onClosing()
        resetSwipe()
      },
    })
  }

  async function viewLarge() {
    if (isSwipeBusy() || isClosing) return
    await settled()
    if (!isSwipeBusy() && activeImage.current) onViewLarge(activeImage.current)
  }

  function navigate(direction: SwipeDirection) {
    if (canNavigate && !isClosing && !largeOpen && !isSwipeBusy()) onNavigate(at(direction))
  }

  return <Dialog open modal={!largeOpen} disablePointerDismissal={largeOpen || isClosing} onOpenChange={(open, details) => {
    if (largeOpen) {
      details.cancel()
      details.allowPropagation()
    } else if (!open) {
      details.cancel()
      dismiss()
    }
  }}>
    <DialogContent ref={surfaceRef} className="photo-detail-dialog detail-motion-popup sm:max-w-none" overlayClassName="photo-detail-backdrop detail-motion-backdrop"
      data-swipe-enabled={canNavigate || undefined}
      inert={largeOpen || isClosing} showCloseButton={false} finalFocus={false} {...swipeHandlers}
      onKeyDown={(event) => {
        if (event.defaultPrevented || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return
        if (canNavigate && (event.key === 'ArrowLeft' || event.key === 'ArrowRight')) {
          event.preventDefault()
          navigate(event.key === 'ArrowLeft' ? -1 : 1)
        }
      }}>
      <DialogHeader className="min-w-0 pr-10"><DialogTitle aria-live="polite" className="line-clamp-2 leading-snug wrap-anywhere" title={title}>
        {title}
      </DialogTitle></DialogHeader>
      <DialogClose render={<Button type="button" aria-label="关闭照片详情" variant="ghost" size="icon-sm" className="absolute top-2 right-2" />}><XIcon /></DialogClose>
      <div className="photo-detail-pager">
        <div ref={track} className="photo-detail-track">
          {offsets.map((offset) => {
            const photo = photos[at(offset)]
            const active = offset === 0
            const size = sizes[photo.src] ?? photo
            const tags = orderResourceTags(photo.tags, tagCategories)
            return <div key={offset} className="photo-detail-slide" inert={!active} aria-hidden={!active || undefined}
              style={{ ...photoSize(size), transform: `translateX(${offset * 100}%)` }}>
              <div className="photo-detail-media">
                <div className="photo-detail-image" ref={active ? activeImage : undefined} data-photo-detail-id={active ? photo.id : undefined} data-detail-media={active || undefined}>
                  <GalleryImage key={photo.src} photo={photo}
                    title={photoDisplayName(photo.name)} format="avif" eager
                    onDimensions={size.width && size.height ? undefined : (width, height) =>
                      setSizes((current) => ({ ...current, [photo.src]: { width, height } }))} />
                </div>
                {tags.length ? <ul className="photo-detail-tags" aria-label="照片标签" tabIndex={active ? 0 : undefined}>
                  {tags.map((tag) => <li key={tag} className="min-w-0 max-w-full">
                    <Badge variant="secondary" className="h-auto min-h-5 max-w-full wrap-anywhere whitespace-normal">{tag}</Badge>
                  </li>)}
                </ul> : null}
              </div>
              {active ? <>
                <section key={photo.id} className="photo-detail-notes" aria-label="自定义文本" tabIndex={photo.customMarkdown ? 0 : undefined}>
                  <MediaTextContent customMarkdown={photo.customMarkdown} />
                </section>
                <div className="photo-detail-actions">
                  <div className="photo-detail-image-actions">
                    <LibraryFavoriteStatus scope="photos" id={photo.id} saved={favorites.has(photo.id)} />
                    <Button type="button" size="touch" aria-haspopup="dialog" ref={viewLargeButton} onClick={() => void viewLarge()}>查看大图</Button>
                  </div>
                  {canNavigate ? <nav className="detail-browse" aria-label="切换照片">
                    <Button type="button" variant="ghost" size="icon-touch" className="rounded-full" aria-label="上一张照片" onClick={() => navigate(-1)}><ArrowLeftIcon /></Button>
                    <span>{index + 1} / {photos.length}</span>
                    <Button type="button" variant="ghost" size="icon-touch" className="rounded-full" aria-label="下一张照片" onClick={() => navigate(1)}><ArrowRightIcon /></Button>
                  </nav> : null}
                </div>
              </> : null}
            </div>
          })}
        </div>
      </div>
    </DialogContent>
  </Dialog>
}
