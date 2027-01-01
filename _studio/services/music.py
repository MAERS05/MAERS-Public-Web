"""读写 data/music-data.json 中的视频收藏，负责登记、刷新资料和编辑标签。"""

import hashlib
import json
from collections import Counter

from . import cms, local_av, music_api, resource_order, site_settings, storage, ytdlp
from .media_text import source_description, valid_description, valid_markdown
import config

MUSIC_JSON_FILE = config.MUSIC_DATA

def _bili_catalog():
    catalog = cms.load_json(MUSIC_JSON_FILE)
    if not isinstance(catalog, list):
        raise ValueError('视频索引格式不正确')
    return catalog


def _public(node):
    return isinstance(node, dict)


def _video_source(album):
    bvid = album.get('bvid')
    if music_api.is_bvid(bvid):
        return {'bvid': bvid}
    if media := local_av.media_reference('video', album.get('media')):
        return {'media': media}
    if url := ytdlp.video_url(album.get('url')):
        return {'url': url}
    return {}


def _video_entries(catalog):
    for index, album in enumerate(catalog):
        if _public(album) and _video_source(album):
            yield index, album


def _video_id(index):
    return str(index)


def _video_order_items(catalog):
    # Keep the saved order keys in sync with videoOrderRows in the frontend.
    occurrences = Counter()
    for _, album in _video_entries(catalog):
        source, = _video_source(album).values()
        key = json.dumps([source], ensure_ascii=False, separators=(',', ':'))
        occurrences[key] += 1
        yield album, f'{key}:{occurrences[key]}'


def _video_tags(album):
    tags = album.get('tags')
    if not isinstance(tags, list):
        tags = []
    return list(dict.fromkeys(tag.strip() for tag in tags if isinstance(tag, str) and tag.strip()))


def _video_author_tag(author):
    return author.strip()[:64] if isinstance(author, str) and author.strip() else ''


def _video_snapshot(catalog):
    rows = []
    albums = []
    for position, album in _video_entries(catalog):
        albums.append(album)
        source = _video_source(album)
        if bvid := source.get('bvid'):
            cover = music_api.cover_url(album.get('cover'))
            name = bvid
        elif url := source.get('url'):
            cover = ytdlp.cover_url(album.get('cover'), url)
            name = url
        else:
            name = source['media']
            cover = local_av.cover_reference('video', name, album.get('cover'))
        row = {
            'id': _video_id(position), **source, 'title': album.get('title') or name,
            'cover': cover, 'tags': _video_tags(album),
        }
        if isinstance(markdown := album.get('customMarkdown'), str):
            row['customMarkdown'] = markdown
        rows.append(row)
    revision = hashlib.sha256(json.dumps([rows, albums], sort_keys=True).encode()).hexdigest()
    return {'revision': revision, 'videos': rows}


@storage.serialized
def bili_videos():
    return _video_snapshot(_bili_catalog())


@storage.serialized
def _video_target(body):
    catalog = _bili_catalog()
    if body['revision'] != _video_snapshot(catalog)['revision']:
        return 409, {'error': '视频列表已更新，请重新读取后再编辑。'}
    for position, _ in _video_entries(catalog):
        if _video_id(position) == body['id']:
            return 200, (catalog, position)
    return 404, {'error': '这条视频资料已移除。'}


@storage.serialized
def update_bili_video_tags(body):
    if set(body) - {'customMarkdown'} != {'id', 'revision', 'tags'} or not isinstance(body['id'], str):
        raise ValueError('视频标签格式不正确')
    if 'customMarkdown' in body and not valid_markdown(body['customMarkdown']):
        raise ValueError('自定义文本最多 120000 字')
    tags = body['tags']
    if (not isinstance(tags, list) or len(tags) > 100
            or any(not isinstance(tag, str) or not 0 < len(tag.strip()) <= 64 for tag in tags)):
        raise ValueError('最多添加 100 个标签，每个标签不超过 64 字')
    status, target = _video_target(body)
    if status != 200:
        return status, target
    catalog, index = target
    catalog[index]['tags'] = list(dict.fromkeys(tag.strip() for tag in tags))
    if 'customMarkdown' in body:
        catalog[index]['customMarkdown'] = body['customMarkdown']
    storage.write_json(MUSIC_JSON_FILE, catalog)
    return 200, _video_snapshot(catalog)


def _check_video_action(body):
    if set(body) != {'id', 'revision'} or not all(isinstance(value, str) and value for value in body.values()):
        raise ValueError('视频资料标识不正确')


@storage.serialized
def delete_video(body):
    _check_video_action(body)
    status, target = _video_target(body)
    if status != 200:
        return status, target
    catalog, index = target
    catalog.pop(index)
    storage.write_json(MUSIC_JSON_FILE, catalog)
    return 200, _video_snapshot(catalog)


def refresh_video(body):
    _check_video_action(body)
    status, target = _video_target(body)
    if status != 200:
        return status, target
    catalog, index = target
    album = catalog[index]
    if local_av.media_reference('video', album.get('media')):
        return 400, {'error': '自建视频没有外部来源'}
    bvid = album.get('bvid')
    is_bilibili = music_api.is_bvid(bvid)
    if is_bilibili:
        status, metadata = music_api.get_video_info(bvid)
        cover = music_api.cover_url(metadata.get('cover'))
    else:
        url = ytdlp.video_url(album.get('url'))
        status, metadata = ytdlp.lookup({'url': url})
        cover = ytdlp.cover_url(metadata.get('cover'), url)
    if status != 200:
        return status, metadata
    title = metadata.get('title')
    if not isinstance(title, str) or not title.strip():
        return 502, {'error': '暂时无法获取视频标题，请稍后重试。'}
    return _save_video_metadata(body, title if is_bilibili else title.strip()[:500], cover,
                                source_description(metadata.get('description')))


