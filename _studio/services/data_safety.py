"""本机数据保障：清理前校验、隔离回收区、本机与云端备份及恢复。"""

import hashlib
import json
import os
import re
import subprocess
import sys
import time
import uuid
from contextlib import contextmanager
from pathlib import Path
from tempfile import TemporaryDirectory
import config
from . import storage, storage_journal, cms_store, local_media, media_store, photo_paths


_AUDIO_VIDEO_DIRS = ('audios', 'videos')


def _id(value):
    if not isinstance(value, str) or not re.fullmatch(r'[0-9a-f]{32}', value):
        raise ValueError('Invalid recovery identifier')
    return value


def _default_backups_root():
    return os.path.join(storage_journal.local_root(), 'backups')


def _location_file():
    return os.path.join(storage_journal.local_root(), 'backup-location.json')


def backups_root():
    path = _location_file()
    if os.path.isfile(path):
        try:
            with open(path, encoding='utf-8') as source:
                configured = json.load(source).get('path', '')
            if isinstance(configured, str) and configured.strip():
                return os.path.realpath(configured.strip())
        except (OSError, ValueError):
            pass
    return _default_backups_root()


def _directory(kind, identity):
    checked = _id(identity)
    if kind != 'backups':
        return os.path.join(storage_journal.local_root(), kind, checked)
    primary = os.path.join(backups_root(), checked)
    if os.path.isdir(primary):
        return primary
    fallback = os.path.join(_default_backups_root(), checked)
    return fallback if os.path.isdir(fallback) else primary


def _relative(path):
    root = os.path.realpath(config.PROJECT_ROOT)
    target = os.path.realpath(path)
    if os.path.commonpath([root, target]) != root:
        raise ValueError('Recovery source escapes project')
    return os.path.relpath(target, root).replace('\\', '/')


def _target(relative):
    if not isinstance(relative, str) or relative.startswith(('/', '\\')) or '\\' in relative:
        raise ValueError('Invalid recovery path')
    parts = relative.split('/')
    local_state = ('_studio/.local/crypto-keyring.json', '_studio/.local/media-outbox.json',
                   f'_studio/.local/{local_media.PRIVATE_KEYS_FILE}')
    if '..' in parts or ':' in relative or not parts or (parts[0] not in ('data', 'photos', *_AUDIO_VIDEO_DIRS)
            and relative not in local_state):
        raise ValueError('Invalid recovery path')
    path = os.path.join(config.PROJECT_ROOT, *parts)
    _relative(path)
    if parts[0] in _AUDIO_VIDEO_DIRS:
        if len(parts) < 2 or any(part.startswith('.') for part in parts):
            raise ValueError('Invalid local media recovery path')
        for part in parts:
            photo_paths.media_component(part)
        expected = Path(config.PROJECT_ROOT).resolve().joinpath(*parts)
        if expected.resolve() != expected:
            raise ValueError('Invalid local media recovery path')
    return path


def preflight_cleanup():
    from . import photos, space
    for module in config.CMS_MODULES:
        cms_store.load(os.path.join(config.DATA_DIR, f'{module}-tree.json'))
    for path, expected in ((photos.GALLERY_JSON_FILE, dict), (config.MUSIC_DATA, list), (config.SPACE_DATA, dict)):
        with open(path, encoding='utf-8') as source:
            value = json.load(source)
        if not isinstance(value, expected):
            raise ValueError('Invalid source; cleanup stopped')
        if path == config.SPACE_DATA:
            space._validate_tree(value)


def quarantine(path, batch, *, source='cleanup'):
    relative = _relative(path)
    _target(relative)
    directory = _directory('trash', batch)
    manifest = os.path.join(directory, 'manifest.json')
    entries = []
    if os.path.isfile(manifest):
        with open(manifest, encoding='utf-8') as previous_manifest:
            entries = json.load(previous_manifest)['files']
    name = hashlib.sha256(relative.encode()).hexdigest()
    size, digest = storage.copy_file(os.path.join(directory, name), path)
    entries.append({'path': relative, 'blob': name, 'size': size, 'sha256': digest})
    storage.write_json(manifest, {'v': 1, 'created': time.time(), 'source': source, 'files': entries})
    storage.remove(path)


