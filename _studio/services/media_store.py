"""媒体存储边界：可配置的 S3 兼容或本机文件后端，统一校验和故障恢复。"""

import hashlib
import json
import mimetypes
import os
import re
from contextlib import closing
from pathlib import Path
from threading import Lock
from botocore.exceptions import ClientError, IncompleteReadError, ReadTimeoutError, ResponseStreamingError
import config
from . import local_media, photo_paths, storage, storage_journal


B2_ENDPOINT = re.compile(r'https://s3\.([a-z0-9-]+)\.backblazeb2\.com/?')
R2_ENDPOINT = re.compile(r'https://([0-9a-f]{32})(?:\.(?:eu|us|fedramp))?\.r2\.cloudflarestorage\.com/?')
BUCKET_NAMES = {'b2': r'[A-Za-z0-9-]{6,63}', 'r2': r'[a-z0-9][a-z0-9-]{1,61}[a-z0-9]'}
BUCKET_ID = re.compile(r'[a-z0-9][a-z0-9_-]{0,31}')
DEFAULT_BUCKET = 'default'
PHOTO_CONTENT_TYPES = {'.webp': 'image/webp', '.avif': 'image/avif'}
WRITE_BUCKET_FIELDS = tuple(f'{scope}_{kind}' for kind in ('photo', 'audio', 'video')
                            for scope in ('public', 'private'))


def write_buckets(settings):
    defaults = dict.fromkeys(WRITE_BUCKET_FIELDS, DEFAULT_BUCKET)
    configured = settings.get('write_buckets', {})
    if not isinstance(configured, dict) or configured.keys() - defaults.keys():
        raise ValueError('写入桶配置无效')
    return {name: configured.get(name, bucket) for name, bucket in defaults.items()}


def load_config():
    path = os.path.join(config.PROJECT_ROOT, '_studio', 'tools', 'media_config.json')
    if not os.path.isfile(path):
        return {'provider': 'local'}
    with open(path, encoding='utf-8') as source:
        value = json.load(source)
    if not isinstance(value, dict):
        raise ValueError('Invalid media configuration')
    return value


def _key(key):
    photo_paths.media_parts(key)
    return key


class MediaAccessError(PermissionError):
    """可向用户展示的存储权限错误，不包含 SDK 请求或凭据。"""


class MediaReadError(OSError):
    """远端文件读取多次失败。"""


def _endpoint(settings):
    return settings.get('endpoint_url', '')


def _target_id(settings, bucket):
    endpoint = _endpoint(settings).lower().rstrip('/')
    if B2_ENDPOINT.fullmatch(endpoint):
        return 'b2', bucket.lower()
    r2 = R2_ENDPOINT.fullmatch(endpoint)
    if r2:
        return 'r2', r2.group(1), bucket
    return 's3', endpoint, bucket


def _group_signature(group):
    if 'locations' in group:
        return '|'.join(_target_signature(group['locations'][scope]['bucket']) for scope in ('public', 'private'))
    signature = _target_signature(group['bucket'])
    public, private = _bucket_paths(group)
    if private == '':
        return f'private-root:{signature}'
    return f"{'scoped' if public else 'shared'}:{signature}"


def _target_signature(target):
    provider, *parts = _target_id(target, target['bucket_name'])
    return f'{provider}:{"/".join(parts)}'


def _route_key(key):
    return '_maers/photo-buckets/' + hashlib.sha256(_key(key).encode()).hexdigest() + '.json'


