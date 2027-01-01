"""Apply public resource edits from the relay through the existing local writers."""
import hashlib
import json
import re
from contextlib import closing
from urllib.parse import urlsplit

from . import (category_covers, cms, cms_covers, cms_editor, cms_nodes, cms_store, local_av, media_jobs, media_store, music, music_api, musicdl_catalog, relay_media,
               operation_status, photo_paths, photos, radio_catalog, resource_categories, space, storage, tmdb_admin,
               validation, work_catalog, ytdlp)


def _conflict():
    return 409, {'error': '这项资源在电脑端已有更新，请发布电脑端资料后重新编辑。', 'code': 'cloud_resource_conflict'}


def _remote_media(path, label):
    data = relay_media.read_media(path)
    if data is None:
        raise relay_media.RelayMediaError(
            f'云端{label}草稿暂不可用，请稍后重试，已过期则需重新上传', code='draft_media_missing')
    return data


def _matches(current, previous, changes):
    return all(current.get(field) == value or current.get(field) == previous.get(field)
               for field, value in changes.items())


def _work(scope, identity, create, changes, previous):
    if create and set(changes) == {'title', 'tmdb'} and scope == 'videos':
        return tmdb_admin.save({'id': identity, 'create': True, 'title': changes['title'],
                                'item': changes['tmdb'], 'coverMode': 'keep', 'importTags': True, 'previous': None})
    if create and set(changes) == {'title', 'catalogSource'}:
        item = changes['catalogSource']
        if not isinstance(item, dict) or not isinstance(item.get('provider'), str):
            raise ValueError('查询来源资料格式不正确')
        provider = item['provider']
        if provider not in work_catalog.PROVIDERS or (provider != 'neodb' and work_catalog.SOURCE_MODULES[provider] != scope):
            raise ValueError('来源资料与收藏分类不匹配')
        body = {'id': identity, 'create': True, 'title': changes['title'], 'item': item,
                'coverMode': 'keep', 'previous': None}
        if provider == 'neodb':
            body['module'] = scope
        return work_catalog._save(provider, body, defer_cover_sync=True)
    if set(changes) - {'title', 'tags', 'content', 'coverImage'}:
        raise ValueError('作品草稿包含不支持的字段')
    if any(field in changes and not isinstance(changes[field], str) for field in ('content', 'coverImage')):
        raise ValueError('正文和封面必须是文本')
    current = None
    if not create:
        current = cms_editor.document(scope, identity)
        base = {**current, 'coverVersion': hashlib.sha256(current['coverImage'].encode()).hexdigest()}
        for field, value in changes.items():
            version = {'content': 'revision', 'coverImage': 'coverVersion'}.get(field, field)
            if current[field] != value and base[version] != previous.get(version):
                return _conflict()
    images = set(photos.media_references(changes.get('content') or ''))
    if changes.get('coverImage'):
        images.add(changes['coverImage'])
    cms_covers.restore_relay_attachments(images)
    return cms_editor.save(scope, {'id': identity, 'create': create, 'data': changes, 'previous': current})


def _website(identity, create, changes, previous):
    snapshot = space.bookmarks()
    entry = space.find_bookmark(snapshot['root'], identity)
    if create and entry:
        return _conflict()
    if not create:
        if entry is None:
            return 404, {'error': '找不到这个网站。'}
        current = {field: entry[field] for field in ('name', 'url', 'icon', 'tags', 'content')}
        if not set(changes) <= current.keys():
            raise ValueError('网站草稿包含不支持的字段')
        if not _matches(current, previous, changes):
            return _conflict()
        changes = {**current, **changes}
    return space.change_bookmark({'id': identity, 'action': 'create' if create else 'update',
                                  'revision': snapshot['revision'], 'data': changes})


def _notes(changes):
    if not changes or set(changes) - {'tags', 'customMarkdown'}:
        raise ValueError('资源草稿只支持更新标签和自定义内容')
    if 'tags' in changes and not musicdl_catalog._valid_tags(changes['tags']):
        raise ValueError('最多添加 100 个标签，每个标签不超过 64 字')
    if 'customMarkdown' in changes and not musicdl_catalog.valid_markdown(changes['customMarkdown']):
        raise ValueError('自定义文本最多 120000 字')


