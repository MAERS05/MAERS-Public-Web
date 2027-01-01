"""私密媒体按密码组授权：每个对象一份私有权限记录，事务失败可恢复旧权限。"""
import hashlib
import json
from . import media_store, storage


def policy_key(key):
    media_store._key(key)
    return '_maers/media-groups/' + hashlib.sha256(key.encode()).hexdigest() + '.json'


def replace_policy(store, key, data, rollback):
    def restore():
        if rollback is None:
            store.delete_policy(key)
        else:
            store.write_policy(key, rollback)

    storage.compensate({'kind': 'media-policy', 'backend': store.identity(), 'key': key,
                        'before': rollback.hex() if rollback is not None else None}, restore)
    if data is None:
        store.delete_policy(key)
    else:
        store.write_policy(key, data)


def _ensure_token(store, group, token_hash):
    """在目标私有存储核验已解锁组的令牌，供读取同一存储的媒体网关使用。"""
    from . import private_session
    key = f'_maers/private-tokens/{group}.json'
    before = store.read_policy(key)
    digest = token_hash or private_session.group_token_hash(group)
    data = json.dumps({'hash': digest}, separators=(',', ':')).encode()
    if before != data:
        replace_policy(store, key, data, before)


def _save_groups(store, key, groups, before, rollback):
    after = json.dumps({'key': key, 'groups': groups}, sort_keys=True).encode()
    if before != after:
        replace_policy(store, policy_key(key), after, rollback)


def publish_draft_policies(store, keys, groups, tokens):
    from .crypto_keyring import group_ring, require_content_group
    for group in sorted(groups):
        require_content_group(group)
        ring = group_ring(group)
        if ring is None:
            raise ValueError('图片所属密码组已不存在')
        # 手机已验证的组通常已有令牌，本机首次加锁的组在发布时补齐。
        saved = store.read_policy(f'_maers/private-tokens/{group}.json')
        if not saved or not json.loads(saved).get('hash'):
            token = tokens.get(group, {})
            digest = token['hash'] if token.get('dekId') == ring['dek_id'] else None
            _ensure_token(store, group, digest)
    for key in keys:
        before = store.read_policy(policy_key(key))
        rollback = before if before is not None else json.dumps({'key': key, 'groups': []}).encode()
        _save_groups(store, key, sorted(groups), before, rollback)


def revoke(group):
    """删除空组或替换未使用的密钥时撤销旧图片令牌。"""
    store = media_store.get_store()
    key = f'_maers/private-tokens/{group}.json'
    before = store.read_policy(key)
    if before is not None:
        storage.compensate({'kind': 'media-policy', 'backend': store.identity(), 'key': key, 'before': before.hex()},
                           lambda: store.write_policy(key, before))
        store.write_policy(key, b'{"hash":""}')
