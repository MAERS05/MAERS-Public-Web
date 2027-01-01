"""资料来源的 Windows 用户凭据保存。"""
import base64
import json
import os
import re
import threading

from . import storage_journal


class ApiTokenSettings:
    def __init__(self, provider, name, label, environment):
        self.provider = provider
        self.name = name
        self.label = label
        self.environment = environment
        self._lock = threading.RLock()

    def _path(self):
        return os.path.join(storage_journal.local_root(), f'{self.provider}-settings.json')

    def _environment_value(self):
        value = self.environment() if callable(self.environment) else os.environ.get(self.environment, '')
        return value.strip()

    def validate(self, value):
        if not isinstance(value, str):
            raise ValueError(f'请填写 {self.name} {self.label}')
        value = value.strip()
        if not re.fullmatch(r'[A-Za-z0-9._~+\-]{16,4096}', value):
            raise ValueError(f'令牌格式不正确，请复制完整的 {self.label}，不要包含 Bearer 前缀')
        return value

    def token(self):
        with self._lock:
            path = self._path()
            if not os.path.isfile(path):
                return self._environment_value()
            from .local_crypto_access import _protect
            try:
                with open(path, encoding='utf-8') as source:
                    saved = json.load(source)
                if saved.get('v') != 1:
                    raise ValueError('Invalid settings')
                value = _protect(base64.b64decode(saved['protected'], validate=True), decrypt=True)
                return self.validate(value.decode('utf-8'))
            except (OSError, ValueError, KeyError, TypeError, AttributeError):
                raise ValueError(f'无法读取本机 {self.name} 配置，请在连接配置中重新保存令牌') from None

    def status(self):
        with self._lock:
            local = os.path.isfile(self._path())
            environment = bool(self._environment_value())
            return {'configured': local or environment,
                    'source': 'local' if local else 'environment' if environment else None,
                    'localConfigured': local}

    def save(self, body):
        with self._lock:
            path = self._path()
            if body == {'remove': True}:
                if os.path.isfile(path):
                    os.remove(path)
            elif set(body) == {'token'}:
                from .local_crypto_access import _protect
                value = self.validate(body['token'])
                try:
                    protected = _protect(value.encode('utf-8'))
                except OSError:
                    raise ValueError('当前系统无法使用 Windows 用户密钥保护配置，请改用后端环境变量') from None
                storage_journal.atomic(path, json.dumps({'v': 1, 'protected': base64.b64encode(protected).decode('ascii')}).encode('utf-8'))
            else:
                raise ValueError(f'无效的 {self.name} 配置请求')
            return self.status()
