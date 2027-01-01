/** 导航与类别图标共用的电台线条图形。 */

import { createLucideIcon } from 'lucide-react'

export const RadioIcon = createLucideIcon('RadioArcs', [
  ['path', { key: 'outer', d: 'M20.5 12a8.5 8.5 0 1 0-8.5 8.5' }],
  ['path', { key: 'inner', d: 'M17 12a5 5 0 1 0-5 5' }],
])

export const AllRadioIcon = createLucideIcon('AllRadio', [
  ['path', { key: 'outer', d: 'M7.25 20.23a9.5 9.5 0 1 1 9.5 0', strokeLinecap: 'butt' }],
  ['path', { key: 'inner', d: 'M9.25 16.76a5.5 5.5 0 1 1 5.5 0', strokeLinecap: 'butt' }],
  ['circle', { key: 'center', cx: '12', cy: '12', r: '2.1', fill: 'currentColor', stroke: 'none' }],
])

export const RadioReceiverIcon = createLucideIcon('RadioReceiver', [
  ['path', { key: 'antenna', d: 'M5 8l14-5' }],
  ['rect', { key: 'body', x: '2', y: '8', width: '20', height: '13', rx: '2' }],
  ['circle', { key: 'speaker', cx: '8', cy: '14.5', r: '3' }],
  ['path', { key: 'tuner', d: 'M14 13h4m-4 3h4' }],
])
