"""
密钥环存储服务 (crypto_keyring.py)

职责：本机保留完整包裹密钥环，公开文件仅保留线上密码解锁所需字段。
后端只做结构校验与防误覆盖，不接触主密码、恢复码与数据密钥明文。
"""

from __future__ import annotations
from .contracts import JsonObject, Response
import os
import json
import re
import hashlib

import config
from . import storage, storage_journal

KEYRING_FILE = os.path.join(config.DATA_DIR, 'crypto-keyring.json')
_B64 = re.compile(r'^[A-Za-z0-9+/=]+$')
HEX_64 = re.compile(r'^[0-9a-f]{64}$')
GROUP_ID = re.compile(r'^g_[0-9a-f]{32}$')
_MASTER_WRAP = re.compile(r'enc:[A-Za-z0-9+/=]+\.[A-Za-z0-9+/=]+')


def group_ring(identity='default', ring=None):
    ring = _load() if ring is None else ring
    return ring if identity == 'default' else (ring or {}).get('groups', {}).get(identity)


def require_content_group(identity):
    """主密码负责管理，内容必须关联独立密码组。"""
    ring = _read(KEYRING_FILE) or {}
    if not isinstance(identity, str) or not GROUP_ID.fullmatch(identity) or identity not in ring.get('groups', {}):
        raise ValueError('请先创建并选择内容密码组')


def group_usage():
    counts = {}
    from . import resource_categories
    for category in resource_categories.protected_categories():
        group = category['group']
        counts[group] = counts.get(group, 0) + 1
    return counts


def group_content():
    """每个密码组关联的锁定类别清单，只在解锁的管理会话中返回。"""
    from . import resource_categories
    groups = {}
    for category in resource_categories.protected_category_details():
        groups.setdefault(category['group'], []).append(
            {'scope': category['scope'], 'title': category['title'], 'items': category['items']})
    return {'groups': groups}


def revision(ring):
    data = json.dumps(clean_ring(ring), ensure_ascii=False, sort_keys=True, separators=(',', ':'))
    return hashlib.sha256(data.encode()).hexdigest()


def _valid_slot(slot):
    return (isinstance(slot, dict)
            and isinstance(slot.get('salt'), str) and _B64.match(slot['salt'])
            and isinstance(slot.get('iter'), int) and slot['iter'] >= 10000
            and isinstance(slot.get('wrap'), str) and slot['wrap'].startswith('enc:'))


def _valid_wrap(value):
    return isinstance(value, str) and len(value) <= 512 and _MASTER_WRAP.fullmatch(value) is not None


def _valid_name(value):
    return isinstance(value, str) and 0 < len(value.strip()) <= 64


def _copy_slot(slot):
    return {key: slot[key] for key in ('salt', 'iter', 'wrap')}


def _group_fields(group):
    return {key: group[key] for key in ('v', 'name', 'dek_id', 'master_wrap')}


def valid_content_access(value, groups):
    if not isinstance(value, dict) or value.get('v') != 1:
        return False
    if not re.fullmatch(r'[0-9a-f]{16}', str(value.get('dek_id', ''))):
        return False
    if not _valid_slot(value.get('pw')):
        return False
    master_wrap = value.get('master_wrap')
    if not isinstance(master_wrap, str) or not _MASTER_WRAP.fullmatch(master_wrap):
        return False
    wraps = value.get('wraps')
    if not isinstance(wraps, dict) or wraps.keys() != groups.keys():
        return False
    return all(_valid_wrap(wrap) for wrap in wraps.values())


def content_access(value):
    return {**{key: value[key] for key in ('v', 'dek_id', 'master_wrap', 'wraps')},
            'pw': _copy_slot(value['pw'])}


def local_keyring_file():
    return os.path.join(storage_journal.local_root(), 'crypto-keyring.json')


def _read(path):
    if not os.path.isfile(path):
        return None
    with open(path, encoding='utf-8') as source:
        return json.load(source)


def _load():
    public = _read(KEYRING_FILE)
    if public is None:
        return None
    local = _read(local_keyring_file())
    if not valid_ring(local) or public_ring(local) != public:
        raise ValueError('Restore the matching local keyring backup before managing encrypted data')
    return local


def public_ring(body):
    public = {'v': body['v'], 'dek_id': body['dek_id'], 'master_only': True,
              'pw': _copy_slot(body['pw']),
              'groups': {identity: _clean_group(group) for identity, group in body['groups'].items()}}
    if 'content' in body:
        public['content'] = content_access(body['content'])
    return public


