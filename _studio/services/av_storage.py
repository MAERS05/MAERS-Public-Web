"""手动发布自建音视频。加密文件按 2 MiB 分段加密，观看端可按范围读取。"""
import hashlib
import json
import re
import shutil
import subprocess
from pathlib import Path
from tempfile import TemporaryDirectory

import config
from . import (category_protection, crypto_keyring, local_av, media_index, media_settings, media_store, music,
               musicdl_catalog, operation_status, radio_catalog, resource_categories, storage, storage_journal)

INDEX = 'av-storage.json'
MIME = {
    'mp3': 'audio/mpeg', 'm4a': 'audio/mp4', 'aac': 'audio/aac', 'wav': 'audio/wav',
    'flac': 'audio/flac', 'ogg': 'audio/ogg', 'opus': 'audio/ogg', 'mp4': 'video/mp4',
    'm4v': 'video/mp4', 'mov': 'video/quicktime', 'ogv': 'video/ogg',
}


def _digest(value):
    return hashlib.sha256(value.encode()).hexdigest()


def _index_file():
    return Path(config.DATA_DIR, INDEX)


def published_index():
    try:
        index = json.loads(_index_file().read_text(encoding='utf-8'))
    except FileNotFoundError:
        return {}
    if not isinstance(index, dict):
        raise ValueError('音视频存储索引格式无效')
    return index


def backup_bindings(index):
    return {
        entry['key']: {'name': name, 'wrappedHash': _digest(json.dumps(entry.get('wrapped', {}), sort_keys=True))}
        for name, entry in index.items()
    }


def _save(index, name, entry):
    changed = {**index, name: entry}
    if entry is None:
        changed.pop(name)
    storage.write_json(str(_index_file()), changed)
    index.clear()
    index.update(changed)


def _media():
    categories = {scope: resource_categories.read_categories(scope)['categories']
                  for scope in ('music', 'radio', 'video')}
    return media_index.av_files(categories, musicdl_catalog.tracks()['tracks'], radio_catalog.library()['shows'],
                                music.bili_videos()['videos'])


def _file(name, item):
    root = Path(config.PROJECT_ROOT).resolve()
    for key in dict.fromkeys((item['source'], name)):
        path = root / key
        if path.is_file() and path.resolve() == path:
            return path


def _recipients(groups, vault, ring):
    result = {}
    for group in sorted(groups):
        key = vault.get(group)
        current = crypto_keyring.group_ring(group, ring)
        if not key or not current or key['dekId'] != current['dek_id']:
            raise ValueError('加密音视频的密码组已变化，请在本机重新保存对应类别的加密设置')
        result[group] = {field: key[field] for field in ('dekId', 'publicKey')}
    return result


def _pack(source, payload, identity, recipients):
    node = shutil.which('node')
    if not node:
        raise ValueError('本机需要 Node.js 才能加密音视频')
    command = Path(config.BASE_DIR, 'tools', 'pack_protected_av.mjs')
    result = subprocess.run([node, str(command)], encoding='utf-8', capture_output=True,
                            input=json.dumps({'source': str(source), 'target': str(payload),
                                              'identity': identity, 'recipients': recipients}),
                            creationflags=getattr(subprocess, 'CREATE_NO_WINDOW', 0))
    if result.returncode:
        raise OSError('无法加密自建音视频，请检查本机原件和磁盘空间')
    return json.loads(result.stdout)


def _policy_key(key):
    return f'_maers/av-buckets/{_digest(key)}.json'


def validate_storage_key(scope, key):
    parts = key.split('/')
    public = len(parts) == 4 and parts[:2] == ['av', 'public'] and parts[2] in ('audios', 'videos')
    encrypted = re.fullmatch(r'av/encrypted/[a-f0-9]{32}\.bin', key)
    if not ((scope == 'public' and public and local_av.media_reference(parts[2][:-1], '/'.join(parts[2:]))) or
            (scope == 'private' and encrypted)):
        raise ValueError('音视频存储路径无效')


