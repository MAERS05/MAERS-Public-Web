/** 排序入口复用的图标，使观看端和后台外观一致。 */

import { createLucideIcon } from 'lucide-react'

export const SortIcon = createLucideIcon('Sort', [
  ['circle', { key: 'top-left', cx: '8', cy: '8', r: '2.25', fill: 'currentColor', stroke: 'none' }],
  ['circle', { key: 'top-right', cx: '16', cy: '8', r: '2.25', fill: 'currentColor', stroke: 'none' }],
  ['circle', { key: 'bottom-left', cx: '8', cy: '16', r: '2.25', fill: 'currentColor', stroke: 'none' }],
  ['circle', { key: 'bottom-right', cx: '16', cy: '16', r: '2.25', fill: 'currentColor', stroke: 'none' }],
])