@storage.transactional
def write_ring(body):
    # 两份文件共用持久化事务，先保存恢复材料，再更新公开投影。
    storage.write_json(local_keyring_file(), clean_ring(body))
    storage.write_json(KEYRING_FILE, public_ring(body))


def _valid_key(body):
    return (isinstance(body, dict) and body.get('v') == 1
            and re.fullmatch(r'[0-9a-f]{16}', str(body.get('dek_id', ''))) is not None
            and _valid_slot(body.get('pw')))


def _valid_group(identity, group):
    return (isinstance(identity, str) and GROUP_ID.fullmatch(identity) is not None
            and _valid_key(group) and set(group) == {'v', 'name', 'dek_id', 'pw', 'master_wrap'}
            and _valid_name(group['name']) and _valid_wrap(group['master_wrap']))


def valid_ring(body):
    """完整本机密钥环必须包含主恢复槽和已接入主密钥的独立内容组。"""
    if (not _valid_key(body) or body.get('master_only') is not True or not _valid_slot(body.get('rc'))
            or set(body) - {'v', 'dek_id', 'pw', 'rc', 'updated', 'master_only', 'groups', 'content', '_expected'}):
        return False
    groups = body.get('groups')
    if not isinstance(groups, dict) or len(groups) > 128:
        return False
    if not all(_valid_group(identity, group) for identity, group in groups.items()):
        return False
    return 'content' not in body or valid_content_access(body['content'], groups)


def _clean_group(group):
    return {**_group_fields(group), 'pw': _copy_slot(group['pw'])}


def clean_ring(body):
    clean = {**public_ring(body), 'rc': _copy_slot(body['rc']), 'updated': body.get('updated')}
    return clean


def _unique_error(body):
    names = [group['name'].strip() for group in body.get('groups', {}).values()]
    if len(names) != len(set(names)):
        return '密码组名称不能重复'
    ids = [body['dek_id'], *[group['dek_id'] for group in body.get('groups', {}).values()]]
    if 'content' in body:
        ids.append(body['content']['dek_id'])
    if len(ids) != len(set(ids)):
        return '每个密码组必须使用独立密钥'


def _update_error(body, current):
    if current and 'content' in current and 'content' not in body:
        return '更新密钥环时必须保留已设置的副密码配置'
    if '_expected' in body and body['_expected'] != (revision(current) if current else None):
        return '密码组配置已变化，请重新打开后再保存'


def _group_update_error(body, current, usage):
    for identity, previous in (current or {}).get('groups', {}).items():
        replacement = body.get('groups', {}).get(identity)
        same_key = replacement is not None and replacement['dek_id'] == previous['dek_id']
        if usage.get(identity) and not same_key:
            return '密码组仍有关联内容，请先转移内容，不能删除或替换密钥'
        if same_key and (replacement['master_wrap'] != previous['master_wrap'] or body['dek_id'] != current['dek_id']):
            return '接入主密码的密钥只能通过主密钥轮换更新'


def _master_update_error(body, current, force, usage):
    if any(usage.values()) and (not current or current['dek_id'] != body['dek_id']):
        return '存在加密内容，请恢复原密钥环或使用完整数据密钥轮换，不能直接替换'
    if current and current.get('dek_id') != body['dek_id'] and not force:
        return '已存在另一把数据密钥的密钥环，拒绝覆盖（会使已加密内容无法解锁）'
def _update_group_access(body, current):
    """结构与版本已确认后，更新撤销记录。"""
    from . import media_groups
    for identity, previous in (current or {}).get('groups', {}).items():
        replacement = body.get('groups', {}).get(identity)
        if replacement is None or replacement['dek_id'] != previous['dek_id']:
            media_groups.revoke(identity)


@storage.transactional
def save(body: JsonObject) -> Response:
    """先校验结构、版本及密钥替换限制，再在同一事务内写入完整密钥环和公开投影。"""
    if not isinstance(body, dict):
        return 400, {"error": "格式错误"}
    force = bool(body.pop('force', False))
    if not valid_ring(body):
        return 400, {"error": "密钥环格式无效"}
    error = _unique_error(body)
    if error:
        return 400, {'error': error}
    current = _load()
    error = _update_error(body, current)
    if error:
        return 409, {'error': error}
    usage = group_usage()
    error = _group_update_error(body, current, usage) or _master_update_error(body, current, force, usage)
    if error:
        return 409, {'error': error}
    _update_group_access(body, current)
    clean = clean_ring(body)
    write_ring(clean)
    print(f"  [ CRYPTO ] 🔑 密钥环已保存 (dek_id={body['dek_id'][:8]})")
    return 200, {"status": "success"}
