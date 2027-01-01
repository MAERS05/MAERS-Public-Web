/** 统一游戏来源的类型和平台名称，用于收录建议与标签展示。 */

const ignored = new Set([
  'indie', 'free to play', 'early access', '独立', '独立游戏', '免費玩', '免费开玩',
  '免费游玩', '抢先体验', '抢鲜体验', 'dlc',
])

const canonical = new Set([
  '动作', '冒险', '魂类', '休闲', '竞技', '射击', '解谜', '卡牌', '音游', '肉鸽',
  '沙盒', '体育', '策略', '生存', '跑酷', '益智', '宠物养成', '角色扮演', '平台跳跃',
  '文字冒险', '类银河恶魔城',
])

const genres: Record<string, string[]> = {
  'action': ['动作'], act: ['动作'], '动作': ['动作'],
  'adventure': ['冒险'], '冒险': ['冒险'], '冒險': ['冒险'], aavg: ['冒险'],
  'action adventure': ['动作', '冒险'], '动作冒险': ['动作', '冒险'], 'action & adventure': ['动作', '冒险'], '动作 & 冒险': ['动作', '冒险'],
  'casual': ['休闲'], '休闲': ['休闲'],
  'simulation': ['休闲'], simulator: ['休闲'], sim: ['休闲'], '模拟': ['休闲'], '模拟经营': ['休闲'],
  rpg: ['角色扮演'], 'role playing': ['角色扮演'], '角色扮演': ['角色扮演'],
  'puzzle': ['解谜'], puz: ['解谜'], '解谜': ['解谜'],
  'trivia': ['益智'], educational: ['益智'], '益智': ['益智'],
  'shooter': ['射击'], fps: ['射击'], tps: ['射击'], '射击': ['射击'], '光枪射击': ['射击'],
  'fighting': ['竞技'], '格斗': ['竞技'], '竞技': ['竞技'], moba: ['竞技'],
  'battle royale': ['竞技'], racing: ['竞技'], '竞速': ['竞技'],
  'platformer': ['平台跳跃'], platform: ['平台跳跃'], '平台跳跃': ['平台跳跃'],
  '横版过关': ['平台跳跃'], '横版': ['平台跳跃'], collectathon: ['平台跳跃'],
  'strategy': ['策略'], '策略': ['策略'], '即时战略': ['策略'], tactical: ['策略'],
  'tower defense': ['策略'], '塔防': ['策略'], '战棋': ['策略'],
  'sports': ['体育'], '体育': ['体育'], '单板滑雪/滑雪': ['体育'],
  'survival': ['生存'], '生存': ['生存'],
  'visual novel': ['文字冒险'], 'visual novel game': ['文字冒险'], '文字冒险': ['文字冒险'],
  avg: ['文字冒险'], 'avg 视觉小说': ['文字冒险'], '视觉小说': ['文字冒险'],
  'card': ['卡牌'], 'card game': ['卡牌'], 'card-game': ['卡牌'], '卡牌': ['卡牌'],
  deckbuilding: ['卡牌'], 'board game': ['卡牌'],
  'music': ['音游'], rhythm: ['音游'], '音游': ['音游'], '音乐/旋律': ['音游'],
  'roguelike': ['肉鸽'], roguelite: ['肉鸽'], 'roguelike deckbuilder': ['肉鸽'], '肉鸽': ['肉鸽'],
  'sandbox': ['沙盒'], '沙盒': ['沙盒'],
  'metroidvania': ['类银河恶魔城'], '类银河恶魔城': ['类银河恶魔城'],
  '类银河战士': ['类银河恶魔城'], '类恶魔城': ['类银河恶魔城'],
  'soulslike': ['魂类'], 'souls like': ['魂类'], '魂类': ['魂类'],
  'runner': ['跑酷'], 'endless runner': ['跑酷'], '跑酷': ['跑酷'],
  'virtual pet': ['宠物养成'], '宠物养成': ['宠物养成'],
  'hack and slash/beat \'em up': ['动作'], 'hack and slash': ['动作'],
  'beat \'em up': ['动作'], '乱斗/清版': ['动作'], '清版动作': ['动作'],
  'survival horror': ['生存'], '生存恐怖': ['生存'], horror: ['冒险'], '恐怖': ['冒险'],
  'open world': ['冒险'], '开放世界': ['冒险'],
  mmo: ['角色扮演'], '大型多人在线': ['角色扮演'], '多人在线': ['角色扮演'],
  'party': ['休闲'], arcade: ['休闲'], etc: ['休闲'],
  'stealth': ['冒险'], '潜行': ['冒险'],
}