@storage.serialized
def _save_video_metadata(body, title, cover, description):
    status, target = _video_target(body)
    if status != 200:
        return status, target
    catalog, index = target
    album = catalog[index]
    updates = {'title': title}
    if cover:
        updates['cover'] = cover
    if description and 'customMarkdown' not in album:
        updates['customMarkdown'] = description
    if any(album.get(key) != value for key, value in updates.items()):
        album.update(updates)
        storage.write_json(MUSIC_JSON_FILE, catalog)
    return 200, {'catalog': _video_snapshot(catalog), 'coverFetched': bool(cover)}


@storage.serialized
def transform_bili_tags(transform, members=None):
    catalog = _bili_catalog()
    changed = 0
    for _, album in _video_entries(catalog):
        if members is not None:
            identity, = _video_source(album).values()
            if identity not in members:
                continue
        original = _video_tags(album)
        tags = transform(original)
        if tags != original:
            album['tags'] = tags
            changed += 1
    if changed:
        storage.write_json(MUSIC_JSON_FILE, catalog)
    return changed


@storage.serialized
def apply_bili_covers(covers):
    catalog = _bili_catalog()
    updated = 0
    for _, album in _video_entries(catalog):
        cover = music_api.cover_url(covers.get(album.get('bvid')))
        if cover and not music_api.cover_url(album.get('cover')):
            album['cover'] = cover
            updated += 1
    if updated:
        storage.write_json(MUSIC_JSON_FILE, catalog)
    return {'updated': updated, 'catalog': _video_snapshot(catalog)}


def fetch_bili_covers(body):
    bvids = body.get('bvids')
    if set(body) != {'bvids'} or not isinstance(bvids, list) or not 0 < len(bvids) <= 6 or not all(map(music_api.is_bvid, bvids)):
        raise ValueError('请选择至多 6 个待补封面的视频')
    missing = {video['bvid'] for video in bili_videos()['videos'] if 'bvid' in video and not video['cover']}
    covers = {}
    for bvid in dict.fromkeys(bvids):
        if bvid in missing:
            status, video = music_api.get_video_info(bvid)
            covers[bvid] = music_api.cover_url(video.get('cover')) if status == 200 else ''
    result = apply_bili_covers(covers)
    result['failed'] = sum(not cover for cover in covers.values())
    return result


def save_bili_video(body):
    if set(body) != {'bvid'}:
        raise ValueError('哔哩哔哩视频资料格式不正确')
    bvid = body['bvid']
    status, video = music_api.get_video_info(bvid)
    if status != 200:
        return status, video
    entry = {'title': video['title'], 'bvid': bvid, 'cover': music_api.cover_url(video.get('cover'))}
    if site_settings.auto_tags_enabled():
        if author := _video_author_tag(video.get('author')):
            entry['tags'] = [author]
    if description := source_description(video.get('description')):
        entry['customMarkdown'] = description
    return 200, _append_video(entry)


def save_external_video(body):
    if set(body) - {'description', 'author'} != {'url', 'title', 'cover', 'duration'}:
        raise ValueError('视频资料格式不正确')
    url = ytdlp.video_url(body['url'])
    if not url:
        raise ValueError('请先查询有效的视频链接')
    title = body['title']
    if not isinstance(title, str) or not 0 < len(title.strip()) <= 500:
        raise ValueError('请填写视频标题，最多 500 字')
    cover = ytdlp.cover_url(body['cover'], url)
    if body['cover'] != '' and not cover:
        raise ValueError('请填写有效的视频封面图片链接')
    description = body.get('description', '')
    if not valid_description(description):
        raise ValueError('视频简介最多 20000 字')
    author = body.get('author', '')
    if not isinstance(author, str) or len(author) > 500:
        raise ValueError('视频作者资料格式不正确')
    source_tag = 'YouTube' if url.startswith(ytdlp.YOUTUBE_WATCH) else '抖音'
    auto_tags = site_settings.auto_tags_enabled()
    tags = [source_tag] if auto_tags else []
    if auto_tags:
        if tag := _video_author_tag(author):
            tags.append(tag)
    entry = {'url': url, 'title': title.strip(), 'cover': cover,
             'duration': ytdlp.duration_seconds(body['duration']), 'tags': tags}
    if description := source_description(description):
        entry['customMarkdown'] = description
    return _append_video(entry)


def save_local_video(entry):
    video = {**entry, 'tags': []}
    if description := video.pop('description', ''):
        video['customMarkdown'] = description
    return _append_video(video)


@storage.transactional
def _append_video(video):
    catalog = _bili_catalog()
    key, = _video_source(video)
    if any(album.get(key) == video[key] for _, album in _video_entries(catalog)):
        return {'saved': False}
    catalog.append(video)
    storage.write_json(MUSIC_JSON_FILE, catalog)
    order_items = list(_video_order_items(catalog))
    identity = next(key for album, key in order_items if album is video)
    resource_order.prepend_item('video', identity, (key for _, key in order_items))
    return {'saved': True}
