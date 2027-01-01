"""Translate game source genres into the site's game type tags."""
import re

IGNORED = {
    'indie', 'free to play', 'early access', '独立', '独立游戏', '免費玩', '免费开玩',
    '免费游玩', '抢先体验', '抢鲜体验', 'dlc',
}

CANONICAL = {
    '动作', '冒险', '魂类', '休闲', '竞技', '射击', '解谜', '卡牌', '音游', '肉鸽',
    '沙盒', '体育', '策略', '生存', '跑酷', '益智', '宠物养成', '角色扮演', '平台跳跃',
    '文字冒险', '类银河恶魔城',
}

STATUS_TAGS = {'云玩', '玩过', '玩完', '正在玩'}

GENRES = {
    'action': ('动作',), 'act': ('动作',), '动作': ('动作',),
    'adventure': ('冒险',), '冒险': ('冒险',), '冒險': ('冒险',), 'aavg': ('冒险',),
    'action adventure': ('动作', '冒险'), '动作冒险': ('动作', '冒险'),
    'action & adventure': ('动作', '冒险'), '动作 & 冒险': ('动作', '冒险'),
    'casual': ('休闲',), '休闲': ('休闲',),
    'simulation': ('休闲',), 'simulator': ('休闲',), 'sim': ('休闲',), '模拟': ('休闲',), '模拟经营': ('休闲',),
    'rpg': ('角色扮演',), 'role playing': ('角色扮演',), '角色扮演': ('角色扮演',),
    'puzzle': ('解谜',), 'puz': ('解谜',), '解谜': ('解谜',),
    'trivia': ('益智',), 'educational': ('益智',), '益智': ('益智',),
    'shooter': ('射击',), 'fps': ('射击',), 'tps': ('射击',), '射击': ('射击',), '光枪射击': ('射击',),
    'fighting': ('竞技',), '格斗': ('竞技',), '竞技': ('竞技',), 'moba': ('竞技',),
    'battle royale': ('竞技',), 'racing': ('竞技',), '竞速': ('竞技',),
    'platformer': ('平台跳跃',), 'platform': ('平台跳跃',), '平台跳跃': ('平台跳跃',),
    '横版过关': ('平台跳跃',), '横版': ('平台跳跃',), 'collectathon': ('平台跳跃',),
    'strategy': ('策略',), '策略': ('策略',), '即时战略': ('策略',), 'tactical': ('策略',),
    'tower defense': ('策略',), '塔防': ('策略',), '战棋': ('策略',),
    'sports': ('体育',), '体育': ('体育',), '单板滑雪/滑雪': ('体育',),
    'survival': ('生存',), '生存': ('生存',),
    'visual novel': ('文字冒险',), 'visual novel game': ('文字冒险',), '文字冒险': ('文字冒险',),
    'avg': ('文字冒险',), 'avg 视觉小说': ('文字冒险',), '视觉小说': ('文字冒险',),
    'card': ('卡牌',), 'card game': ('卡牌',), 'card-game': ('卡牌',), '卡牌': ('卡牌',),
    'deckbuilding': ('卡牌',), 'board game': ('卡牌',),
    'music': ('音游',), 'rhythm': ('音游',), '音游': ('音游',), '音乐/旋律': ('音游',),
    'roguelike': ('肉鸽',), 'roguelite': ('肉鸽',), 'roguelike deckbuilder': ('肉鸽',),
    '肉鸽': ('肉鸽',),
    'sandbox': ('沙盒',), '沙盒': ('沙盒',),
    'metroidvania': ('类银河恶魔城',), '类银河恶魔城': ('类银河恶魔城',),
    '类银河战士': ('类银河恶魔城',), '类恶魔城': ('类银河恶魔城',),
    'soulslike': ('魂类',), 'souls like': ('魂类',), '魂类': ('魂类',),
    'runner': ('跑酷',), 'endless runner': ('跑酷',), '跑酷': ('跑酷',),
    'virtual pet': ('宠物养成',), '宠物养成': ('宠物养成',),
    'hack and slash/beat \'em up': ('动作',), 'hack and slash': ('动作',),
    'beat \'em up': ('动作',), '乱斗/清版': ('动作',), '清版动作': ('动作',),
    'survival horror': ('生存',), '生存恐怖': ('生存',), 'horror': ('冒险',), '恐怖': ('冒险',),
    'open world': ('冒险',), '开放世界': ('冒险',),
    'mmo': ('角色扮演',), '大型多人在线': ('角色扮演',), '多人在线': ('角色扮演',),
    'party': ('休闲',), 'arcade': ('休闲',), 'etc': ('休闲',),
    'stealth': ('冒险',), '潜行': ('冒险',),
}


def _key(name):
    return re.sub(r'[\s_\-]+', ' ', name.strip().casefold()).strip()


def source_tag_names(genres):
    """Map every source genre to all matching site tags, dropping store-meta genres."""
    result = []
    for raw in genres or []:
        if not isinstance(raw, str):
            continue
        name = raw.strip()
        key = _key(name)
        if not key or key in IGNORED:
            continue
        mapped = GENRES.get(key)
        if mapped is None:
            # Store sources also use compact labels or compound names.
            if 'platformer' in key or '横版过关' in key:
                mapped = ('平台跳跃',)
            elif 'metroidvania' in key or '类银河' in key or '类恶魔城' in key:
                mapped = ('类银河恶魔城',)
            elif 'souls' in key or '魂类' in key:
                mapped = ('魂类',)
            elif 'roguelike' in key or 'roguelite' in key or '肉鸽' in key:
                mapped = ('肉鸽',)
            elif 'visual novel' in key or '视觉小说' in key:
                mapped = ('文字冒险',)
            elif 'shooter' in key or key in ('fps', 'tps'):
                mapped = ('射击',)
            elif 'fighting' in key or '格斗' in key:
                mapped = ('竞技',)
            elif 'racing' in key or '竞速' in key:
                mapped = ('竞技',)
            elif 'strategy' in key or 'tower defense' in key or '即时战略' in key:
                mapped = ('策略',)
            elif 'simulation' in key or '模拟' in key:
                mapped = ('休闲',)
            elif 'puzzle' in key or '解谜' in key:
                mapped = ('解谜',)
            elif 'survival' in key or '生存' in key:
                mapped = ('生存',)
            elif 'horror' in key or '恐怖' in key:
                mapped = ('冒险',)
            elif 'open world' in key or '开放世界' in key:
                mapped = ('冒险',)
            elif 'mmo' in key or '多人在线' in key:
                mapped = ('角色扮演',)
            elif 'card' in key or '卡牌' in key:
                mapped = ('卡牌',)
            elif 'music' in key or 'rhythm' in key or '音游' in key:
                mapped = ('音游',)
            elif 'sports' in key or '体育' in key:
                mapped = ('体育',)
            elif 'adventure' in key or '冒险' in key:
                mapped = ('冒险',)
            elif 'action' in key or key in ('act', '动作'):
                mapped = ('动作',)
            elif 'casual' in key or '休闲' in key:
                mapped = ('休闲',)
            elif 'rpg' in key or 'role playing' in key or '角色扮演' in key:
                mapped = ('角色扮演',)
            elif 'puzzle' in key or key == 'puz':
                mapped = ('解谜',)
            elif '益智' in name:
                mapped = ('益智',)
            elif key in ('endless runner', 'runner'):
                mapped = ('跑酷',)
            elif name in CANONICAL:
                mapped = (name,)
        if mapped:
            result.extend(mapped)
    return list(dict.fromkeys(result))
