"""NeoDB 影视、书籍和游戏公共目录条目。"""
import re
from urllib.parse import urlsplit

SITE = 'https://neodb.social'
SEARCH_SITES = (SITE, 'https://film.upstairs.cn')
ITEM_SITES = (*SEARCH_SITES, 'https://eggplant.place')
MODULE_CATEGORIES = {'videos': ('movie', 'tv'), 'literature': ('book',), 'games': ('game',)}
PATH_CATEGORIES = {'movie': 'movie', 'tv': 'tv', 'tv/season': 'tv', 'tv/episode': 'tv',
                   'book': 'book', 'game': 'game'}
UUID = re.compile(r'[A-Za-z0-9]{1,22}')
ITEM_PATH = re.compile(r'/(movie|tv(?:/season|/episode)?|book|game)/(' + UUID.pattern + r')/?')
COVER_URL = re.compile(
    '(?:' + '|'.join(map(re.escape, ITEM_SITES)) + r')/m/(?:[A-Za-z0-9_-]+/)+[A-Za-z0-9_-]+\.(?:jpe?g|png|webp|avif)', re.I)
FILM_FIELDS = ('originalTitle', 'mediaType', 'genres', 'countries', 'languages', 'duration')
EXTRA_FIELDS = {'movie': FILM_FIELDS, 'tv': FILM_FIELDS, 'book': ('publisher', 'isbn'), 'game': ('platforms',)}
DATE = re.compile(r'[0-9]{4}(?:-[0-9]{2}(?:-[0-9]{2})?)?')
ISBN = re.compile(r'(?:[0-9]{9}[0-9X]|[0-9]{13})')


def categories(module):
    if not isinstance(module, str) or module not in MODULE_CATEGORIES:
        raise ValueError('请选择有效的 NeoDB 收藏分类')
    return MODULE_CATEGORIES[module]


def item_reference(url):
    if not isinstance(url, str) or len(url) > 500:
        return None
    try:
        parts = urlsplit(url)
    except ValueError:
        return None
    origin = f'https://{parts.netloc.lower()}'
    if parts.scheme != 'https' or origin not in ITEM_SITES:
        return None
    match = ITEM_PATH.fullmatch(parts.path)
    return (PATH_CATEGORIES[match[1]], match[2], origin, parts.path.rstrip('/')) if match else None


def _text(value, length):
    return value.strip()[:length] if isinstance(value, str) else ''


def _names(value, length):
    if isinstance(value, str):
        value = [value]
    return list(dict.fromkeys(name for entry in value if (name := _text(entry, length))))[:20] if isinstance(value, list) else []


def summary(row, allowed, origin):
    if not isinstance(row, dict) or not isinstance(row.get('url'), str):
        return None
    reference = item_reference(origin + row['url'])
    title = _text(row.get('title'), 500) or _text(row.get('display_title'), 500)
    if not reference or reference[0] not in allowed or reference[1] != row.get('uuid') or not title:
        return None
    category, identity, origin, path = reference
    date = _text(row.get('release_date'), 10)
    artwork = row.get('cover_image_url')
    item = {
        'provider': 'neodb', 'category': category, 'id': identity, 'url': origin + path, 'title': title,
        'authors': _names(row.get({'book': 'author', 'movie': 'director', 'tv': 'director', 'game': 'developer'}[category]), 200),
        'date': date if DATE.fullmatch(date) else '', 'overview': _text(row.get('description'), 20000) or _text(row.get('brief'), 20000),
        'cover': {'src': artwork, 'thumb': artwork, 'width': None, 'height': None}
        if isinstance(artwork, str) and len(artwork) <= 500 and COVER_URL.fullmatch(artwork) else None,
    }
    if category in ('movie', 'tv'):
        genres = _names(row.get('genre'), 64)
        length = row.get('length')
        item.update(originalTitle=_text(row.get('orig_title'), 500), genres=genres,
                    mediaType='anime' if any(genre.casefold() in ('动画', '動畫', 'animation') for genre in genres) else category,
                    countries=_names(row.get('origin_country') or row.get('area'), 64), languages=_names(row.get('language'), 64),
                    duration=max(1, round(length / 60)) if type(length) is int and 0 < length <= 600000 else None)
    elif category == 'book':
        year, month = row.get('pub_year'), row.get('pub_month')
        if type(year) is int and 0 < year <= 9999:
            item['date'] = f'{year:04d}' + (f'-{month:02d}' if type(month) is int and 1 <= month <= 12 else '')
        isbn = re.sub(r'[\s-]', '', _text(row.get('isbn'), 40)).upper()
        item.update(publisher='、'.join(_names(row.get('publisher') or row.get('pub_house'), 200))[:200],
                    isbn=isbn if ISBN.fullmatch(isbn) else '')
    elif category == 'game':
        item['platforms'] = _names(row.get('platform'), 100)
        item['authors'] = item['authors'] or _names(row.get('publisher'), 200)
        if genres := _names(row.get('genre'), 64):
            item['genres'] = genres
    return item


