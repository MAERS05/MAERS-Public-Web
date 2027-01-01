"""TMDB 电影、剧集主资料与封面候选；查询不写 CMS，凭据留在后端。"""

import json
import re
import socket
import urllib.error
import urllib.parse
import urllib.request
from . import tmdb_settings
from .catalog_http import CatalogError, EndpointFailover

API_ROOT = 'https://api.themoviedb.org/3'
FALLBACK_API_ROOT = 'https://api.tmdb.org/3'
_endpoints = EndpointFailover(API_ROOT, FALLBACK_API_ROOT)
IMAGE_ROOT = 'https://image.tmdb.org/t/p/'
TOKEN_ENV = tmdb_settings.TOKEN_ENV
MAX_RESPONSE_BYTES = 4 * 1024 * 1024
ATTRIBUTION = {
    'name': 'TMDB', 'url': 'https://www.themoviedb.org/',
    'notice': 'This product uses the TMDB API but is not endorsed or certified by TMDB.',
}
IMAGE_PATH = re.compile(r'/[A-Za-z0-9_-]+\.(?:jpg|jpeg|png|webp|avif)\Z', re.I)
IMAGE_SIZE = re.compile(r'(?:original|[wh][1-9][0-9]{0,4})\Z')


class TmdbError(CatalogError):
    def __init__(self, status, code, message):
        super().__init__(status, message)
        self.code = code


class _NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None  # Bearer 凭据只发往配置内的两个 TMDB 主机。


def _request(path, params=None, *, token=None):
    token = tmdb_settings.token() if token is None else token
    if not token:
        raise TmdbError(503, 'tmdb_not_configured', f'请在后端配置 {TOKEN_ENV}')
    suffix = path + ('?' + urllib.parse.urlencode(params) if params else '')
    return _endpoints.fetch(
        lambda root: _request_at(root + suffix, token),
        lambda error: error.code in ('tmdb_unavailable', 'tmdb_timeout', 'tmdb_rate_limited', 'tmdb_invalid_response'),
    )


def _request_at(url, token):
    request = urllib.request.Request(
        url,
        headers={'Authorization': 'Bearer ' + token, 'Accept': 'application/json',
                 'User-Agent': 'MAERS-CMS/1.0'},
    )
    try:
        with urllib.request.build_opener(_NoRedirect).open(request, timeout=6) as response:
            raw = response.read(MAX_RESPONSE_BYTES + 1)
        if len(raw) > MAX_RESPONSE_BYTES:
            raise ValueError('Response too large')
        value = json.loads(raw)
        if not isinstance(value, dict):
            raise ValueError('Expected an object')
        return value
    except urllib.error.HTTPError as error:
        content_type = (error.headers or {}).get('Content-Type', '').lower()
        error.close()
        if error.code == 401 or (error.code == 403 and not content_type.startswith('text/html')):
            raise TmdbError(502, 'tmdb_auth_failed', 'TMDB 凭据无效或无权访问，请检查 API 读取访问令牌') from None
        if error.code == 404:
            raise TmdbError(404, 'tmdb_not_found', 'TMDB 中没有找到该作品') from None
        if error.code == 429:
            raise TmdbError(429, 'tmdb_rate_limited', 'TMDB 请求过于频繁，请稍后重试') from None
        raise TmdbError(502, 'tmdb_unavailable', 'TMDB 暂时不可用，请稍后重试') from None
    except urllib.error.URLError as error:
        if isinstance(error.reason, TimeoutError):
            raise TmdbError(504, 'tmdb_timeout', '请求 TMDB 超时，请稍后重试') from None
        raise TmdbError(502, 'tmdb_unavailable', '无法连接 TMDB，请检查后端网络') from None
    except (TimeoutError, socket.timeout):
        raise TmdbError(504, 'tmdb_timeout', '请求 TMDB 超时，请稍后重试') from None
    except OSError:
        raise TmdbError(502, 'tmdb_unavailable', '无法连接 TMDB，请检查后端网络') from None
    except (ValueError, UnicodeError):
        raise TmdbError(502, 'tmdb_invalid_response', 'TMDB 返回了无效资料') from None


def _argument(query, name, default=''):
    values = query.get(name, [default])
    if len(values) != 1 or not isinstance(values[0], str):
        raise ValueError(f'Invalid {name}')
    return values[0].strip()


def _positive_id(value):
    if not re.fullmatch(r'[1-9][0-9]{0,9}', value) or int(value) > 2147483647:
        raise ValueError('Invalid TMDB id')
    return int(value)


def _language(query):
    value = _argument(query, 'language', 'zh-CN')
    if not re.fullmatch(r'[a-z]{2}-[A-Z]{2}', value):
        raise ValueError('Invalid language')
    return value


