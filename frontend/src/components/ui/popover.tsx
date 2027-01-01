/** Base UI 浮层的定位、门户渲染和外观设置。 */

import { Popover as PopoverPrimitive } from '@base-ui/react/popover'
import { cn } from 'cn'

const Popover = PopoverPrimitive.Root
const PopoverTrigger = PopoverPrimitive.Trigger
const PopoverClose = PopoverPrimitive.Close
const PopoverTitle = PopoverPrimitive.Title
const PopoverDescription = PopoverPrimitive.Description

function PopoverContent({ className, align = 'start', side, sideOffset = 6, ...props }: PopoverPrimitive.Popup.Props & Pick<PopoverPrimitive.Positioner.Props, 'align' | 'side' | 'sideOffset'>) {
  return <PopoverPrimitive.Portal>
    <PopoverPrimitive.Positioner align={align} side={side} sideOffset={sideOffset} className="isolate z-50">
      <PopoverPrimitive.Popup data-slot="popover-content" className={cn('relative flex w-80 max-w-[calc(100vw-2rem)] flex-col rounded-xl border border-border bg-popover text-popover-foreground outline-none', className)} {...props} />
    </PopoverPrimitive.Positioner>
  </PopoverPrimitive.Portal>
}

export { Popover, PopoverTrigger, PopoverClose, PopoverContent, PopoverTitle, PopoverDescription }
