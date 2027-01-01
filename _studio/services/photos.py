"""
图库业务入口：协调上传、去重、删除、标签及云端登记；路径、图像处理与索引各自封装。
"""

from __future__ import annotations
from .contracts import JsonObject, Query, Response

import os
import sys
import time
import hashlib
import json
import uuid
import functools
import re
from contextlib import closing
from datetime import timezone
from . import local_media, storage, operation_status, photo_paths, photo_images, relay_media, resource_order
from .gallery_store import GalleryStore, PhotoEditConflict, check_photo_baseline, top_order
from .media_text import MARKDOWN_LIMIT, valid_markdown
from . import validation

# 确保控制台支持 UTF-8 打印 emoji，防止 Windows GBK 环境抛出 UnicodeEncodeError
if hasattr(sys.stdout, 'reconfigure'):
    try:
        sys.stdout.reconfigure(encoding='utf-8', errors='replace')
    except (OSError, ValueError):
        pass
if hasattr(sys.stderr, 'reconfigure'):
    try:
        sys.stderr.reconfigure(encoding='utf-8', errors='replace')
    except (OSError, ValueError):
        pass

# 配置常量 
# 服务目录上一级为后端入口目录
SERVICE_DIR = os.path.dirname(os.path.abspath(__file__))
BASE_DIR = os.path.dirname(SERVICE_DIR) # _studio/
PROJECT_ROOT = os.path.dirname(BASE_DIR)
DATA_DIR = os.path.join(PROJECT_ROOT, 'data')
DB_PATH = os.path.join(DATA_DIR, 'gallery.db')

# 图片存储路径
BASE_IMAGE_DIR = photo_paths.BASE_IMAGE_DIR
THUMB_DIR = photo_paths.THUMB_DIR
PREVIEW_DIR = photo_paths.PREVIEW_DIR

# 图库 JSON 真源
GALLERY_JSON_FILE = os.path.join(DATA_DIR, 'photos-data.json')

# 测试沙盒可将该开关设为 True 以跳过对象存储同步
DISABLE_MEDIA_SYNC = False


# 外部调用仍经过图库入口；子模块不反向导入 photos。
media_component = photo_paths.media_component
normalize_media_reference = photo_paths.normalize_media_reference
media_references = photo_paths.media_references
get_exif_datetime = photo_images.get_exif_datetime
new_upload_name = photo_images.new_upload_name
open_upload_image = photo_images.open_upload_image


def media_path(key):
    return photo_paths.media_path(key, PROJECT_ROOT)


_images = photo_images.ImagePipeline(media_path)
_gallery = GalleryStore(lambda: DB_PATH, lambda: GALLERY_JSON_FILE, media_path,
                        lambda keys: photo_paths.validate_gallery_paths(keys, PROJECT_ROOT))
rebuild_cache = _gallery.rebuild_cache
get_db = _gallery.get_db
sync_gallery_js = _gallery.sync_gallery_js
read_gallery_source = _gallery._read_source

DETAIL_FIELDS = {'id', 'tags', 'previousTags', 'customMarkdown', 'previousMarkdown', 'name', 'previousName'}
_STORAGE_SUFFIX = re.compile(r'_[a-f0-9]{32}(?=\.[^.]+$|$)', re.I)

# ================= 数据库工具 =================


def gallery_operation(function):
    @functools.wraps(function)
    def wrapped(*args, **kwargs):
        with storage.LOCK:
            rebuild_cache()
            try:
                return function(*args, **kwargs)
            except Exception:
                rebuild_cache()
                raise
    return wrapped


# ================= 业务逻辑 =================

def to_web_path(path):
    return path.replace('\\', '/')