def _target(query):
    link = _argument(query, 'url')
    if link:
        parsed = urllib.parse.urlsplit(link)
        match = re.fullmatch(r'/(movie|tv)/([1-9][0-9]*)(?:-[^/]*)?/?', parsed.path)
        if (parsed.scheme != 'https' or parsed.netloc not in ('www.themoviedb.org', 'themoviedb.org')
                or not match):
            raise ValueError('请填写 TMDB 的电影或剧集链接')
        return match[1], _positive_id(match[2])
    kind = _argument(query, 'type')
    if kind not in ('movie', 'tv'):
        raise ValueError('type must be movie or tv')
    return kind, _positive_id(_argument(query, 'id'))


def _summary(row, kind):
    result = {
        'id': row['id'], 'mediaType': kind,
        'title': row.get('title' if kind == 'movie' else 'name') or '',
        'originalTitle': row.get('original_title' if kind == 'movie' else 'original_name') or '',
        'overview': row.get('overview') or '',
        'releaseDate': row.get('release_date' if kind == 'movie' else 'first_air_date') or '',
        'url': f"https://www.themoviedb.org/{kind}/{row['id']}",
    }
    if (type(row['id']) is not int or not 0 < row['id'] <= 2147483647
            or any(not isinstance(result[field], str) for field in ('title', 'originalTitle', 'overview', 'releaseDate'))):
        raise TmdbError(502, 'tmdb_invalid_response', 'TMDB 返回了无效资料')
    return result


def _covers(images, configuration):
    result, seen = [], set()
    for kind, field in (('poster', 'posters'), ('backdrop', 'backdrops')):
        sizes = configuration['images'].get(kind + '_sizes') or ['original']
        sizes = list(dict.fromkeys([size for size in sizes if isinstance(size, str) and IMAGE_SIZE.fullmatch(size)] + ['original']))
        for image in images.get(field, []):
            path = image.get('file_path') or ''
            width, height = image.get('width'), image.get('height')
            if (not IMAGE_PATH.fullmatch(path) or path in seen or type(width) is not int
                    or type(height) is not int or not 0 < min(width, height) <= max(width, height) <= 100000):
                continue
            seen.add(path)
            variants = [{'size': size, 'url': IMAGE_ROOT + size + path} for size in sizes]
            preview_size = next((size for size in sizes if size != 'original'), 'original')
            result.append({
                'filePath': path, 'kind': kind, 'width': width, 'height': height,
                'aspectRatio': width / height, 'language': image.get('iso_639_1'),
                'format': path.rsplit('.', 1)[-1].lower(),
                'previewSize': preview_size,
                'previewUrl': IMAGE_ROOT + preview_size + path,
                'variants': variants,
            })
    return result


def search(query):
    text = _argument(query, 'query')
    if not text or len(text) > 200:
        raise ValueError('请输入不超过 200 字的影视名称')
    kind = _argument(query, 'type', 'multi')
    if kind not in ('multi', 'movie', 'tv'):
        raise ValueError('type must be multi, movie or tv')
    page = _positive_id(_argument(query, 'page', '1'))
    if page > 500:
        raise ValueError('page must be between 1 and 500')
    raw = _request('/search/' + kind, {'query': text, 'language': _language(query),
                                     'page': page, 'include_adult': 'false'})
    results = []
    for row in raw['results']:
        media_type = row.get('media_type', kind)
        if media_type not in ('movie', 'tv'):
            continue
        item = _summary(row, media_type)
        path = row.get('poster_path') or ''
        item['coverUrl'] = IMAGE_ROOT + 'w500' + path if IMAGE_PATH.fullmatch(path) else None
        results.append(item)
    return {'results': results, 'page': raw['page'], 'totalPages': raw['total_pages'],
            'totalResults': raw['total_results']}


def _source_credits(raw, kind):
    result = []
    credits = raw.get('aggregate_credits' if kind == 'tv' else 'credits', {})
    writing_jobs = {'Writer', 'Screenplay', 'Story', 'Novel', 'Author', 'Original Story',
                    'Original Film Writer', 'Comic Book', 'Characters'}
    for person in credits.get('crew', []):
        jobs = person.get('jobs', []) if kind == 'tv' else [person]
        for entry in jobs:
            job = entry.get('job', '')
            if job != 'Director' and job not in writing_jobs and person.get('department') != 'Writing':
                continue
            credit = {'name': person.get('name', ''), 'job': job}
            if credit['name'] and job and credit not in result:
                result.append(credit)
    for person in raw.get('created_by', []):
        credit = {'name': person.get('name', ''), 'job': 'Creator'}
        if credit['name'] and credit not in result:
            result.append(credit)
    return result