def _read_manifest(directory):
    with open(os.path.join(directory, 'manifest.json'), encoding='utf-8') as source:
        manifest = json.load(source)
    if manifest.get('v') != 1 or not isinstance(manifest.get('files'), list):
        raise ValueError('Invalid recovery manifest')
    return manifest


def _verified_blob(directory, item):
    blob = item['blob']
    if not isinstance(blob, str) or not re.fullmatch(r'[0-9a-f]{64}', blob):
        raise ValueError('Invalid backup blob')
    path = os.path.realpath(os.path.join(directory, blob))
    root = os.path.realpath(directory)
    if os.path.commonpath([root, path]) != root:
        raise ValueError('Backup blob escapes directory')
    with open(path, 'rb') as source:
        if os.fstat(source.fileno()).st_size != item['size'] or storage_journal.stream_digest(source) != item['sha256']:
            raise ValueError('Backup checksum mismatch')
    return path


def _read_verified(directory):
    manifest = _read_manifest(directory)
    for item in manifest['files']:
        _verified_blob(directory, item)
    return manifest


@storage.transactional
def restore_trash(batch):
    directory = _directory('trash', batch)
    manifest = _read_verified(directory)
    # 整批先校验边界及目标冲突，绝不覆盖后来新建的同名内容。
    for item in manifest['files']:
        if os.path.exists(_target(item['path'])):
            raise ValueError('Restore target already exists; choose another location before restoring')
    for item in manifest['files']:
        storage.copy_file(_target(item['path']), os.path.join(directory, item['blob']))
    return {'status': 'success', 'restored': len(manifest['files'])}


def _check_trash_path(path):
    if path.is_symlink() or path.resolve() != path:
        raise ValueError('回收区内不能使用符号链接或目录联接。')


def _trash_root():
    directory = Path(storage_journal.local_root()).absolute() / 'trash'
    _check_trash_path(directory)
    return directory


@storage.transactional
def restore_cleaned_images():
    """恢复所有批次的图片。同路径保留最新回收副本，跳过已有文件。"""
    trash = _trash_root()
    batches = []
    if trash.is_dir():
        for directory in trash.iterdir():
            if not re.fullmatch(r'[0-9a-f]{32}', directory.name):
                continue
            manifest_path = directory / 'manifest.json'
            _check_trash_path(manifest_path)
            if not manifest_path.is_file():
                continue
            manifest = _read_manifest(directory)
            if manifest.get('source') == 'backup_restore' or any(
                    not item['path'].startswith(('photos/', 'markdown/')) for item in manifest['files']):
                continue
            batches.append((directory, manifest))

    protected = local_media.private_keys()
    restored = skipped = 0
    seen = set()
    prefixes = ('photos/images/', 'photos/thumbnails/', 'photos/previews/')
    for directory, manifest in sorted(batches, key=lambda batch: (batch[1]['created'], batch[0].name), reverse=True):
        for item in manifest['files']:
            key = item['path']
            if not key.startswith(prefixes) or Path(key).suffix.lower() not in photo_paths.IMAGE_EXTENSIONS:
                continue
            identity = os.path.normcase(key)
            if identity in seen:
                continue
            seen.add(identity)
            target = Path(_target(key))
            if local_media.is_private(key, protected) or target.resolve() != target or os.path.lexists(target):
                skipped += 1
                continue
            storage.copy_file(target, _verified_blob(directory, item))
            restored += 1
    return {'restored': restored, 'skipped': skipped}


