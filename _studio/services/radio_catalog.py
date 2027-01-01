"""查询电台频道，并以单集作为保存、排序和播放的单位。"""

import hashlib
import json
import re
from datetime import datetime, timezone
from email.utils import parsedate_to_datetime
from html import unescape
from pathlib import Path
from urllib.parse import urljoin, urlsplit
from xml.etree import ElementTree as ET

import config
import urllib3

from . import itunes_podcasts, musicdl_catalog, neodb, radio_tags, resource_categories, resource_order, site_settings, space, storage, validation, work_catalog
from .catalog_http import CatalogError, MAX_RESPONSE_BYTES
from .media_text import valid_markdown

SOURCES = {'podcast': ('ximalaya', 'neodb', 'itunes'), 'audiobook': ('ximalaya',)}
EPISODE_CATALOGS = {'ximalaya': {'ximalaya'}, 'neodb': {'neodb', 'feed'}, 'itunes': {'itunes', 'feed'}}
XM_SITE = 'https://www.ximalaya.com'
XM_ID = re.compile(r'[1-9][0-9]{0,19}')
EPISODE_ID = re.compile(r'[A-Za-z0-9_-]{1,80}')
EPISODE_PAGE_SIZE = 20


def _path():
    return Path(config.DATA_DIR) / 'radio.json'


def _episode_entry_id(kind, source, channel_id, episode_id):
    if not isinstance(episode_id, str):
        raise ValueError('电台单集编号不正确')
    if source == 'local' and kind == 'podcast' and channel_id == episode_id and re.fullmatch(r'[a-f0-9]{32}', channel_id):
        return f'podcast:local:{episode_id}'
    pattern = XM_ID if source == 'ximalaya' else EPISODE_ID
    if source not in SOURCES.get(kind, ()) or not pattern.fullmatch(channel_id) or not pattern.fullmatch(episode_id):
        raise ValueError('电台单集编号不正确')
    return f'{kind}:{source}:{channel_id}:{episode_id}'


def library():
    """读取本机单集索引，确保条目 ID 与保存的单集一致。"""
    try:
        data = json.loads(_path().read_text(encoding='utf-8'))
    except FileNotFoundError:
        return {'shows': []}
    for show in data['shows']:
        episodes = show['episodes']
        parts = show['id'].split(':', 3)
        if (len(episodes) != 1 or len(parts) < 3
                or show['id'] != _episode_entry_id(show['kind'], show['source'], parts[2], episodes[0]['id'])):
            raise ValueError('电台索引必须按单集保存')
    return data


def _text(value, limit=500):
    return value.strip()[:limit] if isinstance(value, str) else ''


def _plain(value, limit=20000):
    lines = re.sub(r'</p\s*>|<br\s*/?>', '\n', _text(value, limit * 2), flags=re.I)
    return _text(unescape(re.sub(r'<[^>]*>', '', lines)), limit)


def _url(value, base=''):
    value = _text(value, 2049)
    if not value:
        return ''
    try:
        address = urljoin(base, value)
        if not urlsplit(address).scheme:
            return ''
        return space._http_url(address, '网址')
    except ValueError:
        return ''


def _summary(kind, source, identity, title, author, cover, url, text):
    return {'id': f'{kind}:{source}:{identity}', 'kind': kind, 'source': source, 'title': _plain(title, 500),
            'author': _plain(author, 500), 'cover': _url(cover, url), 'url': url,
            'customMarkdown': _plain(text), 'episodes': []}


def _count(value):
    return value if type(value) is int and 0 <= value <= 100000 else None


def _query(args, key, default=''):
    values = args.get(key, [default])
    if len(values) != 1 or not isinstance(values[0], str):
        raise ValueError('电台查询参数不正确')
    return values[0].strip()


def _scope(kind, source):
    if not isinstance(kind, str) or kind not in SOURCES or source not in SOURCES[kind]:
        raise ValueError('请选择当前栏目支持的资料来源')