class MediaStore:
    """业务仅依赖 read/write/delete/exists；SDK 类型和存储桶名封装在这里。"""
    def __init__(self, client=None, public=None, private=None, settings=None, *,
                 private_client=None, private_settings=None, shared_bucket=False, public_prefix='', private_prefix=None):
        self.client = client
        self.public = public
        self.private = private
        self.settings = settings or {}
        self._private_client = client if private_client is None else private_client
        self._private_settings = self.settings if private_settings is None else private_settings
        self.shared_bucket = shared_bucket
        self.public_prefix = public_prefix
        self.private_prefix = ('private/' if shared_bucket else '') if private_prefix is None else private_prefix
        self.bucket_groups = {}
        self.bucket_routes = {}
        self.write_buckets = write_buckets({})
        self._group_stores = {}
        self._group_lock = Lock()
        self._routes = {}
        if client is not None and (not public or not private or (not shared_bucket and
                                   _target_id(self.settings, public) == _target_id(self._private_settings, private))):
            raise ValueError('Public and private media stores must be separate')

    def identity(self):
        endpoint = _endpoint(self.settings)
        safe = {'provider': 'local' if self.client is None else 's3', 'endpoint': endpoint,
                'root': os.path.normcase(os.path.realpath(self.settings['root'])) if self.client is None else '',
                'public': self.public, 'private': self.private}
        private_endpoint = _endpoint(self._private_settings)
        if private_endpoint != endpoint:
            safe['private_endpoint'] = private_endpoint
        if self.shared_bucket:
            safe['private_prefix'] = self._remote_prefix('private')
        return hashlib.sha256(json.dumps(safe, sort_keys=True).encode()).hexdigest()

    def _bucket(self, scope):
        if scope not in ('public', 'private'):
            raise ValueError('Invalid media scope')
        return self.public if scope == 'public' else self.private

    def _client_for(self, scope):
        return self._private_client if scope == 'private' else self.client

    def _remote_prefix(self, scope):
        if scope == 'public':
            return self.public_prefix
        return self.private_prefix

    def bucket_target(self, bucket_id):
        if bucket_id == DEFAULT_BUCKET:
            return self.identity()
        if not isinstance(bucket_id, str) or bucket_id not in self.bucket_groups:
            raise ValueError('未知的存储桶代号')
        return _group_signature(self.bucket_groups[bucket_id])

    def bucket_id(self, key):
        if not self.bucket_groups or not key.startswith('photos/'):
            return DEFAULT_BUCKET
        route = _route_key(key)
        if route in self._routes:
            return self._routes[route]
        value = self.read_policy(route)
        if value is None:
            return DEFAULT_BUCKET
        identity = self._decode_route(value)
        self._routes[route] = identity
        return identity

    def _decode_route(self, data):
        record = json.loads(data)
        identity = record['bucketId']
        if identity == DEFAULT_BUCKET or record['target'] != self.bucket_target(identity):
            raise ValueError('文件所属桶的配置已变更，请恢复原桶')
        return identity

    def claim_bucket(self, key, bucket_id):
        """首次写入前登记归属。重试与以后更新继续使用同一存储位置。"""
        if bucket_id == DEFAULT_BUCKET and not self.bucket_groups:
            return
        target = self.bucket_target(bucket_id)
        route = _route_key(key)
        current = self.bucket_id(key)
        if current != DEFAULT_BUCKET:
            if current != bucket_id:
                raise ValueError('文件已登记到其他桶')
            return
        if bucket_id != DEFAULT_BUCKET:
            self.write_policy(route, json.dumps({'bucketId': bucket_id, 'target': target}).encode())
            self._routes[route] = bucket_id

    def move_photo_route(self, key, bucket_id):
        if self.bucket_id(key) == bucket_id:
            return
        from . import media_groups
        route = _route_key(key)
        data = None if bucket_id == DEFAULT_BUCKET else json.dumps({
            'bucketId': bucket_id, 'target': self.bucket_target(bucket_id),
        }).encode()
        before = self.read_policy(route)
        media_groups.replace_policy(self, route, data, before)

    def photo_location(self, scope, key, bucket_id):
        target, prefix = self.bucket_location(scope, bucket_id)
        return target, prefix + _key(key)

    def bucket_location(self, scope, bucket_id):
        store = self._group(bucket_id)
        settings = store._private_settings if scope == 'private' else store.settings
        return _target_id(settings, store._bucket(scope)), store._remote_prefix(scope)

    def _group(self, bucket_id):
        if bucket_id == DEFAULT_BUCKET:
            return self
        with self._group_lock:
            if bucket_id not in self._group_stores:
                self._group_stores[bucket_id] = _configured_store(self.bucket_groups[bucket_id])
            return self._group_stores[bucket_id]

    def _object_request(self, operation, scope, key, *, bucket_id=None, **options):
        store = self._group(self.bucket_id(key) if bucket_id is None else bucket_id)
        try:
            return getattr(store._client_for(scope), operation)(Bucket=store._bucket(scope),
                                                               Key=store._remote_prefix(scope) + key, **options)
        except ClientError as error:
            code = error.response.get('Error', {}).get('Code')
            status = error.response.get('ResponseMetadata', {}).get('HTTPStatusCode')
            if status in (401, 403) or code in ('401', '403', 'AccessDenied', 'UnauthorizedAccess'):
                label = '私有存储' if scope == 'private' else '公开存储'
                raise MediaAccessError(f'{label}访问被拒绝，请检查媒体凭据是否具有对应存储桶的对象读写权限') from error
            raise

    @staticmethod
    def object_revision(response):
        version = response.get('VersionId')
        if version and version != 'null':
            return f'version:{version}'
        tag = response.get('ETag')
        return f'etag:{tag}' if tag else None

    def read(self, scope, key, *, bucket_id=None, with_revision=False):
        _key(key)
        if self.client is None:
            if local_media.is_private(key) != (scope == 'private'):
                raise FileNotFoundError(key)
            data = local_media.path(key).read_bytes()
            return (data, None) if with_revision else data
        for attempt in range(3):
            try:
                response = self._object_request('get_object', scope, key, bucket_id=bucket_id)
            except KeyError as error:
                raise FileNotFoundError(key) from error
            except ClientError as error:
                if error.response.get('Error', {}).get('Code') in ('404', 'NoSuchKey', 'NotFound'):
                    raise FileNotFoundError(key) from error
                raise
            except ReadTimeoutError as error:
                raise MediaReadError('云端图片读取超时或连接中断，重试后仍失败，请稍后再试。') from error
            try:
                with closing(response['Body']) as stream:
                    data = stream.read()
                    return (data, self.object_revision(response)) if with_revision else data
            except (ReadTimeoutError, ResponseStreamingError, IncompleteReadError) as error:
                # SDK 无法自动重试已经开始读取的响应正文。
                if attempt == 2:
                    raise MediaReadError('云端图片读取超时或连接中断，重试后仍失败，请稍后再试。') from error

    def write(self, scope, key, data, *, bucket_id=None, with_revision=False):
        _key(key)
        if self.client is None:
            local_media.keep(key, data)
            local_media.set_private([key], scope == 'private')
            return
        content_type = PHOTO_CONTENT_TYPES.get(Path(key).suffix.lower()) or mimetypes.guess_type(key)[0] or 'application/octet-stream'
        response = self._object_request('put_object', scope, key, bucket_id=bucket_id, Body=data, ContentType=content_type)
        # 删除唯一源之前必须校验内容，而不只是检查对象存在。
        if hashlib.sha256(self.read(scope, key, bucket_id=bucket_id)).digest() != hashlib.sha256(data).digest():
            raise RuntimeError('Media checksum verification failed')
        if with_revision and response:
            return self.object_revision(response)

    def read_private(self, key):
        """本机管理会话优先读图库原目录；缺失时读取私有桶。"""
        if self.client is not None:
            try:
                return local_media.path(key).read_bytes()
            except FileNotFoundError:
                pass
        return self.read('private', key)

    def delete(self, scope, key, *, bucket_id=None):
        _key(key)
        if self.client is None:
            if local_media.is_private(key) == (scope == 'private'):
                storage.remove(local_media.path(key))
                local_media.set_private([key], False)
        else:
            self._delete_remote(scope, key, bucket_id=bucket_id)

    def _delete_remote(self, scope, key, *, bucket_id=None):
        bucket_id = self.bucket_id(key) if bucket_id is None else bucket_id
        store = self._group(bucket_id)
        settings = store._private_settings if scope == 'private' else store.settings
        if settings.get('provider') != 'b2':
            self._object_request('delete_object', scope, key, bucket_id=bucket_id)
            return
        # B2 始终保留版本；只插入删除标记仍能按旧版本地址读取公开图片。
        paginator = store._client_for(scope).get_paginator('list_object_versions')
        physical_key = store._remote_prefix(scope) + key
        pages = paginator.paginate(Bucket=store._bucket(scope), Prefix=physical_key)
        versions = [entry for page in pages for field in ('Versions', 'DeleteMarkers')
                    for entry in page.get(field, []) if entry['Key'] == physical_key]
        for entry in versions:
            self._object_request('delete_object', scope, key, bucket_id=bucket_id, VersionId=entry['VersionId'])

    def exists(self, scope, key, *, bucket_id=None):
        _key(key)
        if self.client is None:
            return local_media.is_private(key) == (scope == 'private') and local_media.path(key).is_file()
        try:
            self._object_request('head_object', scope, key, bucket_id=bucket_id)
            return True
        except KeyError:
            return False
        except ClientError as error:
            if error.response.get('Error', {}).get('Code') in ('404', 'NoSuchKey', 'NotFound'):
                return False
            raise

    def _list_keys(self, scope, prefix, *, bucket_id=None):
        if bucket_id is not None:
            groups = (bucket_id,)
        elif prefix.startswith('_maers/'):
            groups = (DEFAULT_BUCKET,)
        else:
            groups = (DEFAULT_BUCKET, *self.bucket_groups)
        seen = set()
        for bucket_id in groups:
            store = self._group(bucket_id)
            location = store._remote_prefix(scope)
            target = store._private_settings if scope == 'private' else store.settings
            placement = (_target_id(target, store._bucket(scope)), location)
            if placement in seen:
                continue
            seen.add(placement)
            paginator = store._client_for(scope).get_paginator('list_objects_v2')
            for page in paginator.paginate(Bucket=store._bucket(scope), Prefix=location + prefix):
                yield from (item['Key'][len(location):] for item in page.get('Contents', []))

    def keys(self, scope, include_policies=False):
        def allowed(key):
            if key.startswith('photos/'):
                return True
            if scope == 'private' and include_policies:
                try:
                    self._policy_key(key)
                    return True
                except ValueError:
                    pass
            return False
        if self.client is None:
            private = local_media.private_keys()
            keys = [key for key, _ in local_media.files(Path(config.PROJECT_ROOT).resolve())
                    if local_media.is_private(key, private) == (scope == 'private')]
            if scope == 'private' and include_policies:
                root = Path(self.settings['root']) / scope
                keys.extend(key for p in (root / '_maers').rglob('*.json')
                            if p.is_file() and allowed(key := p.relative_to(root).as_posix()))
            return sorted(keys)
        prefixes = ['photos/'] + (['_maers/'] if include_policies and scope == 'private' else [])
        return sorted({key for prefix in prefixes for key in self._list_keys(scope, prefix) if allowed(key)})

    def recovery_record(self, action, keys, *, bucket_id=None):
        record = {'kind': 'media', 'backend': self.identity(), 'action': action, 'keys': list(keys)}
        if self.bucket_groups:
            record['bucketTargets'] = {bucket_id: self.bucket_target(bucket_id) for bucket_id in self.bucket_groups}
        if bucket_id is not None:
            record['bucketId'] = bucket_id
        return record

    @staticmethod
    def _policy_key(key):
        if not re.fullmatch(r'_maers/(?:(?:media-groups|photo-buckets|av-buckets)/[0-9a-f]{64}|'
                            r'private-tokens/g_[0-9a-f]{32})\.json', key):
            raise ValueError('Invalid private media policy key')
        return key

    def read_policy(self, key):
        """组权限旁路文件只位于私有存储，不允许借此读取任意对象。"""
        self._policy_key(key)
        if self.client is None:
            path = self._policy_path(key)
            return path.read_bytes() if path.is_file() else None
        return self._read_remote_policy(key)

    def _read_remote_policy(self, key):
        try:
            response = self._object_request('get_object', 'private', key)
        except (KeyError, FileNotFoundError):
            return None
        except ClientError as error:
            if error.response.get('Error', {}).get('Code') in ('404', 'NoSuchKey', 'NotFound'):
                return None
            raise
        try:
            return response['Body'].read()
        finally:
            response['Body'].close()

    def write_policy(self, key, data):
        self._policy_key(key)
        if key.startswith('_maers/photo-buckets/'):
            self._decode_route(data)
        self._routes.pop(key, None)
        if self.client is None:
            storage_journal.atomic(str(self._policy_path(key)), data)
        else:
            self._object_request('put_object', 'private', key, Body=data, ContentType='application/json')
        if self.read_policy(key) != data:
            raise RuntimeError('Private media policy verification failed')

    def delete_policy(self, key):
        self._policy_key(key)
        self._routes.pop(key, None)
        if self.client is None:
            path = self._policy_path(key)
            if path.is_file():
                path.unlink()
        else:
            self._delete_remote('private', key)

    def _policy_path(self, key):
        self._policy_key(key)
        root = Path(self.settings['root']).resolve()
        target = (root / 'private' / key).resolve()
        if not target.is_relative_to(root / 'private'):
            raise ValueError('Private policy path escapes storage root')
        return target


