"""影视、书单和游戏的来源查询、封面选择与本地资料绑定。"""
import json
import re
import time
import urllib.error
import urllib.parse
import urllib.request
from datetime import date, datetime, timezone
from html import unescape

from . import douban_books, neodb, storage
from .api_token_settings import ApiTokenSettings
from .catalog_http import CatalogError, EndpointFailover, read_json


PROVIDERS = {
    'wmdb': ('WMDB', 'videos', 'https://api.wmdb.tv'),
    'steam': ('Steam 商店', 'games', 'https://store.steampowered.com'),
    'igdb': ('IGDB（Pipeworx）', 'games', 'https://gateway.pipeworx.io/v1/tools'),
    'weread': ('微信读书', 'literature', 'https://i.weread.qq.com/api/agent/gateway'),
    'douban': ('豆瓣读书', 'literature', douban_books.SITE),
    'neodb': ('NeoDB', None, neodb.SITE),
}
SOURCE_MODULES = {provider: config[1] for provider, config in PROVIDERS.items()} | {
    'googlebooks': 'literature', 'ebooksassistant': 'literature', 'wumingbooks': 'literature',
    'ludoteca': 'games',
}
FILM_CATALOGS = ('wmdb', 'neodb')
_neodb_endpoints = EndpointFailover(*neodb.SEARCH_SITES)
TOKEN_SETTINGS = {
    'igdb': ApiTokenSettings('pipeworx', 'Pipeworx', 'API Key', 'PIPEWORX_API_KEY'),
    'weread': ApiTokenSettings('weread', '微信读书', 'API Key', 'WEREAD_API_KEY'),
}
STEAM_ITEMS = '/IStoreBrowseService/GetItems/v1/'
STEAM_LOCALE = {'l': 'schinese', 'cc': 'CN'}
STEAM_ASSETS = 'https://shared.akamai.steamstatic.com/store_item_assets/'
HAN_TITLE = re.compile(r'[\u3400-\u9fff\uf900-\ufaff\U00020000-\U000323af]')
GOOGLE_BOOK_ID = re.compile(r'[A-Za-z0-9_-]{1,64}')
GAME_ID = re.compile(r'[1-9][0-9]{0,9}')
LUDOTECA_ID = re.compile(r'LDT-[1-9][0-9]{0,19}')
LUDOTECA_COVER = re.compile(r'https://ludoteca\.dev/portadas/[A-Za-z0-9_-]+\.(?:webp|jpe?g|png|avif)', re.I)
WEREAD_ID = re.compile(r'[1-9][0-9]{0,19}')
WMDB_ID = re.compile(r'[1-9][0-9]{0,15}')
GOOGLE_BOOK_COVER = re.compile(r'https://books\.google\.com/books/content\?id=[A-Za-z0-9_-]{1,64}&printsec=frontcover&img=1&zoom=[1-6]')
IGDB_SLUG = re.compile(r'[a-z0-9_-]{1,250}')
IGDB_COVER = re.compile(r'https://images\.igdb\.com/igdb/image/upload/t_(?:cover_big|original)/[A-Za-z0-9_-]{1,80}\.jpg')
STEAM_COVER = re.compile(
    r'https://(?:shared\.(?:akamai|fastly)|cdn\.(?:akamai|cloudflare))\.steamstatic\.com/'
    r'(?:store_item_assets/)?steam/apps/[1-9][0-9]{0,9}/(?:[a-f0-9]{40}/)?'
    r'[A-Za-z0-9_-]+\.(?:jpe?g|png|webp)(?:\?t=[0-9]{1,14})?', re.I)
WEREAD_COVER = re.compile(
    r'https://(?:cdn\.weread\.qq\.com/weread/cover|wfqqreader-1252317822\.(?:image|picsh)\.myqcloud\.com/cover)'
    r'/(?:[A-Za-z0-9_-]+/)+[A-Za-z0-9_-]+\.(?:png|jpe?g|webp|avif)', re.I)
WEREAD_LINK = re.compile(
    r'https://weread\.qq\.com/(?:book-detail|web/(?:bookDetail|reader)/[A-Za-z0-9_-]+)(?:\?[A-Za-z0-9._~%=&+-]+)?')
EBOOKS_LINK = re.compile(r'https://book\.douban\.com/subject/[1-9][0-9]{0,15}/?')
WMDB_COVER = re.compile(r'https://img\.wmdb\.tv/movie/poster/(?:[A-Za-z0-9_-]+/)*[A-Za-z0-9_-]+\.(?:jpe?g|png|webp|avif)', re.I)
ISBN = re.compile(r'(?:[0-9]{9}[0-9X]|[0-9]{13})')
WUMING_BOOK_COVER = re.compile(
    r'https://www\.book345\.com/covers/(?:s/)?' + ISBN.pattern + r'\.(?:jpe?g|png|webp|avif)', re.I)