@storage.serialized
def empty_trash():
    """永久清空回收区。先移除清单，避免中断后留下指向缺失文件的恢复记录。"""
    trash = _trash_root()
    files, folders = [], []
    if trash.exists() and not trash.is_dir():
        raise ValueError('回收区路径不是目录。')
    for directory, names, filenames in os.walk(trash):
        parent = Path(directory)
        for name in names:
            path = parent / name
            _check_trash_path(path)
            folders.append(path)
        for name in filenames:
            path = parent / name
            _check_trash_path(path)
            files.append(path)
    existing = set(files)
    images = {path for path in existing if path.suffix.lower() in photo_paths.IMAGE_EXTENSIONS}
    for path in files:
        if path.name != 'manifest.json':
            continue
        try:
            manifest = _read_manifest(path.parent)
        except (OSError, ValueError, AttributeError):
            continue
        for item in manifest['files']:
            if not isinstance(item, dict):
                continue
            original, blob = item.get('path'), item.get('blob')
            if (isinstance(original, str) and Path(original).suffix.lower() in photo_paths.IMAGE_EXTENSIONS
                    and isinstance(blob, str) and re.fullmatch(r'[0-9a-f]{64}', blob)):
                image = path.parent / blob
                if image in existing:
                    images.add(image)
    for path in sorted(files, key=lambda file: file.name != 'manifest.json'):
        path.unlink(missing_ok=True)
    for path in reversed(folders):
        path.rmdir()
    if trash.is_dir() and any(trash.iterdir()):
        raise OSError('回收区仍有文件。')
    return {'status': 'success', 'deleted_files_count': len(images)}


def _local_files():
    from .crypto_keyring import local_keyring_file
    state = (os.path.join(storage_journal.local_root(), name) for name in ('media-outbox.json', local_media.PRIVATE_KEYS_FILE))
    for path in (local_keyring_file(), *state):
        if os.path.isfile(path):
            yield path
    directories = [config.DATA_DIR, config.PHOTOS_ROOT,
                   *(os.path.join(config.PROJECT_ROOT, name) for name in _AUDIO_VIDEO_DIRS)]
    for directory in directories:
        if not _backup_directory(directory):
            continue
        for root, dirs, files in os.walk(directory, followlinks=False):
            dirs[:] = [name for name in dirs if _backup_directory(os.path.join(root, name))]
            for name in files:
                if name.startswith('.') or name.endswith(('.db', '.db-wal', '.db-shm')):
                    continue
                path = os.path.join(root, name)
                if not os.path.islink(path):
                    yield path


def _backup_directory(path):
    """备份遍历跳过隐藏目录、符号链接及 Windows 联接。"""
    if os.path.basename(path).startswith('.') or os.path.islink(path):
        return False
    is_junction = getattr(os.path, 'isjunction', None)
    return not (is_junction and is_junction(path))


def _check_remote_target(scope, key):
    if scope not in ('public', 'private'):
        raise ValueError('Invalid backup media scope')
    if key.startswith('_maers/'):
        if scope != 'private':
            raise ValueError('Private policies cannot belong to the public scope')
        media_store.MediaStore._policy_key(key)
    elif key.startswith('av/'):
        from .av_storage import validate_storage_key
        validate_storage_key(scope, key)
    else:
        media_store._key(key)


_BACKUP_HEADERS = ('ContentType', 'CacheControl', 'ContentEncoding')


def _verify_backup_dir(directory):
    """校验当前备份格式、目标范围及文件摘要。"""
    manifest = _read_verified(directory)
    scope = manifest.get('scope')
    if scope not in ('local', 'cloud') or manifest.get('includesAudioVideo') is not True:
        raise ValueError('备份清单格式无效')
    if scope == 'cloud':
        if not isinstance(manifest.get('buckets'), dict):
            raise ValueError('云端备份缺少桶归属信息')
        bindings = manifest.get('audioVideoBindings')
        if not isinstance(bindings, dict) or any(
                not isinstance(value, dict) or not isinstance(value.get('name'), str)
                or not re.fullmatch(r'[a-f0-9]{64}', str(value.get('wrappedHash')))
                for value in bindings.values()):
            raise ValueError('云端备份的音视频归属记录无效')
    for item in manifest['files']:
        if scope == 'cloud':
            _check_remote_target(item.get('scope'), item['path'])
            if item.get('bucketId') not in manifest['buckets']:
                raise ValueError('云端备份包含未知的桶')
            headers = item.get('headers')
            if not isinstance(headers, dict) or any(
                    name not in _BACKUP_HEADERS or not isinstance(value, str) for name, value in headers.items()):
                raise ValueError('云端备份的对象头无效')
        else:
            if item.get('scope') is not None:
                raise ValueError('本机备份不能包含云端对象')
            _target(item['path'])
    return manifest