# 独立的 MusicDL 环境请求喜马拉雅资料，本模块负责整理结果。
def _ximalaya(operation, **params):
    result = musicdl_catalog._run_musicdl(json.dumps({'operation': operation, **params}, ensure_ascii=False), 'ximalaya')
    if not isinstance(result, dict) or result.get('unavailable'):
        raise CatalogError(502, '喜马拉雅暂时无法访问，请检查网络后重试')
    return result


def _xm_row(row, kind):
    identity = str(row.get('id', ''))
    if not XM_ID.fullmatch(identity) or not _text(row.get('title')):
        return None
    show = _summary(kind, 'ximalaya', identity, row['title'], row.get('nickname') or row.get('anchorName'),
                    row.get('cover_path') or row.get('coverPath'), f'{XM_SITE}/album/{identity}',
                    row.get('intro') or row.get('description') or row.get('albumIntro'))
    show.update(radio_tags.source_fields(row.get('category_title') or row.get('categoryTitle'), row.get('tags')))
    return show


def _xm_identity(url):
    address = urlsplit(_url(url))
    match = re.fullmatch(r'/album/(' + XM_ID.pattern + r')/?', address.path)
    if address.scheme != 'https' or address.netloc != 'www.ximalaya.com' or not match:
        raise ValueError('请选择有效的喜马拉雅专辑')
    return match[1]


def _xm_episode_data(result, page=None):
    episodes = []
    rows = result.get('rows', [])
    for row in rows:
        if not isinstance(row, dict):
            continue
        track = str(row.get('trackId') or row.get('id') or '')
        title = _plain(row.get('trackName') or row.get('title'), 500)
        if XM_ID.fullmatch(track) and title:
            playable = not row.get('isPaid') and not row.get('isVip') and row.get('canPlay') is not False
            media = row.get('src') or row.get('play_path_64') or row.get('playUrl')
            episodes.append({'id': track, 'title': title, 'url': f'{XM_SITE}/sound/{track}',
                             'audioUrl': _url(media, XM_SITE) if playable else '', 'playable': playable,
                             'duration': _count(row.get('duration'))})
            if page is None:
                break
    has_more = page is not None and bool(rows) and result.get('hasMore', len(rows) >= EPISODE_PAGE_SIZE) is True
    return {'episodes': episodes, 'hasMore': has_more}


def _neo_reference(value):
    url = urlsplit(_url(value))
    origin = f'{url.scheme}://{url.netloc.lower()}'
    match = re.fullmatch(r'/podcast/(' + neodb.UUID.pattern + r')/?', url.path)
    return (origin, match[1]) if origin in neodb.ITEM_SITES and match else None


def _neo_show(row, origin):
    url = _url(row.get('url'), origin)
    ref = _neo_reference(url)
    title = row.get('title') or row.get('display_title')
    if not ref or ref[1] != row.get('uuid') or not _text(title):
        return None
    hosts = row.get('host') or row.get('hosts') or []
    if isinstance(hosts, list):
        hosts = '、'.join(name for name in hosts[:20] if isinstance(name, str))
    item = _summary('podcast', 'neodb', ref[1], title, hosts, row.get('cover_image_url'),
                    f'{ref[0]}/podcast/{ref[1]}', row.get('description') or row.get('brief'))
    item.update(radio_tags.source_fields(row.get('genre'), row.get('tags')))
    if feed := _url(row.get('feed_url')):
        item['feedUrl'] = feed
    return item


def _neo_search(term):
    def at(origin):
        data = work_catalog._request('neodb', '/api/catalog/search', {'category': 'podcast', 'query': term}, origin=origin)
        rows = data.get('data')
        if not isinstance(rows, list):
            raise CatalogError(502, 'NeoDB 返回了无效的播客结果')
        return list({item['id']: item for row in rows if isinstance(row, dict) and (item := _neo_show(row, origin))}.values())

    return work_catalog._neodb_endpoints.fetch(at, lambda error: error.status in (404, 429, 502, 504))