SOURCE_DATE = re.compile(r'[0-9]{1,4}(?:-[0-9]{2}(?:-[0-9]{2})?)?')


def _invalid_response(provider):
    return CatalogError(502, f'{PROVIDERS[provider][0]} 返回了无效资料')


def _request(provider, path, params=None, *, token=None, payload=None, origin=None):
    name, _, base = PROVIDERS[provider]
    if provider == 'steam' and path == STEAM_ITEMS:
        base = 'https://api.steampowered.com'
    headers = {'Accept': 'application/json', 'User-Agent': 'MAERS-CMS/1.0'}
    if provider == 'neodb':
        base = origin or base
        headers['Accept-Language'] = 'zh-CN,zh;q=0.9,en;q=0.7'
    settings = TOKEN_SETTINGS.get(provider)
    if settings:
        token = settings.token() if token is None else token
        if token:
            headers['Authorization'] = 'Bearer ' + settings.validate(token)
        elif provider != 'igdb':
            raise CatalogError(503, f'请先在连接配置中保存 {name} API Key')
    if payload is not None:
        headers['Content-Type'] = 'application/json'
    url = base + path + ('?' + urllib.parse.urlencode(params) if params else '')
    request = urllib.request.Request(url, headers=headers, data=json.dumps(payload).encode('utf-8') if payload is not None else None)
    try:
        if provider == 'igdb' and token:
            result, response_headers = read_json(request, dict, include_headers=True)
            if response_headers.get('X-RateLimit-Tier', '') == 'anonymous':
                raise CatalogError(502, 'Pipeworx 未验证此 API Key，已退回匿名额度。请在连接配置中更换或移除密钥')
            return result
        return read_json(request, dict, timeout=6 if provider == 'neodb' else 10)
    except urllib.error.HTTPError as error:
        error.close()
        if error.code in (401, 403) and settings and token:
            raise CatalogError(502, f'{settings.name} API Key 无效或无权访问，请检查连接配置') from None
        if error.code == 404:
            raise CatalogError(404, f'{name} 中没有找到这条资料') from None
        if error.code == 429:
            if provider == 'wmdb':
                raise CatalogError(429, 'WMDB 请求过于频繁，请等约 10 秒后再试') from None
            raise CatalogError(429, f'{name} 请求过于频繁，请稍后重试') from None
        raise CatalogError(502, f'{name} 暂时不可用，请稍后重试') from None
    except (TimeoutError, urllib.error.URLError) as error:
        if isinstance(error, TimeoutError) or isinstance(getattr(error, 'reason', None), TimeoutError):
            raise CatalogError(504, f'请求 {name} 超时，请稍后重试') from None
        raise CatalogError(502, f'无法连接 {name}，请检查本机后台网络') from None
    except OSError:
        raise CatalogError(502, f'无法连接 {name}，请检查本机后台网络') from None
    except (ValueError, UnicodeError):
        raise _invalid_response(provider) from None


def _weread(api_name, *, token=None, **fields):
    value = _request('weread', '', token=token, payload={
        'api_name': api_name, 'skill_version': '1.0.6', **fields,
    })
    if value.get('errcode', 0) != 0:
        raise CatalogError(502, '微信读书查询失败，请检查连接配置或稍后重试')
    return value


def _argument(query, name):
    value = query.get(name, [''])
    if len(value) != 1 or not isinstance(value[0], str):
        raise ValueError('查询参数格式不正确')
    return value[0].strip()


def _text(value, length):
    return value.strip()[:length] if isinstance(value, str) else ''


def _id_ok(provider, identity):
    if not isinstance(identity, str):
        return False
    if provider == 'googlebooks':
        return bool(GOOGLE_BOOK_ID.fullmatch(identity))
    if provider == 'weread':
        return bool(WEREAD_ID.fullmatch(identity))
    if provider == 'douban':
        return bool(douban_books.BOOK_ID.fullmatch(identity))
    if provider == 'wumingbooks':
        return bool(ISBN.fullmatch(identity))
    if provider == 'ebooksassistant':
        return (re.fullmatch(r'97[89][0-9]{10}', identity) is not None
                and sum(int(digit) * (3 if index % 2 else 1) for index, digit in enumerate(identity)) % 10 == 0)
    if provider == 'wmdb':
        return bool(WMDB_ID.fullmatch(identity))
    if provider == 'neodb':
        return bool(neodb.UUID.fullmatch(identity))
    if provider == 'ludoteca':
        return bool(LUDOTECA_ID.fullmatch(identity))
    limit = 4294967295 if provider == 'steam' else 2147483647
    return bool(GAME_ID.fullmatch(identity) and int(identity) <= limit)