def _track(identity, create, changes, previous):
    current = next((row for row in musicdl_catalog.tracks()['tracks'] if row['id'] == identity), None)
    if create:
        if current:
            return _conflict()
        if 'media' in changes:
            if not relay_media.active() or set(changes) - {'title', 'artist', 'album', 'cover', 'media'}:
                raise ValueError('本地音频草稿格式不正确')
            if not identity.startswith('local:'):
                raise ValueError('本地音频编号无效')
            audio_id = identity.split(':', 1)[1]
            media = changes.get('media')
            if not isinstance(media, str) or not local_av.media_reference('audio', media, audio_id):
                raise ValueError('音频文件路径无效')
            cover = changes.get('cover') or ''
            if not isinstance(cover, str) or (cover and not local_av.cover_reference('audio', media, cover)):
                raise ValueError('音频封面路径无效')
            title, artist, album = (changes.get(key) for key in ('title', 'artist', 'album'))
            if (not all(isinstance(value, str) for value in (title, artist, album)) or not title.strip()
                    or len(title) > 300 or len(artist) > 500 or len(album) > 300):
                raise ValueError('音频资料格式不正确')
            data = _remote_media(media, '音频')
            cover_data = _remote_media(cover, '音频封面') if cover else b''
            entry = {'title': title, 'artist': artist, 'album': album, 'media': media}
            if cover:
                entry['cover'] = cover
            return 200, local_av.receive_remote('audio', audio_id, entry, data, cover_data)
        # Cloud drafts carry the tags shown when collected, including later edits' baseline.
        return 200, musicdl_catalog.save_track({'item': {**changes, 'id': identity}}, auto_tag=False)
    _notes(changes)
    body = {'id': identity, 'tags': changes.get('tags', previous.get('tags', [])),
            'previousTags': previous.get('tags', [])}
    if 'tags' not in changes and current:
        body.update(tags=current.get('tags', []), previousTags=current.get('tags', []))
    if 'customMarkdown' in changes:
        body.update(customMarkdown=changes['customMarkdown'], previousMarkdown=previous.get('customMarkdown', ''))
    return musicdl_catalog.update_track_tags(body)


def _video(identity, create, changes, previous):
    if create:
        if 'media' in changes:
            if not relay_media.active() or set(changes) - {'title', 'media', 'cover', 'tags', 'customMarkdown'}:
                raise ValueError('本地视频草稿格式不正确')
            title = changes.get('title')
            if not isinstance(title, str) or not 0 < len(title.strip()) <= 500:
                raise ValueError('请填写不超过 500 字的标题')
            media = changes.get('media')
            if not isinstance(media, str) or not local_av.media_reference('video', media) or identity != media:
                raise ValueError('视频文件路径无效')
            cover = changes.get('cover') or ''
            if not isinstance(cover, str) or (cover and not local_av.cover_reference('video', media, cover)):
                raise ValueError('视频封面路径无效')
            if changes.get('tags'):
                raise ValueError('本地视频草稿不支持初始标签')
            custom = changes.get('customMarkdown', '')
            if not isinstance(custom, str) or not musicdl_catalog.valid_markdown(custom):
                raise ValueError('视频简介格式不正确')
            video_id = media.split('/', 1)[1].split('.', 1)[0]
            data = _remote_media(media, '视频')
            cover_data = _remote_media(cover, '视频封面') if cover else b''
            entry = {'title': title.strip(), 'media': media}
            if cover:
                entry['cover'] = cover
            if custom:
                entry['description'] = custom
            return 200, local_av.receive_remote('video', video_id, entry, data, cover_data)
        if set(changes) - {'cover', 'duration'} != {'url', 'title', 'tags', 'customMarkdown'} or not isinstance(changes['url'], str):
            raise ValueError('视频草稿格式不正确')
        title = changes['title']
        if not isinstance(title, str) or not 0 < len(title.strip()) <= 500:
            raise ValueError('请填写不超过 500 字的标题')
        notes = {field: changes[field] for field in ('tags', 'customMarkdown')}
        _notes(notes)
        url = changes['url'].strip()
        parsed = urlsplit(url)
        bvid = re.fullmatch(r'/video/(BV[0-9A-Za-z]{10})/?', parsed.path)
        if (parsed.scheme in ('http', 'https') and parsed.hostname in ('bilibili.com', 'www.bilibili.com', 'm.bilibili.com')
                and not parsed.username and not parsed.password and bvid and music_api.is_bvid(bvid[1])):
            source = {'bvid': bvid[1]}
            cover = music_api.cover_url(changes.get('cover'))
        elif canonical := ytdlp.video_url(url):
            source = {'url': canonical}
            cover = ytdlp.cover_url(changes.get('cover'), canonical)
        else:
            raise ValueError('请填写哔哩哔哩、YouTube 或抖音的视频链接')
        if changes.get('cover') and not cover:
            raise ValueError('请选择有效的视频封面地址')
        if cover:
            source['cover'] = cover
        if duration := ytdlp.duration_seconds(changes.get('duration')):
            source['duration'] = duration
        result = music._append_video({'title': title.strip(), **source, **notes})
        return (200, result) if result['saved'] else _conflict()
    _notes(changes)
    snapshot = music.bili_videos()
    matches = [row for row in snapshot['videos']
               if next((row[key] for key in ('bvid', 'url', 'media') if key in row), None) == previous.get('source')]
    if len(matches) != 1:
        return 409, {'error': '视频位置已更新或存在重复，请发布电脑端资料后重新编辑。'}
    row = matches[0]
    if not _matches({'tags': row['tags'], 'customMarkdown': row.get('customMarkdown', '')}, previous, changes):
        return _conflict()
    return music.update_bili_video_tags({'id': row['id'], 'revision': snapshot['revision'], 'tags': row['tags'], **changes})