def _backup_manifest(identity):
    directory = _directory('backups', identity)
    return directory, _verify_backup_dir(directory)


def _bucket_targets(store):
    return {bucket_id: store.bucket_target(bucket_id) for bucket_id in (media_store.DEFAULT_BUCKET, *store.bucket_groups)}


def _restore_bucket_targets(store, expected):
    if store.client is None:
        raise ValueError('请恢复备份时的云端桶配置后再继续')
    actual = _bucket_targets(store)
    if actual != expected:
        raise ValueError('请恢复备份时的云端桶配置后再继续')
    return actual


def _cloud_keys(store, buckets):
    seen = set()
    order = dict.fromkeys([*(bucket_id for bucket_id in store.bucket_routes if bucket_id in buckets), *buckets])
    for bucket_id in order:
        for scope in ('public', 'private'):
            location = (scope, store.bucket_location(scope, bucket_id))
            if location in seen:
                continue
            seen.add(location)
            scoped_prefixes = ('av/encrypted/', '_maers/') if scope == 'private' else ('av/public/',)
            prefixes = ('photos/', *scoped_prefixes)
            for prefix in prefixes:
                for key in store._list_keys(scope, prefix, bucket_id=bucket_id):
                    if prefix == '_maers/':
                        try:
                            store._policy_key(key)
                        except ValueError:
                            continue
                    _check_remote_target(scope, key)
                    yield bucket_id, scope, key


@contextmanager
def _read_cloud_object(store, bucket_id, scope, key):
    response = store._object_request('get_object', scope, key, bucket_id=bucket_id)
    stream = response['Body']
    try:
        yield stream, {name: response[name] for name in _BACKUP_HEADERS if response.get(name)}
    finally:
        stream.close()


def _restore_entry(directory, item, store):
    blob = os.path.join(directory, item['blob'])
    scope, key = item.get('scope'), item['path']
    if scope is None:
        storage.copy_file(_target(key), blob)
        return
    bucket_id = item['bucketId']
    headers = item['headers']
    if key.startswith('av/'):
        target = store._group(bucket_id)
        target._client_for(scope).upload_file(blob, target._bucket(scope), target._remote_prefix(scope) + key,
                                              ExtraArgs=headers)
    else:
        with open(blob, 'rb') as source:
            store._object_request('put_object', scope, key, bucket_id=bucket_id, Body=source, **headers)
    with _read_cloud_object(store, bucket_id, scope, key) as (actual, _):
        if storage_journal.stream_digest(actual) != item['sha256']:
            raise ValueError('云端恢复校验失败')


