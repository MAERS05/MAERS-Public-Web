"""主密钥轮换：重新包裹各密码组的数据密钥并保留当前内容密钥。"""

from . import storage, crypto_keyring, data_safety


@storage.transactional
def rotate(body):
    previous = crypto_keyring._load()
    if (not previous or body.get('expected_dek_id') != previous['dek_id']
            or body.get('expected_keyring_revision') != crypto_keyring.revision(previous)):
        raise ValueError('Keyring changed; reload before rotating')
    ring = body.get('keyring')
    if (not isinstance(ring, dict) or ring.get('v') != 1 or ring.get('dek_id') == previous['dek_id']
            or not crypto_keyring.valid_ring(ring)):
        raise ValueError('Invalid replacement keyring')
    ring = crypto_keyring.clean_ring(ring)
    old_groups, new_groups = previous.get('groups', {}), ring.get('groups', {})
    old_content, new_content = previous.get('content'), ring.get('content')
    if bool(old_content) != bool(new_content):
        raise ValueError('Master rotation must preserve content-password access')
    if old_content:
        before_content, after_content = old_content.copy(), new_content.copy()
        before_wrap = before_content.pop('master_wrap')
        after_wrap = after_content.pop('master_wrap')
        if before_content != after_content or before_wrap == after_wrap:
            raise ValueError('Master rotation must rewrap and preserve the content-password key')
    if old_groups.keys() != new_groups.keys():
        raise ValueError('Master key rotation cannot alter content password groups')
    for identity, group in old_groups.items():
        old_fields, new_fields = group.copy(), new_groups[identity].copy()
        old_wrap, new_wrap = old_fields.pop('master_wrap'), new_fields.pop('master_wrap')
        if old_fields != new_fields or old_wrap == new_wrap:
            raise ValueError('Master key rotation must rewrap linked groups and preserve their own keys')
    backup = data_safety.create_backup('local')
    crypto_keyring.write_ring(ring)
    return {'status': 'success', 'backup': backup['id']}
