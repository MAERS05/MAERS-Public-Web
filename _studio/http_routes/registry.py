"""路由注册表与统一 JSON 成功响应。"""

from dataclasses import dataclass
from services.contracts import Handler, Validator

@dataclass(frozen=True)
class Route:
    handler: Handler
    validate: Validator | None = None
    locked: bool = True


ROUTES = {'GET': {}, 'POST': {}}


def route(method, *paths, validate=None, locked=True):
    """注册路由及校验器，重复路径视为启动错误。"""
    def register(function):
        for path in paths:
            if path in ROUTES[method]:
                raise RuntimeError(f'Duplicate route: {method} {path}')
            ROUTES[method][path] = Route(function, validate, locked)
        return function
    return register

def _ok(value=None):
    return 200, value if value is not None else {'status': 'success'}