def _create_backup(scope, *, store=None):
    """保存独立的本机或云端快照，全部内容写入后才写清单。"""
    if scope not in ('local', 'cloud'):
        raise ValueError('请选择本机备份或云端备份')
    identity = uuid.uuid4().hex
    root = backups_root()
    os.makedirs(root, exist_ok=True)
    entries = []
    with TemporaryDirectory(prefix='.backup-', dir=root) as directory:
        def add(path, data, **placement):
            name = hashlib.sha256(f"{placement.get('bucketId')}|{placement.get('scope')}|{path}".encode()).hexdigest()
            size, digest = storage_journal.atomic(os.path.join(directory, name), data)
            entries.append({'path': path, 'blob': name, 'size': size, 'sha256': digest, **placement})

        manifest = {'v': 1, 'created': time.time(), 'scope': scope, 'files': entries, 'includesAudioVideo': True}
        if scope == 'local':
            for path in _local_files():
                with open(path, 'rb') as source:
                    add(_relative(path), source)
        else:
            from . import av_storage
            store = store or media_store.get_store()
            if store.client is None:
                raise ValueError('创建云端备份前请配置 B2 或 R2 存储桶')
            manifest['buckets'] = _bucket_targets(store)
            manifest['audioVideoBindings'] = av_storage.backup_bindings(av_storage.published_index())
            for bucket_id, media_scope, key in _cloud_keys(store, manifest['buckets']):
                with _read_cloud_object(store, bucket_id, media_scope, key) as (data, headers):
                    add(key, data, scope=media_scope, bucketId=bucket_id, headers=headers)
        storage_journal.atomic(os.path.join(directory, 'manifest.json'), json.dumps(manifest).encode())
        verified = _verify_backup_dir(directory)
        os.rename(directory, os.path.join(root, identity))
    return identity, verified


@storage.serialized
def create_backup(scope):
    identity, manifest = _create_backup(scope)
    return {'status': 'success', 'id': identity, 'files': len(manifest['files']), 'scope': scope}


@storage.serialized
def verify_backup(identity):
    _, manifest = _backup_manifest(identity)
    return {'status': 'success', 'files': len(manifest['files']), 'scope': manifest['scope']}


def _cloud_target(item):
    return item['bucketId'], item['scope'], item['path']


def _cloud_snapshot(entries):
    return {_cloud_target(item): (item['sha256'], item.get('headers', {})) for item in entries}


def _cloud_audio_video(item):
    return item['path'].startswith(('av/', '_maers/av-buckets/'))


def _check_cloud_av_restore(directory, manifest, store):
    """云端恢复会替换对象，先保护仍由发布索引引用的文件及加密范围。"""
    from . import av_storage

    index = av_storage.published_index()
    objects = {_cloud_target(item): item for item in manifest['files'] if _cloud_audio_video(item)}
    if not index and not objects:
        return
    bindings = av_storage.backup_bindings(index)
    saved = manifest.get('audioVideoBindings', {})
    protected = {name for name, entry in index.items() if entry['scope'] == 'private'}
    protected.update(name for name, media in av_storage._media().items() if media['groups'])
    for _, scope, key in objects:
        if scope != 'public':
            continue
        binding = bindings.get(key) or saved.get(key)
        if protected and (not binding or binding['name'] in protected):
            raise ValueError('此备份包含当前已加密或无法确认归属的公开音视频，恢复已停止')

    conflict = '此备份与当前发布的音视频不匹配，请选择同一版本的云端备份'
    for entry in index.values():
        _, scope, bucket, key = av_storage._placement(store, entry)
        item = objects.get((bucket, scope, key))
        route = objects.get((media_store.DEFAULT_BUCKET, 'private', av_storage._policy_key(key)))
        if not item or not route or item['size'] != entry['storedSize']:
            raise ValueError(conflict)
        with open(os.path.join(directory, route['blob']), encoding='utf-8') as source:
            policy = json.load(source)
        if not isinstance(policy, dict) or any(policy.get(field) != entry[field] for field in ('key', 'bucketId', 'target')):
            raise ValueError(conflict)
        if scope == 'private':
            if not re.fullmatch(r'[a-f0-9]{64}', str(policy.get('tokenHash'))):
                raise ValueError(conflict)
            if key in saved and saved[key]['wrappedHash'] != bindings[key]['wrappedHash']:
                raise ValueError(conflict)


