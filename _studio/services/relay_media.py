"""合并时从选定的同步 Worker 取回 KV 图片。访问凭据仅随当前请求留在内存。"""
import hashlib
import json
import re
from contextlib import contextmanager
from contextvars import ContextVar
from dataclasses import dataclass
from http.client import HTTPException
from typing import NamedTuple
from urllib.error import HTTPError
from urllib.parse import urlencode, urlsplit
from urllib.request import HTTPRedirectHandler, Request, build_opener

from . import media_store, private_session

MAX_BYTES = 25 * 1024 * 1024
MEDIA_MAX_BYTES = 25 * 1024 * 1024
_DRAFT_MEDIA_PATH = re.compile(
    r'^(?:audios/[0-9a-f]{32}\.(?:mp3|m4a|aac|wav|flac|ogg|opus|webm)'
    r'|videos/[0-9a-f]{32}\.(?:mp4|m4v|webm|mov|ogv)'
    r'|library/(?:audios|videos)/[0-9a-f]{32}\.webp)$')
USER_AGENT = ('Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 '
              '(KHTML, like Gecko) Chrome/142.0.0.0 Safari/537.36')
MISSING = 'KV 中未找到图片原图；刚上传的图片可稍后重试，原图丢失则需重新上传'
_source = ContextVar('relay_media_source', default=None)


class _RelaySource(NamedTuple):
    endpoint: str
    secret: str
    paths: list[str]
    timestamp: float | None
    receipts: dict | None


class RelayMediaError(ValueError):
    """依赖的临时媒体或存储配置暂不可用，保留草稿供修复后重试。"""

    def __init__(self, message, *, status=503, code='relay_media_unavailable'):
        super().__init__(message)
        self.status = status
        self.code = code


class _NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


@dataclass(frozen=True)
class DraftImage:
    data: bytes
    bucket_id: str
    bucket_target: str | None

    def check_bucket(self, store):
        if store.client is None:
            raise RelayMediaError('请先在电脑的存储设置中配置 B2 或 R2，再合并图片草稿')
        try:
            target = store.bucket_target(self.bucket_id)
        except ValueError as error:
            raise RelayMediaError('电脑端缺少图片草稿所属的桶组，请同步存储配置后重试') from error
        if self.bucket_id != media_store.DEFAULT_BUCKET and target != self.bucket_target:
            raise RelayMediaError('图片草稿所选的桶组与电脑配置不一致，请同步存储配置后重试')


@contextmanager
def bind(endpoint, secret, *, timestamp=None, receipts=None):
    paths = []
    if not isinstance(secret, str) or not secret:
        raise ValueError('合并草稿需要同步密码')
    parsed = urlsplit(endpoint)
    if (parsed.scheme != 'https' or not parsed.hostname or parsed.username is not None
            or parsed.password is not None or parsed.query or parsed.fragment):
        raise ValueError('同步 Worker 地址必须为有效的 HTTPS 地址')
    token = _source.set(_RelaySource(endpoint.rstrip('/'), secret, paths, timestamp, receipts))
    try:
        yield paths
    finally:
        _source.reset(token)


def active():
    return _source.get() is not None


def draft_timestamp():
    source = _source.get()
    return source.timestamp if source else None


def photo_aliases(group, *, create=False):
    """同一 Worker 和密码组内，后续草稿仍可引用已复用的上传编号。映射随回执原子保存。"""
    source = _source.get()
    if source is None or source.receipts is None:
        return {}
    namespace = hashlib.sha256(json.dumps([source.endpoint, group]).encode()).hexdigest()
    if create:
        return source.receipts.setdefault('photoAliases', {}).setdefault(namespace, {})
    return source.receipts.get('photoAliases', {}).get(namespace, {})


def _worker_error(error, missing_code, label):
    with error:
        detail = b''
        try:
            detail = error.read(8192)
            result = json.loads(detail)
        except (ValueError, OSError):
            result = None
    if error.code == 403 and b'1010' in detail:
        raise RelayMediaError('Cloudflare 浏览器检查拦截了电脑下载请求（1010），请检查同步网关的安全规则',
                              status=403) from None
    if error.code == 404:
        if isinstance(result, dict) and result.get('code') == missing_code:
            return None
        raise RelayMediaError(f'请更新同步 Worker，再拉取{label}草稿', status=502) from None
    message = result.get('error') if isinstance(result, dict) else None
    status = error.code if error.code in (400, 401, 403, 429) else 503
    detail = f'（Worker HTTP {error.code}）' if status != error.code else ''
    if isinstance(message, str) and message.strip():
        detail += ' ' + message.strip()[:500]
    raise RelayMediaError(f'{label}草稿读取失败{detail}', status=status) from None


def _download(request, *, label, size_header, limit, missing_code, timeout):
    try:
        with build_opener(_NoRedirect()).open(request, timeout=timeout) as response:
            size = response.headers.get(size_header, '')
            if not re.fullmatch(r'[0-9]{1,9}', size) or not 0 < int(size) <= limit:
                raise RelayMediaError(f'Worker 返回的{label}大小无效，KV 单文件上限为 25 MiB', status=502)
            data = response.read(int(size) + 1)
            if len(data) != int(size):
                raise RelayMediaError(f'云端{label}未完整下载，请重试合并')
            return data, response.headers
    except HTTPError as error:
        return _worker_error(error, missing_code, label)
    except (OSError, HTTPException):
        raise RelayMediaError(f'连接同步 Worker 读取{label}超时或失败，请重试合并') from None


def read(path, group=None):
    """区分文件不存在与权限、额度或网络错误，后者必须保留草稿等待重试。"""
    media_store._key(path)
    source = _source.get()
    if source is None:
        return None
    # 网关开启浏览器检查时会拒绝 urllib 的默认客户端标识。
    headers = {'x-sync-key': source.secret, 'User-Agent': USER_AGENT, 'Accept': 'application/octet-stream, application/json'}
    query = {'path': path}
    if group:
        query['g'] = group
        headers['x-private-media-token'] = private_session.group_token(group)
    request = Request(source.endpoint + '/api/drafts/media?' + urlencode(query), headers=headers)
    result = _download(request, label='图片', size_header='X-Maers-Image-Size', limit=MAX_BYTES,
                       missing_code='draft_image_missing', timeout=60)
    if result is None:
        return None
    data, metadata = result
    bucket = metadata.get('X-Maers-Bucket', '')
    if not media_store.BUCKET_ID.fullmatch(bucket):
        raise RelayMediaError('Worker 未返回有效的图片桶组', status=502)
    source.paths.append(path)
    return DraftImage(data, bucket, metadata.get('X-Maers-Bucket-Target'))


def read_media(path):
    """Download an audio/video draft media file (or its cover) from the Worker."""
    if not _DRAFT_MEDIA_PATH.fullmatch(path or ''):
        raise ValueError('云端媒体草稿路径无效')
    source = _source.get()
    if source is None:
        return None
    headers = {'x-sync-key': source.secret, 'User-Agent': USER_AGENT, 'Accept': 'application/octet-stream, application/json'}
    request = Request(source.endpoint + '/api/drafts/media-file?' + urlencode({'path': path}), headers=headers)
    result = _download(request, label='媒体', size_header='X-Maers-Media-Size', limit=MEDIA_MAX_BYTES,
                       missing_code='draft_media_missing', timeout=180)
    if result is None:
        return None
    source.paths.append(path)
    return result[0]