def _cover_url_ok(provider, url):
    pattern = {'googlebooks': GOOGLE_BOOK_COVER, 'steam': STEAM_COVER, 'igdb': IGDB_COVER,
               'weread': WEREAD_COVER, 'ebooksassistant': douban_books.COVER_URL, 'wmdb': WMDB_COVER,
               'douban': douban_books.COVER_URL,
               'wumingbooks': WUMING_BOOK_COVER, 'neodb': neodb.COVER_URL, 'ludoteca': LUDOTECA_COVER}[provider]
    return isinstance(url, str) and len(url) <= 500 and bool(pattern.fullmatch(url))


def _cover_size_ok(value):
    return value is None or (type(value) is int and 0 < value <= 10000)


def _steam_cover(src, thumb=None):
    if not _cover_url_ok('steam', src):
        return None
    return {'src': src, 'thumb': thumb if _cover_url_ok('steam', thumb) else src, 'width': None, 'height': None}


def _weread_summary(row):
    if not isinstance(row, dict):
        return None
    identity = str(row.get('bookId', ''))
    title = _text(row.get('title'), 500)
    if not _id_ok('weread', identity) or not title:
        return None
    authors = _names(row.get('author'), 200)
    genres = _names(row.get('category'), 64)
    published = row.get('publishTime')
    if type(published) is int and -2208988800 <= published <= 4102444800 and published != 0:
        published = datetime.fromtimestamp(published, timezone.utc).date().isoformat()
    date = re.split(r'[ T]', _text(published, 40), maxsplit=1)[0]
    isbn = re.sub(r'[\s-]+', '', _text(row.get('isbn'), 40)).upper()
    url = next((link for key in ('deepLink', 'readerLink')
                if (link := _text(row.get(key), 500)) and WEREAD_LINK.fullmatch(link)), '')
    cover = row.get('cover')
    return {
        'provider': 'weread', 'id': identity, 'title': title, 'authors': authors,
        'date': date if SOURCE_DATE.fullmatch(date) else '', 'overview': _text(row.get('intro'), 20000),
        'publisher': _text(row.get('publisher'), 200), 'isbn': isbn if ISBN.fullmatch(isbn) else '', 'url': url,
        'cover': {'thumb': cover, 'src': cover, 'width': None, 'height': None} if _cover_url_ok('weread', cover) else None,
        **({'genres': genres} if genres else {}),
    }


def _steam_platforms(row):
    if not isinstance(row, dict):
        return []
    return [label for key, label in (('windows', 'Windows'), ('mac', 'macOS'), ('linux', 'Linux'))
            if row.get(key) is True]


def _steam_summary(row):
    if not isinstance(row, dict) or row.get('type') != 'app':
        return None
    app_id = str(row.get('id', ''))
    title = _text(row.get('name'), 500)
    if not _id_ok('steam', app_id) or not title:
        return None
    return {'provider': 'steam', 'id': app_id, 'title': title, 'authors': [], 'date': '', 'overview': '',
            'platforms': _steam_platforms(row.get('platforms')), 'cover': _steam_cover(row.get('tiny_image'))}


def _results(provider, rows, mapper):
    if not isinstance(rows, list):
        raise _invalid_response(provider)
    return [item for row in rows[:20] if (item := mapper(row)) is not None]


def _search_steam_store(term):
    store = _request('steam', '/api/storesearch/', {'term': term, **STEAM_LOCALE})
    results = _results('steam', store.get('items'), _steam_summary)
    return list({item['id']: item for item in results}.values())


def _steam_release(value):
    release = _text(value.get('date'), 60) if isinstance(value, dict) else ''
    match = re.fullmatch(r'([0-9]{4})\s*年\s*([0-9]{1,2})\s*月\s*([0-9]{1,2})\s*日', release)
    if not match:
        return release if SOURCE_DATE.fullmatch(release) else ''
    try:
        return date(*map(int, match.groups())).isoformat()
    except ValueError:
        return ''


