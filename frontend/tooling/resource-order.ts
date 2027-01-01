/** 加载发布资料的持久化顺序，并导出顺序版本用于对齐云端编辑基线。 */

import { createHash } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import path from 'node:path'
import type { ResourceOrders } from '../src/lib/resource-order.ts'

export const resourceOrderFile = (root: string) => path.join(root, 'data', 'resource-order.json')

export function readResourceOrders(file: string): ResourceOrders {
  if (!existsSync(file)) return {}
  const orders: unknown = JSON.parse(readFileSync(file, 'utf8'))
  if (!orders || typeof orders !== 'object' || Array.isArray(orders) || Object.values(orders).some((ids) => (
    !Array.isArray(ids) || ids.some((id) => typeof id !== 'string' || !id.trim()) || new Set(ids).size !== ids.length
  ))) throw new Error('资源排序数据格式不正确')
  return orders as ResourceOrders
}

// Check the original order at merge time without publishing IDs of private items.
export function orderVersion(ids: string[] = []) {
  return createHash('sha256').update(JSON.stringify(ids)).digest('hex')
}