def _placement(store, entry):
    scope, bucket, key = entry['scope'], entry['bucketId'], entry['key']
    validate_storage_key(scope, key)
    if store.bucket_target(bucket) != entry['target']:
        raise ValueError('音视频原来的存储桶已变更，请恢复原桶配置')
    return store._group(bucket), scope, bucket, key


def _head(store, entry):
    _, scope, bucket, key = _placement(store, entry)
    response = store._object_request('head_object', scope, key, bucket_id=bucket)
    if response.get('ContentLength') != entry['storedSize']:
        raise OSError('云端音视频文件大小校验失败')


def _published_object_exists(store, entry):
    try:
        _head(store, entry)
    except KeyError:
        return False
    except media_store.ClientError as error:
        if error.response.get('Error', {}).get('Code') in ('404', 'NoSuchKey', 'NotFound'):
            return False
        raise
    return True


def _check_playback(url, stored_size, *, custom=False):
    if media_settings.readable_public_url(url, stored_size, timeout=15, require_worker_length=not custom):
        return
    if custom:
        raise ValueError('公开发布地址暂时读不到对应桶的音视频，请检查地址和对象路径')
    raise ValueError('同步 Worker 暂时读不到文件，请更新 Worker 代码并检查对应的桶组配置')


def _playback(store, entry, worker, public_base):
    key, size = entry['key'], entry['storedSize']
    worker_url = f'{worker}/{key}' if worker else ''
    if entry['scope'] == 'private':
        _check_playback(worker_url, size)
        return {'url': worker_url, 'workerBase': worker}

    custom = f'{public_base}/{key}' if public_base else ''
    if custom:
        _check_playback(custom, size, custom=True)
    direct_base = media_settings.b2_public_base(store, entry['bucketId'])
    direct = f'{direct_base}/{key}' if direct_base else ''
    automatic = direct if direct and media_settings.readable_public_url(direct, size) else ''
    if not automatic and worker_url:
        try:
            _check_playback(worker_url, size)
        except ValueError:
            if not custom:
                raise
        else:
            automatic = worker_url
    if not custom and not automatic:
        raise ValueError('对应桶暂时无法直连，请连接同步 Worker 或填写公开发布地址')
    return {'url': custom or automatic, 'automaticUrl': automatic, 'publicBase': public_base, 'workerBase': worker}


def _write(store, entry, source, name, identity, recipients, worker, public_base):
    target, scope, bucket, key = _placement(store, entry)
    physical_key = target._remote_prefix(scope) + key
    extension = Path(name).suffix[1:]
    mime = MIME.get(extension, f'{name.split("/")[0][:-1]}/webm')
    Path(storage_journal.local_root()).mkdir(parents=True, exist_ok=True)
    with TemporaryDirectory(prefix='av-', dir=storage_journal.local_root()) as temp:
        payload = Path(temp, 'encrypted.bin') if recipients else source
        protection = _pack(source, payload, identity, recipients) if recipients else {}
        entry['storedSize'] = payload.stat().st_size
        target._client_for(scope).upload_file(str(payload), target._bucket(scope), physical_key,
            ExtraArgs={'ContentType': 'application/octet-stream' if recipients else mime, 'CacheControl': 'no-store'})
        if source.stat().st_mtime_ns != int(entry['mtime']) or source.stat().st_size != entry['size']:
            raise OSError('本机音视频文件在同步时发生变化，请重试')
    _head(store, entry)
    route = {'key': key, 'bucketId': bucket, 'target': entry['target']}
    if recipients:
        route['tokenHash'] = protection['tokenHash']
    store.write_policy(_policy_key(key), json.dumps(route).encode())
    return {**entry, 'wrapped': protection.get('wrapped', {}), **_playback(store, entry, worker, public_base)}


def _clean(store, entry, obsolete):
    if not obsolete:
        return
    if entry:
        _head(store, entry)
    for retired in obsolete:
        _, scope, bucket, key = _placement(store, retired)
        store._delete_remote(scope, key, bucket_id=bucket)
        if not entry or key != entry['key']:
            store.delete_policy(_policy_key(key))