def _submit_upload(path, thumb=None, preview=None, *, bucket_id=None, defer_sync=False, photo_id=None):
    if DISABLE_MEDIA_SYNC:
        return {'state': 'disabled'}
    from . import media_jobs
    if not defer_sync and photo_id:
        from . import category_photo_storage
        defer_sync = category_photo_storage.needs_manual_sync(photo_id)
    keys = [key for key in (path, thumb, preview) if key]
    if defer_sync:
        pending = media_jobs.drafts(keys)
        for key in keys:
            if key not in pending:
                media_jobs.enqueue('ensure', key, bucket_id, deferred=True)
        return {'state': 'deferred'}
    operation_status.update('正在同步公开图片到媒体存储')
    return media_jobs.submit('upload', keys, bucket_id=bucket_id)


def _find_upload(connection, category, file_data):
    """先按整文件查重，再核对早期未建哈希的原图和手机清空定位后的副本。"""
    file_hash = hashlib.md5(file_data).hexdigest()
    row = connection.execute('SELECT * FROM photos WHERE hash=? AND category=? ORDER BY sort_order LIMIT 1',
                             (file_hash, category)).fetchone()
    if row or category != photo_paths.SHARED_ALBUM:
        return file_hash, row

    cleared = photo_images.jpeg_with_gps_cleared(file_data)
    captured = get_exif_datetime(file_data) if cleared is not None else None
    # 有拍摄时间时只用它缩小候选范围。缺少拍摄时间的 JPEG 仍可按原图字节查重。
    if cleared is not None and captured is None:
        candidates = connection.execute('SELECT * FROM photos WHERE category=?', (category,))
    else:
        candidates = connection.execute(
            "SELECT * FROM photos WHERE category=? AND (hash IS NULL OR hash='' OR created_at=?)",
            (category, captured[1] if captured else None))
    for candidate in candidates:
        path = media_path(candidate['path'])
        if not os.path.isfile(path) or os.path.getsize(path) != len(file_data):
            continue
        with open(path, 'rb') as original:
            saved = original.read()
        if saved == file_data or saved == cleared:
            return file_hash, candidate
        if cleared == file_data and photo_images.jpeg_with_gps_cleared(saved) == file_data:
            return file_hash, candidate
    return file_hash, None


def _restore_upload(row, file_data):
    name = os.path.basename(row['path'])
    _images.prepare_directories(row['category'], name)
    operation_status.update('正在恢复原图、缩略图和预览图')
    paths, _ = _images.write_upload_images(
        file_data, row['category'], name, name.lower().endswith('.avif'), is_restore=True,
        derivatives=(row['thumb'], row['preview']),
    )
    return paths


def _reuse_existing_upload(connection, row, category, need_convert, *, defer_sync=False):
    print(f"  [ PHOTOS ] ♻️  检测到重复图片 ({row['hash']}) | Duplicate found, skipping upload.")
    connection.execute("UPDATE photos SET sort_order=? WHERE id=?", (top_order(connection, category), row['id']))
    connection.commit()
    sync_gallery_js()
    path = row['path']
    if need_convert and not path.endswith('.avif') and (row['preview'] or '').endswith('.avif'):
        path = row['preview']
    return {'status': 'success', 'msg': 'duplicate_found', 'path': path,
            'id': row['id'], 'name': row['name'], 'thumb': row['thumb'],
            'preview': row['preview'], 'sync': _submit_upload(row['path'], row['thumb'], row['preview'],
                                                              bucket_id=row['bucket_id'] or None, defer_sync=defer_sync,
                                                              photo_id=row['id'])}


