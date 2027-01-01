"""HTTP 分发：统一校验、读写锁、草稿原子回执及状态码转换。"""

from contextlib import nullcontext
from http_routes.registry import ROUTES
from http_routes import catalog, collections, synchronization, system  # noqa: F401，导入即注册
from services import cms_nodes, media_store, operation_status, private_session, relay_media, storage
from services import validation as check
from services.contracts import JsonValue, Query, Response
from services.errors import internal_error

RELAY_PATH = '/api/relay/cloud-resource'


def _take_relay(query: Query):
    """提取中继元数据。草稿时间用于无 EXIF 的图片，兼容旧版回执指纹。"""
    query = dict(query)
    query.pop('_operation', None)
    source, key = query.pop('_relay_source', []), query.pop('_relay_key', [])
    timestamps = query.pop('_relay_timestamp', [])
    if not source and not key and not timestamps:
        return None, query
    if len(source) != 1 or len(key) != 1:
        raise ValueError('Relay metadata is invalid')
    relay = {'source': source[0], 'key': key[0]}
    check.fields(source=str, key=str)(relay)
    if timestamps:
        if (len(timestamps) != 1 or not isinstance(timestamps[0], str)
                or not timestamps[0].isascii() or not timestamps[0].isdigit()
                or len(timestamps[0]) > 13 or int(timestamps[0]) <= 0):
            raise ValueError('云端草稿时间无效')
        relay['timestamp'] = int(timestamps[0]) / 1000
    return relay, query


def _dispatch(method: str, path: str, query: Query, body: JsonValue = None, file_data: bytes | None = None,
              *, relay_secret=None) -> Response:
    path = path.rstrip('/') or '/'
    entry = ROUTES[method].get(path)
    if entry is None:
        if path in ROUTES['GET' if method == 'POST' else 'POST']:
            return 405, {'error': 'Method not allowed'}
        return 404, None if method == 'GET' and not path.startswith('/api/') else {'error': 'API not found'}
    try:
        relay, query = _take_relay(query)
        if path == RELAY_PATH:
            if relay is None or not relay_secret:
                raise ValueError('云端资源需要通过同步草稿合并')
        elif relay is not None:
            raise ValueError('Relay metadata is not supported by this route')
        if entry.validate:
            entry.validate(body)

        with storage.LOCK if entry.locked else nullcontext():
            if entry.locked:
                storage._recover_if_needed()
            if method == 'POST':
                private_session.require_ready(path, writing=True)
            if relay is None:
                return entry.handler(query, body, file_data)

            def apply_relay(receipts):
                with relay_media.bind(relay['source'], relay_secret, timestamp=relay.get('timestamp'),
                                      receipts=receipts) as images:
                    code, result = entry.handler(query, body, file_data)
                    if images and 200 <= code < 300:
                        result = {**result, '_draft_media': sorted(set(images))}
                    return code, result

            return storage.run_once(relay['source'], relay['key'], [path, query, body], apply_relay)
    except relay_media.RelayMediaError as error:
        return error.status, {'error': str(error), 'code': error.code}
    except media_store.MediaAccessError as error:
        return 403, {'error': str(error)}
    except PermissionError as error:
        return 403, {'error': str(error), 'code': 'private_admin_required'}
    except cms_nodes.MarkdownConflictError as error:
        return 409, {'error': str(error), 'code': 'markdown_conflict', 'currentRevision': error.revision}
    except (ValueError, TypeError, KeyError, IndexError) as error:
        return 400, {'error': str(error)}
    except Exception as error:
        return internal_error(error, f'{method} {path}', 'Internal server error')


def dispatch_get(path: str, query_params: Query) -> Response:
    progress = query_params.get('_operation')
    if not progress or path.rstrip('/') not in ('/api/tmdb/search', '/api/tmdb/details', '/api/catalog/neodb/search'):
        return _dispatch('GET', path, query_params)
    if len(progress) != 1:
        return 400, {'error': '无效的查询进度编号'}
    try:
        identity = operation_status.start(progress[0])
    except ValueError as error:
        return 409, {'error': str(error)}
    success = False
    try:
        with operation_status.bind(identity):
            result = _dispatch('GET', path, query_params)
        success = result[0] < 400
        return result
    finally:
        operation_status.finish(identity, success)


def dispatch_post(path: str, query_params: Query, body_data: JsonValue, file_data: bytes | None = None,
                  *, relay_secret=None) -> Response:
    return _dispatch('POST', path, query_params, body_data, file_data, relay_secret=relay_secret)