def _publish_file(store, worker, index, name, item, vault, ring, addresses):
    prior = index.get(name)
    cleaned = False
    if prior:
        _placement(store, prior)
        if prior.get('cleanup'):
            _clean(store, prior, prior['cleanup'])
            prior = {key: value for key, value in prior.items() if key != 'cleanup'}
            _save(index, name, prior)
            cleaned = True
    if item is None:
        _clean(store, None, [prior])
        _save(index, name, None)
        return True

    recipients = _recipients(item['groups'], vault, ring)
    scope = 'private' if recipients else 'public'
    kind, filename = name.split('/')
    public_base = addresses.get(media_settings.AV_PUBLIC_FIELDS[kind[:-1]], '').rstrip('/')
    if recipients:
        worker = media_settings.worker_origin(addresses.get(media_settings.PRIVATE_MEDIA_BASE)) or worker
    bucket = store.write_buckets.get(f'{scope}_{kind[:-1]}', media_store.DEFAULT_BUCKET)
    if recipients and not worker:
        raise ValueError('请先连接同步 Worker')
    if not recipients and not (worker or public_base or media_settings.b2_public_base(store, bucket)):
        raise ValueError('请连接同步 Worker 或填写公开发布地址')
    target = store.bucket_target(bucket)
    path = _file(name, item)
    stat = path.stat() if path else None
    stamp = [str(stat.st_mtime_ns), stat.st_size] if stat else [prior['mtime'], prior['size']] if prior else None
    if stamp is None:
        raise ValueError('找不到本机音视频原件')
    identity = _digest(json.dumps([name, scope, bucket, target, stamp, recipients], sort_keys=True))[:32]
    key = f'av/encrypted/{identity}.bin' if recipients else f'av/public/{kind}/{identity}.{filename.rsplit(".", 1)[1]}'
    if prior and key == prior['key'] and _published_object_exists(store, prior):
        if worker != prior.get('workerBase') or (scope == 'public' and public_base != prior.get('publicBase')):
            _save(index, name, {**prior, **_playback(store, prior, worker, public_base)})
        return cleaned
    if not path:
        raise ValueError('更改音视频存储位置或加密类别需要本机原件，请先恢复文件')
    entry = {'scope': scope, 'bucketId': bucket, 'target': target, 'key': key, 'mtime': stamp[0], 'size': stamp[1]}
    updated = _write(store, entry, path, name, identity, recipients, worker, public_base)
    if prior and key != prior['key']:
        _save(index, name, {**updated, 'cleanup': [{field: prior[field] for field in ('scope', 'bucketId', 'target', 'key')}]})
        _clean(store, updated, index[name]['cleanup'])
    _save(index, name, updated)
    return True


def publish(store, address=None):
    name_to_item = _media()
    index = published_index()
    names = sorted(name_to_item.keys() | index.keys())
    completed = dict.fromkeys(('audio', 'video'), 0)
    pending = completed.copy()
    errors = []
    if not names:
        return None
    ring = crypto_keyring._load() or {}
    addresses = media_settings.published_addresses()
    worker = media_settings.worker_origin(address or addresses.get('MEDIA_PRIVATE_BASE'))
    vault = category_protection._keys()
    for done, name in enumerate(names):
        if operation_status.storage_pause_requested():
            for waiting in names[done:]:
                pending[waiting.split('/')[0][:-1]] += 1
            break
        kind = name.split('/')[0][:-1]
        operation_status.update('正在同步音频' if kind == 'audio' else '正在同步视频', done, len(names))
        try:
            completed[kind] += _publish_file(store, worker, index, name, name_to_item.get(name), vault, ring, addresses)
        except (OSError, ValueError) as error:
            pending[kind] += 1
            errors.append(f'{name}：{error}')
        except Exception:
            pending[kind] += 1
            errors.append(f'{name}：云端存储读写失败，请检查桶凭据后重试')
    if not operation_status.storage_pause_requested():
        operation_status.update('音视频同步已结束', len(names), len(names))
    return {'completed': completed, 'pending': pending, 'errors': errors}