@gallery_operation
@storage.transactional
def handle_upload(query: Query, file_data: bytes, *, defer_sync=False) -> JsonObject:
    """处理图片上传请求"""
    operation_status.update('正在检查图片和重复文件')
    category = media_component(query.get('category', [''])[0])
    category_id = query.get('categoryId', [''])[0]
    if category_id and category != photo_paths.SHARED_ALBUM:
        raise ValueError('逻辑类别只能关联图库中的照片')
    from . import resource_categories
    import urllib.parse
    raw_name_input = urllib.parse.unquote(query.get('name', ['temp.jpg'])[0])
    ext = os.path.splitext(raw_name_input)[1].lower()
    if not ext: ext = '.jpg'
    
    need_convert = query.get('convert', [''])[0] == 'avif'

    with closing(get_db()) as conn:
        cursor = conn.cursor()

        file_hash, existing_row = _find_upload(conn, category, file_data)
    
        if existing_row and os.path.exists(media_path(existing_row['path'])):
            if category_id:
                resource_categories.add_item('photos', category_id, existing_row['id'])
            return _reuse_existing_upload(conn, existing_row, category, need_convert, defer_sync=defer_sync)

        is_restore = existing_row is not None
        if is_restore:
            safe_name = os.path.basename(existing_row['path'])
            bucket_id = existing_row['bucket_id']
            print(f"  [ PHOTOS ] ⚠️  数据库记录存在但物理文件丢失 | Repairing missing file: {existing_row['path']}")
            rel_thumb, rel_prev = _restore_upload(existing_row, file_data)
        else:
            from . import media_store
            bucket_id = '' if DISABLE_MEDIA_SYNC else media_store.write_buckets(media_store.load_config())['public_photo']
            if bucket_id == media_store.DEFAULT_BUCKET:
                bucket_id = ''
            if bucket_id:
                media_store.get_store().bucket_target(bucket_id)
            print(f"  [ PHOTOS ] 📤 上传图片中 | Uploading to category: {category}")
            new_id, safe_name, exif_timestamp = new_upload_name(file_data, ext, need_convert, query.get('dateLabel', [None])[0])

            _images.prepare_directories(category, safe_name)
            operation_status.update('正在生成缩略图和预览图')
            private = bool(category_id and any(
                row['id'] == category_id and row.get('group')
                for row in resource_categories.read_categories('photos')['categories']
            ))
            (rel_thumb, rel_prev), tags = _images.write_upload_images(
                file_data, category, safe_name, need_convert, is_restore=False,
                tag_photo=category == photo_paths.SHARED_ALBUM, private=private,
            )
        rel_path = to_web_path(f'{BASE_IMAGE_DIR}/{category}/{safe_name}')

        # 4. 插入或更新数据库
    
        new_order = top_order(conn, category)

        if is_restore:
            # 修复原记录并置顶，保持原图片 ID
            cursor.execute("UPDATE photos SET sort_order=? WHERE id=?", (new_order, existing_row['id']))
        else:
            # 优先使用拍摄时间，缺失时使用当前时间
            created_at = exif_timestamp if exif_timestamp is not None else time.time()
            cursor.execute('''
                INSERT INTO photos (id, category, name, path, thumb, preview, hash, created_at, sort_order, bucket_id, tags)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            ''', (new_id, category, safe_name, rel_path, rel_thumb, rel_prev, file_hash, created_at, new_order,
                  bucket_id, json.dumps(tags, ensure_ascii=False)))
            if category == photo_paths.SHARED_ALBUM:
                ordered = conn.execute('SELECT id FROM photos WHERE category=? ORDER BY sort_order', (category,))
                resource_order.prepend_item('photos', new_id, (row['id'] for row in ordered))
    
        conn.commit()
    
        operation_status.update('正在保存图片索引')
        sync_gallery_js()
        if category_id:
            resource_categories.add_item('photos', category_id, existing_row['id'] if is_restore else new_id)
        print(f"  [ PHOTOS ] ✅ 处理完成 | Processed: {safe_name}")

        # 同步任务先落盘，与加锁迁移共用写锁，失败时返回待同步状态。
        photo_id = existing_row['id'] if is_restore else new_id
        sync = _submit_upload(rel_path, rel_thumb, rel_prev, bucket_id=bucket_id or None,
                              defer_sync=defer_sync, photo_id=photo_id)

        return {
            "status": "success",
            "id": photo_id,
            "sync": sync,
            "path": rel_path,
            "name": existing_row['name'] if is_restore else safe_name,
            "thumb": rel_thumb,
            "preview": rel_prev,
            **({'bucketId': bucket_id} if bucket_id else {})
        }

