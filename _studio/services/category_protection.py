"""逻辑类别的发布公钥与观看端播放授权。组密钥沿用现有私密会话。"""
import hashlib
import secrets
from pathlib import Path

import config
from . import crypto_keyring, private_session, storage


def _path():
    return Path(config.DATA_DIR) / 'resource-category-keys.json'


def _keys():
    return crypto_keyring._read(_path()) or {}


def prepare_group(group, *, photos=False):
    if not isinstance(group, str) or not crypto_keyring.GROUP_ID.fullmatch(group):
        raise ValueError('请选择有效的内容密码组')
    ring = crypto_keyring._load() or {}
    group_key = crypto_keyring.group_ring(group, ring)
    if not group_key or not private_session.group_unlocked(group):
        raise PermissionError('请先在本机后台解锁所选密码组')
    raw = private_session.session_keys().get(group)
    if not raw or not private_session.key_matches(group, raw, ring):
        raise PermissionError('密码组密钥已变化，请重新验证主密码')
    vault = _keys()
    existing = vault.get(group)
    if existing and existing.get('dekId') == group_key['dek_id'] and (not photos or existing.get('mediaTokenHash')):
        return
    if not existing or existing.get('dekId') != group_key['dek_id']:
        proof = hashlib.sha256(('maers-category-access-v1|' + raw).encode()).hexdigest()
        vault[group] = {
            **private_session.crypt('category-key', [], group)[0],
            'dekId': group_key['dek_id'],
            'proofHash': hashlib.sha256(proof.encode()).hexdigest(),
        }
    if photos:
        vault[group]['mediaTokenHash'] = private_session.group_token_hash(group)
    storage.write_json(str(_path()), vault)


def photo_tokens():
    return {group: {'dekId': entry['dekId'], 'hash': entry['mediaTokenHash']}
            for group, entry in _keys().items() if entry.get('mediaTokenHash')}


def permit_library_item(scope, identity, proof):
    from . import resource_categories
    groups = {category['group'] for category in resource_categories.read_categories(scope)['categories']
              if category.get('group') and identity in category['items']}
    if not groups or private_session.active():
        return True
    if not proof or not crypto_keyring.HEX_64.fullmatch(proof):
        return False
    digest = hashlib.sha256(proof.encode()).hexdigest()
    vault = _keys()
    return any(secrets.compare_digest(vault.get(group, {}).get('proofHash', ''), digest) for group in groups)
