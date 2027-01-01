/** 网站模块复用的浏览器窗口图标定义。 */

import { createLucideIcon } from 'lucide-react'

export const WebsiteWindowIcon = createLucideIcon('WebsiteWindow', [
  ['rect', { key: 'frame', x: '2', y: '4', width: '20', height: '16', rx: '2.5' }],
  ['path', { key: 'toolbar', d: 'M2 10h20' }],
  ['circle', { key: 'left', cx: '6', cy: '7', r: '1', fill: 'currentColor', stroke: 'none' }],
  ['circle', { key: 'middle', cx: '9.5', cy: '7', r: '1', fill: 'currentColor', stroke: 'none' }],
  ['circle', { key: 'right', cx: '13', cy: '7', r: '1', fill: 'currentColor', stroke: 'none' }],
])