def _radio(identity, create, changes, previous):
    if create:
        local_create = changes.get('source') == 'local'
        required = {'kind', 'source', 'item'}
        fields = set(changes) - {'categoryId'} if local_create else set(changes)
        if fields != (required if local_create else required | {'episodeSelection'}):
            raise ValueError('节目草稿格式不正确')
        if local_create:
            if not relay_media.active():
                raise ValueError('本地节目草稿需要通过同步合并')
            show = changes.get('item')
            if not isinstance(show, dict):
                raise ValueError('本地节目草稿格式不正确')
            show_id = show.get('id')
            if (not isinstance(show_id, str) or not show_id.startswith('podcast:local:')
                    or show_id != identity):
                raise ValueError('本地节目编号无效')
            radio_id = show_id.removeprefix('podcast:local:')
            episodes = show.get('episodes')
            if not isinstance(episodes, list) or not episodes or not isinstance(episodes[0], dict):
                raise ValueError('本地节目单集格式不正确')
            episode = episodes[0]
            audio = episode.get('audioUrl')
            if not isinstance(audio, str) or not audio.startswith('library/'):
                raise ValueError('本地节目音频路径无效')
            media = audio.removeprefix('library/')
            if not local_av.media_reference('audio', media, radio_id):
                raise ValueError('本地节目音频路径无效')
            cover = show.get('cover') or ''
            if not isinstance(cover, str) or (cover and not local_av.cover_reference('audio', media, cover)):
                raise ValueError('本地节目封面路径无效')
            channel, author = show.get('title'), show.get('author', '')
            title = episode.get('title', channel)
            if not isinstance(title, str) or not 0 < len(title.strip()) <= 300:
                raise ValueError('请填写不超过 300 字的单集名称')
            if not isinstance(channel, str) or not 0 < len(channel.strip()) <= 300:
                raise ValueError('请填写不超过 300 字的频道')
            if not isinstance(author, str) or len(author) > 500:
                raise ValueError('节目作者格式不正确')
            custom = show.get('customMarkdown', '')
            if not isinstance(custom, str) or not musicdl_catalog.valid_markdown(custom):
                raise ValueError('节目自定义文本格式不正确')
            data = _remote_media(media, '节目音频')
            cover_data = _remote_media(cover, '节目封面') if cover else b''
            entry = {'title': title.strip(), 'channel': channel.strip(), 'author': author, 'media': media}
            if cover:
                entry['cover'] = cover
            category_id = changes.get('categoryId')
            if category_id is not None and (not isinstance(category_id, str) or not re.fullmatch(r'[0-9a-f]{32}', category_id)):
                raise ValueError('节目类别编号无效')
            if category_id:
                entry['categoryId'] = category_id
            return 200, local_av.receive_remote('radio', radio_id, entry, data, cover_data)
        # 收录草稿固定单集，合并时用来源复核 ID，确保后续类别操作引用相同条目。
        item = changes['item']
        if not isinstance(item, dict) or item.get('id') != identity or not isinstance(changes['episodeSelection'], dict):
            raise ValueError('节目草稿编号不正确')
        return radio_catalog.handle(lambda body: radio_catalog.collect(body, auto_tag=False, draft_id=identity), changes)
    current = next((row for row in radio_catalog.library()['shows'] if row['id'] == identity), None)
    if not current:
        return 404, {'error': '找不到这个节目。'}
    if 'title' in changes and current['source'] != 'local':
        raise ValueError('频道由来源提供')
    notes = {field: value for field, value in changes.items() if field != 'title'}
    if notes:
        _notes(notes)
    baseline = {'tags': current.get('tags', []), 'customMarkdown': current['customMarkdown'], 'title': current['title']}
    if not _matches(baseline, previous, changes):
        return _conflict()
    return radio_catalog.handle(radio_catalog.update, {'id': identity, **changes})