def _steam_artwork(identity):
    query = {'ids': [{'appid': int(identity)}], 'context': {'language': STEAM_LOCALE['l'], 'country_code': STEAM_LOCALE['cc']},
             'data_request': {'include_assets': True}}
    response = _request('steam', STEAM_ITEMS, {'input_json': json.dumps(query)}).get('response')
    rows = response.get('store_items') if isinstance(response, dict) else None
    if not isinstance(rows, list):
        return []
    row = next((row for row in rows if isinstance(row, dict) and str(row.get('appid')) == identity), None)
    assets = row.get('assets') if row else None
    if not isinstance(assets, dict):
        return []
    layout = _text(assets.get('asset_url_format'), 200).removeprefix('store_item_assets/')
    if not layout.startswith(f'steam/apps/{identity}/${{FILENAME}}'):
        return []

    def url(key):
        filename = _text(assets.get(key), 200)
        return STEAM_ASSETS + layout.replace('${FILENAME}', filename) if filename else ''

    covers = []
    for key in ('library_capsule', 'main_capsule', 'header'):
        thumb = url(key)
        cover = _steam_cover(url(key + '_2x'), thumb) or _steam_cover(thumb)
        if cover:
            covers.append(cover)
    return covers


def _steam_details(identity):
    reply = _request('steam', '/api/appdetails', {'appids': identity, **STEAM_LOCALE}).get(identity)
    if isinstance(reply, dict) and reply.get('success') is False:
        raise CatalogError(404, 'Steam 商店中没有找到这条资料')
    row = reply.get('data') if isinstance(reply, dict) and reply.get('success') is True else None
    title = _text(row.get('name'), 500) if isinstance(row, dict) else ''
    if not title or str(row.get('steam_appid')) != identity:
        raise _invalid_response('steam')
    authors = _names(row.get('developers'), 200) or _names(row.get('publishers'), 200)
    genres = _names(row.get('genres'), 64)
    try:
        covers = _steam_artwork(identity)
    except CatalogError:
        covers = []
    if not covers and (cover := _steam_cover(row.get('header_image'))):
        covers.append(cover)
    return {'provider': 'steam', 'id': identity, 'title': title, 'authors': authors,
            'date': _steam_release(row.get('release_date')), 'overview': unescape(_text(row.get('short_description'), 20000)),
            'platforms': _steam_platforms(row.get('platforms')), 'cover': None,
            **({'genres': genres} if genres else {})}, covers


def _search_weread(term, *, token=None):
    groups = _weread('/store/search', token=token, keyword=term, context=term, scope=10).get('results')
    if not isinstance(groups, list):
        raise _invalid_response('weread')
    rows = [book.get('bookInfo') for group in groups
            if isinstance(group, dict) and isinstance(group.get('books'), list)
            for book in group['books'] if isinstance(book, dict)]
    return list({item['id']: item for item in _results('weread', rows, _weread_summary)}.values())


def _wmdb_localized(rows):
    if not isinstance(rows, list):
        return []
    return sorted((row for row in rows if isinstance(row, dict)), key=lambda row: row.get('lang') != 'Cn')


def _wmdb_covers(localizations):
    return [{'thumb': url, 'src': url, 'width': None, 'height': None} for url in dict.fromkeys(
        row['poster'] for row in localizations if _cover_url_ok('wmdb', row.get('poster'))
    )]


def _wmdb_tags(value):
    return list(dict.fromkeys(part.strip() for part in re.split(r'[/／,，、|]+', _text(value, 1600))
                              if 0 < len(part.strip()) <= 64))[:20]


def _wmdb_summary(row):
    if not isinstance(row, dict):
        return None
    identity = str(row.get('doubanId') or '')
    localizations = _wmdb_localized(row.get('data'))
    local = next((value for value in localizations if _text(value.get('name'), 500)), {})
    original = _text(row.get('originalName'), 500)
    title = _text(local.get('name'), 500) or original
    if not _id_ok('wmdb', identity) or not title:
        return None
    people = row.get('director')
    directors = []
    if isinstance(people, list):
        for person in people[:20]:
            names = _wmdb_localized(person.get('data')) if isinstance(person, dict) else []
            name = next((name for data in names if (name := _text(data.get('name'), 200))), '')
            if name:
                directors.append(name)
    genre = _wmdb_tags(local.get('genre'))
    kind = _text(row.get('type'), 40).lower()
    media_type = 'anime' if kind == 'anime' or {'动画', 'Animation'}.intersection(genre) else (
        'tv' if 'series' in kind or kind in ('tv', 'television') else 'movie')
    date = next((date for key in ('dateReleased', 'year') if SOURCE_DATE.fullmatch(date := _text(row.get(key), 30))), '')
    duration = row.get('duration')
    covers = _wmdb_covers(localizations)
    return {
        'provider': 'wmdb', 'id': identity, 'title': title, 'originalTitle': original, 'mediaType': media_type,
        'date': date, 'overview': _text(local.get('description'), 20000), 'authors': list(dict.fromkeys(directors)),
        'genres': genre, 'countries': _wmdb_tags(local.get('country')), 'languages': _wmdb_tags(local.get('language')),
        'duration': min(10000, max(1, round(duration / 60))) if type(duration) is int and 0 < duration <= 600000 else None,
        'cover': covers[0] if covers else None,
    }


