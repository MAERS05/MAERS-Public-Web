"""保存本机 Spotify 应用凭据，并通过官方 Web API 查询单曲。"""

import base64
import os
import re
from datetime import datetime, timezone
from hashlib import sha256
from threading import Lock
from time import monotonic
from urllib.error import HTTPError
from urllib.parse import urlencode
from urllib.request import Request

from .api_token_settings import ApiTokenSettings
from .catalog_http import CatalogError, read_json


PAGE_SIZE = 10
MAX_OFFSET = 1000
_credential_fields = {'clientId', 'clientSecret'}
_token_lock = Lock()
_cached_token = None


def _environment_credentials():
    client_id = os.environ.get('SPOTIFY_CLIENT_ID', '').strip()
    secret = os.environ.get('SPOTIFY_CLIENT_SECRET', '').strip()
    return f'{client_id}:{secret}' if client_id and secret else ''


class _SpotifySettings(ApiTokenSettings):
    def validate(self, value):
        if not isinstance(value, str) or not re.fullmatch(r'[A-Za-z0-9_-]{1,128}:[A-Za-z0-9_-]{1,128}', value):
            raise ValueError('请填写 Spotify 应用的 Client ID 和 Client Secret')
        return value

    def from_body(self, body):
        if set(body) != _credential_fields or not all(isinstance(value, str) for value in body.values()):
            raise ValueError('请同时填写 Spotify 应用的 Client ID 和 Client Secret')
        return self.validate(f"{body['clientId'].strip()}:{body['clientSecret'].strip()}")

    def save(self, body):
        return super().save(body if body == {'remove': True} else {'token': self.from_body(body)})


settings = _SpotifySettings('spotify', 'Spotify', 'Client Secret', _environment_credentials)


def _saved_credentials():
    value = settings.token()
    if not value:
        raise ValueError('请先在「连接配置 → 音乐」中配置 Spotify')
    return settings.validate(value)


def _request_json(request):
    try:
        return read_json(request, dict, timeout=7)
    except HTTPError as error:
        error.close()
        if error.code == 429:
            raise CatalogError(429, 'Spotify 请求过于频繁，请稍后重试') from None
        if error.code == 401 or (request.get_method() == 'POST' and error.code == 400):
            raise CatalogError(401, 'Spotify 认证失败，请检查 Client ID 和 Client Secret') from None
        if error.code == 403:
            raise CatalogError(403, 'Spotify 应用无权访问，请检查应用权限和开发模式的 Premium 状态') from None
        raise CatalogError(502, 'Spotify 暂时无法处理请求，请稍后重试') from None
    except OSError as error:
        if isinstance(error, TimeoutError) or isinstance(getattr(error, 'reason', None), TimeoutError):
            raise CatalogError(504, '请求 Spotify 超时，请稍后重试') from None
        raise CatalogError(502, '无法连接 Spotify，请检查本机后台网络') from None
    except ValueError:
        raise CatalogError(502, 'Spotify 返回了无法读取的响应') from None


def _request_token(credentials):
    basic = base64.b64encode(credentials.encode('ascii')).decode('ascii')
    request = Request('https://accounts.spotify.com/api/token', data=b'grant_type=client_credentials', headers={
        'Authorization': 'Basic ' + basic, 'Content-Type': 'application/x-www-form-urlencoded',
    })
    started = monotonic()
    response = _request_json(request)
    token, lifetime = response.get('access_token'), response.get('expires_in')
    if (not isinstance(token, str) or not re.fullmatch(r'[A-Za-z0-9._~+/\-]+=*', token)
            or type(lifetime) is not int or lifetime <= 0):
        raise CatalogError(502, 'Spotify 返回了无效的访问令牌')
    return token, started + lifetime - 30


def _access_token(credentials, *, rejected=None):
    global _cached_token
    key = sha256(credentials.encode('ascii')).digest()
    with _token_lock:
        if _cached_token:
            cached_key, token, expires_at = _cached_token
            if key == cached_key and token != rejected and monotonic() < expires_at:
                return token
        token, expires_at = _request_token(credentials)
        _cached_token = (key, token, expires_at)
        return token


def _search_tracks(term, offset, limit, token):
    market = os.environ.get('SPOTIFY_MARKET', '').strip().upper() or 'HK'
    if not re.fullmatch(r'[A-Z]{2}', market):
        raise CatalogError(503, 'SPOTIFY_MARKET 应为两位国家或地区代码')
    query = urlencode({'q': term, 'type': 'track', 'market': market, 'limit': limit, 'offset': offset})
    request = Request(f'https://api.spotify.com/v1/search?{query}', headers={'Authorization': 'Bearer ' + token})
    tracks = _request_json(request).get('tracks')
    if not isinstance(tracks, dict) or not isinstance(tracks.get('items'), list):
        raise CatalogError(502, 'Spotify 返回了无法读取的单曲结果')
    return tracks['items'][:limit], bool(tracks.get('next')) and offset + limit <= MAX_OFFSET


def search(term, page):
    offset = (page - 1) * PAGE_SIZE
    if offset > MAX_OFFSET:
        raise CatalogError(400, '已超出 Spotify 搜索页数范围')
    try:
        credentials = _saved_credentials()
    except ValueError as error:
        raise CatalogError(503, str(error)) from None
    token = _access_token(credentials)
    try:
        return _search_tracks(term, offset, PAGE_SIZE, token)
    except CatalogError as error:
        if error.status != 401:
            raise
    return _search_tracks(term, offset, PAGE_SIZE, _access_token(credentials, rejected=token))


def probe(body):
    credentials = settings.from_body(body) if body else _saved_credentials()
    started = monotonic()
    try:
        token, _ = _request_token(credentials)
        _search_tracks('Daft Punk', 0, 1, token)
    except CatalogError as error:
        return error.status, {'error': str(error)}
    return 200, {'ok': True, 'elapsedMs': round((monotonic() - started) * 1000),
                 'checkedAt': datetime.now(timezone.utc).isoformat(), 'message': 'Spotify 单曲查询成功'}