def _restore_cloud(directory, manifest, store, targets):
    """核对实际对象桶后恢复媒体，并登记中途失败时需要执行的回滚。"""
    buckets = _restore_bucket_targets(store, manifest['buckets'])
    for bucket_id, scope, key in targets:
        if bucket_id not in buckets:
            raise ValueError('云端恢复包含未知的桶')
        _check_remote_target(scope, key)
    selected = {tuple(target) for target in targets}
    entries = [item for item in manifest['files'] if _cloud_target(item) in selected]
    def location(bucket_id, scope, key):
        target, prefix = store.bucket_location(scope, bucket_id)
        return target, prefix + key

    expected = {location(*_cloud_target(item)) for item in manifest['files']}
    for item in sorted(entries, key=lambda entry: not entry['path'].startswith('_maers/')):
        _restore_entry(directory, item, store)
    for bucket_id, scope, key in targets:
        if location(bucket_id, scope, key) not in expected:
            store._delete_remote(scope, key, bucket_id=bucket_id)
    store._routes.clear()


@storage.transactional
def restore_backup(identity):
    """只恢复备份所属的一侧，并为这一侧保存恢复前快照。"""
    directory, manifest = _backup_manifest(identity)
    scope = manifest['scope']
    if scope == 'local':
        safety_backup = create_backup(scope)['id']
        local_targets = {item['path'] for item in manifest['files']}
        batch = uuid.uuid4().hex
        for path in list(_local_files()):
            if _relative(path) not in local_targets:
                quarantine(path, batch, source='backup_restore')
        for item in manifest['files']:
            _restore_entry(directory, item, None)
        from . import crypto_keyring
        crypto_keyring._load()
    else:
        store = media_store.get_store()
        _restore_bucket_targets(store, manifest['buckets'])
        _check_cloud_av_restore(directory, manifest, store)
        safety_backup, snapshot = _create_backup(scope, store=store)
        existing = snapshot['files']
        previous = _cloud_snapshot(existing)
        desired = _cloud_snapshot(manifest['files'])
        targets = sorted(target for target in previous.keys() | desired.keys() if previous.get(target) != desired.get(target))
        if targets:
            record = {'kind': 'backup', 'scope': scope, 'id': safety_backup, 'targets': targets}
            storage.compensate(record, lambda: recover_backup(record))
            _restore_cloud(directory, manifest, store, targets)
    return {'status': 'success', 'scope': scope, 'restored': len(manifest['files']), 'safety_backup': safety_backup}


def recover_backup(record):
    """按照当前云端备份事务回执还原被中断的对象写入。"""
    directory, manifest = _backup_manifest(record['id'])
    if record.get('scope') != 'cloud' or manifest['scope'] != 'cloud':
        raise ValueError('云端恢复日志与备份范围不匹配')
    _restore_cloud(directory, manifest, media_store.get_store(), record['targets'])


def _validate_external_dir(raw_path, *, must_exist=False):
    if not isinstance(raw_path, str) or not raw_path.strip() or any(ord(c) < 32 for c in raw_path):
        raise ValueError('请输入有效的文件夹路径')
    expanded = os.path.expanduser(raw_path.strip())
    if not os.path.isabs(expanded):
        raise ValueError('备份目录请使用完整的绝对路径')
    is_junction = getattr(os.path, 'isjunction', None)
    if os.path.exists(expanded) and (os.path.islink(expanded) or (is_junction and is_junction(expanded))):
        raise ValueError('备份目录不能使用符号链接或目录联接')
    target = os.path.realpath(expanded)
    if must_exist and not os.path.isdir(target):
        raise ValueError('所选文件夹不存在')
    return target


@storage.serialized
def set_backup_location(raw_path):
    """设置自定义备份保存目录；传入空字符串时恢复默认位置。"""
    if not isinstance(raw_path, str):
        raise ValueError('备份目录格式无效')
    cleaned = raw_path.strip()
    default_real = os.path.realpath(_default_backups_root())
    location = _location_file()
    if not cleaned:
        if os.path.isfile(location):
            os.remove(location)
        return list_recovery()
    target = _validate_external_dir(cleaned)
    if os.path.normcase(target) == os.path.normcase(default_real):
        if os.path.isfile(location):
            os.remove(location)
        return list_recovery()
    if os.path.dirname(target) == target:
        raise ValueError('请选择磁盘下的具体文件夹，不要直接使用磁盘根目录')
    project_real = os.path.realpath(config.PROJECT_ROOT)
    try:
        inside_project = os.path.commonpath([os.path.normcase(project_real), os.path.normcase(target)]) == os.path.normcase(project_real)
    except ValueError:
        inside_project = False
    if inside_project:
        raise ValueError('自定义备份目录请选择项目文件夹以外的独立位置')
    os.makedirs(target, exist_ok=True)
    storage_journal.atomic(location, json.dumps({'path': target}, ensure_ascii=False).encode('utf-8'))
    return list_recovery()


