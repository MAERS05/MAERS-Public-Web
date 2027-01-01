"""媒体同步任务：持久化待办、共享写锁和可重试回执，避免加锁后重新公开。"""

import hashlib
import json
import os
import time
from botocore.exceptions import BotoCoreError, ClientError
from . import local_media, storage, storage_journal, media_store, operation_status


def _path():
    return os.path.join(storage_journal.local_root(), 'media-outbox.json')


def _cover_receipts_path():
    return os.path.join(storage_journal.local_root(), 'media-cover-receipts.json')


def load_cover_receipts():
    try:
        with open(_cover_receipts_path(), encoding='utf-8') as source:
            receipts = json.load(source)
    except (OSError, ValueError):
        return {}
    return receipts if isinstance(receipts, dict) else {}


def save_cover_receipts(receipts):
    storage.write_json(_cover_receipts_path(), {key: value for key, value in receipts.items() if value})


def _cover_location(store, key, bucket_id):
    target, remote_key = store.photo_location('public', key, bucket_id)
    return [*target, remote_key]


def cover_is_current(store, key, receipt):
    if not isinstance(receipt, dict) or not receipt.get('revision'):
        return False
    try:
        bucket_id = store.bucket_id(key)
        location = _cover_location(store, key, bucket_id)
        if location != receipt.get('location'):
            return False
        with open(local_media.path(key), 'rb') as source:
            if storage_journal.stream_digest(source) != receipt.get('sha256'):
                return False
        head = store._object_request('head_object', 'public', key, bucket_id=bucket_id)
        return store.object_revision(head) == receipt['revision']
    except (OSError, KeyError, ValueError, RuntimeError, BotoCoreError, ClientError):
        return False


def pending():
    if not os.path.isfile(_path()):
        return []
    with open(_path(), encoding='utf-8') as source:
        jobs = json.load(source)
    if not isinstance(jobs, list):
        raise ValueError('Invalid media outbox; restore it before modifying media')
    return jobs


def drafts(keys):
    keys = set(keys)
    return {job['key']: job for job in pending() if job.get('deferred') and job['key'] in keys} if keys else {}


def check_target(store, job, *, check_bucket=True):
    if job['backend'] != store.identity():
        raise ValueError('图片待办的媒体存储已变更，请恢复原配置')
    if check_bucket and job.get('bucketId') and store.bucket_target(job['bucketId']) != job.get('bucketTarget'):
        raise ValueError('图片待办的桶组已变更，请恢复原配置')


@storage.serialized
def cancel(keys):
    keys = set(keys)
    jobs = pending()
    kept = [job for job in jobs if job['key'] not in keys]
    if len(kept) != len(jobs):
        storage.write_json(_path(), kept)


@storage.serialized
def enqueue(action, key, bucket_id=None, *, deferred=False, store=None, scope='public'):
    media_store._key(key)
    jobs = pending()
    if not deferred and action != 'delete' and any(job['key'] == key and job.get('deferred') for job in jobs):
        return
    try:
        store = store or media_store.get_store()
        identity = store.identity()
        target = store.bucket_target(bucket_id) if bucket_id else None
    except Exception:
        if action == 'delete' or bucket_id:
            raise
        # 尚未发生远端写入的本地新图可等待配置修复；首次执行前再固定目标。
        identity = None
    job = {'action': action, 'key': key, 'backend': identity, 'created': time.time()}
    if bucket_id:
        job.update(bucketId=bucket_id, bucketTarget=target)
    if deferred:
        job['deferred'] = True
    if action == 'delete' and scope != 'public':
        job['scope'] = scope
    jobs = [entry for entry in jobs if entry['key'] != key]
    jobs.append(job)
    storage.write_json(_path(), jobs)


@storage.serialized
def submit(action, keys, *, bucket_id=None):
    keys = [keys] if isinstance(keys, str) else list(dict.fromkeys(keys))
    for key in keys:
        enqueue(action, key, bucket_id)
    return retry(keys)