def _neo_detail(reference):
    origin, identity = reference
    row = work_catalog._request('neodb', '/api/podcast/' + identity, origin=origin)
    item = _neo_show(row, origin)
    if not item or item['id'] != f'podcast:neodb:{identity}' or not item['title']:
        raise CatalogError(502, 'NeoDB 未返回这条播客的资料')
    return item


def _neo_episode(row, origin):
    if not isinstance(row, dict):
        return None
    episode = _text(row.get('uuid'), 22)
    title = _plain(row.get('title') or row.get('display_title'), 500)
    if neodb.UUID.fullmatch(episode) and title:
        return {'id': episode, 'title': title, 'url': _url(row.get('link')) or f'{origin}/podcast/episode/{episode}',
                'audioUrl': _url(row.get('media_url')), 'duration': _count(row.get('length', row.get('duration')))}
    return None


def _neo_catalog_episodes(reference, page=None, selected_id=None):
    origin, identity = reference
    path = f'/api/podcast/{identity}/episode/'
    result = work_catalog._request('neodb', path, {'page': page or 1}, origin=origin)
    # NeoDB returns the most recent episodes first, with a fixed page size.
    last_page = _count(result.get('pages')) or 1
    if page is None and last_page > 1:
        result = work_catalog._request('neodb', path, {'page': last_page}, origin=origin)
    rows = result.get('data', result.get('episodes'))
    if not isinstance(rows, list):
        raise CatalogError(502, 'NeoDB 返回了无效的节目单')
    episodes = []
    for row in reversed(rows) if page is None else rows:
        if episode := _neo_episode(row, origin):
            episodes.append(episode)
            if page is None:
                break
    if selected_id and neodb.UUID.fullmatch(selected_id) and all(row['id'] != selected_id for row in episodes):
        # A newer release can move the selected episode to another page before a cloud draft is merged.
        try:
            row = work_catalog._request('neodb', f'/api/podcast/episode/{selected_id}', origin=origin)
        except CatalogError as error:
            if error.status != 404:
                raise
        else:
            if row.get('parent_uuid') == identity and row.get('uuid') == selected_id and (episode := _neo_episode(row, origin)):
                episodes.append(episode)
    return {'episodes': episodes, 'hasMore': page is not None and page < last_page}


class _FeedTree(ET.TreeBuilder):
    def doctype(self, name, pubid, system):
        raise ValueError('RSS 含有不支持的 XML 声明')


def _entries(element, key):
    return [child for child in element if child.tag.rsplit('}', 1)[-1] == key]


def _field(element, key):
    return next((''.join(child.itertext()) for child in _entries(element, key)), '')


def _feed_date(item, atom):
    try:
        date = (datetime.fromisoformat((_field(item, 'published') or _field(item, 'updated')).strip())
                if atom else parsedate_to_datetime(_field(item, 'pubDate')))
        return date if date.tzinfo else date.replace(tzinfo=timezone.utc)
    except (ValueError, OverflowError):
        return None


def _read_feed(url):
    url = _url(url)
    if not url:
        raise ValueError('请填写完整的 RSS 订阅地址')
    try:
        with space.public_response(url, 'application/rss+xml, application/atom+xml, application/xml, text/xml, */*;q=0.2') as (url, response):
            if response.status != 200:
                raise CatalogError(502, 'RSS 来源没有返回订阅内容')
            raw = response.read(MAX_RESPONSE_BYTES + 1)
    except (OSError, urllib3.exceptions.HTTPError):
        raise CatalogError(502, '暂时无法读取 RSS 订阅，请检查地址或网络') from None
    if len(raw) > MAX_RESPONSE_BYTES:
        raise ValueError('RSS 订阅内容太大')
    try:
        root = ET.fromstring(raw, parser=ET.XMLParser(target=_FeedTree()))
    except ET.ParseError:
        raise ValueError('该地址未返回有效的 RSS 或 Atom 订阅') from None
    atom = root.tag.rsplit('}', 1)[-1] == 'feed'
    channel = root if atom else root.find('channel')
    if channel is None or not _text(_field(channel, 'title')):
        raise ValueError('RSS 订阅缺少节目名称')
    return channel, atom, url