def _wmdb_details(identity):
    row = _request('wmdb', '/movie/api', {'id': identity})
    item = _wmdb_summary(row)
    if not item or item['id'] != identity:
        raise _invalid_response('wmdb')
    return item, _wmdb_covers(_wmdb_localized(row.get('data')))


def _search_neodb(module, term):
    categories = neodb.categories(module)
    params = {'category': ','.join(categories), 'query': term}

    def search_at(origin):
        response = _request('neodb', '/api/catalog/search', params, origin=origin)
        results = _results('neodb', response.get('data'), lambda row: neodb.summary(row, categories, origin))
        return list({item['id']: item for item in results}.values())

    return _neodb_endpoints.fetch(search_at, lambda error: error.status in (404, 429, 502, 504))


def _names(value, length):
    if isinstance(value, str):
        value = [value]
    if not isinstance(value, list):
        return []
    names = []
    for entry in value:
        if isinstance(entry, dict):
            entry = entry.get('name') or entry.get('description')
        name = _text(entry, length)
        if name and name not in names:
            names.append(name)
        if len(names) == 20:
            break
    return names


def _igdb_summary(row):
    if not isinstance(row, dict):
        return None
    identity = str(row.get('id', ''))
    title = _text(row.get('name'), 500)
    slug = row.get('slug')
    if not _id_ok('igdb', identity) or not title or not isinstance(slug, str) or not IGDB_SLUG.fullmatch(slug):
        return None
    release = _text(row.get('first_release_date'), 10)
    image = row.get('cover_url')
    cover = {'thumb': image, 'src': image, 'width': None, 'height': None} if _cover_url_ok('igdb', image) else None
    genres = _names(row.get('genres'), 64)
    return {
        'provider': 'igdb', 'id': identity, 'slug': slug, 'title': title,
        'authors': _names(row.get('developers'), 200) or _names(row.get('publishers'), 200),
        'platforms': _names(row.get('platforms'), 100),
        'date': release if SOURCE_DATE.fullmatch(release) else '',
        'overview': _text(row.get('summary'), 20000) or _text(row.get('storyline'), 20000), 'cover': cover,
        **({'genres': genres} if genres else {}),
    }


def _search_igdb(term, *, token=None):
    response = _request('igdb', '/igdb_search_games', token=token, payload={'query': term, 'limit': 12})
    results = _results('igdb', response.get('games'), _igdb_summary)
    return list({item['id']: item for item in results}.values())


def _search(provider, query):
    term = _argument(query, 'query')
    if not 0 < len(term) <= 200:
        raise ValueError('请输入不超过 200 字的查询内容')
    if provider == 'neodb':
        return {'results': _search_neodb(_argument(query, 'module'), term)}
    if provider == 'steam':
        return {'results': _search_steam_store(term)}
    if provider == 'weread':
        return {'results': _search_weread(term)}
    if provider == 'douban':
        return {'results': douban_books.search(term)}
    if provider == 'igdb':
        return {'results': _search_igdb(term)}
    if len(term) >= 7 and _id_ok(provider, term):
        return {'results': [_wmdb_details(term)[0]]}
    search = _request(provider, '/api/v1/movie/search', {'q': term, 'limit': 12, 'lang': 'Cn' if HAN_TITLE.search(term) else 'En'})
    results = _results(provider, search.get('data'), _wmdb_summary)
    return {'results': list({item['id']: item for item in results}.values())}


def _detail_id(provider, query):
    identity = _argument(query, 'id')
    url = _argument(query, 'url')
    if url:
        if provider == 'weread':
            raise ValueError('请输入书名查询微信读书资料')
        parsed = urllib.parse.urlsplit(url)
        host, prefix = {
            'steam': ('store.steampowered.com', 'app'), 'wmdb': ('movie.douban.com', 'subject'),
            'douban': ('book.douban.com', 'subject'),
        }[provider]
        match = re.match(rf'^/{prefix}/([A-Z0-9]+)(?:/|$)', parsed.path)
        if identity or parsed.scheme not in ('https', 'http') or parsed.netloc.lower() != host or not match:
            raise ValueError('请填写豆瓣影视条目链接或按片名搜索' if provider == 'wmdb' else f'请填写 {PROVIDERS[provider][0]} 的作品链接')
        identity = match[1]
    if not _id_ok(provider, identity):
        raise ValueError(f'{PROVIDERS[provider][0]} 的资料编号不正确')
    return identity