@storage.serialized
def retry(keys=None, *, for_publish=False, store=None, cover_receipts=None):
    """逐项确认并移除成功待办，失败或中断后从剩余队列继续。"""
    jobs, remaining, done = pending(), [], 0
    keys = None if keys is None else set(keys)

    def selected(job):
        return (keys is None or job['key'] in keys) and (for_publish or not job.get('deferred'))

    def save_pending(position):
        storage.write_json(_path(), remaining + jobs[position:])

    total = sum(selected(job) for job in jobs)
    private = local_media.private_keys() if total else {}
    from . import category_photo_storage
    held = category_photo_storage.held_keys() if total else set()
    for position, job in enumerate(jobs):
        if not selected(job) or operation_status.storage_pause_requested():
            remaining.append(job)
            continue
        try:
            operation_status.update('正在同步图片', done, total)
            store = store or media_store.get_store()
            if job['backend'] is None:
                job['backend'] = store.identity()
                save_pending(position)
            key = job['key']
            is_cover = (job['action'] == 'ensure' and job.get('deferred')
                        and cover_receipts is not None and key in cover_receipts)
            check_target(store, job, check_bucket=not is_cover)
            if job['action'] in ('upload', 'ensure') and (
                    job['key'] in held or local_media.is_private(job['key'], private)):
                raise ValueError('私密图片不能同步到公开桶')
            receipt = None
            if job['action'] in ('upload', 'ensure'):
                from .photos import media_path
                if is_cover:
                    receipt = _publish_cover(store, key, media_path(key), cover_receipts[key])
                else:
                    if job.get('bucketId'):
                        store.claim_bucket(key, job['bucketId'])
                    if job.get('deferred'):
                        _publish_draft(store, 'public', key, media_path(key))
                    elif job['action'] == 'upload' or not store.exists('public', key):
                        with open(media_path(key), 'rb') as source:
                            store.write('public', key, source.read())
            elif job['action'] == 'delete':
                expected = job.get('bucketId')
                scope = job.get('scope', 'public')
                if not expected or store.bucket_id(job['key']) == expected:
                    store.delete(scope, job['key'])
                elif store.exists(scope, job['key']) or store.exists(scope, job['key'], bucket_id=expected):
                    raise RuntimeError('File bucket could not be confirmed for deletion')
            else:
                raise ValueError('Invalid media task')
            if is_cover and receipt != cover_receipts[key]:
                with storage.transaction():
                    save_cover_receipts({**cover_receipts, key: receipt})
                    save_pending(position + 1)
                cover_receipts[key] = receipt
            else:
                save_pending(position + 1)
            done += 1
            operation_status.update('正在同步图片', done, total)
        except Exception as error:
            print(f"  [ MEDIA ] ⚠️ 同步未完成，待办已保留 | Synchronization pending: {error}")
            remaining.append(job)
    failed = total - done if for_publish else sum(not job.get('deferred') for job in remaining)
    return {'state': 'pending' if failed else 'complete', 'completed': done, 'pending': failed}


def _publish_draft(store, scope, key, path):
    with open(path, 'rb') as source:
        data = source.read()
    # 避免发布重试为同一张图片额外创建 B2 文件版本。
    if not store.exists(scope, key) or store.read(scope, key) != data:
        store.write(scope, key, data)


def _publish_cover(store, key, path, receipt):
    with open(path, 'rb') as source:
        data = source.read()
    bucket = store.bucket_id(key)
    if bucket == media_store.DEFAULT_BUCKET:
        destination = store.write_buckets['public_photo']
        if destination != bucket:
            previously_published = (isinstance(receipt, dict) and
                                    receipt.get('location') == _cover_location(store, key, bucket))
            if not previously_published and not store.exists('public', key, bucket_id=bucket):
                store.claim_bucket(key, destination)
                bucket = destination
    try:
        current, revision = store.read('public', key, bucket_id=bucket, with_revision=True)
    except FileNotFoundError:
        current, revision = None, None
    if current != data:
        revision = store.write('public', key, data, bucket_id=bucket, with_revision=True)
    if revision:
        return {'location': _cover_location(store, key, bucket),
                'sha256': hashlib.sha256(data).hexdigest(), 'revision': revision}