def _feed_episode_data(channel, atom, url, page=None, selected_id=None):
    identities = set()
    episodes = []
    for item in _entries(channel, 'entry' if atom else 'item'):
        enclosures = [el for el in _entries(item, 'link') if el.get('rel') == 'enclosure'] if atom else _entries(item, 'enclosure')
        audio = next((candidate for el in enclosures
                      if not (el.get('type') or '').lower().startswith(('video/', 'image/'))
                      and (candidate := _url(el.get('href' if atom else 'url'), url))), '')
        title = _plain(_field(item, 'title'), 500)
        if audio and title:
            identity = hashlib.sha256((_field(item, 'id' if atom else 'guid') or audio).encode()).hexdigest()[:32]
            if identity in identities:
                continue
            identities.add(identity)
            date = _feed_date(item, atom)
            episode_link = (next((_url(el.get('href'), url) for el in _entries(item, 'link') if el.get('rel', 'alternate') == 'alternate'), '')
                            if atom else _url(_field(item, 'link'), url))
            episodes.append((date, {'id': identity, 'title': title, 'audioUrl': audio, 'url': episode_link, 'duration': None}))
    if selected_id is not None:
        return {'episodes': [item for _, item in episodes if item['id'] == selected_id], 'hasMore': False}
    episodes.sort(key=lambda item: (item[0] is None, item[0]))
    start = (page - 1) * EPISODE_PAGE_SIZE if page is not None else 0
    end = start + (EPISODE_PAGE_SIZE if page is not None else 1)
    return {'episodes': [item for _, item in episodes[start:end]], 'hasMore': page is not None and end < len(episodes)}


def _itunes_row(row, country):
    if not (identity := itunes_podcasts.show_id(row)):
        return None
    url = f'{itunes_podcasts.SITE}/{country}/podcast/id{identity}'
    show = _summary('podcast', 'itunes', identity, row.get('collectionName') or row.get('trackName'), row.get('artistName'),
                    row.get('artworkUrl600') or row.get('artworkUrl100'), url, '')
    genres = row.get('genres')
    if isinstance(genres, list):
        genres = [row.get('primaryGenreName'), *genres]
    else:
        genres = row.get('primaryGenreName') or genres
    show.update(radio_tags.source_fields(genres))
    if feed := _url(row.get('feedUrl')):
        show['feedUrl'] = feed
    return show if show['title'] else None


def _itunes_detail(identity, country):
    if show := _itunes_row(itunes_podcasts.detail(identity, country), country):
        return show
    raise CatalogError(502, 'iTunes 未返回完整的节目资料')


def _itunes_feed(preview, identity, page, selected_id):
    if not preview.get('feedUrl'):
        raise ValueError('iTunes 未提供该节目的公开订阅地址')
    channel, atom, feed_url = _read_feed(preview['feedUrl'])
    author = (next((_field(node, 'name') for node in _entries(channel, 'author')), '')
              if atom else _field(channel, 'author'))
    image = next((image for element in _entries(channel, 'image')
                  if (image := element.get('href') or _field(element, 'url'))), '')
    cover = _url(image or _field(channel, 'logo') or _field(channel, 'icon'), feed_url)
    show = _summary('podcast', 'itunes', identity, _field(channel, 'title'), author, cover, preview['url'],
                    _field(channel, 'description') or _field(channel, 'summary') or _field(channel, 'subtitle'))
    show.update(radio_tags.source_fields(preview.get('sourceGenres'), preview.get('sourceTags')))
    show['feedUrl'] = feed_url
    return show, _feed_episode_data(channel, atom, feed_url, page, selected_id)