def _igdb_details(query):
    url = _argument(query, 'url')
    if url:
        parsed = urllib.parse.urlsplit(url)
        match = re.fullmatch(rf'/games/({IGDB_SLUG.pattern})/?', parsed.path)
        if (_argument(query, 'id') or len(url) > 500 or parsed.scheme not in ('http', 'https')
                or parsed.netloc.lower() not in ('igdb.com', 'www.igdb.com') or not match):
            raise ValueError('请填写 IGDB 游戏条目链接')
        reference = {'slug': match[1]}
    else:
        reference = {'id': int(_detail_id('igdb', query))}
    response = _request('igdb', '/igdb_game', payload=reference)
    if response.get('found') is False:
        raise CatalogError(404, 'IGDB 中没有找到这款游戏')
    item = _igdb_summary(response.get('game'))
    if not item or any(item[field] != str(value) for field, value in reference.items()):
        raise _invalid_response('igdb')
    return item, [item['cover']] if item['cover'] else []


def _details(provider, query):
    if provider == 'steam':
        item, covers = _steam_details(_detail_id(provider, query))
    elif provider == 'igdb':
        item, covers = _igdb_details(query)
    elif provider == 'weread':
        identity = _detail_id(provider, query)
        item = _weread_summary(_weread('/book/info', bookId=identity))
        if not item or item['id'] != identity:
            raise _invalid_response(provider)
        covers = [item['cover']] if item['cover'] else []
    elif provider == 'douban':
        item = douban_books.details(_detail_id(provider, query))
        covers = [item['cover']] if item['cover'] else []
    elif provider == 'neodb':
        categories = neodb.categories(_argument(query, 'module'))
        reference = neodb.item_reference(_argument(query, 'url'))
        if _argument(query, 'id') or not reference or reference[0] not in categories:
            raise ValueError('请填写当前收藏分类对应的 NeoDB 条目链接')
        category, identity, origin, path = reference
        item = neodb.summary(_request('neodb', '/api' + path, origin=origin), categories, origin)
        if not item or item['id'] != identity or item['category'] != category:
            raise _invalid_response(provider)
        covers = [item['cover']] if item['cover'] else []
    else:
        item, covers = _wmdb_details(_detail_id(provider, query))
    covers = list({cover['src']: cover for cover in covers}.values())
    item['cover'] = covers[0] if covers else None
    return {'item': item, 'covers': covers}


