"""手动同步逻辑相册的原图、预览图和缩略图。"""

import json
from pathlib import Path

import config
from . import category_protection, media_groups, media_jobs, media_store, operation_status, photo_paths, photos
from . import media_index, resource_categories, storage


def _path():
    return Path(config.DATA_DIR) / 'private-gallery-photos.json'


def _placements():
    path = _path()
    if not path.exists():
        return {}
    return media_index.photo_placements(json.loads(path.read_text(encoding='utf-8')))


def _scope(entry):
    return 'private' if entry and entry['groups'] != [] else 'public'


def published_scope(identity):
    return _scope(_placements().get(identity))


def _desired_groups():
    return media_index.protected_groups(resource_categories.read_categories('photos')['categories'])


def needs_manual_sync(identity):
    return identity in _desired_groups() or published_scope(identity) == 'private'


def can_reuse_in_album(identity, group):
    """复用照片时保持原有的访问范围，包括尚未完成迁移的私有存储。"""
    desired = _desired_groups().get(identity, set())
    published = set(_placements().get(identity, {}).get('groups', []))
    return desired == ({group} if group else set()) and published <= desired


def _keys(row):
    return list(dict.fromkeys(row[field] for field in ('path', 'thumb', 'preview') if row.get(field)))


def held_keys():
    identities = _desired_groups().keys() | {identity for identity, entry in _placements().items()
                                             if _scope(entry) == 'private'}
    if not identities:
        return set()
    return {key for row in photos.read_gallery_source().get(photo_paths.SHARED_ALBUM, [])
            if row['id'] in identities for key in _keys(row)}


def _change_entry(placements, identity, entry):
    updated = dict(placements)
    if _scope(entry) == 'private' or entry.get('cleanup'):
        updated[identity] = entry
    else:
        updated.pop(identity, None)
    storage.write_json(str(_path()), updated)
    return updated


def _retired_copy(store, cleanup, scope, bucket, key):
    location = scope, bucket
    if location not in cleanup:
        cleanup[location] = {'scope': scope, 'bucketId': bucket, 'target': store.bucket_target(bucket), 'keys': []}
    cleanup[location]['keys'].append(key)


def _copy(store, key, source, destination, refresh):
    from_scope, from_bucket = source
    to_scope, to_bucket = destination
    same = store.photo_location(from_scope, key, from_bucket) == store.photo_location(to_scope, key, to_bucket)
    if same and not refresh and store.exists(to_scope, key, bucket_id=to_bucket):
        return True
    try:
        content = (Path(photos.media_path(key)).read_bytes() if refresh
                   else store.read(from_scope, key, bucket_id=from_bucket))
    except FileNotFoundError:
        content = (store.read(from_scope, key, bucket_id=from_bucket) if refresh
                   else Path(photos.media_path(key)).read_bytes())
    try:
        existing = store.read(to_scope, key, bucket_id=to_bucket)
    except FileNotFoundError:
        existing = None
    if existing != content:
        if to_scope == 'public' and not same:
            if existing is not None:
                raise ValueError('公开图片桶中有同名但内容不同的文件')
            rollback = store.recovery_record('retract_public', [key], bucket_id=to_bucket)
            storage.compensate(rollback, lambda: store.delete('public', key, bucket_id=to_bucket))
        store.write(to_scope, key, content, bucket_id=to_bucket)
    return same


def _move(store, gallery, row, groups, prior, placements, drafts, tokens):
    identity = row['id']
    keys = _keys(row)
    current_bucket = row.get('bucketId') or media_store.DEFAULT_BUCKET
    current_scope = _scope(prior)
    scope = 'private' if groups else 'public'
    bucket = store.write_buckets[f'{scope}_photo']
    cleanup = {}
    next_row = dict(row)
    if bucket == media_store.DEFAULT_BUCKET:
        next_row.pop('bucketId', None)
    else:
        next_row['bucketId'] = bucket

    with storage.transaction():
        if groups:
            media_groups.publish_draft_policies(store, keys, groups, tokens)
        for key in keys:
            actual_bucket = store.bucket_id(key)
            if actual_bucket == media_store.DEFAULT_BUCKET and key in drafts:
                actual_bucket = current_bucket
            same = _copy(store, key, (current_scope, actual_bucket), (scope, bucket), key in drafts)
            if not same:
                _retired_copy(store, cleanup, current_scope, actual_bucket, key)
        if current_scope == 'private' and not groups:
            media_groups.publish_draft_policies(store, keys, set(), {})
        for key in keys:
            store.move_photo_route(key, bucket)
        media_jobs.cancel(keys)
        if next_row != row:
            changed = [next_row if photo['id'] == identity else photo for photo in gallery[photo_paths.SHARED_ALBUM]]
            storage.write_json(photos.GALLERY_JSON_FILE, {**gallery, photo_paths.SHARED_ALBUM: changed})
        entry = {'groups': sorted(groups), 'cleanup': list(cleanup.values())}
        updated = _change_entry(placements, identity, entry)
    row.update(next_row)
    if 'bucketId' not in next_row:
        row.pop('bucketId', None)
    return updated