@gallery_operation
@storage.transactional
def handle_delete(body: JsonObject) -> JsonObject:
    """删除图库记录与三级文件，远端删除留待本地事务提交后执行。"""
    target_path = body.get('path')
    media_path(target_path)
    print(f"  [ PHOTOS ] 🗑️  请求删除文件 | Request delete: {target_path}")
    with closing(get_db()) as connection, connection:
        row = connection.execute("SELECT * FROM photos WHERE path=?", (target_path,)).fetchone()
        if not row:
            return {}
        keys = dict.fromkeys(row[field] for field in ('path', 'thumb', 'preview') if row[field])
        if not DISABLE_MEDIA_SYNC:
            from . import category_photo_storage, media_jobs
            scope = category_photo_storage.published_scope(row['id'])
            for key in keys:
                media_jobs.enqueue('delete', key, row['bucket_id'] or None, scope=scope)
        for key in keys:
            storage.remove(media_path(key))
        connection.execute("DELETE FROM photos WHERE id=?", (row['id'],))
        if row['category'] == photo_paths.SHARED_ALBUM:
            from . import resource_categories
            resource_categories.remove_photo_item(row['id'])
    sync_gallery_js()

    result = {}
    if not DISABLE_MEDIA_SYNC:
        storage.on_commit(lambda: result.update(sync=media_jobs.retry(keys)))
    return result

def delete_by_id(photo_id: str) -> JsonObject:
    """按图库 ID 定位原图，沿用原有三级文件删除流程。"""
    with closing(get_db()) as connection:
        row = connection.execute('SELECT path FROM photos WHERE id=?', (photo_id,)).fetchone()
    if row is None:
        raise ValueError('未找到这张图片，请刷新相册后重试。')
    return handle_delete({'path': row['path']})


def display_name(name):
    """与前端的 photoDisplayName 一致，旧版文件名中的唯一编号不参与展示和重名判断。"""
    return _STORAGE_SUFFIX.sub('', name)


def photo_name_baseline(row, previous):
    """待合并的上传草稿只知道原图文件名，允许它匹配本机刚生成的默认名称。"""
    if (previous != row['name'] and previous == os.path.basename(row['path'])
            and row['name'] == registered_photo_name(row['created_at'], row['path'])):
        return row['name']
    return previous


def _edited_name(connection, row, name, previous):
    if row['category'] != photo_paths.SHARED_ALBUM:
        raise ValueError('只有图库中的照片可以修改名称')
    stem, extension = os.path.splitext(name)
    if (extension.lower() not in photo_paths.IMAGE_EXTENSIONS
            or extension.lower() != os.path.splitext(row['path'])[1].lower()):
        raise ValueError('图片名称须保留原扩展名')
    photo_images.parse_photo_label(stem)
    name = stem + extension.lower()
    current = display_name(row['name']).casefold()
    if name == current:
        return row['name']
    baseline = photo_name_baseline(row, previous).casefold()
    if baseline not in (row['name'].casefold(), current):
        raise PhotoEditConflict('图片名称已在别处修改，请刷新后再编辑。')
    others = connection.execute('SELECT name FROM photos WHERE category=? AND id<>?',
                                (photo_paths.SHARED_ALBUM, row['id']))
    if any(display_name(other['name']).casefold() == name for other in others):
        raise PhotoEditConflict('图库中已有同名照片，请换一个时间。')
    return name


@gallery_operation
@storage.transactional
def update_tags(photo_id: str, tags: list[str] | None, *, previous_tags: list[str] | None = None,
                custom_markdown: str | None = None, previous_markdown: str | None = None,
                name: str | None = None, previous_name: str | None = None) -> bool:
    """在同一个写锁内核对基线并保存图片名称、标签和想法。"""
    if not photo_id:
        raise ValueError("Photo ID is required")
        
    with closing(get_db()) as connection, connection:
        row = connection.execute("SELECT * FROM photos WHERE id=?", (photo_id,)).fetchone()
        if not row:
            raise ValueError(f"Photo not found: {photo_id}")
        if name is not None:
            if not isinstance(previous_name, str) or not previous_name:
                raise ValueError('请提供修改前的图片名称')
            name = _edited_name(connection, row, name, previous_name)
        if previous_tags is not None:
            current_tags = json.loads(row['tags'])
            validation.strings(current_tags)
            check_photo_baseline(current_tags, tags, previous_tags)
        current_markdown = row['custom_markdown']
        if custom_markdown is not None:
            check_photo_baseline(current_markdown, custom_markdown, previous_markdown)
        values = (row['name'] if name is None else name,
                  row['tags'] if tags is None else json.dumps(tags, ensure_ascii=False),
                  current_markdown if custom_markdown is None else custom_markdown)
        if values == (row['name'], row['tags'], current_markdown):
            return True
        storage.on_rollback(rebuild_cache)
        connection.execute("UPDATE photos SET name=?, tags=?, custom_markdown=? WHERE id=?", (*values, photo_id))

    sync_gallery_js()
    return True