def validate_source(value, module=None):
    if not isinstance(value, dict):
        raise ValueError('来源资料格式不正确')
    provider = value.get('provider')
    category = value.get('category') if provider == 'neodb' else None
    book = provider in ('weread', 'douban', 'wumingbooks', 'ebooksassistant', 'googlebooks') or category == 'book'
    keys = {'provider', 'id', 'title', 'authors', 'date', 'overview', 'cover'}
    if book:
        keys.update(('publisher', 'isbn'))
    if provider in ('weread', 'ebooksassistant'):
        keys.add('url')
    elif provider == 'igdb':
        keys.update(('slug', 'platforms'))
    elif provider in ('steam', 'ludoteca'):
        keys.add('platforms')
    elif provider == 'wmdb':
        keys.update(neodb.FILM_FIELDS)
    elif provider == 'neodb':
        if not isinstance(category, str) or category not in neodb.EXTRA_FIELDS:
            raise ValueError('NeoDB 条目分类不正确')
        keys.update(('category', 'url', *neodb.EXTRA_FIELDS[category]))
    game = provider in ('igdb', 'steam', 'ludoteca') or category == 'game'
    if (book or game) and 'genres' in value:
        keys.add('genres')
        genres = value['genres']
        if not isinstance(genres, list) or len(genres) > 20 or any(
                not isinstance(tag, str) or not 0 < len(tag) <= 64 or tag != tag.strip() for tag in genres):
            raise ValueError('来源类型标签格式不正确')
    if set(value) != keys:
        raise ValueError('来源资料格式不正确')
    if not isinstance(provider, str) or provider not in SOURCE_MODULES or not _id_ok(provider, value['id']):
        raise ValueError('来源资料编号不正确')
    if provider == 'neodb':
        ref = neodb.item_reference(value['url'])
        if not ref or ref[:2] != (category, value['id']) or value['url'] != ref[2] + ref[3]:
            raise ValueError('NeoDB 条目链接与资料不匹配')
        if module is not None and category not in neodb.categories(module):
            raise ValueError('来源资料与收藏分类不匹配')
    elif module is not None and module != SOURCE_MODULES[provider]:
        raise ValueError('来源资料与收藏分类不匹配')
    if not isinstance(value['title'], str) or not value['title'].strip() or len(value['title']) > 500:
        raise ValueError('来源标题格式不正确')
    if (not isinstance(value['overview'], str) or len(value['overview']) > 20000
            or not isinstance(value['date'], str) or (value['date'] and not SOURCE_DATE.fullmatch(value['date']))
            or not isinstance(value['authors'], list) or len(value['authors']) > 20
            or any(not isinstance(author, str) or len(author) > 200 for author in value['authors'])):
        raise ValueError('来源简介或书目信息格式不正确')
    if book and (
            not isinstance(value['publisher'], str) or len(value['publisher']) > 200
            or not isinstance(value['isbn'], str) or (value['isbn'] and not ISBN.fullmatch(value['isbn']))):
        raise ValueError('来源书目信息格式不正确')
    if provider == 'weread' and (
            not isinstance(value['url'], str) or len(value['url']) > 500
            or (value['url'] and not WEREAD_LINK.fullmatch(value['url']))):
        raise ValueError('微信读书来源资料格式不正确')
    if provider == 'ebooksassistant' and (
            value['isbn'] != value['id'] or not isinstance(value['url'], str)
            or (value['url'] and not EBOOKS_LINK.fullmatch(value['url']))):
        raise ValueError('eBooksAssistant 来源资料格式不正确')
    if provider == 'wumingbooks' and value['isbn'] != value['id']:
        raise ValueError('无名图书的 ISBN 与资料编号不匹配')
    if provider == 'wmdb' or category in ('movie', 'tv'):
        if (not isinstance(value['originalTitle'], str) or len(value['originalTitle']) > 500
                or value['mediaType'] not in ('movie', 'tv', 'anime') or not _cover_size_ok(value['duration'])):
            raise ValueError('影视来源资料格式不正确')
        for field in ('genres', 'countries', 'languages'):
            tags = value[field]
            if not isinstance(tags, list) or len(tags) > 20 or any(
                not isinstance(tag, str) or not 0 < len(tag) <= 64 or tag != tag.strip() for tag in tags):
                raise ValueError('影视来源标签格式不正确')
    if provider == 'igdb':
        slug = value['slug']
        if not isinstance(slug, str) or not IGDB_SLUG.fullmatch(slug):
            raise ValueError('IGDB 来源资料格式不正确')
    if game:
        platforms = value['platforms']
        if not isinstance(platforms, list) or len(platforms) > 20 or any(
                not isinstance(name, str) or not 0 < len(name) <= 100 for name in platforms):
            raise ValueError('来源游戏平台格式不正确')
    cover = value['cover']
    if cover is not None and (
            not isinstance(cover, dict) or set(cover) != {'thumb', 'src', 'width', 'height'}
            or not all(_cover_url_ok(provider, cover[key]) for key in ('thumb', 'src'))
            or not all(_cover_size_ok(cover[key]) for key in ('width', 'height'))):
        raise ValueError('来源封面格式不正确')


def append_source_tags(module, node):
    if module == 'videos':
        from . import film_tag_import
        return film_tag_import.append_source_tags(node)
    source = node['catalogSource']
    people = [name.strip() for name in source['authors'] if 0 < len(name.strip()) <= 64]
    genres = source.get('genres', [])
    if module == 'games':
        from . import game_tags
        genres = game_tags.source_tag_names(genres)
        platforms = [name.strip() for name in source.get('platforms', [])
                     if isinstance(name, str) and 0 < len(name.strip()) <= 64]
        existing = [tag for tag in node.get('tags', []) if tag not in game_tags.CANONICAL]
        statuses = [tag for tag in existing if tag in game_tags.STATUS_TAGS]
        others = [tag for tag in existing if tag not in game_tags.STATUS_TAGS]
        return list(dict.fromkeys([*others, *people, *genres, *platforms, *statuses]))
    return list(dict.fromkeys([*node.get('tags', []), *people, *genres]))


