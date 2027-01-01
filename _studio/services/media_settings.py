"""本机后台的桶组配置和 Worker 配置复制。"""

import json
import re
import subprocess
from contextlib import closing
from pathlib import Path
from urllib.error import HTTPError
from urllib.parse import quote, urlsplit
from urllib.request import Request, urlopen
from uuid import uuid4
from botocore.exceptions import BotoCoreError, ClientError
import config
from . import media_store, storage, storage_journal, validation as check


DEFAULT = media_store.DEFAULT_BUCKET
NEW_BUCKET = '@new'
WORKER_VARIABLE_MAX_BYTES = 5_000
SCOPES = ('public', 'private')
AV_PUBLIC_FIELDS = {'audio': 'MEDIA_AUDIO_PUBLIC_BASE', 'video': 'MEDIA_VIDEO_PUBLIC_BASE'}
PHOTO_DEFAULT_BASE = 'MEDIA_PUBLIC_PHOTO_DEFAULT_BASE'
PRIVATE_MEDIA_BASE = 'MEDIA_PRIVATE_BASE'
SITE_ADDRESS_FIELDS = ('MEDIA_PUBLIC_BASE', *AV_PUBLIC_FIELDS.values())
TARGET_FIELDS = ('provider', 'endpoint_url', 'bucket_name')
CREDENTIALS = ('access_key_id', 'secret_access_key')
MEDIA_USER_AGENT = ('Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 '
                    '(KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36')


def _default_group(settings):
    return media_store.primary_bucket(settings)


def _site_path():
    return Path(config.PROJECT_ROOT, '_studio', 'tools', 'publish_config.json')


def _site_source():
    try:
        return _site_path().read_text(encoding='utf-8')
    except FileNotFoundError:
        return ''


def _site_config(source):
    values = json.loads(source or '{}')
    if not isinstance(values, dict) or any(not isinstance(value, str) for value in values.values()):
        raise ValueError('Invalid publishing addresses')
    return values


def _site_values(source):
    values = _site_config(source)
    return {name: values.get(name, '') for name in SITE_ADDRESS_FIELDS if name == 'MEDIA_PUBLIC_BASE' or name in values}


def published_addresses():
    source = _site_source()
    addresses = _site_values(source)
    if private_base := _site_config(source).get(PRIVATE_MEDIA_BASE):
        addresses[PRIVATE_MEDIA_BASE] = private_base
    return addresses


def _export_bucket_groups(settings):
    return json.dumps(settings.get('bucket_groups', {}), separators=(',', ':'))


def _saved_cloud_path():
    return Path(storage_journal.local_root(), 'saved-cloud-media.json')


def _replace_site(source, updates):
    values = _site_config(source)
    return json.dumps({**values, **updates}, ensure_ascii=False, indent=2) + '\n'


def worker_origin(value):
    if not isinstance(value, str) or re.search(r"""[\s\\'"<>?#]""", value):
        return ''
    try:
        url = urlsplit(value)
        if url.scheme == 'https' and url.hostname and url.username is None and url.path in ('', '/'):
            return value.rstrip('/')
    except ValueError:
        pass
    return ''


def b2_public_base(store, bucket_id):
    target = store._group(bucket_id)
    endpoint = media_store._endpoint(target.settings).rstrip('/')
    if media_store.B2_ENDPOINT.fullmatch(endpoint):
        prefix = target._remote_prefix('public')
        return f'{endpoint}/{target.public}/{prefix}'.rstrip('/')
    return ''


def readable_public_url(url, size=None, *, image=False, timeout=4, require_worker_length=False):
    # Public media is loaded by browsers, and some proxies reject Python's default User-Agent.
    headers = {'User-Agent': MEDIA_USER_AGENT,
               'Accept': 'image/avif,image/webp,image/apng,image/svg+xml,image/*,*/*;q=0.8' if image else '*/*'}
    try:
        with urlopen(Request(url, method='HEAD', headers=headers), timeout=timeout) as response:
            length = response.headers.get('X-MAERS-Object-Length')
            if length is None and not require_worker_length:
                length = response.headers.get('Content-Length')
            return (response.status == 200
                    and (size is None or length == str(size))
                    and (not image or response.headers.get('Content-Type', '').lower().startswith('image/')))
    except OSError:
        return False


