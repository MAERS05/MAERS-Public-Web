"""Discover podcast feeds through the public iTunes Search API."""

import re
from urllib.error import HTTPError
from urllib.parse import urlencode, urlsplit
from urllib.request import Request

from .catalog_http import CatalogError, read_json


SITE = 'https://podcasts.apple.com'
API = 'https://itunes.apple.com'
SHOW_ID = re.compile(r'[1-9][0-9]{0,19}')
SHOW_PATH = re.compile(r'/(?:([a-z]{2})/)?podcast/(?:[^/]+/)?id(' + SHOW_ID.pattern + r')/?')


def reference(url):
    try:
        address = urlsplit(url)
    except ValueError:
        return None
    if address.scheme not in ('http', 'https') or address.netloc.lower() not in ('podcasts.apple.com', 'itunes.apple.com'):
        return None
    match = SHOW_PATH.fullmatch(address.path)
    return (match[2], match[1] or 'us') if match else None


def show_id(row):
    if isinstance(row, dict) and row.get('kind') == 'podcast':
        identity = str(row.get('collectionId') or row.get('trackId') or '')
        if SHOW_ID.fullmatch(identity):
            return identity
    return None


def _results(path, **params):
    request = Request(f'{API}/{path}?{urlencode(params)}', headers={
        'Accept': 'application/json', 'User-Agent': 'MAERS-Public-Web/1.0',
    })
    try:
        rows = read_json(request, dict).get('results')
        if not isinstance(rows, list):
            raise ValueError('Unexpected iTunes podcast results')
    except HTTPError as error:
        if error.code == 429:
            raise CatalogError(429, 'iTunes 查询过于频繁，请稍后重试') from None
        raise CatalogError(502, 'iTunes 暂时无法访问，请稍后重试') from None
    except (OSError, ValueError):
        raise CatalogError(502, '暂时无法读取 iTunes 节目，请检查网络后重试') from None
    return rows


def search(term):
    params = {'term': term, 'media': 'podcast', 'entity': 'podcast', 'limit': 20}
    rows = _results('search', country='cn', **params)
    if rows:
        return rows, 'cn'
    return _results('search', country='us', **params), 'us'


def detail(identity, country):
    rows = _results('lookup', id=identity, country=country)
    if show := next((row for row in rows if show_id(row) == identity), None):
        return show
    raise CatalogError(404, 'iTunes 没有找到该节目')


def episodes(identity, country):
    return _results('lookup', id=identity, country=country, entity='podcastEpisode', limit=200)