@storage.serialized
def import_backup(raw_path):
    """从外部目录校验并导入单个或整批备份包到当前备份目录。"""
    source_root = _validate_external_dir(raw_path, must_exist=True)
    root_path = Path(source_root)
    if (root_path / 'manifest.json').is_file():
        candidates = [root_path]
    else:
        candidates = sorted(
            [child for child in root_path.iterdir()
             if child.is_dir() and _backup_directory(str(child)) and (child / 'manifest.json').is_file()],
            key=lambda item: item.name
        )
    if not candidates:
        raise ValueError('所选目录中未找到有效的备份包 (manifest.json)')

    verified = [(candidate, _verify_backup_dir(str(candidate))) for candidate in candidates]
    dest_root = Path(backups_root())
    dest_root.mkdir(parents=True, exist_ok=True)
    dest_real = os.path.normcase(os.path.realpath(str(dest_root)))
    imported_ids = []

    for candidate, manifest in verified:
        manifest_bytes = (candidate / 'manifest.json').read_bytes()
        parent_real = os.path.normcase(os.path.realpath(str(candidate.parent)))
        if parent_real == dest_real and re.fullmatch(r'[0-9a-f]{32}', candidate.name):
            imported_ids.append(candidate.name)
            continue
        target_id = candidate.name if re.fullmatch(r'[0-9a-f]{32}', candidate.name) else uuid.uuid4().hex
        existing_manifest = dest_root / target_id / 'manifest.json'
        if existing_manifest.is_file():
            if existing_manifest.read_bytes() == manifest_bytes:
                _backup_manifest(target_id)
                imported_ids.append(target_id)
                continue
            target_id = uuid.uuid4().hex
        target_dir = dest_root / target_id
        for item in manifest['files']:
            blob_name = item['blob']
            with (candidate / blob_name).open('rb') as source:
                storage_journal.atomic(str(target_dir / blob_name), source)
        storage_journal.atomic(str(target_dir / 'manifest.json'), manifest_bytes)
        _backup_manifest(target_id)
        imported_ids.append(target_id)

    return {'status': 'success', 'imported': len(imported_ids), 'ids': imported_ids}


_TK_PICKER_SCRIPT = """
import ctypes, os, sys, tkinter as tk
from tkinter import filedialog
if os.name == 'nt':
    try:
        ctypes.windll.shcore.SetProcessDpiAwareness(1)
    except Exception:
        pass
root = tk.Tk()
if os.name == 'nt':
    root.attributes('-toolwindow', True)
root.attributes('-alpha', 0.0)
root.attributes('-topmost', True)
sw, sh = root.winfo_screenwidth(), root.winfo_screenheight()
root.geometry(f'1x1+{max(0, sw // 3)}+{max(0, sh // 4)}')
root.update()
if os.name == 'nt':
    try:
        u32, k32 = ctypes.windll.user32, ctypes.windll.kernel32
        hwnd = u32.GetParent(root.winfo_id()) or root.winfo_id()
        fg_tid = u32.GetWindowThreadProcessId(u32.GetForegroundWindow(), None)
        cur_tid = k32.GetCurrentThreadId()
        if fg_tid and fg_tid != cur_tid:
            u32.AttachThreadInput(fg_tid, cur_tid, True)
            u32.BringWindowToTop(hwnd)
            u32.SetForegroundWindow(hwnd)
            u32.AttachThreadInput(fg_tid, cur_tid, False)
        else:
            u32.SetForegroundWindow(hwnd)
    except Exception:
        pass
selected = filedialog.askdirectory(parent=root, title=sys.argv[1], mustexist=False) or ''
root.destroy()
sys.stdout.write(selected)
"""


