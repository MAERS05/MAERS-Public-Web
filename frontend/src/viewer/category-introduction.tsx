/** 进入类别时按需展示其介绍正文。 */

import { useState, type ReactElement, type ReactNode } from 'react'
import { MarkdownContent } from '@/components/markdown-content'
import { Button } from '@/components/ui/button'
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle, DialogTrigger } from '@/components/ui/dialog'
import { useDetailMotion } from './detail-motion'

export function CategoryIntroduction({ title, content, cover, countLabel, trigger, onEnter, children }: {
  title: string; content?: string; cover: ReactNode; countLabel: string; trigger: ReactElement; onEnter: () => void; children: ReactNode
}) {
  const [opening, setOpening] = useState<{ opener: HTMLElement | null } | null>(null)
  const { attach: motionRef, closing, dismiss } = useDetailMotion(opening?.opener ?? null)

  function close(enter = false) {
    void dismiss(() => {
      setOpening(null)
      if (enter) onEnter()
    })
  }

  return <Dialog open={Boolean(opening)} disablePointerDismissal={closing} onOpenChange={(open, details) => {
    if (open) setOpening({ opener: details.trigger instanceof HTMLElement ? details.trigger : null })
    else { details.cancel(); close() }
  }}>
    <DialogTrigger render={trigger}>{children}</DialogTrigger>
    {opening ? <DialogContent ref={motionRef} overlayClassName="detail-motion-backdrop" inert={closing}
      className="category-dialog-size detail-motion-popup grid-rows-[auto_minmax(0,1fr)_auto] gap-5 sm:max-w-none">
      <DialogHeader className="pr-8"><DialogTitle className="film-detail-title">{title}</DialogTitle></DialogHeader>
      <div className="grid min-h-0 items-start gap-5 overflow-y-auto overscroll-contain min-[761px]:grid-cols-[minmax(0,9fr)_minmax(0,11fr)]">
        <div className="min-w-0" data-detail-media>{cover}</div>
        {content ? <div className="category-introduction-text min-w-0"><MarkdownContent>{content}</MarkdownContent></div> : null}
      </div>
      <DialogFooter className="flex-row items-center py-3">
        <span className="mr-auto text-muted-foreground">{countLabel}</span>
        <Button type="button" size="touch" onClick={() => close(true)}>进入</Button>
      </DialogFooter>
    </DialogContent> : null}
  </Dialog>
}