def _public_photo_samples():
    from . import category_photo_storage, local_media, photos
    held = category_photo_storage.held_keys()
    private = local_media.private_keys()
    for rows in photos.read_gallery_source().values():
        for row in rows:
            key = row.get('thumb') or row.get('preview') or row.get('path')
            if key and key not in held and not local_media.is_private(key, private):
                yield key, row.get('bucketId') or DEFAULT


def _check_public_photo_address(base):
    from . import media_jobs
    try:
        pending = {job['key'] for job in media_jobs.pending()}
        sample = next((key for key, _ in _public_photo_samples() if key not in pending), None)
        if sample is None:
            return 'no-sample'
        return 'readable' if readable_public_url(f'{base.rstrip("/")}/{quote(sample)}', image=True) else 'unreadable'
    except (OSError, ValueError):
        return 'unreadable'


def _check_public_av_address(base, kind):
    from . import av_storage
    try:
        sample = next((entry for entry in av_storage.published_index().values()
                       if entry.get('scope') == 'public' and entry.get('key', '').startswith(f'av/public/{kind}s/')), None)
        if sample is None:
            return 'no-sample'
        key = sample['key']
        av_storage.validate_storage_key('public', key)
        return 'readable' if readable_public_url(f'{base.rstrip("/")}/{quote(key)}', sample['storedSize']) else 'unreadable'
    except (OSError, ValueError, KeyError):
        return 'unreadable'


def _check_private_address(base):
    from . import av_storage
    try:
        sample = next((entry for entry in av_storage.published_index().values() if entry.get('scope') == 'private'), None)
        if sample:
            av_storage.validate_storage_key('private', sample['key'])
            return 'readable' if readable_public_url(f'{base.rstrip("/")}/{quote(sample["key"])}',
                                                     sample['storedSize'], require_worker_length=True) else 'unreadable'
        with urlopen(Request(f'{base.rstrip("/")}/api/ping', headers={'User-Agent': MEDIA_USER_AGENT,
                                                                       'Accept': 'application/json'}), timeout=4) as response:
            result = json.loads(response.read(1024))
            return 'reachable' if isinstance(result, dict) and result.get('status') == 'ok' else 'unreadable'
    except HTTPError as error:
        with error:
            if error.code == 401:
                try:
                    result = json.loads(error.read(1024))
                    if isinstance(result, dict) and result.get('error') == 'Unauthorized: 密码不匹配':
                        return 'reachable'
                except (OSError, ValueError):
                    pass
        return 'unreadable'
    except (OSError, ValueError, KeyError):
        return 'unreadable'


def _address_checks(site, body):
    results = {}
    if body.get('checkPublicPhoto') is True and (address := site.get('MEDIA_PUBLIC_BASE')):
        results['publicPhotoCheck'] = _check_public_photo_address(address)
    for kind, field in AV_PUBLIC_FIELDS.items():
        name = kind.capitalize()
        if body.get(f'checkPublic{name}') is True and (address := site.get(field)):
            results[f'public{name}Check'] = _check_public_av_address(address, kind)
    if body.get('checkPrivate') is True and (address := site.get(PRIVATE_MEDIA_BASE)):
        results['privateAddressCheck'] = _check_private_address(address)
    return results


def _with_photo_default(source, store, worker=None):
    if _site_values(source)['MEDIA_PUBLIC_BASE'].strip():
        return source
    origin = worker_origin(worker or _site_config(source).get(PRIVATE_MEDIA_BASE))
    if store.client is not None:
        target = store.write_buckets.get('public_photo', DEFAULT)
        direct = b2_public_base(store, target)
        if direct:
            samples = []
            for key, bucket in _public_photo_samples():
                if b2_public_base(store, bucket) != direct:
                    return _save_photo_default(source, origin)
                if len(samples) < 3:
                    samples.append(key)
            if not samples:
                origin = origin or direct
            elif any(readable_public_url(f'{direct}/{quote(key)}') for key in samples):
                origin = direct
    return _save_photo_default(source, origin)