function key(value: string) {
  return value.trim().toLowerCase().replace(/[\s_-]+/g, ' ').trim()
}

export function gamePlatformTagNames(platforms: string[]) {
  return [...new Set(platforms.map((name) => name.trim()).filter((name) => name.length > 0 && name.length <= 64))]
}

export function gameSourceTagNames(sourceGenres: string[]) {
  const result: string[] = []
  for (const raw of sourceGenres) {
    if (typeof raw !== 'string') continue
    const name = raw.trim()
    const normalized = key(name)
    if (!normalized || ignored.has(normalized)) continue
    let mapped = genres[normalized]
    if (!mapped) {
      if (normalized.includes('platformer') || name.includes('横版过关')) mapped = ['平台跳跃']
      else if (normalized.includes('metroidvania') || name.includes('类银河') || name.includes('类恶魔城')) mapped = ['类银河恶魔城']
      else if (normalized.includes('souls') || name.includes('魂类')) mapped = ['魂类']
      else if (normalized.includes('roguelike') || normalized.includes('roguelite') || name.includes('肉鸽')) mapped = ['肉鸽']
      else if (normalized.includes('visual novel') || name.includes('视觉小说')) mapped = ['文字冒险']
      else if (normalized.includes('shooter') || normalized === 'fps' || normalized === 'tps') mapped = ['射击']
      else if (normalized.includes('fighting') || name.includes('格斗')) mapped = ['竞技']
      else if (normalized.includes('racing') || name.includes('竞速')) mapped = ['竞技']
      else if (normalized.includes('strategy') || normalized.includes('tower defense') || name.includes('即时战略')) mapped = ['策略']
      else if (normalized.includes('simulation') || name.includes('模拟')) mapped = ['休闲']
      else if (normalized.includes('puzzle') || name.includes('解谜')) mapped = ['解谜']
      else if (normalized.includes('survival') || name.includes('生存')) mapped = ['生存']
      else if (normalized.includes('horror') || name.includes('恐怖')) mapped = ['冒险']
      else if (normalized.includes('open world') || name.includes('开放世界')) mapped = ['冒险']
      else if (normalized.includes('mmo') || name.includes('多人在线')) mapped = ['角色扮演']
      else if (normalized.includes('card') || name.includes('卡牌')) mapped = ['卡牌']
      else if (normalized.includes('music') || normalized.includes('rhythm') || name.includes('音游')) mapped = ['音游']
      else if (normalized.includes('sports') || name.includes('体育')) mapped = ['体育']
      else if (normalized.includes('adventure') || name.includes('冒险')) mapped = ['冒险']
      else if (normalized.includes('action') || normalized === 'act' || name === '动作') mapped = ['动作']
      else if (normalized.includes('casual') || name.includes('休闲')) mapped = ['休闲']
      else if (normalized.includes('rpg') || normalized.includes('role playing') || name.includes('角色扮演')) mapped = ['角色扮演']
      else if (normalized.includes('益智') || name.includes('益智')) mapped = ['益智']
      else if (normalized === 'endless runner' || normalized === 'runner') mapped = ['跑酷']
      else if (canonical.has(name)) mapped = [name]
    }
    if (mapped) result.push(...mapped)
  }
  return [...new Set(result)]
}