def _s3_client(settings):
    provider = settings.get('provider')
    if provider not in ('r2', 'b2'):
        raise ValueError('Unsupported media provider')
    import boto3
    from botocore.config import Config
    endpoint = _endpoint(settings)
    if not isinstance(endpoint, str) or not endpoint.startswith('https://'):
        raise ValueError('Media endpoint_url must use HTTPS')
    region = settings.get('region', 'auto')
    if provider == 'b2':
        match = B2_ENDPOINT.fullmatch(endpoint)
        if not match:
            raise ValueError('Use the B2 bucket S3 endpoint_url')
        region = match.group(1)
    key_id = settings.get('access_key_id')
    secret_key = settings.get('secret_access_key')
    if any(not isinstance(value, str) or not value.strip() for value in (key_id, secret_key)):
        raise RuntimeError('Media credentials are not configured')
    return boto3.client('s3', endpoint_url=endpoint, region_name=region,
        aws_access_key_id=key_id.strip(), aws_secret_access_key=secret_key.strip(),
        config=Config(signature_version='s3v4', retries={'max_attempts': 2}, connect_timeout=10, read_timeout=30,
                      request_checksum_calculation='when_required', response_checksum_validation='when_required'))


def _validated_target(target):
    if not isinstance(target, dict) or target.get('provider') not in ('b2', 'r2'):
        raise ValueError('请选择 B2 或 R2 存储服务')
    provider, bucket = target['provider'], target.get('bucket_name')
    if not isinstance(bucket, str) or not re.fullmatch(BUCKET_NAMES[provider], bucket):
        raise ValueError('Invalid media bucket_name')
    endpoint = target.get('endpoint_url')
    if not isinstance(endpoint, str) or not (B2_ENDPOINT if provider == 'b2' else R2_ENDPOINT).fullmatch(endpoint):
        raise ValueError('Use the bucket S3 endpoint_url for the configured provider')
    return target