def _deletion_matches(current, previous, fields, *, notes=True):
    if any(current.get(field) != previous.get(field) for field in fields):
        return False
    return not notes or (list(current.get('tags') or []) == previous.get('tags')
                         and (current.get('customMarkdown') or '') == previous.get('customMarkdown'))


def _delete_photo(identity, previous, uploaded):
    with closing(photos.get_db()) as db:
        row = db.execute(
            'SELECT name, path, created_at, tags, custom_markdown, auto_location FROM photos WHERE id=? AND category=?',
            (identity, photo_paths.SHARED_ALBUM),
        ).fetchone()
    if not row:
        return _conflict()
    tags = json.loads(row['tags'] or '[]')
    if uploaded:
        from .photo_metrics import imported_tag_groups
        automatic = set().union(*imported_tag_groups(row['auto_location']))
        tags = [tag for tag in tags if tag not in automatic or tag in previous['tags']]
        previous = {**previous, 'name': photos.photo_name_baseline(row, previous.get('name'))}
    current = {'name': row['name'], 'tags': tags, 'customMarkdown': row['custom_markdown']}
    if not _deletion_matches(current, previous, ('name',)):
        return _conflict()
    photos.delete_by_id(identity)
    return 200, {}


def _delete_video(item_id, previous):
    snapshot = music.bili_videos()
    matches = [row for row in snapshot['videos'] if _video_source_id(row) == item_id
               and _deletion_matches(row, previous, ('title',))]
    if len(matches) != 1:
        return _conflict()
    return music.delete_video({'id': matches[0]['id'], 'revision': snapshot['revision']})


def _video_source_id(row):
    return row.get('bvid') or row.get('url') or row.get('media')


def _website_url_key(value):
    url = urlsplit(value)
    port = url.port
    if port == {'http': 80, 'https': 443}.get(url.scheme):
        port = None
    return url.scheme, url.hostname, port, url.path or '/', url.query, url.fragment


def _delete_website(identity, previous):
    snapshot = space.bookmarks()
    entry = space.find_bookmark(snapshot['root'], identity)
    if entry is None:
        return _conflict()
    node = entry
    if (node['tags'] != previous['tags']
            or any((node.get(field) or '').strip() != previous.get(field) for field in ('name', 'content'))
            or any(_website_url_key(node.get(field) or '') != _website_url_key(previous[field]) for field in ('url', 'icon'))):
        return _conflict()
    return space.change_bookmark({'action': 'delete', 'id': identity, 'revision': snapshot['revision']})


def _delete_work(scope, identity, previous):
    node = cms_editor._public_node(scope, identity)
    current = cms_editor.document(scope, identity)
    cover_version = hashlib.sha256(current['coverImage'].encode()).hexdigest()
    if (not _deletion_matches(current, previous, ('title', 'tags'), notes=False)
            or ('revision' in previous and current['revision'] != previous['revision'])
            or ('coverVersion' in previous and cover_version != previous['coverVersion'])):
        return _conflict()
    cms_nodes.delete_node(scope, identity, cms.get_context())
    return 200, {}