def edit_details(body: JsonObject) -> Response:
    """本机编辑与云端合并共用的照片详情更新。"""
    validation.fields(id=str)(body)
    if not {'tags', 'name', 'customMarkdown'}.intersection(body):
        raise ValueError('请提供需要修改的照片资料')
    if 'tags' in body or 'previousTags' in body:
        validation.tags(body)
    if 'previousTags' in body:
        validation.strings(body['previousTags'])
    if 'name' in body or 'previousName' in body:
        validation.fields(name=str, previousName=str)(body)
    markdown, previous = body.get('customMarkdown'), body.get('previousMarkdown')
    if 'customMarkdown' in body or 'previousMarkdown' in body:
        if not valid_markdown(markdown) or not valid_markdown(previous):
            raise ValueError(f'想法须为文本，最多 {MARKDOWN_LIMIT} 字')
        markdown = markdown if markdown.strip() else ''
        previous = previous if previous.strip() else ''
    try:
        update_tags(body['id'], body.get('tags'), previous_tags=body.get('previousTags'),
                    custom_markdown=markdown, previous_markdown=previous,
                    name=body.get('name'), previous_name=body.get('previousName'))
    except PhotoEditConflict as error:
        return 409, {'error': str(error) or '照片资料已在别处更新，请刷新后台后再编辑。'}
    return 200, {'status': 'success'}


def album_rows(gallery=None):
    """共享图库的有效条目，与类别和标签管理使用同一范围。"""
    if gallery is None:
        gallery = read_gallery_source()
    private = local_media.private_keys()
    for row in gallery.get(photo_paths.SHARED_ALBUM, []):
        if not any(local_media.is_private(row.get(field, ''), private) for field in ('path', 'thumb', 'preview')):
            yield row


@storage.serialized
def transform_album_tags(transform, members=None):
    gallery = read_gallery_source()
    changed = 0
    for row in album_rows(gallery):
        if members is not None and row['id'] not in members:
            continue
        tags = transform(row['tags'])
        if tags != row['tags']:
            row['tags'] = tags
            if row.get('autoLocation') not in tags:
                row.pop('autoLocation', None)
            changed += 1
    if changed:
        storage.write_json(GALLERY_JSON_FILE, gallery)
        storage.on_commit(rebuild_cache)
    return changed


def _registered_derivative_stem(path, category, name):
    """衍生图沿用原图主文件名，同名冲突使用完整路径摘要。"""
    fallback = hashlib.sha256(path.encode('utf-8')).hexdigest()
    stem = os.path.splitext(name)[0]

    thumb = f'{THUMB_DIR}/{category}/{stem}.webp'
    preview = f'{PREVIEW_DIR}/{category}/{stem}.avif'
    with closing(get_db()) as connection:
        collision = connection.execute(
            'SELECT 1 FROM photos WHERE thumb=? COLLATE NOCASE OR preview=? COLLATE NOCASE LIMIT 1',
            (thumb, preview)).fetchone()
    if collision or any(os.path.exists(media_path(key)) for key in (thumb, preview)):
        return fallback
    return stem