def _bucket_paths(group):
    paths = group.get('paths', {'public': '', 'private': 'private/'})
    if (not isinstance(paths, dict) or set(paths) != {'public', 'private'} or
            paths['public'] not in ('', 'public/') or paths['private'] not in ('', 'private/') or
            paths['public'] == paths['private']):
        raise ValueError('Invalid media bucket paths')
    return paths['public'], paths['private']


def primary_bucket_id(settings):
    return settings.get('primary_bucket_id', DEFAULT_BUCKET)


def primary_bucket(settings):
    return {key: settings[key] for key in ('bucket', 'paths') if key in settings} if 'bucket' in settings else None


def physical_buckets(settings):
    groups = {primary_bucket_id(settings): primary_bucket(settings)}
    for identity, group in settings.get('bucket_groups', {}).items():
        if identity in groups:
            raise ValueError('Invalid duplicate storage bucket ID')
        if not isinstance(group, dict) or set(group) - {'bucket', 'paths'} or 'bucket' not in group:
            raise ValueError('Invalid storage bucket group')
        groups[identity] = group
    return groups


def visible_bucket_id(settings, identity, scope):
    return settings.get('bucket_routes', {}).get(identity, {}).get(scope, identity)


def _configured_store(group):
    if 'locations' in group:
        public, private = (group['locations'][scope] for scope in ('public', 'private'))
        first, second = public['bucket'], private['bucket']
        return MediaStore(_s3_client(first), first['bucket_name'], second['bucket_name'], first,
                          private_client=_s3_client(second), private_settings=second,
                          public_prefix=_bucket_paths(public)[0], private_prefix=_bucket_paths(private)[1])
    target = _validated_target(group['bucket'])
    public, private = _bucket_paths(group)
    return MediaStore(_s3_client(target), target['bucket_name'], target['bucket_name'], target,
                      shared_bucket=True, public_prefix=public, private_prefix=private)