def delete_resource(scope, identity, payload, categories, group):
    validation.fields(itemId=str, previous=dict)(payload)
    item_id, previous = payload['itemId'], payload['previous']
    validation.strings(previous.get('tags'))
    if not identity or len(identity) > 2048 or (scope != 'video' and identity != item_id):
        raise ValueError('删除草稿的资源编号无效')
    groups = {row['group'] for row in categories if row.get('group') and item_id in row['items']}
    if (groups and group not in groups) or (not groups and group is not None):
        return _conflict()

    if scope == 'photos':
        return _delete_photo(identity, previous, payload.get('uploaded') is True)
    if scope == 'video':
        code, result = _delete_video(item_id, previous)
    elif scope == 'space':
        validation.fields(url=str)(previous)
        if not isinstance(previous.get('icon'), str):
            raise ValueError('网站删除草稿格式不正确')
        code, result = _delete_website(identity, previous)
    elif scope in cms_store.WORK_COVER_CATEGORIES:
        code, result = _delete_work(scope, identity, previous)
    elif scope == 'music':
        row = next((item for item in musicdl_catalog.tracks()['tracks'] if item['id'] == identity), None)
        if not row or not _deletion_matches(row, previous, ('title', 'artist', 'album')):
            return _conflict()
        code, result = 200, musicdl_catalog.save_track({'id': identity, 'remove': True})
    elif scope == 'radio':
        row = next((item for item in radio_catalog.library()['shows'] if item['id'] == identity), None)
        if not row or not _deletion_matches(row, previous, ('title', 'url')):
            return _conflict()
        code, result = radio_catalog.handle(radio_catalog.update, {'id': identity, 'remove': True})
    else:
        raise ValueError('不支持的云端资源类别')

    if code == 200 and (scope != 'video' or not any(_video_source_id(row) == item_id for row in result['videos'])):
        resource_categories.remove_item(scope, item_id)
    return code, result


def apply(body, group=None):
    if set(body) != {'scope', 'id', 'create', 'changes', 'previous'}:
        raise ValueError('云端资源草稿格式无效')
    scope, identity, create = body['scope'], body['id'], body['create']
    changes, previous = body['changes'], body['previous']
    if (not isinstance(scope, str) or not isinstance(identity, str) or not 0 < len(identity) <= 300
            or type(create) is not bool or not isinstance(changes, dict) or not changes
            or (previous is not None if create else not isinstance(previous, dict))):
        raise ValueError('云端资源草稿格式无效')
    if scope == 'photos':
        if (create or changes.get('id') != identity or set(changes) - photos.DETAIL_FIELDS
                or ('tags' in changes and 'previousTags' not in changes)):
            raise ValueError('照片草稿格式无效')
        groups = {row['group'] for row in resource_categories.read_categories('photos')['categories']
                  if row.get('group') and identity in row['items']}
        if (groups and group not in groups) or (not groups and group):
            return _conflict()
        return photos.edit_details(changes)
    if scope in cms_store.WORK_COVER_CATEGORIES:
        return _work(scope, identity, create, changes, previous)
    handler = {'space': _website, 'music': _track, 'video': _video, 'radio': _radio}.get(scope)
    if handler is None:
        raise ValueError('不支持的云端资源类别')
    return handler(identity, create, changes, previous)


def publish_images(held=(), *, store=None):
    covers = (local_av.public_cover_keys() | category_covers.public_cover_keys()).difference(held)
    cover_dirs = {*local_av.COVER_DIRECTORIES.values(), category_covers.DIRECTORY}
    keys = [job['key'] for job in media_jobs.pending()
            if job.get('deferred') and job['action'] == 'ensure'
            and job['key'] not in held
            and (job['key'].split('/')[2] not in cover_dirs or job['key'] in covers)]
    if covers:
        store = store or media_store.get_store()
        previous = media_jobs.load_cover_receipts()
        receipts = {key: previous.get(key) for key in covers}
        if previous.keys() - covers:
            media_jobs.save_cover_receipts(receipts)
        for key in sorted(covers.difference(keys)):
            if operation_status.storage_pause_requested():
                break
            if media_jobs.cover_is_current(store, key, receipts[key]):
                continue
            media_jobs.enqueue('ensure', key, deferred=True, store=store)
            keys.append(key)
        return media_jobs.retry(keys, for_publish=True, store=store, cover_receipts=receipts)
    return media_jobs.retry(keys, for_publish=True)


@storage.serialized
def publish_storage(worker=None):
    from . import av_storage, category_photo_storage, media_settings
    store = media_store.get_store()
    if store.client is None:
        raise ValueError('请在「存储配置」中接入云端存储桶')
    category = category_photo_storage.publish(store)
    images = dict(category)
    if not operation_status.storage_pause_requested():
        images = publish_images(category_photo_storage.held_keys(), store=store)
        for field in ('completed', 'pending'):
            images[field] += category[field]
    images['state'] = 'pending' if images['pending'] else 'complete'
    result = {'images': images}
    if not operation_status.storage_pause_requested():
        media_settings.refresh_photo_default(store, worker)
        media = av_storage.publish(store, worker)
        if media:
            result['media'] = media
    if operation_status.storage_pause_requested():
        result['paused'] = True
    return result