def _save_photo_default(source, origin):
    if _site_config(source).get(PHOTO_DEFAULT_BASE, '') == origin:
        return source
    return _replace_site(source, {PHOTO_DEFAULT_BASE: origin})


def refresh_photo_default(store, worker=None):
    source = _site_source()
    updated = _with_photo_default(source, store, worker)
    if updated != source:
        storage.write_text(_site_path(), updated)


def _view(settings, site_source):
    default_group = _default_group(settings)
    configured = media_store.physical_buckets(settings)
    order = dict.fromkeys([*settings.get('bucket_group_order', []), *configured])
    destinations = media_store.write_buckets(settings)
    for field, destination in destinations.items():
        destinations[field] = media_store.visible_bucket_id(settings, destination, field.split('_', 1)[0])
    groups = []
    for identity in order:
        if identity not in configured:
            continue
        group = configured[identity]
        name = settings.get('bucket_group_names', {}).get(identity)
        bucket = group['bucket'] if group else None
        row = {'id': identity, 'name': name or (bucket['bucket_name'] if bucket and identity == DEFAULT else identity)}
        if group:
            row['bucket'] = {field: bucket[field] for field in TARGET_FIELDS}
            row['bucket']['savedCredentials'] = all(bucket.get(field) for field in CREDENTIALS)
        groups.append(row)
    site = _site_values(site_source)
    addresses = _site_config(site_source)
    private_base = addresses.get(PRIVATE_MEDIA_BASE)
    if isinstance(private_base, str) and private_base:
        site[PRIVATE_MEDIA_BASE] = private_base
    return {'mode': 'cloud' if default_group else 'local',
            'hasSavedCloud': _saved_cloud_path().is_file(),
            'groups': groups,
            'writeBuckets': destinations,
            'site': site,
            'workerBucketGroups': {'bytes': len(_export_bucket_groups(settings).encode('utf-8')),
                                   'limit': WORKER_VARIABLE_MAX_BYTES}}


def read():
    return _view(media_store.load_config(), _site_source())


@storage.serialized
def reorder_groups(body):
    check.fields(previous=list, order=list)(body)
    previous, order = body['previous'], body['order']
    for ids in (previous, order):
        if any(not isinstance(identity, str) for identity in ids) or len(ids) != len(set(ids)):
            raise ValueError('存储桶排序格式无效')
    settings = media_store.load_config()
    source = _site_source()
    view = _view(settings, source)
    current = [row['id'] for row in view['groups']]
    if current == order:
        return 200, view
    if current != previous or set(order) != set(current):
        return 409, {'error': '存储桶顺序已变化，请重新读取后再排序'}
    settings['bucket_group_order'] = order
    storage.write_json(Path(config.PROJECT_ROOT, '_studio', 'tools', 'media_config.json'), settings)
    return 200, _view(settings, source)


def _references_group(value, identities):
    if isinstance(value, dict):
        bucket_ids = value.get('bucketIds')
        return (value.get('bucketId') in identities or
                isinstance(bucket_ids, dict) and any(bucket in identities for bucket in bucket_ids.values()) or
                any(_references_group(item, identities) for item in value.values()))
    return isinstance(value, list) and any(_references_group(item, identities) for item in value)


