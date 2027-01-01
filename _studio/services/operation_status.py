"""本机长任务状态：进度读取独立于存储锁，退出服务前等待已经接收的任务。"""
import contextvars
import re
import secrets
import threading
import time
from contextlib import contextmanager

_current = contextvars.ContextVar('studio_operation', default=None)
_condition = threading.Condition()
_operations = {}
_storage_paused = False
STORAGE_SYNC = 'storage-sync'


def start(identity=None, *, kind=None):
    global _storage_paused
    if identity is not None and not re.fullmatch(r'[0-9a-f]{32}', identity):
        raise ValueError('Invalid operation identity')
    identity = identity or secrets.token_hex(16)
    with _condition:
        expired = [key for key, value in _operations.items()
                   if value.get('finished_at', float('inf')) < time.time() - 600]
        for key in expired:
            del _operations[key]
        if _operations.get(identity, {}).get('state') == 'running':
            raise ValueError('Operation identity already used')
        if kind == STORAGE_SYNC:
            if any(item['state'] == 'running' and item.get('kind') == STORAGE_SYNC for item in _operations.values()):
                raise ValueError('存储同步已经在运行')
            _storage_paused = False
        _operations[identity] = {'state': 'running', 'message': '正在处理', 'done': 0, 'total': 0}
        if kind is not None:
            _operations[identity]['kind'] = kind
    return identity


@contextmanager
def bind(identity):
    token = _current.set(identity)
    try:
        yield
    finally:
        _current.reset(token)


def update(message, done=0, total=0, *, identity=None):
    with _condition:
        operation = _operations.get(identity or _current.get())
        if operation and operation['state'] == 'running':
            operation.update(message=message, done=done, total=total)


def finish(identity, success, *, paused=False):
    global _storage_paused
    with _condition:
        operation = _operations[identity]
        operation.update(state='success' if success else 'error', finished_at=time.time())
        if operation.get('kind') == STORAGE_SYNC:
            _storage_paused = success and paused
        _condition.notify_all()


def request_storage_pause():
    with _condition:
        for operation in _operations.values():
            if operation['state'] == 'running' and operation.get('kind') == STORAGE_SYNC:
                operation['pauseRequested'] = True
                return True
        return False


def storage_pause_requested():
    with _condition:
        return bool(_operations.get(_current.get(), {}).get('pauseRequested'))


def storage_paused():
    with _condition:
        return _storage_paused


def snapshot(identity):
    with _condition:
        operation = _operations.get(identity)
        return dict(operation) if operation else None


def active_count():
    with _condition:
        return sum(item['state'] == 'running' for item in _operations.values())


def running_progress(*, kind=None):
    with _condition:
        running = [item for item in _operations.values()
                   if item['state'] == 'running' and (kind is None or item.get('kind') == kind)]
        if kind is not None and not running:
            return None
        visible = next((item for item in running if item['message'] != '正在处理'), None)
        source = visible or (running[0] if kind is not None else
                             {'message': '正在等待已开始的操作完成', 'done': 0, 'total': 0})
        progress = {key: source[key] for key in ('message', 'done', 'total')}
        if kind == STORAGE_SYNC and source.get('pauseRequested'):
            progress['pauseRequested'] = True
        return progress


def wait_for_idle():
    with _condition:
        _condition.wait_for(lambda: not active_count())
