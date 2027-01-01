"""共享的目录服务 HTTP 边界。"""
import json
import urllib.request
from time import monotonic

from . import operation_status

MAX_RESPONSE_BYTES = 4 * 1024 * 1024


class CatalogError(Exception):
    def __init__(self, status, message):
        super().__init__(message)
        self.status = status


class EndpointFailover:
    def __init__(self, primary, *backups):
        self._origins = (primary, *backups)
        self._preferred = (primary, 0)

    def fetch(self, load, should_retry):
        operation_status.update('正在查询来源')
        preferred, until = self._preferred
        origins = self._origins
        if monotonic() < until:
            origins = (preferred, *(origin for origin in origins if origin != preferred))
        for index, origin in enumerate(origins):
            try:
                result = load(origin)
            except CatalogError as error:
                if index == len(origins) - 1 or not should_retry(error):
                    raise
                operation_status.update('正在尝试切换来源')
            else:
                if index:
                    self._preferred = (origin, monotonic() + 60)
                return result


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


def read_json(request, response_type, *, timeout=10, include_headers=False):
    with urllib.request.build_opener(NoRedirect).open(request, timeout=timeout) as response:
        raw = response.read(MAX_RESPONSE_BYTES + 1)
    if len(raw) > MAX_RESPONSE_BYTES:
        raise ValueError('Response too large')
    value = json.loads(raw)
    if not isinstance(value, response_type):
        raise ValueError('Unexpected JSON response type')
    return (value, response.headers) if include_headers else value