def _ensure_unused_group(settings, identity, identities):
    if any(bucket in identities for bucket in media_store.write_buckets(settings).values()):
        raise ValueError('此桶组仍是新文件的写入位置，请先选择其他桶组并保存')
    files = [*Path(config.DATA_DIR).glob('*.json'),
             Path(storage_journal.local_root(), 'media-outbox.json')]
    for path in files:
        if path.is_file() and _references_group(json.loads(path.read_text(encoding='utf-8')), identities):
            raise ValueError('此桶组仍有文件索引或待同步任务引用，请先迁移或清理相关记录')
    store = media_store.get_store(settings)
    target = store._group(identity)
    for scope in ('public',) if target.shared_bucket else SCOPES:
        values = target._private_settings if scope == 'private' else target.settings
        versioned = values.get('provider') == 'b2'
        operation = 'list_object_versions' if versioned else 'list_objects_v2'
        fields = ('Versions', 'DeleteMarkers') if versioned else ('Contents',)
        for page in target._client_for(scope).get_paginator(operation).paginate(Bucket=target._bucket(scope), Prefix=''):
            if any(page.get(field) for field in fields):
                raise ValueError('此桶组仍保存文件或历史版本，请先迁移或清空后再删除配置')
    for prefix in ('_maers/photo-buckets/', '_maers/av-buckets/'):
        for key in store._list_keys('private', prefix, bucket_id=DEFAULT):
            data = store.read_policy(key)
            if data and json.loads(data).get('bucketId') in identities:
                raise ValueError('此桶组仍有文件归属记录，请先迁移或清理相关记录')


@storage.transactional
def edit_group(body):
    check.fields(id=str, action=str)(body)
    identity, action = body['id'], body['action']
    settings = media_store.load_config()
    groups = settings.get('bucket_groups', {})
    primary = media_store.primary_bucket_id(settings)
    if identity != primary and (not media_store.BUCKET_ID.fullmatch(identity) or 'bucket' not in groups.get(identity, {})):
        raise ValueError('桶组不存在，请刷新后重试')
    names = dict(settings.get('bucket_group_names', {}))
    if action == 'rename':
        check.fields(name=str)(body)
        name = body['name'].strip()
        if len(name) > 64 or any(ord(char) < 32 for char in name):
            raise ValueError('桶组名称最多 64 个字符，不能包含控制字符')
        names[identity] = name
    elif action == 'delete':
        if identity == primary or any(identity in route.values() for route in settings.get('bucket_routes', {}).values()):
            raise ValueError('默认读写位置或权限记录仍使用此桶')
        _ensure_unused_group(settings, identity, {identity})
        del groups[identity]
        names.pop(identity, None)
        if 'bucket_group_order' in settings:
            settings['bucket_group_order'] = [key for key in settings['bucket_group_order'] if key != identity]
    else:
        raise ValueError('未知的桶组操作')
    settings['bucket_group_names'] = names
    storage.write_json(Path(config.PROJECT_ROOT, '_studio', 'tools', 'media_config.json'), settings)
    return _view(settings, _site_source())


def _target(values, saved):
    if any(not isinstance(values.get(name), str) or not values[name].strip() for name in TARGET_FIELDS):
        raise ValueError('请填写存储桶的服务商、桶名和 S3 端点')
    placement = {name: values[name].strip() for name in TARGET_FIELDS}
    if saved and any(placement[name] != saved[name] for name in TARGET_FIELDS):
        raise ValueError('已保存的桶组需要保留原桶。请新增桶组来接入其他桶。')
    target = {**(saved or {}), **placement}
    credentials = {name: values.get(name, '') for name in CREDENTIALS}
    if any(not isinstance(value, str) for value in credentials.values()):
        raise ValueError('存储凭据格式无效')
    key_id, secret = (credentials[name].strip() for name in CREDENTIALS)
    if saved and key_id and key_id != saved.get('access_key_id') and not secret:
        raise ValueError('更新 Access Key ID 时，请同时填写对应的 Secret Access Key')
    target.update(access_key_id=key_id or target.get('access_key_id', ''),
                  secret_access_key=secret or target.get('secret_access_key', ''))
    if (not re.fullmatch(r'[A-Za-z0-9_-]+', target['access_key_id']) or
            not target['secret_access_key']):
        raise ValueError('请填写有效的 Access Key ID 和 Secret Access Key')
    return target


