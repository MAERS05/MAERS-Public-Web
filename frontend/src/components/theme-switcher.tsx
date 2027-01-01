/** 切换站点已支持的主题，并同步持久化选择。 */

import { useSyncExternalStore } from 'react'
import { Select as SelectPrimitive } from '@base-ui/react/select'
import { Button } from '@/components/ui/button'
import { Select, SelectContent, SelectGroup, SelectItem } from '@/components/ui/select'

type Theme = 'wine' | 'white' | 'black'

declare global {
  interface Window {
    maersTheme: {
      themes: { value: Theme; label: string; swatch: string }[]
      getSnapshot: () => Theme
      subscribe: (listener: () => void) => () => void
      select: (value: Theme) => void
    }
  }
}

function ThemeSwatch({ value, color }: { value: Theme; color: string }) {
  return <span aria-hidden="true" data-theme-swatch={value} style={{ color }}
    className="size-3.5 shrink-0 self-center rounded-full border border-ring/55 bg-current dark:data-[theme-swatch=black]:border-ring/65 dark:data-[theme-swatch=black]:bg-black" />
}

export function ThemeSwitcher() {
  const { themes, getSnapshot, subscribe, select } = window.maersTheme
  const theme = useSyncExternalStore(subscribe, getSnapshot)
  const current = themes.find(({ value }) => value === theme) ?? themes[0]

  return <Select items={themes} value={theme} onValueChange={(value) => { if (value) select(value) }}>
    <SelectPrimitive.Trigger aria-label="主题色" title={`主题色 · ${current.label}`}
      render={<Button type="button" size="icon-touch" variant="ghost" className="rounded-full hover:bg-transparent aria-expanded:bg-transparent dark:hover:bg-transparent" />}>
      <ThemeSwatch value={current.value} color={current.swatch} />
    </SelectPrimitive.Trigger>
    <SelectContent align="end" alignItemWithTrigger={false} className="w-36">
      <SelectGroup>{themes.map(({ value, label, swatch }) => <SelectItem key={value} value={value} className="min-h-11">
        <ThemeSwatch value={value} color={swatch} />
        {label}
      </SelectItem>)}</SelectGroup>
    </SelectContent>
  </Select>
}