def _save_registered_photo(record, image, photo_id=None, *, private=False):
    """新图片按当前草稿身份写入索引。重放由草稿回执处理。"""
    with closing(get_db()) as connection, connection:
        record['id'] = photo_id or str(uuid.uuid4())
        record['sort_order'] = top_order(connection, record['category'])
        record['auto_location'] = None
        if record['category'] == photo_paths.SHARED_ALBUM:
            from .photo_metrics import upload_tags
            record['tags'], record['auto_location'] = upload_tags(image, record['tags'], private=private)
        record['tags'] = json.dumps(record['tags'], ensure_ascii=False)
        connection.execute('''INSERT INTO photos
            (id, category, name, path, thumb, preview, hash, created_at, sort_order, tags, bucket_id, auto_location)
            VALUES (:id, :category, :name, :path, :thumb, :preview, :hash, :created_at, :sort_order, :tags, :bucket_id,
                    :auto_location)''', record)
        if record['category'] == photo_paths.SHARED_ALBUM:
            ordered = connection.execute('SELECT id FROM photos WHERE category=? ORDER BY sort_order', (record['category'],))
            resource_order.prepend_item('photos', record['id'], (row['id'] for row in ordered))
        return record['id']


def registered_photo_name(timestamp, storage_name):
    """云端入库沿用本地上传的展示名：拍摄时间_时分秒加实际格式扩展名。"""
    extension = os.path.splitext(storage_name)[1].lower()
    return photo_images.photo_time_label(timestamp) + extension


def _cloud_upload_time(storage_name):
    timestamp = relay_media.draft_timestamp()
    if timestamp is not None:
        return timestamp
    # 旧客户端没有提交草稿时间，公开图片的 Worker 存储名包含 UTC 上传时间。
    if re.fullmatch(r'[0-9]{8}_[0-9]{6}_[a-f0-9]{32}\.[a-z0-9]+', storage_name, re.I):
        try:
            return photo_images.parse_photo_label(storage_name[:15]).replace(tzinfo=timezone.utc).timestamp()
        except ValueError:
            pass
    return time.time()


_UUID_PHOTO_NAME = re.compile(
    r'^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.[A-Za-z0-9]+$', re.I)


@storage.serialized
def prepare_gallery():
    """启动时只读取一次图库，旧版名称迁移和缓存校验使用同一份数据。"""
    gallery = read_gallery_source()
    normalize_legacy_cloud_photo_names(gallery)
    _gallery.ensure_cache(gallery)


@storage.serialized
def normalize_legacy_cloud_photo_names(gallery=None):
    """旧版云端登记曾把 UUID 存储名显示为名称；按已保存的拍摄时间恢复统一展示名。"""
    if gallery is None:
        gallery = read_gallery_source()
    changed = 0
    for row in gallery.get(photo_paths.SHARED_ALBUM, []):
        name, timestamp = row.get('name'), row.get('created_at')
        if (not isinstance(name, str) or not _UUID_PHOTO_NAME.fullmatch(name)
                or os.path.basename(row.get('path', '')) != name
                or type(timestamp) not in (int, float)):
            continue
        try:
            row['name'] = registered_photo_name(timestamp, name)
        except (OverflowError, OSError, ValueError):
            continue
        changed += 1
    if changed:
        storage.write_json(GALLERY_JSON_FILE, gallery)
    return changed


def _reuse_registered_photo(row, file_data, category_id, group):
    from . import category_photo_storage, resource_categories

    private = local_media.private_keys()
    keys = (row['path'], row['thumb'], row['preview'])
    if (any(local_media.is_private(key, private) for key in keys)
            or not category_photo_storage.can_reuse_in_album(row['id'], group)):
        raise relay_media.RelayMediaError('相同照片已在其他权限范围内，请在电脑端核对相册权限后再合并。', status=409)
    if not os.path.isfile(media_path(row['path'])):
        thumb, preview = _restore_upload(row, file_data)
        _submit_upload(row['path'], thumb, preview, bucket_id=row['bucket_id'] or None, defer_sync=True,
                       photo_id=row['id'])
    if category_id:
        resource_categories.add_item('photos', category_id, row['id'])
    return {'status': 'success', 'msg': 'duplicate_found', 'id': row['id'], 'name': row['name'],
            'path': row['path'], 'thumb': row['thumb'], 'preview': row['preview']}