def _verify_bucket_group(group):
    store = media_store._configured_store(group)
    failures = (BotoCoreError, ClientError, OSError, RuntimeError, ValueError, KeyError)
    scope = 'public'
    bucket = store._bucket(scope)
    key = f'_maers/storage-check/{uuid4().hex}.tmp'
    payload = b'MAERS storage verification'
    stage = '连接和列出对象'
    attempted = False
    failure = ''
    try:
        if key in store._list_keys(scope, key, bucket_id=DEFAULT):
            raise ValueError('测试对象路径已存在')
        stage = '上传'
        attempted = True
        store._object_request('put_object', scope, key, bucket_id=DEFAULT, Body=payload, CacheControl='no-store')
        stage = '读取'
        response = store._object_request('get_object', scope, key, bucket_id=DEFAULT)
        with closing(response['Body']) as stream:
            if stream.read() != payload:
                raise OSError('测试对象内容不一致')
    except failures:
        failure = f'{stage}验证失败，请检查桶名、端点、密钥和对应权限。'
    finally:
        if attempted:
            try:
                store._delete_remote(scope, key, bucket_id=DEFAULT)
                if key in store._list_keys(scope, key, bucket_id=DEFAULT):
                    raise OSError('测试对象仍存在')
            except failures:
                failure += f'删除验证失败，测试对象可能未清理：{key}'
    if failure:
        raise ValueError(f'存储桶 {bucket}：{failure}')


def _publish_source(source, updates):
    check.object_body(updates)
    for name, value in updates.items():
        if name not in (*SITE_ADDRESS_FIELDS, PRIVATE_MEDIA_BASE) or not isinstance(value, str) or len(value) > 2048:
            raise ValueError('发布地址配置格式无效')
        if value:
            if name == PRIVATE_MEDIA_BASE and not worker_origin(value):
                raise ValueError('加密资源访问地址请填写 Worker 的 HTTPS 根地址')
            url = urlsplit(value)
            if (url.scheme != 'https' or not url.hostname or url.username is not None or
                    re.search(r"""[\s\\'"<>?#]""", value)):
                raise ValueError('发布地址请填写有效的 HTTPS URL')
    return _replace_site(source, updates)


def _new_bucket_id(name, groups):
    base = name.lower().lstrip('-')[:32]
    if not media_store.BUCKET_ID.fullmatch(base):
        base = 'bucket'
    identity = base
    index = 1
    while identity == DEFAULT or identity in groups:
        index += 1
        suffix = f'-{index}'
        identity = base[:32 - len(suffix)] + suffix
    return identity


def _bucket_selection(body, settings):
    check.fields(create=bool)(body)
    if set(body) - {'id', 'create', 'bucket', 'writeBuckets', 'site', 'checkBucket', 'checkPublicPhoto',
                    'checkPublicAudio', 'checkPublicVideo', 'checkPrivate'}:
        raise ValueError('存储桶配置格式无效')
    create = body['create']
    check.fields(bucket=dict)(body)
    groups = settings.get('bucket_groups', {})
    primary = media_store.primary_bucket_id(settings)
    if create and 'id' not in body:
        name = body['bucket'].get('bucket_name')
        if not isinstance(name, str) or not name.strip():
            raise ValueError('请填写存储桶名称')
        identity = _new_bucket_id(name.strip(), {**groups, **settings.get('bucket_routes', {}), primary: None})
    else:
        check.fields(id=str)(body)
        identity = body['id']
    if not media_store.BUCKET_ID.fullmatch(identity):
        raise ValueError('存储桶标识无效')
    default_group = _default_group(settings)
    if create:
        if not default_group:
            raise ValueError('请先配置默认桶组')
        if identity in (DEFAULT, primary) or identity in groups or identity in settings.get('bucket_routes', {}):
            raise ValueError('这个桶组代号已存在')
    elif identity != primary and 'bucket' not in groups.get(identity, {}):
        raise ValueError('桶组不存在，请刷新后重试')
    old = default_group if identity == primary else groups.get(identity)
    group = {**(old or {}), 'bucket': _target(body['bucket'], old['bucket'] if old else None)}
    return identity, group, old


