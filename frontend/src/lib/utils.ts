/** 前端共用的类名合并与拖动排序工具。 */

export { cn } from "cn"

export type SortControl = {
  selected: boolean
  disabled: boolean
  toggle: () => void
}

export const sortHoldDelay = 140

export function moveSortGroup<T>(order: readonly T[], moving: ReadonlySet<T>, anchor: T, target: number): T[] {
  const members = order.filter((item) => moving.has(item))
  const remaining = order.filter((item) => !moving.has(item))
  const start = Math.max(0, Math.min(remaining.length, target - members.indexOf(anchor)))
  return [...remaining.slice(0, start), ...members, ...remaining.slice(start)]
}

export function scrollContainer(node: HTMLElement) {
  for (let parent = node.parentElement; parent; parent = parent.parentElement) {
    if (/(auto|scroll)/.test(getComputedStyle(parent).overflowY) && parent.scrollHeight > parent.clientHeight) return parent
  }
  return null
}

export function closestGridSlot(cells: readonly Pick<HTMLElement, 'offsetLeft' | 'offsetTop' | 'offsetWidth' | 'offsetHeight'>[], x: number, y: number) {
  let target = -1
  let closestRow = Infinity
  let closestColumn = Infinity
  for (const [index, cell] of cells.entries()) {
    // The row takes precedence so the last row still works when it has empty columns.
    const rowDistance = Math.abs(y - cell.offsetTop - cell.offsetHeight / 2)
    const columnDistance = Math.abs(x - cell.offsetLeft - cell.offsetWidth / 2)
    if (rowDistance < closestRow || (rowDistance === closestRow && columnDistance < closestColumn)) {
      target = index
      closestRow = rowDistance
      closestColumn = columnDistance
    }
  }
  return target
}