def _clean(store, identity, row, placements, *, verified=False):
    entry = placements[identity]
    current_keys = set(_keys(row)) if row else set()
    for source in entry.get('cleanup', []):
        bucket, scope = source['bucketId'], source['scope']
        if store.bucket_target(bucket) != source['target']:
            raise ValueError('照片原来的存储桶已变更，请恢复清理前的桶配置')
        for key in source['keys']:
            if key in current_keys:
                current_scope = _scope(entry)
                current_bucket = row.get('bucketId') or media_store.DEFAULT_BUCKET
                if store.photo_location(scope, key, bucket) == store.photo_location(current_scope, key, current_bucket):
                    continue
                if not verified:
                    if store.bucket_id(key) != current_bucket:
                        raise ValueError('照片当前存储位置已变更，请重新核对桶配置')
                    if not store.exists(current_scope, key, bucket_id=current_bucket):
                        content = store.read(scope, key, bucket_id=bucket)
                        store.write(current_scope, key, content, bucket_id=current_bucket)
            store.delete(scope, key, bucket_id=bucket)
    groups = entry['groups'] if row else []
    return _change_entry(placements, identity, {'groups': groups})


def _needs_move(store, row, groups, prior, drafts):
    if (prior or {'groups': []})['groups'] != sorted(groups):
        return True
    current = row.get('bucketId') or media_store.DEFAULT_BUCKET
    return bool(groups) and (current != store.write_buckets['private_photo'] or any(key in drafts for key in _keys(row)))


def publish(store):
    """根据当前类别分组与上次发布位置逐张同步，途中可暂停并继续。"""
    desired, placements = _desired_groups(), _placements()
    if not desired and not placements:
        return {'completed': 0, 'pending': 0}
    gallery = photos.read_gallery_source()
    rows = {row['id']: row for row in gallery.get(photo_paths.SHARED_ALBUM, [])}
    tokens = category_protection.photo_tokens()
    drafts = {job['key']: job for job in media_jobs.pending() if job['action'] in ('upload', 'ensure')}
    planned = []
    for identity in sorted(desired.keys() | placements.keys()):
        row, prior = rows.get(identity), placements.get(identity)
        groups = desired.get(identity, set())
        cleanup = prior and (prior.get('cleanup') or not row)
        if not cleanup and (not row or not _needs_move(store, row, groups, prior, drafts)):
            continue
        keys = _keys(row) if row else []
        count = len(keys) or sum(len(source['keys']) for source in (prior or {}).get('cleanup', []))
        planned.append((identity, row, groups, count))
    total = sum(count for _, _, _, count in planned)
    completed = pending = 0
    bucket_changed = False
    for position, (identity, row, groups, count) in enumerate(planned):
        if operation_status.storage_pause_requested():
            pending += sum(item[3] for item in planned[position:])
            break
        prior = placements.get(identity)
        try:
            cleaned = bool(prior and prior.get('cleanup'))
            if cleaned or (prior and not row):
                operation_status.update('正在清理照片原存储位置', completed, total)
                placements = _clean(store, identity, row, placements)
                prior = placements.get(identity)
            if not row:
                completed += count
                continue
            current_bucket = row.get('bucketId') or media_store.DEFAULT_BUCKET
            if not _needs_move(store, row, groups, prior, drafts):
                completed += count if cleaned else 0
                continue
            operation_status.update('正在同步照片到对应存储桶', completed, total)
            placements = _move(store, gallery, row, groups, prior, placements, drafts, tokens)
            bucket_changed |= current_bucket != (row.get('bucketId') or media_store.DEFAULT_BUCKET)
            if identity in placements and placements[identity].get('cleanup'):
                operation_status.update('正在清理照片原存储位置', completed, total)
                placements = _clean(store, identity, row, placements, verified=True)
            completed += count
        except Exception as error:
            print(f'  [ MEDIA ] 相册图片同步待重试 | {error}')
            pending += count
        finally:
            operation_status.update('正在核对相册同步结果', completed, total)
    if bucket_changed:
        photos.rebuild_cache()
    return {'completed': completed, 'pending': pending}
