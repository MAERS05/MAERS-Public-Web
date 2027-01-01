"""加密会话、站点与存储设置、备份和数据恢复接口。"""

import re
from services import (crypto_keyring, crypto_rotation, data_safety, janitor, local_crypto_access,
                      media_jobs, media_settings, private_session, resource_categories, site_settings)
from .registry import route, _ok
from services import validation as check
from services.contracts import JsonValue, Query, Response


@route('GET', '/api/crypto/keyring')
def read_keyring(q: Query, b: JsonValue, f: bytes | None) -> Response:
    ring = crypto_keyring._load()
    return _ok({'keyring': ring, 'revision': crypto_keyring.revision(ring) if ring else None,
                'usage': crypto_keyring.group_usage()})


@route('POST', '/api/crypto/keyring', validate=check.object_body)
def keyring(q: Query, b: JsonValue, f: bytes | None) -> Response:
    return crypto_keyring.save(b)


route('GET', '/api/crypto/admin-status')(lambda q, b, f: _ok(private_session.status()))
route('GET', '/api/crypto/local-access')(lambda q, b, f: _ok(local_crypto_access.status()))
route('POST', '/api/crypto/local-access', validate=check.fields(enabled=bool))(
    lambda q, b, f: _ok(local_crypto_access.configure(b)))
route('POST', '/api/crypto/local-session', validate=check.fields(ticket=str))(
    lambda q, b, f: local_crypto_access.open_launcher_session(b['ticket']))
route('POST', '/api/crypto/admin-session', validate=check.object_body)(
    lambda q, b, f: _ok(private_session.start(b)))
route('POST', '/api/crypto/admin-session/close', validate=check.object_body)(
    lambda q, b, f: _ok(private_session.close(b)))


@route('GET', '/api/crypto/group-content')
def crypto_group_content(q: Query, b: JsonValue, f: bytes | None) -> Response:
    if not private_session.active():
        raise PermissionError('请先验证主密码')
    return _ok(crypto_keyring.group_content())


@route('POST', '/api/crypto/private-draft', validate=check.object_body)
def crypto_private_draft(q: Query, b: JsonValue, f: bytes | None) -> Response:
    """解锁会话内解密云端加密草稿，仅用于本机后台展示草稿名称。"""
    if not private_session.active():
        raise PermissionError('请先验证主密码')
    group = b.get('group')
    cipher = b.get('enc')
    if set(b) != {'group', 'enc'} or not isinstance(group, str) or not resource_categories.PASSWORD_GROUP.fullmatch(group):
        raise ValueError('加密草稿格式不正确')
    if not isinstance(cipher, str) or not re.fullmatch(r'enc:[A-Za-z0-9+/=]+\.[A-Za-z0-9+/=]+', cipher):
        raise ValueError('私密草稿密文格式无效')
    if not private_session.group_unlocked(group):
        raise PermissionError('请先在本机后台解锁草稿所属密码组')
    draft = private_session.decrypt(cipher, group)
    if not isinstance(draft, dict):
        raise ValueError('私密草稿载荷格式无效')
    return _ok({'draft': draft})


route('POST', '/api/crypto/rotation', validate=check.object_body)(lambda q, b, f: _ok(crypto_rotation.rotate(b)))


@route('GET', '/api/storage/config')
def read_storage_config(q: Query, b: JsonValue, f: bytes | None) -> Response:
    return _ok(media_settings.read())


@route('GET', '/api/admin/site-settings')
def read_site_settings(q: Query, b: JsonValue, f: bytes | None) -> Response:
    return _ok(site_settings.read())


@route('POST', '/api/admin/site-settings', validate=check.object_body)
def save_site_settings(q: Query, b: JsonValue, f: bytes | None) -> Response:
    return _ok(site_settings.save(b))


@route('POST', '/api/storage/config', validate=check.object_body)
def save_storage_config(q: Query, b: JsonValue, f: bytes | None) -> Response:
    return _ok(media_settings.save(b))


@route('POST', '/api/storage/test', validate=check.object_body)
def test_storage_connection(q: Query, b: JsonValue, f: bytes | None) -> Response:
    return _ok(media_settings.test_connection(b))


@route('POST', '/api/storage/worker-setting', validate=check.fields(name=str))
def storage_worker_setting(q: Query, b: JsonValue, f: bytes | None) -> Response:
    return _ok({'value': media_settings.worker_setting(b['name'])})


@route('POST', '/api/storage/group', validate=check.fields(id=str, action=str))
def storage_group(q: Query, b: JsonValue, f: bytes | None) -> Response:
    return _ok(media_settings.edit_group(b))


@route('POST', '/api/storage/group/order', validate=check.fields(previous=list, order=list))
def storage_group_order(q: Query, b: JsonValue, f: bytes | None) -> Response:
    return media_settings.reorder_groups(b)


@route('POST', '/api/storage/mode', validate=check.fields(mode=str))
def storage_mode(q: Query, b: JsonValue, f: bytes | None) -> Response:
    return _ok(media_settings.switch_mode(b))


@route('POST', '/api/admin/clean_unused_images', validate=check.object_body)
def clean_unused_images(q: Query, b: JsonValue, f: bytes | None) -> Response:
    return _ok(janitor.clean_unused_images())


@route('POST', '/api/admin/delete_unused_images', validate=check.object_body)
def delete_unused_images(q: Query, b: JsonValue, f: bytes | None) -> Response:
    return _ok(janitor.clean_unused_images(permanent=True))


@route('POST', '/api/admin/restore_cleaned_images', validate=check.object_body)
def restore_cleaned_images(q: Query, b: JsonValue, f: bytes | None) -> Response:
    return _ok(data_safety.restore_cleaned_images())


@route('POST', '/api/admin/empty_trash', validate=check.object_body)
def empty_trash(q: Query, b: JsonValue, f: bytes | None) -> Response:
    return _ok(data_safety.empty_trash())


@route('GET', '/api/admin/recovery')
def recovery_list(q: Query, b: JsonValue, f: bytes | None) -> Response:
    return _ok({**data_safety.list_recovery(), 'pending_media': sum(not job.get('deferred') for job in media_jobs.pending())})


@route('POST', '/api/admin/backup', validate=check.fields(scope=str))
def backup(q: Query, b: JsonValue, f: bytes | None) -> Response:
    return _ok(data_safety.create_backup(b['scope']))


@route('POST', '/api/admin/backup_location', validate=check.object_body)
def backup_location(q: Query, b: JsonValue, f: bytes | None) -> Response:
    return _ok({**data_safety.set_backup_location(b.get('path', '')), 'status': 'success'})


@route('POST', '/api/admin/import_backup', validate=check.fields(path=str))
def import_backup(q: Query, b: JsonValue, f: bytes | None) -> Response:
    return _ok(data_safety.import_backup(b['path']))


@route('POST', '/api/admin/pick_directory', validate=check.object_body, locked=False)
def pick_directory(q: Query, b: JsonValue, f: bytes | None) -> Response:
    return _ok(data_safety.pick_directory(b.get('title', '选择文件夹')))


for _name, _operation in [('verify_backup', data_safety.verify_backup), ('restore_backup', data_safety.restore_backup),
                          ('restore_trash', data_safety.restore_trash)]:
    route('POST', '/api/admin/' + _name, validate=check.fields(id=str))(
        lambda q, b, f, operation=_operation: _ok(operation(b['id'])))


@route('POST', '/api/media/retry', validate=check.object_body)
def retry_media(q: Query, b: JsonValue, f: bytes | None) -> Response:
    return _ok(media_jobs.retry())