@gallery_operation
@storage.transactional
def register_photo(body: JsonObject, *, photo_id=None, category_id=None, group=None) -> JsonObject:
    """登记原图并生成衍生图。KV 草稿在本机入库，正式存储留到 Git 发布。"""
    validation.fields(category=str, path=str, name=str)(body)
    category = media_component(body['category'])
    safe_name = media_component(body['name'])
    raw_path = body['path']

    rel_path = to_web_path(f"{BASE_IMAGE_DIR}/{category}/{safe_name}")
    from . import media_store, media_jobs
    if local_media.is_private(rel_path):
        raise ValueError('图片已设为私密，请先解除私密状态再登记为公开图片')
    expected = f'{BASE_IMAGE_DIR}/_cloud_private/{safe_name}' if group else rel_path
    if raw_path != expected:
        raise ValueError('图片路径与分类或文件名不一致')
    if not relay_media.active():
        raise ValueError('图片登记须通过同步草稿合并')
    with closing(get_db()) as db:
        if db.execute('SELECT 1 FROM photos WHERE id=? OR path=? COLLATE NOCASE', (photo_id, rel_path)).fetchone():
            raise ValueError('照片编号或文件名已使用，请核对草稿')
    operation_status.update('正在拉取云端原图并校验')
    try:
        store = media_store.get_store()
    except ValueError as error:
        raise relay_media.RelayMediaError('本机媒体存储配置无效，请检查存储设置后重试') from error
    draft = relay_media.read(raw_path, group) if group else relay_media.read(raw_path)
    if draft is None:
        raise relay_media.RelayMediaError(relay_media.MISSING, code='draft_image_missing')
    draft.check_bucket(store)
    assigned = draft.bucket_id
    bucket_id = '' if assigned == media_store.DEFAULT_BUCKET else assigned

    save_path = media_path(rel_path)
    file_data = draft.data
    if not photo_images.HAS_PIL:
        raise RuntimeError('Pillow is required to register cloud images')
    with closing(get_db()) as db:
        file_hash, existing = _find_upload(db, category, file_data)
    if existing and category == photo_paths.SHARED_ALBUM:
        return _reuse_registered_photo(existing, file_data, category_id, group)
    exif_info = get_exif_datetime(file_data)
    created_at = exif_info[1] if exif_info else _cloud_upload_time(safe_name)
    derived_stem = _registered_derivative_stem(rel_path, category, safe_name)
    stored_name = registered_photo_name(created_at, safe_name)
    try:
        image = open_upload_image(file_data)
    except photo_images.ImageDecodeError as error:
        raise relay_media.RelayMediaError(str(error), status=400, code='draft_image_decode_failed') from error
    with image:
        _images.prepare_directories(category, safe_name)
        storage.write_bytes(save_path, file_data)
        operation_status.update('正在生成缩略图和预览图')
        rel_thumb, rel_prev = _images.generate_derivatives(image, category, derived_stem)

        photo_id = _save_registered_photo({
            'category': category, 'name': stored_name, 'path': rel_path, 'thumb': rel_thumb, 'preview': rel_prev,
            'hash': file_hash, 'created_at': created_at, 'tags': [], 'bucket_id': bucket_id,
        }, image, photo_id, private=bool(group))

    sync_gallery_js()
    if category_id:
        from . import resource_categories
        resource_categories.add_item('photos', category_id, photo_id)
    for key in (rel_path, rel_thumb, rel_prev):
        media_jobs.enqueue('ensure', key, assigned, deferred=True, store=store)
    sync = {'state': 'deferred'}
    print(f"  [ PHOTOS ] ✅ 图片已登记入库: {safe_name}")

    return {
        "status": "success",
        "id": photo_id,
        "path": rel_path,
        "name": stored_name,
        "thumb": rel_thumb,
        "preview": rel_prev,
        "sync": sync,
        **({'bucketId': bucket_id} if bucket_id else {})
    }