def _probe(provider, body):
    started = time.monotonic()
    if provider == 'neodb':
        if set(body) != {'module'}:
            raise ValueError('无效的连接实测请求')
        module = body['module']
        neodb.categories(module)
        term = {'videos': '星际穿越', 'literature': '三体', 'games': '艾尔登法环'}[module]
        if not _search_neodb(module, term):
            raise CatalogError(502, 'NeoDB 未返回测试资料')
        return _probe_result(provider, started)
    settings = TOKEN_SETTINGS.get(provider)
    if set(body) - ({'token'} if settings else set()):
        raise ValueError('无效的连接实测请求')
    override = settings.validate(body['token']) if settings and 'token' in body else None
    if provider == 'steam':
        if not _search_steam_store('Portal 2'):
            raise CatalogError(502, 'Steam 商店未返回测试资料')
    elif provider == 'weread':
        if not _search_weread('三体', token=override):
            raise CatalogError(502, '微信读书未返回测试书目')
    elif provider == 'douban':
        douban_books.details('2567698')
    elif provider == 'igdb':
        token = override or TOKEN_SETTINGS['igdb'].token()
        if not token:
            raise ValueError('请先填写或保存 Pipeworx API Key')
        if not _search_igdb('Portal 2', token=token):
            raise CatalogError(502, 'IGDB 未返回测试资料')
    else:
        _wmdb_details('1292052')
    return _probe_result(provider, started)


def _probe_result(provider, started):
    return {'ok': True, 'elapsedMs': round((time.monotonic() - started) * 1000),
            'checkedAt': datetime.now(timezone.utc).isoformat(), 'message': f'{PROVIDERS[provider][0]} 查询成功'}


def film_source_snapshot(node):
    return {'tmdb': node.get('tmdb'), 'catalogSource': node.get('catalogSource'),
            'filmSourceProvider': node.get('filmSourceProvider'), 'coverImage': node.get('coverImage') or ''}


@storage.transactional
def _save(provider, body, *, defer_cover_sync=False):
    from . import cms, cms_editor, cms_nodes, cms_store, photos
    fields = {'id', 'create', 'title', 'item', 'coverMode', 'previous'}
    if provider == 'neodb':
        fields.add('module')
    if set(body) - {'importTags'} != fields or type(body.get('importTags', False)) is not bool:
        raise ValueError('无效的资料保存请求')
    identity, item, mode = body['id'], body['item'], body['coverMode']
    if (not isinstance(identity, str) or not re.fullmatch(r'[A-Za-z0-9_-]{1,100}', identity)
            or type(body['create']) is not bool or mode not in ('keep', 'source')):
        raise ValueError('无效的资料编号或封面选项')
    module = body['module'] if provider == 'neodb' else PROVIDERS[provider][1]
    if module not in ('videos', 'literature', 'games'):
        raise ValueError('来源资料与收藏分类不匹配')
    validate_source(item, module)
    if item['provider'] != provider:
        raise ValueError('来源资料与查询服务不匹配')
    if mode == 'source' and item['cover'] is None:
        raise ValueError('请先选择一张来源封面')
    context = cms.get_context()
    previous_cover = ''
    if body['create']:
        title = body['title']
        if not isinstance(title, str) or not 0 < len(title.strip()) <= 200 or body['previous'] is not None:
            raise ValueError('请填写不超过 200 字的作品标题')
        cms_nodes.add_node(module, title.strip(), context, node_id=identity)
    else:
        node = cms_editor._public_node(module, identity)
        previous_cover = node.get('coverImage') or ''
        previous = film_source_snapshot(node) if module == 'videos' else {
            'catalogSource': node.get('catalogSource'), 'coverImage': previous_cover}
        if body['previous'] != previous:
            return 409, {'code': 'snapshot_conflict', 'error': '来源资料或封面已在别处修改，请重新打开作品'}
    changes = {'catalogSource': item}
    if module == 'videos':
        changes['filmSourceProvider'] = provider
    if mode == 'source':
        changes['coverImage'] = ''
    cover = item['cover']
    if provider == 'douban' and cover and (mode == 'source' or not previous_cover):
        content_type, data = douban_books.cover_image(cover['src'])
        extension = content_type.split('/')[1]
        changes['coverImage'] = photos.handle_upload({
            'category': [cms_store.WORK_COVER_CATEGORIES[module]], 'name': ['douban.' + extension],
        }, data, defer_sync=defer_cover_sync)['path']
    import_tags = body.get('importTags')
    if import_tags is None and module != 'videos':
        import_tags = body['create']
    cms_nodes.update_node(module, identity, changes, context, import_tags=import_tags)
    return 200, {'status': 'success', 'id': identity}


def handle(provider, action, query, body):
    try:
        if action == 'test':
            return 200, _probe(provider, body)
        if action == 'search':
            return 200, _search(provider, query)
        if action == 'details':
            return 200, _details(provider, query)
        return _save(provider, body)
    except CatalogError as error:
        return error.status, {'error': str(error)}
