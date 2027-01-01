/** 定义影视、游戏、书单三个作品模块及其共用路由描述。 */

export const workCollections = {
  videos: {
    label: '影视', titleField: '片名', allLabel: '全部影视', unit: '部', itemName: '作品', coverCategory: 'filmcovers',
  },
  literature: {
    label: '书单', titleField: '书名', allLabel: '全部书籍', unit: '本', itemName: '书籍', coverCategory: 'literaturecovers',
  },
  games: {
    label: '游戏', titleField: '游戏名', allLabel: '全部游戏', unit: '款', itemName: '游戏', coverCategory: 'gamecovers',
  },
} as const

export type WorkCollection = keyof typeof workCollections

export function isWorkCollection(value: string): value is WorkCollection {
  return Object.hasOwn(workCollections, value)
}