def _python_cli_executable():
    """桌面启动器以 pythonw.exe 运行时切换同目录 python.exe，配合 CREATE_NO_WINDOW 稳定捕获标准输出。"""
    exe = sys.executable
    if os.name == 'nt' and exe.lower().endswith('pythonw.exe'):
        candidate = os.path.join(os.path.dirname(exe), 'python.exe')
        if os.path.isfile(candidate):
            return candidate
    return exe


def pick_directory(title='选择文件夹'):
    """调用系统原生置顶文件夹选择框，确保显示在管理端窗口正上方且不阻塞存储锁。"""
    safe_title = re.sub(r'[\r\n"\'`$]', '', str(title or '选择文件夹'))[:64] or '选择文件夹'
    flags = getattr(subprocess, 'CREATE_NO_WINDOW', 0)
    env = {**os.environ, 'PYTHONIOENCODING': 'utf-8'}
    completed = subprocess.run(
        [_python_cli_executable(), '-B', '-c', _TK_PICKER_SCRIPT, safe_title],
        capture_output=True, text=True, encoding='utf-8', timeout=300, creationflags=flags, env=env
    )
    if completed.returncode != 0 and os.name == 'nt':
        # 精简 Python 环境缺失 tkinter 时，回退至挂载 TopMost 宿主窗体的 PowerShell 对话框。
        ps_script = (
            "[Console]::OutputEncoding = [System.Text.Encoding]::UTF8; "
            "Add-Type -AssemblyName System.Windows.Forms,System.Drawing; "
            "$owner = New-Object System.Windows.Forms.Form; "
            "$owner.TopMost = $true; $owner.ShowInTaskbar = $false; "
            "$owner.FormBorderStyle = 'None'; $owner.Opacity = 0; "
            "$owner.Size = New-Object System.Drawing.Size(1, 1); "
            "$owner.StartPosition = 'CenterScreen'; $owner.Show(); $owner.Activate(); "
            "$dlg = New-Object System.Windows.Forms.FolderBrowserDialog; "
            f"$dlg.Description = '{safe_title}'; $dlg.ShowNewFolderButton = $true; "
            "if ($dlg.ShowDialog($owner) -eq [System.Windows.Forms.DialogResult]::OK) { Write-Output $dlg.SelectedPath }; "
            "$owner.Close()"
        )
        completed = subprocess.run(
            ['powershell', '-NoProfile', '-STA', '-Command', ps_script],
            capture_output=True, text=True, encoding='utf-8', timeout=300, creationflags=flags
        )
    selected = (completed.stdout or '').strip()
    return {'cancelled': not bool(selected), 'path': selected}


@storage.serialized
def list_recovery():
    current_backups = Path(backups_root())
    default_backups = Path(_default_backups_root())
    is_custom = os.path.normcase(os.path.realpath(str(current_backups))) != os.path.normcase(os.path.realpath(str(default_backups)))
    result = {'backup_dir': str(current_backups), 'is_custom_dir': is_custom}
    for kind, parent in (('trash', Path(storage_journal.local_root()) / 'trash'), ('backups', current_backups)):
        items = []
        if parent.is_dir():
            for directory in parent.iterdir():
                if re.fullmatch(r'[0-9a-f]{32}', directory.name) and (directory / 'manifest.json').is_file():
                    with (directory / 'manifest.json').open(encoding='utf-8') as source:
                        data = json.load(source)
                    item = {'id': directory.name, 'created': data['created'], 'files': len(data['files'])}
                    if kind == 'backups':
                        if data.get('scope') not in ('local', 'cloud') or data.get('includesAudioVideo') is not True:
                            continue
                        item['scope'] = data['scope']
                    items.append(item)
        result[kind] = sorted(items, key=lambda item: item['created'], reverse=True)
    return result