def _itunes_catalog_episodes(reference, page, selected_id):
    episodes = []
    for row in itunes_podcasts.episodes(*reference):
        if not isinstance(row, dict) or row.get('kind') != 'podcast-episode' or str(row.get('collectionId')) != reference[0]:
            continue
        identity = str(row.get('trackId', ''))
        title, audio = _plain(row.get('trackName'), 500), _url(row.get('episodeUrl'))
        if not itunes_podcasts.SHOW_ID.fullmatch(identity) or not title or not audio:
            continue
        millis = row.get('trackTimeMillis')
        duration = _count(millis // 1000) if type(millis) is int else None
        episode = {'id': identity, 'title': title, 'audioUrl': audio,
                   'url': _url(row.get('trackViewUrl')), 'duration': duration}
        if selected_id is None:
            episodes.append(episode)
        elif identity == selected_id:
            return {'episodes': [episode], 'hasMore': False}
    end = page * EPISODE_PAGE_SIZE
    return {'episodes': episodes[end - EPISODE_PAGE_SIZE:end], 'hasMore': end < len(episodes)}


def search(query):
    kind = _query(query, 'kind', 'podcast')
    source, term = (_query(query, key) for key in ('source', 'query'))
    _scope(kind, source)
    if url := _url(term):
        if source == 'neodb' and (reference := _neo_reference(url)):
            return {'results': [_neo_detail(reference)]}
        if source == 'itunes' and (reference := itunes_podcasts.reference(url)):
            return {'results': [_itunes_detail(*reference)]}
        return {'results': []}
    if not 0 < len(term) <= 120:
        raise ValueError('请输入 1 至 120 字的节目名称')
    if source == 'neodb':
        return {'results': _neo_search(term)}
    if source == 'itunes':
        rows, country = itunes_podcasts.search(term)
        return {'results': list({item['id']: item for row in rows if (item := _itunes_row(row, country))}.values())}
    return {'results': list({item['id']: item for row in _ximalaya('search', query=term).get('rows', [])
                             if isinstance(row, dict) and (item := _xm_row(row, kind))}.values())}


def _neo_episode_data(show, page=None, selected_id=None, catalog=None):
    # 选集返回所用目录，收录时固定同一来源，避免目录切换后页码和 ID 对不上。
    if catalog != 'neodb' and show.get('feedUrl'):
        try:
            feed = _feed_episode_data(*_read_feed(show['feedUrl']), page, selected_id)
            if feed['episodes'] or catalog == 'feed' or page and page > 1:
                return feed, 'feed'
        except (CatalogError, ValueError):
            if catalog == 'feed':
                raise
    if catalog == 'feed':
        raise CatalogError(404, '没有找到所选单集')
    return _neo_catalog_episodes(_neo_reference(show['url']), page, selected_id), 'neodb'


def _source_program(kind, source, item, page=None, *, catalog=None, selected_id=None):
    if source == 'neodb':
        reference = _neo_reference(item.get('url'))
        if not reference:
            raise ValueError('请选择有效的 NeoDB 播客')
        show = _neo_detail(reference)
        episodes, catalog = _neo_episode_data(show, page, selected_id, catalog)
    elif source == 'itunes':
        reference = itunes_podcasts.reference(_url(item.get('url')))
        if not reference:
            raise ValueError('请选择有效的 iTunes 节目')
        show = _itunes_detail(*reference)
        if catalog != 'itunes':
            try:
                feed_show, feed = _itunes_feed(show, reference[0], page, selected_id)
                if feed['episodes'] or catalog == 'feed' or page is None:
                    return feed_show, feed, 'feed'
            except (CatalogError, ValueError):
                if catalog == 'feed' or page is None:
                    raise
        episodes, catalog = _itunes_catalog_episodes(reference, page, selected_id), 'itunes'
    else:
        identity = _xm_identity(item.get('url'))
        show = _summary(kind, source, identity, item.get('title'), item.get('author'), item.get('cover'),
                        f'{XM_SITE}/album/{identity}', item.get('customMarkdown'))
        show.update(radio_tags.source_fields(item.get('sourceGenres'), item.get('sourceTags')))
        params = {'id': identity, **({'page': page} if page is not None else {})}
        episodes = _xm_episode_data(_ximalaya('episodes', **params), page)
        catalog = 'ximalaya'
    return show, episodes, catalog


def source_episodes(query):
    kind = _query(query, 'kind', 'podcast')
    source = _query(query, 'source')
    _scope(kind, source)
    catalog = _query(query, 'catalog')
    if catalog and catalog not in EPISODE_CATALOGS[source]:
        raise ValueError('电台单集查询参数不正确')
    _, episodes, catalog = _source_program(kind, source, {'url': _query(query, 'url')}, _page(query), catalog=catalog or None)
    return {**episodes, 'catalog': catalog}


def _selection(body, source):
    selection = body.get('episodeSelection')
    if selection is None:
        return None
    if (not isinstance(selection, dict)
            or not isinstance(selection.get('id'), str) or not EPISODE_ID.fullmatch(selection['id'])
            or type(selection.get('page')) is not int or not 1 <= selection['page'] <= 9999
            or not isinstance(selection.get('catalog'), str) or selection['catalog'] not in EPISODE_CATALOGS[source]):
        raise ValueError('请选择有效的电台单集')
    return selection


def collect(body, *, auto_tag=True, draft_id=None):
    """用来源目录核对单集，用实际节目 ID 写入类别和排序。"""
    kind, source, item = body.get('kind', 'podcast'), body.get('source'), body.get('item')
    _scope(kind, source)
    if not isinstance(item, dict):
        raise ValueError('请先选择要收录的节目')
    selection = _selection(body, source)
    if kind == 'podcast' and not selection:
        raise ValueError('请选择要收录的单集')
    position = {'page': selection['page'], 'catalog': selection['catalog'], 'selected_id': selection['id']} if selection else {}
    show, episodes, _ = _source_program(kind, source, item, **position)
    episode = next((row for row in episodes['episodes'] if selection is None or row['id'] == selection['id']), None)
    if episode is None:
        raise CatalogError(404, '没有找到可收录的单集')
    show['episodes'] = [episode]
    show['id'] = _episode_entry_id(kind, source, show['id'].split(':')[2], episode['id'])
    if draft_id is not None and draft_id != show['id']:
        raise ValueError('节目草稿编号不正确')
    if not show['title']:
        raise ValueError('节目名称不能为空')
    if auto_tag:
        source_labels = {**radio_tags.source_fields(item.get('sourceGenres'), item.get('sourceTags')), **show}
        show['tags'] = radio_tags.suggestions(source_labels, kind) if site_settings.auto_tags_enabled() else []
    else:
        # A cloud draft already has the tags displayed when it was collected.
        tags = item.get('tags', [])
        if not musicdl_catalog._valid_tags(tags):
            raise ValueError('节目标签格式不正确')
        show['tags'] = tags
    show.pop('sourceGenres', None)
    show.pop('sourceTags', None)
    return _save_new(show, body.get('categoryId'), allow_multiple=kind == 'podcast')


def save_local_show(identity, entry):
    episode = {'id': identity, 'title': entry['title'], 'url': '', 'audioUrl': f"library/{entry['media']}",
               'duration': None, 'playable': True}
    show = {'id': _episode_entry_id('podcast', 'local', identity, identity), 'kind': 'podcast', 'source': 'local',
            'title': entry.get('channel') or entry['title'],
            'author': entry['author'], 'cover': entry.get('cover', ''), 'url': '', 'customMarkdown': '',
            'episodes': [episode]}
    return _save_new(show, entry.get('categoryId'))


def _same_episode(left, right):
    return left['id'] == right['id'] or bool(left['audioUrl'] and left['audioUrl'] == right['audioUrl'])


@storage.transactional
def _save_new(show, category_id, *, allow_multiple=False):
    data = library()
    source_id = show['id'].split(':')[1:3]
    existing = [row for row in data['shows'] if row['id'].split(':')[1:3] == source_id]
    if existing:
        if allow_multiple:
            episode = show['episodes'][0]
            if any(row['id'] == show['id'] or _same_episode(episode, row['episodes'][0]) for row in existing):
                raise CatalogError(409, '这一集已经收录')
        elif show['source'] != 'local':
            raise CatalogError(409, '这个节目已经收录')
        else:
            if any(existing[0][key] != show[key] for key in ('id', 'title', 'author', 'cover', 'episodes')):
                raise ValueError('媒体编号已被使用，请重新选择文件')
            return existing[0]
    show.setdefault('tags', [])
    show['sourceMarkdown'] = show['customMarkdown']
    data['shows'].insert(0, show)
    storage.write_json(_path(), data)
    resource_order.prepend_item('radio', show['id'], (row['id'] for row in data['shows']))
    if category_id is not None:
        resource_categories.add_item('radio', category_id, show['id'])
    return show


def _find(identity):
    show = next((row for row in library()['shows'] if row['id'] == identity), None)
    if not show:
        raise CatalogError(404, '没有找到该节目')
    return show


@storage.transactional
def update(body):
    data = library()
    identity = body.get('id')
    for index, show in enumerate(data['shows']):
        if show['id'] != identity:
            continue
        if body.get('remove') is True:
            del data['shows'][index]
            resource_categories.remove_item('radio', identity)
        else:
            title = body.get('title', show['title'])
            if title != show['title']:
                if show['source'] != 'local':
                    raise ValueError('频道由来源提供')
                if not isinstance(title, str) or not 0 < len(title.strip()) <= 300:
                    raise ValueError('请填写不超过 300 字的频道')
                title = title.strip()
                if title != show['title'] and body.get('previousTitle', show['title']) != show['title']:
                    raise CatalogError(409, '频道已在别处修改，请重新读取后保存')
                show['title'] = title
            if 'customMarkdown' in body:
                if not valid_markdown(body['customMarkdown']):
                    raise ValueError('请输入有效的自定义文本')
                show['customMarkdown'] = body['customMarkdown']
            if 'tags' in body:
                tags = body['tags']
                validation.strings(tags)
                if len(tags) > 100 or any(not 0 < len(tag.strip().encode('utf-16-le')) // 2 <= 64 for tag in tags):
                    raise ValueError('最多添加 100 个标签，每个标签不超过 64 字')
                show['tags'] = list(dict.fromkeys(tag.strip() for tag in tags))
        storage.write_json(_path(), data)
        return {'id': identity}
    raise CatalogError(404, '没有找到该节目')


@storage.transactional
def transform_show_tags(transform, members=None):
    data = library()
    changed = 0
    for show in data['shows']:
        if members is not None and show['id'] not in members:
            continue
        original = show.get('tags', [])
        tags = transform(original)
        if tags != original:
            show['tags'] = tags
            changed += 1
    if changed:
        storage.write_json(_path(), data)
    return changed


def _page(query):
    value = _query(query, 'page', '1')
    if not re.fullmatch(r'[1-9][0-9]{0,3}', value):
        raise ValueError('节目页码不正确')
    return int(value)


def playback(query):
    show = _find(_query(query, 'id'))
    identity = _query(query, 'episode')
    item = show['episodes'][0] if show['episodes'][0]['id'] == identity else None
    if not item:
        raise CatalogError(404, '没有找到该单集')
    if show['source'] == 'ximalaya' and item.get('playable'):
        try:
            if url := _url(_ximalaya('playback', id=identity).get('url'), XM_SITE):
                return {'url': url}
        except CatalogError:
            if not item['audioUrl']:
                raise
    if item['audioUrl']:
        return {'url': item['audioUrl']}
    raise CatalogError(404, '该单集没有可用的公开音频')


def handle(handler, input):
    try:
        return 200, handler(input)
    except CatalogError as error:
        return error.status, {'error': str(error)}
