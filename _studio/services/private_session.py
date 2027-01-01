"""本机私密管理入口：会话鉴权、密钥调用与私密媒体访问。"""
import atexit
import base64
import contextlib
import hashlib
import json
import os
import secrets
import shutil
import subprocess

import config
from .private_state import PrivateState
from .private_media import PrivateMedia, session_cookie_matches

_state = PrivateState()
active = _state.active
group_unlocked = _state.group_unlocked


def media_authorized(header):
    return _media_access.authorized(header)


def cookie_header():
    return _media_access.cookie_header()


def decrypt(cipher, group='default'):
    if not group_unlocked(group):
        raise ValueError('请先解锁对应密码组')
    return crypt('decrypt', [cipher], group)[0]


_media_access = PrivateMedia(_state)


def session_keys():
    return dict(_state.keys)


def entry_cookie_header():
    return f'maers_admin_entry={_state.lease}; HttpOnly; SameSite=Strict; Path=/api/crypto/admin-status'


def entry_authorized(header):
    return bool(_state.keys and session_cookie_matches(header, 'maers_admin_entry', _state.lease))


def group_token(group):
    raw = _state.keys.get(group)
    if raw is None:
        raise ValueError('请先解锁对应密码组')
    return hashlib.sha256(('maers-private-access-v1|' + raw).encode()).hexdigest()


def group_token_hash(group):
    return hashlib.sha256(group_token(group).encode()).hexdigest()


@contextlib.contextmanager
def context(authorized=True):
    token = _state.authorized.set(authorized)
    try:
        yield
    finally:
        _state.authorized.reset(token)


def key_identity(raw):
    return hashlib.sha256(('maers-dek-id|' + raw).encode()).hexdigest()[:16]


def key_matches(group, raw, ring):
    from .crypto_keyring import group_ring
    expected = (group_ring(group, ring) or {}).get('dek_id')
    return isinstance(expected, str) and secrets.compare_digest(key_identity(raw), expected)


def publish_entry_proof(ring, raw):
    """Emit only the hash of the site's login proof, tied to the current password slot."""
    from . import crypto_keyring, storage
    from pathlib import Path

    wrap = (ring.get('pw') or {}).get('wrap')
    if not isinstance(wrap, str) or not wrap:
        return
    path = Path(config.DATA_DIR) / 'admin-entry-proof.json'
    digest = lambda value: hashlib.sha256(value.encode()).hexdigest()
    record = {'slot': digest(wrap), 'proofHash': digest(digest('maers-admin-entry-v1|' + wrap + '|' + raw))}
    if crypto_keyring._read(path) != record:
        storage.write_json(path, record)


def require_ready(path, *, writing=False):
    """未完成后台验证时拒绝业务写入，不能把私密目标误作公开目标处理。"""
    keyring_write = writing and path in ('/api/crypto/keyring', '/api/crypto/rotation')
    if not _state.authorized.get() or (path.startswith('/api/crypto/') and not keyring_write) or path in (
            '/data/crypto-keyring.json',
            '/api/admin/backup', '/api/admin/backup_location',
            '/api/admin/import_backup', '/api/admin/pick_directory', '/api/media/retry'):
        return
    from .crypto_keyring import KEYRING_FILE
    if active():
        ring = _read_json(KEYRING_FILE) if os.path.isfile(KEYRING_FILE) else {}
        if not all(key_matches(group, raw, ring) for group, raw in _state.keys.items()):
            close({})
            raise PermissionError('密钥环已变化，请重新验证主密码')
    if not active() and os.path.isfile(KEYRING_FILE):
        raise PermissionError('请先验证主密码，再进入本机后台')


def status():
    from .crypto_keyring import KEYRING_FILE
    return {'configured': os.path.isfile(KEYRING_FILE)}


def _read_json(path):
    with open(path, encoding='utf-8') as source:
        return json.load(source)


def start(body):
    from .crypto_keyring import KEYRING_FILE
    keys = body.get('keys')
    if not isinstance(keys, dict) or 'default' not in keys or len(keys) > 129:
        raise ValueError('Invalid private management keys')
    if not os.path.isfile(KEYRING_FILE):
        raise ValueError('本机尚未配置密钥环，请刷新后台')
    ring = _read_json(KEYRING_FILE)
    for group, raw in keys.items():
        try:
            decoded = base64.b64decode(raw, validate=True)
            matches = key_matches(group, raw, ring)
        except (TypeError, ValueError):
            raise ValueError('Invalid private management key') from None
        if len(decoded) != 32 or not matches:
            raise ValueError('密码组密钥不匹配，请重新解锁')
    if not shutil.which('node'):
        close({})
        raise RuntimeError('私密管理需要 Node.js，请安装项目要求的 Node.js 后重试')
    publish_entry_proof(ring, keys['default'])
    if body.get('remember'):
        from . import local_crypto_access
        local_crypto_access.remember(keys)
    if _state.keys != keys:
        close({})
        _state.keys.update(keys)
    _state.lease, _state.media_cookie = secrets.token_urlsafe(24), secrets.token_urlsafe(32)
    return {'status': 'success', 'lease': _state.lease}


def crypt(operation, values, group='default'):
    if not group_unlocked(group):
        raise ValueError('请先解锁对应密码组')
    runtime = os.path.join(config.BASE_DIR, 'tools', 'private_crypto.mjs')
    result = subprocess.run([shutil.which('node'), runtime],
        input=json.dumps({'key': _state.keys[group], 'operation': operation, 'values': values}),
        capture_output=True, text=True, encoding='utf-8', timeout=25,
        creationflags=getattr(subprocess, 'CREATE_NO_WINDOW', 0))
    if result.returncode:
        raise ValueError('加密数据无法还原，请检查主密码或恢复备份')
    return json.loads(result.stdout)


def close(body):
    if body.get('lease') and body['lease'] != _state.lease:
        return {'status': 'ignored'}
    _state.clear()
    return {'status': 'success'}


atexit.register(lambda: close({}))
