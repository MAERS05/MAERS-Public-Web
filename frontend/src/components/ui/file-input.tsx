/** 保留浏览器的文件选择行为，用同一表单风格显示已选文件名。 */

import { useState, type ComponentProps } from 'react'
import { cn } from '@/lib/utils'

export function FileInput({ className, onChange, ...props }: Omit<ComponentProps<'input'>, 'type' | 'value' | 'defaultValue'>) {
  const [fileNames, setFileNames] = useState('')
  return <div data-slot="input" className={cn(
    'relative flex h-8 w-full min-w-0 items-center rounded-lg border border-input bg-muted px-2.5 text-sm transition-colors focus-within:border-ring has-disabled:opacity-50',
    className,
  )}>
    <input {...props} type="file" title={fileNames || '选择文件'} className="absolute inset-0 size-full cursor-pointer opacity-0 disabled:cursor-not-allowed" onChange={(event) => {
      setFileNames(Array.from(event.currentTarget.files ?? [], (file) => file.name).join('、'))
      onChange?.(event)
    }} />
    <span className="pointer-events-none truncate" aria-hidden="true">{fileNames || '选择文件'}</span>
  </div>
}