def details(query):
    kind, identity = _target(query)
    raw = _request(f'/{kind}/{identity}', {'language': _language(query),
                                         'append_to_response': 'aggregate_credits' if kind == 'tv' else 'credits'})
    # 图片独立查询且不按语言过滤，保留全部海报和横版图供用户选择。
    images = _request(f'/{kind}/{identity}/images')
    covers = _covers(images, _request('/configuration'))
    preferred = raw.get('poster_path') or raw.get('backdrop_path')
    selected = next((cover for cover in covers if cover['filePath'] == preferred), covers[0] if covers else None)
    item = {**_summary(raw, kind),
            'genres': [genre['name'] for genre in raw.get('genres', [])],
            'countries': [country['name'] for country in raw.get('production_countries', [])],
            'countryCodes': [country['iso_3166_1'] for country in raw.get('production_countries', [])],
            'languages': [raw['original_language']] if raw.get('original_language') else [],
            'duration': raw.get('runtime') if kind == 'movie' else next(iter(raw.get('episode_run_time', [])), None),
            'credits': _source_credits(raw, kind),
            'cover': {key: selected[key] for key in ('filePath', 'kind', 'width', 'height', 'previewSize')} if selected else None}
    if item['cover']:
        item['cover']['size'] = 'original'
    try:
        validate_metadata(item)
    except ValueError:
        raise TmdbError(502, 'tmdb_invalid_response', 'TMDB 返回了无效资料') from None
    return {'item': item, 'covers': covers}


def validate_metadata(value):
    """仅保存一份主资料和一张选定封面；不接受凭据或任意远程图片地址。"""
    if value is None:
        return
    fields = {'id', 'mediaType', 'title', 'originalTitle', 'overview', 'releaseDate',
              'url', 'genres', 'countries', 'duration', 'cover'}
    if not isinstance(value, dict) or set(value) - {'credits', 'countryCodes', 'languages'} != fields:
        raise ValueError('Invalid TMDB metadata fields')
    if type(value['id']) is not int or not 0 < value['id'] <= 2147483647 or value['mediaType'] not in ('movie', 'tv'):
        raise ValueError('Invalid TMDB identity')
    for field in ('title', 'originalTitle', 'overview', 'releaseDate', 'url'):
        if not isinstance(value[field], str) or len(value[field]) > (20000 if field == 'overview' else 500):
            raise ValueError('Invalid TMDB ' + field)
    if value['url'] != f"https://www.themoviedb.org/{value['mediaType']}/{value['id']}":
        raise ValueError('Invalid TMDB source URL')
    for field in ('genres', 'countries'):
        if (not isinstance(value[field], list) or len(value[field]) > 100
                or any(not isinstance(item, str) or len(item) > 200 for item in value[field])):
            raise ValueError('Invalid TMDB ' + field)
    for field, pattern in (('countryCodes', r'[A-Z]{2}'), ('languages', r'[a-z]{2,3}')):
        if field in value and (not isinstance(value[field], list) or len(value[field]) > 100
                               or any(not isinstance(code, str) or not re.fullmatch(pattern, code) for code in value[field])):
            raise ValueError('Invalid TMDB ' + field)
    if value['duration'] is not None and (type(value['duration']) is not int or not 0 <= value['duration'] <= 10000):
        raise ValueError('Invalid TMDB duration')
    if 'credits' in value:
        credits = value['credits']
        if (not isinstance(credits, list) or len(credits) > 1000
                or any(not isinstance(person, dict) or set(person) != {'name', 'job'}
                       or any(not isinstance(person[key], str) or not 0 < len(person[key]) <= 200
                              for key in ('name', 'job')) for person in credits)):
            raise ValueError('Invalid TMDB credits')
    cover = value['cover']
    if cover is not None:
        if (not isinstance(cover, dict) or set(cover) != {'filePath', 'kind', 'size', 'previewSize', 'width', 'height'}
                or not isinstance(cover['filePath'], str) or not IMAGE_PATH.fullmatch(cover['filePath'])
                or cover['kind'] not in ('poster', 'backdrop') or not isinstance(cover['size'], str)
                or not IMAGE_SIZE.fullmatch(cover['size'])
                or not isinstance(cover['previewSize'], str) or not IMAGE_SIZE.fullmatch(cover['previewSize'])
                or any(type(cover[key]) is not int or not 0 < cover[key] <= 100000 for key in ('width', 'height'))):
            raise ValueError('Invalid TMDB cover')


def handle(action, query):
    try:
        if action == 'status':
            result = tmdb_settings.status()
        else:
            result = {'search': search, 'details': details}[action](query)
        return 200, {'provider': 'tmdb', **result, 'attribution': ATTRIBUTION}
    except TmdbError as error:
        return error.status, {'error': str(error), 'code': error.code}
    except (KeyError, TypeError, AttributeError):
        return 502, {'error': 'TMDB 返回了无效资料', 'code': 'tmdb_invalid_response'}