def get_store(settings=None):
    settings = load_config() if settings is None else settings
    if settings.get('provider') == 'local':
        if settings.get('bucket_groups') or settings.get('bucket_routes'):
            raise ValueError('Additional bucket groups require a remote default store')
        root = settings.get('root') or os.path.join(storage_journal.local_root(), 'media')
        if not os.path.isabs(root):
            root = os.path.join(config.PROJECT_ROOT, root)
        store = MediaStore(settings={**settings, 'provider': 'local', 'root': os.path.realpath(root)})
        store.write_buckets = write_buckets(settings)
        for bucket in store.write_buckets.values():
            store.bucket_target(bucket)
        return store

    primary = primary_bucket_id(settings)
    groups = {}
    seen = set()
    for identity, group in physical_buckets(settings).items():
        if not isinstance(identity, str) or not BUCKET_ID.fullmatch(identity):
            raise ValueError('Invalid storage bucket ID')
        if group is None:
            raise ValueError('请先接入默认存储桶')
        target = _validated_target(group['bucket'])
        _bucket_paths(group)
        location = _target_id(target, target['bucket_name'])
        if location in seen:
            raise ValueError('已添加过这个桶，请在写入位置中选择它')
        seen.add(location)
        groups[identity] = group

    routes = settings.get('bucket_routes', {})
    if primary == DEFAULT_BUCKET:
        if routes:
            raise ValueError('默认存储桶已直接配置，不需要路由')
    else:
        if (not isinstance(routes, dict) or set(routes) != {DEFAULT_BUCKET}):
            raise ValueError('默认存储桶路由无效')
        locations = routes[DEFAULT_BUCKET]
        if (not isinstance(locations, dict) or set(locations) != {'public', 'private'}
                or locations['private'] != primary or locations['public'] == primary
                or any(name not in groups for name in locations.values())):
            raise ValueError('默认存储桶路由无效')
        groups[DEFAULT_BUCKET] = {'locations': {scope: groups[name] for scope, name in locations.items()}}
    default_group = groups.pop(DEFAULT_BUCKET)
    store = _configured_store(default_group)
    store.bucket_groups = groups
    store.bucket_routes = routes
    for scope, identity in store.bucket_routes.get(DEFAULT_BUCKET, {}).items():
        group = groups[identity]
        target = group['bucket']
        public, private = _bucket_paths(group)
        store._group_stores[identity] = MediaStore(store._client_for(scope), target['bucket_name'], target['bucket_name'],
                                                   target, shared_bucket=True, public_prefix=public, private_prefix=private)
    store.write_buckets = write_buckets(settings)
    for bucket in store.write_buckets.values():
        store.bucket_target(bucket)
    return store


def recover(record):
    if record.get('kind') == 'backup':
        from . import data_safety
        return data_safety.recover_backup(record)
    store = get_store()
    if record.get('kind') == 'media-policy' and record.get('backend') == store.identity():
        if record.get('before') is None:
            store.delete_policy(record['key'])
        else:
            store.write_policy(record['key'], bytes.fromhex(record['before']))
        return
    if record.get('kind') != 'media' or record.get('backend') != store.identity():
        raise RuntimeError('Restore the original media configuration before recovery')
    if any(store.bucket_target(bucket_id) != target for bucket_id, target in record.get('bucketTargets', {}).items()):
        raise RuntimeError('Restore the original bucket groups before recovery')
    keys = record['keys']
    for key in keys:
        _key(key)
    if record['action'] == 'restore_public':
        for key in keys:
            store.write('public', key, store.read_private(key))
    elif record['action'] == 'retract_public':
        for key in keys:
            store.delete('public', key, bucket_id=record.get('bucketId'))
    elif record['action'] == 'retract_private':
        for key in keys:
            store.delete('private', key)
    else:
        raise ValueError('Invalid media compensation')