@storage.serialized
def test_connection(body):
    if 'site' in body:
        site = _site_config(_publish_source('', body['site']))
        return _address_checks(site, {'checkPublicPhoto': True, 'checkPublicAudio': True,
                                       'checkPublicVideo': True, 'checkPrivate': True})
    _, group, _ = _bucket_selection(body, media_store.load_config())
    _verify_bucket_group(group)
    return {'bucketVerified': True}


@storage.serialized
def save(body):
    settings = media_store.load_config()
    identity, group, old = _bucket_selection(body, settings)
    create = body['create']
    groups = settings.get('bucket_groups', {})
    primary = media_store.primary_bucket_id(settings)
    if identity != primary:
        settings['bucket_groups'] = {**groups, identity: group}
    elif group != old:
        settings = {key: value for key, value in settings.items() if key not in ('provider', 'root')}
        settings.update(group)

    if 'writeBuckets' in body:
        check.object_body(body['writeBuckets'])
        previous = media_store.write_buckets(settings)
        for field, destination in body['writeBuckets'].items():
            if field in previous and isinstance(destination, str) and media_store.visible_bucket_id(settings, previous[field], field.split('_', 1)[0]) == destination:
                continue
            previous[field] = destination
        settings['write_buckets'] = previous
    if 'write_buckets' in settings:
        settings['write_buckets'] = media_store.write_buckets(settings)
        for field, destination in settings['write_buckets'].items():
            if not isinstance(destination, str):
                raise ValueError('写入桶配置无效')
            if destination == NEW_BUCKET and create:
                destination = identity
                settings['write_buckets'][field] = destination
    if len(_export_bucket_groups(settings).encode('utf-8')) > WORKER_VARIABLE_MAX_BYTES:
        raise ValueError('桶组配置已超过 Cloudflare 单个变量 5 KB 上限，请检查桶组代号和凭据长度')

    store = media_store.get_store(settings)
    verify_bucket = create or group != old or body.get('checkBucket') is True
    source = _site_source()
    updated = _publish_source(source, body['site']) if 'site' in body else source
    if verify_bucket:
        _verify_bucket_group(group)
    updated = _with_photo_default(updated, store)
    path = Path(config.PROJECT_ROOT, '_studio', 'tools', 'media_config.json')
    saved_cloud = _saved_cloud_path()
    with storage.transaction():
        storage.write_json(path, settings)
        if saved_cloud.is_file():
            storage.remove(saved_cloud)
        if updated != source:
            storage.write_text(_site_path(), updated)
    view = {**_view(settings, updated), 'savedBucketId': identity}
    if verify_bucket:
        view['bucketVerified'] = True
    view.update(_address_checks(view['site'], body))
    return view


def _sync_policies_to_local(settings):
    """切回本机模式时尽量将云端私密权限记录落盘到本机媒体目录；云端已不可达时不阻断脱云。"""
    try:
        cloud = media_store.get_store(settings)
        if cloud.client is None:
            return
        local = media_store.get_store({'provider': 'local', 'root': '_studio/.local/media'})
        for key in cloud._list_keys('private', '_maers/', bucket_id=DEFAULT):
            try:
                cloud._policy_key(key)
            except ValueError:
                continue
            data = cloud.read_policy(key)
            if data is not None:
                local.write_policy(key, data)
    except (media_store.ClientError, OSError, ValueError):
        return


def switch_mode(body):
    """在已配置的云存储与纯本机目录后端之间一键切换，并保留原云存储凭据以便恢复。"""
    check.fields(mode=str)(body)
    mode = body['mode']
    if mode not in ('local', 'cloud'):
        raise ValueError('未知的存储模式')
    settings = media_store.load_config()
    source = _site_source()
    config_path = Path(config.PROJECT_ROOT, '_studio', 'tools', 'media_config.json')
    saved_cloud = _saved_cloud_path()

    if mode == 'local':
        if not _default_group(settings):
            return _view(settings, source)
        from . import media_jobs
        if any(not job.get('deferred') for job in media_jobs.pending()):
            raise ValueError('仍有未完成的云端图片同步待办，请先在备份与恢复中完成重试')
        _sync_policies_to_local(settings)
        local_settings = {'provider': 'local', 'root': '_studio/.local/media'}
        updated = _replace_site(source, dict.fromkeys((*_site_values(source), PHOTO_DEFAULT_BASE), ''))
        with storage.transaction():
            storage.write_json(saved_cloud, {'settings': settings, 'site': _site_values(source)})
            storage.write_json(config_path, local_settings)
            if updated != source:
                storage.write_text(_site_path(), updated)
        return _view(local_settings, updated)

    if _default_group(settings):
        return _view(settings, source)
    if not saved_cloud.is_file():
        raise ValueError('没有已保存的云存储配置，请先填写默认桶组')
    archived = json.loads(saved_cloud.read_text(encoding='utf-8'))
    cloud_settings = archived.get('settings') if isinstance(archived, dict) else None
    if not isinstance(cloud_settings, dict) or not _default_group(cloud_settings):
        raise ValueError('已保存的云存储配置无效，请重新填写默认桶组')
    store = media_store.get_store(cloud_settings)
    archived_site = archived.get('site') if isinstance(archived.get('site'), dict) else {}
    published = {name: value for name in SITE_ADDRESS_FIELDS
                 if isinstance(value := archived_site.get(name), str) and value.strip()}
    updated = _publish_source(source, published) if published else source
    updated = _with_photo_default(updated, store)
    with storage.transaction():
        storage.write_json(config_path, cloud_settings)
        storage.remove(saved_cloud)
        if updated != source:
            storage.write_text(_site_path(), updated)
    return _view(cloud_settings, updated)


def _host_rule(url_text, label):
    host = urlsplit((url_text or '').strip()).hostname
    if not host:
        raise ValueError(f'请先填写并保存{label}')
    return f'(http.host eq "{host}")'


def _worker_script_text():
    # 在线编辑器只需要一个完整模块，源码仍按职责分开维护。
    script = Path(config.BASE_DIR).parent / 'frontend' / 'tooling' / 'bundle-sync-worker.mjs'
    result = subprocess.run(['node', str(script)], capture_output=True, encoding='utf-8',
                            timeout=60, creationflags=getattr(subprocess, 'CREATE_NO_WINDOW', 0))
    if result.returncode or not result.stdout:
        raise RuntimeError('同步 Worker 打包失败，请检查前端依赖')
    return result.stdout


def worker_setting(name):
    static_items = {
        'WORKER_SCRIPT': _worker_script_text,
    }
    if name in static_items:
        return static_items[name]()

    settings = media_store.load_config()
    group = _default_group(settings)
    if not group:
        raise ValueError('请先保存默认桶组')
    site = published_addresses()
    destinations = media_store.write_buckets(settings)
    if name == 'CDN_PHOTO_HOST_RULE':
        return _host_rule(site.get('MEDIA_PUBLIC_BASE'), '公开图片地址')
    if name == 'CDN_PHOTO_REWRITE_EXPR':
        bucket = media_store.get_store(settings)._group(destinations['public_photo'])
        prefix = f"/file/{bucket.public}/{bucket._remote_prefix('public')}".rstrip('/')
        return f'concat("{prefix}", http.request.uri.path)'

    primary = {**group['bucket']}
    if media_store.primary_bucket_id(settings) != DEFAULT:
        primary['id'] = media_store.primary_bucket_id(settings)
    if 'paths' in group:
        primary['paths'] = group['paths']
    if settings.get('bucket_routes'):
        primary['routes'] = settings['bucket_routes']
    values = {'MEDIA_S3': primary, 'MEDIA_BUCKET_GROUPS': _export_bucket_groups(settings),
              'MEDIA_PHOTO_BUCKETS': {scope: destinations[f'{scope}_photo'] for scope in SCOPES},
              'PUBLIC_MEDIA_READS': 'true'}
    if name not in values:
        raise ValueError('未知的 Worker 配置项')
    value = values[name]
    return value if isinstance(value, str) else json.dumps(value, separators=(',', ':'))
