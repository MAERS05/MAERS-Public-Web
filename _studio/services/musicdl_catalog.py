"""聚合音乐来源，管理收录单曲、播放地址和歌词。"""

import base64
import json
import os
import re
import subprocess
import time
from datetime import datetime, timezone
from html import unescape
from pathlib import Path
from urllib.error import HTTPError
from urllib.parse import urlencode, urlsplit, urlunsplit
from urllib.request import Request, build_opener

import config
from . import local_av, operation_status, resource_order, site_settings, spotify_catalog, storage, storage_journal
from .api_token_settings import ApiTokenSettings
from .catalog_http import CatalogError, NoRedirect, read_json
from .media_text import source_description, valid_description, valid_markdown


SOURCES = ('netease', 'qq', 'apple', 'spotify')
IDENTITY = re.compile(r'(?:(?:netease|apple):[1-9][0-9]{0,19}|qq:[A-Za-z0-9]{1,30}|spotify:[A-Za-z0-9]{22}|local:[0-9a-f]{32})')
COVERS = {
    'netease': re.compile(r'https://p[0-9]+\.music\.126\.net/[A-Za-z0-9_=-]+/[0-9]+\.(?:jpe?g|png|webp)'),
    'qq': re.compile(r'https://y\.gtimg\.cn/music/photo_new/T002R800x800M000[A-Za-z0-9]{1,30}\.jpg'),
    'apple': re.compile(r'https://is[0-9]+(?:-ssl)?\.mzstatic\.com/image/thumb/[A-Za-z0-9%._,/=-]+\.(?:jpe?g|png|webp)'),
    'spotify': re.compile(r'https://(?:i\.scdn\.co|image-cdn-ak\.spotifycdn\.com)/image/[0-9a-f]{40}'),
}
FIELDS = {'id', 'title', 'artist', 'album', 'cover'}
AUDIO_HOSTS = {
    'netease': re.compile(r'm[0-9]+(?:c[0-9]+)?\.music\.126\.net'),
    'qq': re.compile(r'[a-z0-9-]+\.stream\.qqmusic\.qq\.com'),
    'apple': re.compile(r'audio(?:-ssl)?\.itunes\.apple\.com'),
    'spotify': re.compile(r'p\.scdn\.co|(?:p|audio-preview)\.spotifycdn\.com'),
}
AUDIO_PATHS = {
    'netease': re.compile(r'/.*\.(?:mp3|m4a|aac|flac)'),
    'qq': re.compile(r'/.*\.(?:mp3|m4a|flac|ogg)'),
    'apple': re.compile(r'/[A-Za-z0-9._%/-]+\.(?:m4a|mp3|aac)'),
    'spotify': re.compile(r'/mp3-preview/[A-Za-z0-9]+'),
}
EXTERNAL_ONLY_SOURCES = {'apple', 'spotify'}
APPLE_FULL_AUDIO = re.compile(r'https://aod(?:-ssl)?\.itunes\.apple\.com/[A-Za-z0-9._%/-]+\.m3u8(?:\?[^\s\\#]+)?')
LRC_TIME = re.compile(r'\[([0-9]{1,3}):([0-5][0-9])(?:[.:]([0-9]{1,3}))?\]')
LRC_METADATA = re.compile(r'(?:\[[A-Za-z]+:[^\]]*\]\s*)+')
LRC_OFFSET = re.compile(r'^[ \t]*\[offset:[ \t]*([+-]?[0-9]{1,9})[ \t]*\][ \t]*\r?$', re.I | re.M)
COOKIE_VALUE = re.compile(r'[\x21\x23-\x2b\x2d-\x3a\x3c-\x5b\x5d-\x7e]{1,4096}')
PLAYBACK_QUALITIES = ('standard', 'high', 'lossless')
QQ_COOKIE_FIELDS = ('musicid', 'str_musicid', 'qqmusic_uin', 'uin', 'wxuin', 'musickey', 'qqmusic_key',
                    'qm_keyst', 'music_key', 'loginType', 'tmeLoginType', 'encryptUin', 'eas_sid')


def _cookie_fields(value, provider, allowed):
    if not isinstance(value, str) or len(value) > 16384 or not re.fullmatch(r'[ -~]+', value):
        raise ValueError(f'请填写{provider}网页请求中的 Cookie')
    header = re.sub(r'^cookie: *', '', value.strip(), flags=re.I)
    fields = {}
    for part in header.split(';'):
        name, _, content = part.strip().partition('=')
        if name in allowed and COOKIE_VALUE.fullmatch(content):
            fields.setdefault(name, content)
    return fields


class _MusicCookieSettings(ApiTokenSettings):
    def token(self):
        value = super().token()
        return self.validate(value) if value else ''


class _NeteaseCookieSettings(_MusicCookieSettings):
    def validate(self, value):
        fields = _cookie_fields(value, self.name, ('MUSIC_U', '__csrf'))
        if 'MUSIC_U' not in fields:
            raise ValueError('Cookie 缺少 MUSIC_U，请登录网易云音乐网页版后重新复制')
        return '; '.join(f'{name}={content}' for name, content in fields.items())


class _QQCookieSettings(_MusicCookieSettings):
    def validate(self, value):
        fields = _cookie_fields(value, self.name, QQ_COOKIE_FIELDS)
        key = next((fields[name] for name in ('musickey', 'qm_keyst', 'qqmusic_key', 'music_key') if name in fields), '')
        login_type = fields.get('tmeLoginType') or fields.get('loginType')
        if login_type not in ('1', '2'):
            login_type = '1' if key.startswith('W_X') else '2'
        browser_ids = ('wxuin', 'qqmusic_uin', 'uin') if login_type == '1' else ('qqmusic_uin', 'uin', 'wxuin')
        ids = (fields.get(name, '').removeprefix('o') for name in ('musicid', 'str_musicid', *browser_ids))
        user = next((candidate for candidate in ids if re.fullmatch(r'[0-9]{1,20}', candidate) and int(candidate)), '')
        if not key or not user:
            raise ValueError('Cookie 缺少登录账号或音乐会话，请登录 QQ 音乐网页版后重新复制')
        fields.pop('loginType', None)
        fields.update(musicid=str(int(user)), musickey=key, tmeLoginType=login_type)
        return '; '.join(f'{name}={content}' for name, content in fields.items())


netease_settings = _NeteaseCookieSettings('netease', '网易云音乐', 'Cookie', 'NETEASE_COOKIE')
qq_settings = _QQCookieSettings('qq', 'QQ 音乐', 'Cookie', 'QQMUSIC_COOKIE')
cookie_settings = {'netease': netease_settings, 'qq': qq_settings}


def _text(value, limit):
    return unescape(value).strip()[:limit] if isinstance(value, str) else ''


def _cover_ok(source, value):
    return isinstance(value, str) and len(value) <= 500 and (not value or COVERS[source].fullmatch(value))


def _object(value):
    return value if isinstance(value, dict) else {}


def _array(value):
    return value if isinstance(value, list) else []


def _track_fields(source, source_id, title, artist, album, cover, duration):
    if type(source_id) not in (int, str):
        return None
    identity = f'{source}:{source_id}'
    title = _text(title, 300)
    if not title or not IDENTITY.fullmatch(identity):
        return None
    track = {'id': identity, 'title': title, 'artist': artist[:500], 'album': _text(album, 300),
             'cover': cover if _cover_ok(source, cover) else ''}
    if type(duration) is int:
        seconds = duration if source == 'qq' else (duration + 500) // 1000
        if 0 < seconds <= 86400:
            track['duration'] = seconds
    return track


def _apple_track(row):
    fields = _object(row.get('attributes'))
    cover = _text(_object(fields.get('artwork')).get('url'), 500)
    cover = cover.replace('{w}', '600').replace('{h}', '600').replace('{f}', 'jpg')
    track = _track_fields('apple', row.get('id'), fields.get('name'), _text(fields.get('artistName'), 500),
                          fields.get('albumName'), cover, fields.get('durationInMillis'))
    if track:
        notes = _object(fields.get('editorialNotes'))
        if description := source_description(notes.get('standard')) or source_description(notes.get('short')):
            description = re.sub(r'<br\s*/?>', '\n', description, flags=re.I)
            description = source_description(unescape(re.sub(r'</?[bi]>', '', description, flags=re.I)))
            if description:
                track['description'] = description
    return track


def _spotify_musicdl_track(row):
    fields = _object(_object(row.get('item')).get('data'))
    source_id = fields.get('id') or _text(fields.get('uri'), 50).removeprefix('spotify:track:')
    album = _object(fields.get('albumOfTrack'))
    images = _array(_object(album.get('coverArt')).get('sources'))
    cover = next((url for image in reversed(images)
                  if (url := _object(image).get('url')) and _cover_ok('spotify', url)), '')
    people = _array(_object(fields.get('artists')).get('items'))
    names = [_text(_object(_object(person).get('profile')).get('name'), 120) for person in people[:20]]
    duration = _object(fields.get('duration')).get('totalMilliseconds')
    return _track_fields('spotify', source_id, fields.get('name'), '、'.join(filter(None, names)), album.get('name'),
                         cover, duration)


def _spotify_web_track(row):
    if not isinstance(row, dict):
        return None
    album = _object(row.get('album'))
    cover = next((url for image in _array(album.get('images'))
                  if (url := _object(image).get('url')) and _cover_ok('spotify', url)), '')
    names = [_text(_object(person).get('name'), 120) for person in _array(row.get('artists'))[:20]]
    return _track_fields('spotify', row.get('id'), row.get('name'), '、'.join(filter(None, names)), album.get('name'),
                         cover, row.get('duration_ms'))


def _track(source, row):
    if not isinstance(row, dict):
        return None
    if source == 'apple':
        return _apple_track(row)
    if source == 'spotify':
        return _spotify_musicdl_track(row)
    source_id = row.get('id' if source == 'netease' else 'mid')
    people = row.get('ar' if source == 'netease' else 'singer')
    names = [_text(_object(person).get('name'), 120) for person in _array(people)[:20]]
    album = _object(row.get('al' if source == 'netease' else 'album'))
    cover = ''
    if source == 'netease':
        cover = _text(album.get('picUrl'), 500).replace('http://', 'https://', 1)
    elif mid := _text(album.get('mid'), 30):
        cover = f'https://y.gtimg.cn/music/photo_new/T002R800x800M000{mid}.jpg'
    duration = row.get('dt' if source == 'netease' else 'interval')
    return _track_fields(source, source_id, row.get('name') or row.get('title'), '、'.join(filter(None, names)),
                         album.get('name') or album.get('title'), cover, duration)


def _run_musicdl(value, action):
    local = Path(storage_journal.local_root())
    runtime = local / 'musicdl-venv'
    python = runtime / ('Scripts/python.exe' if os.name == 'nt' else 'bin/python')
    if not python.is_file():
        raise CatalogError(503, '本机尚未安装 MusicDL')
    script = Path(config.BASE_DIR) / 'tools' / 'search_musicdl.py'
    try:
        timeout = 35 if action in ('search', 'ximalaya', 'music-playback', 'music-tags') else 16
        result = subprocess.run([str(python), '-I', '-B', str(script), action], cwd=local, input=value, encoding='utf-8',
                                capture_output=True, timeout=timeout, check=True,
                                creationflags=getattr(subprocess, 'CREATE_NO_WINDOW', 0))
        return json.loads(result.stdout)
    except subprocess.TimeoutExpired:
        raise CatalogError(504, 'MusicDL 请求超时，请稍后重试') from None
    except (OSError, subprocess.CalledProcessError, ValueError):
        raise CatalogError(502, 'MusicDL 本机运行环境无法读取，请检查安装') from None


def probe_cookie(source, body):
    if set(body) - {'token'}:
        raise ValueError('无效的连接实测请求')
    settings = cookie_settings[source]
    label = settings.name
    cookie = settings.validate(body['token']) if 'token' in body else settings.token()
    if not cookie:
        raise ValueError(f'请填写{label} Cookie')
    started = time.monotonic()
    try:
        logged_in = _run_musicdl(cookie, f'{source}-test')
    except CatalogError as error:
        return error.status, {'error': str(error)}
    if logged_in is False:
        return 401, {'error': f'{label} Cookie 已失效，请重新登录网页版并更新 Cookie'}
    if logged_in is not True:
        return 502, {'error': f'暂时无法验证{label}登录状态，请稍后重试'}
    return 200, {'ok': True, 'elapsedMs': round((time.monotonic() - started) * 1000),
                 'checkedAt': datetime.now(timezone.utc).isoformat(), 'message': f'{label}登录已验证'}


def _search_musicdl(term, source, page):
    sources = (source,) if source else SOURCES
    cookie = ''
    if 'netease' in sources:
        try:
            cookie = netease_settings.token()
        except ValueError:
            pass
    payload = {'query': term, 'cookie': cookie}
    if source:
        payload.update(source=source, page=page)
    rows = _run_musicdl(json.dumps(payload, ensure_ascii=False), 'search')
    if not isinstance(rows, dict) or not any(isinstance(rows.get(source), list) for source in sources):
        raise CatalogError(502, 'MusicDL 暂时无法连接音乐来源，请稍后重试')
    return rows


def _search_parameters(query):
    values = query.get('query', [])
    term = values[0].strip() if len(values) == 1 and isinstance(values[0], str) else ''
    if not 0 < len(term) <= 120:
        raise ValueError('请输入不超过 120 字的歌曲名或歌手名')
    page_values = query.get('page', ['1'])
    if len(page_values) != 1 or not re.fullmatch(r'[1-9][0-9]{0,7}', page_values[0]):
        raise ValueError('页码不正确')
    return term, int(page_values[0])


def search(query):
    term, page = _search_parameters(query)
    source_values = query.get('source', [''])
    if len(source_values) != 1 or source_values[0] not in ('', *SOURCES):
        raise ValueError('音乐来源不正确')
    source = source_values[0]
    if page > 1 and not source:
        raise ValueError('加载更多时请选择音乐来源')
    sources = (source,) if source else SOURCES
    try:
        rows = _search_musicdl(term, source, page)
    except CatalogError as error:
        return error.status, {'error': str(error)}
    found = {}
    unavailable = []
    audio_urls = _object(rows.get('fullAudioUrls'))
    full_audio_urls = {}
    has_more = _object(rows.get('hasMore'))
    next_pages = {}
    for source in sources:
        items = rows.get(source)
        if not isinstance(items, list):
            unavailable.append(source)
            continue
        if has_more.get(source) is True:
            next_pages[source] = page + 1
        for row in items[:12]:
            if item := _track(source, row):
                identity = item['id']
                found.setdefault(identity, item)
                if url := _full_audio_url(source, audio_urls.get(identity)):
                    full_audio_urls[identity] = url
    result = {'results': list(found.values()), 'unavailable': unavailable}
    if full_audio_urls:
        result['fullAudioUrls'] = full_audio_urls
    if next_pages:
        result['nextPages'] = next_pages
    return 200, result


def search_spotify(query):
    term, page = _search_parameters(query)
    try:
        rows, more = spotify_catalog.search(term, page)
    except CatalogError as error:
        return error.status, {'error': str(error)}
    found = {}
    for row in rows:
        if item := _spotify_web_track(row):
            found.setdefault(item['id'], item)
    result = {'results': list(found.values()), 'unavailable': []}
    if more:
        result['nextPages'] = {'spotify': page + 1}
    return 200, result


def _path():
    return Path(config.DATA_DIR) / 'musicdl-tracks.json'


def _valid_tags(tags):
    return (isinstance(tags, list) and len(tags) <= 100
            and all(isinstance(tag, str) and 0 < len(tag) <= 64 and tag == tag.strip() for tag in tags)
            and len(set(tags)) == len(tags))


def _valid_track(row):
    if (not isinstance(row, dict) or set(row) - {'duration', 'preview', 'tags', 'customMarkdown', 'description', 'media'} != FIELDS
            or not isinstance(row['id'], str) or not IDENTITY.fullmatch(row['id'])):
        return False
    source, identity = row['id'].split(':', 1)
    if source == 'local':
        media = local_av.media_reference('audio', row.get('media'), identity)
        if not media or (row['cover'] != '' and not local_av.cover_reference('audio', media, row['cover'])):
            return False
    elif 'media' in row or not _cover_ok(source, row['cover']):
        return False
    return (isinstance(row['title'], str) and bool(row['title'].strip()) and len(row['title']) <= 300
            and isinstance(row['artist'], str) and len(row['artist']) <= 500
            and isinstance(row['album'], str) and len(row['album']) <= 300
            and ('tags' not in row or _valid_tags(row['tags']))
            and ('customMarkdown' not in row or valid_markdown(row['customMarkdown']))
            and ('description' not in row or valid_description(row['description']))
            and ('duration' not in row or type(row['duration']) is int and 0 < row['duration'] <= 86400)
            and ('preview' not in row or (source in EXTERNAL_ONLY_SOURCES and bool(row['preview'])
                 and _audio_url(source, row['preview']) == row['preview'])))


def tracks():
    try:
        rows = json.loads(_path().read_text(encoding='utf-8'))
    except FileNotFoundError:
        rows = []
    if not isinstance(rows, list) or any(not _valid_track(row) for row in rows):
        raise ValueError('MusicDL 单曲索引格式不正确')
    return {'tracks': rows}


@storage.serialized
def update_track_tags(body):
    required = {'id', 'tags', 'previousTags'}
    text_fields = {'customMarkdown', 'previousMarkdown'}
    if set(body) not in (required, required | text_fields) or not isinstance(body['id'], str) or not IDENTITY.fullmatch(body['id']):
        raise ValueError('MusicDL 单曲编号或标签请求格式不正确')
    tags, previous = body['tags'], body['previousTags']
    if not _valid_tags(tags) or not _valid_tags(previous):
        raise ValueError('最多添加 100 个不同的标签，每个标签不超过 64 字')
    edits = [('tags', tags, previous, [])]
    if 'customMarkdown' in body:
        if not all(valid_markdown(body[field]) for field in text_fields):
            raise ValueError('自定义文本最多 120000 字')
        edits.append(('customMarkdown', body['customMarkdown'], body['previousMarkdown'], ''))

    rows = tracks()['tracks']
    for track in rows:
        if track['id'] != body['id']:
            continue
        changes = {}
        for field, proposed, baseline, default in edits:
            current = track.get(field, default)
            if current == proposed:
                continue
            if current != baseline:
                return 409, {'error': '单曲资料已在别处修改，请重新读取后再编辑'}
            changes[field] = proposed
        if changes:
            track.update(changes)
            storage.write_json(str(_path()), rows)
        return 200, {'tracks': rows}
    return 404, {'error': '这首单曲已移出收藏'}


@storage.serialized
def transform_track_tags(transform, members=None):
    rows = tracks()['tracks']
    count = 0
    for track in rows:
        if members is not None and track['id'] not in members:
            continue
        current = track.get('tags', [])
        updated = transform(current)
        if updated != current:
            if not _valid_tags(updated):
                raise ValueError('单曲标签格式不正确')
            track['tags'] = updated
            count += 1
    if count:
        storage.write_json(str(_path()), rows)
    return count


def _netease_audio(song_id):
    endpoint = f'https://music.163.com/song/media/outer/url?id={song_id}.mp3'
    request = Request(endpoint, headers={'User-Agent': 'MAERS-CMS/1.0'})
    try:
        with build_opener(NoRedirect).open(request, timeout=6):
            return ''
    except HTTPError as error:
        with error:
            return error.headers.get('Location', '') if error.code in (301, 302, 303, 307, 308) else ''


def _audio_url(source, value):
    if not isinstance(value, str) or len(value) > 2048 or re.search(r'[\s\\]', value):
        return ''
    try:
        parsed = urlsplit(value)
    except ValueError:
        return ''
    if (parsed.scheme not in ('http', 'https') or not AUDIO_HOSTS[source].fullmatch(parsed.netloc)
            or not AUDIO_PATHS[source].fullmatch(parsed.path)):
        return ''
    return urlunsplit(('https', parsed.netloc, parsed.path, parsed.query, ''))


def _full_audio_url(source, value):
    if source in ('netease', 'qq'):
        return _audio_url(source, value)
    if source == 'apple' and isinstance(value, str) and len(value) <= 2048 and APPLE_FULL_AUDIO.fullmatch(value):
        return value
    return ''


def _collected_track(query):
    values = query.get('id', [])
    if len(values) != 1 or not isinstance(values[0], str) or not IDENTITY.fullmatch(values[0]):
        raise ValueError('单曲编号不正确')
    identity = values[0]
    return next((row for row in tracks()['tracks'] if row['id'] == identity), None)


def playback(query):
    qualities = query.get('quality')
    if qualities is not None and (len(qualities) != 1 or qualities[0] not in PLAYBACK_QUALITIES):
        raise ValueError('播放音质不正确')
    track = _collected_track(query)
    if track is None:
        return 404, {'error': '单曲未收录'}
    source, song_id = track['id'].split(':', 1)
    if source == 'local':
        return 200, {'url': 'library/' + track['media']}
    if qualities and source in cookie_settings:
        quality = qualities[0]
        cookie = cookie_settings[source].token()
        public_netease = source == 'netease' and quality == 'standard' and not cookie
        try:
            result = _object(_run_musicdl(json.dumps({'source': source, 'id': song_id, 'quality': quality,
                                                     'cookie': cookie}), 'music-playback'))
            if result.get('unavailable') is True:
                raise CatalogError(502, '暂时无法连接音乐来源')
        except CatalogError as error:
            if not public_netease:
                return error.status, {'error': str(error)}
        else:
            url = _audio_url(source, result.get('url'))
            actual = result.get('quality')
            if url and (actual == quality or (quality == 'standard' and actual is None)):
                return 200, {'url': url, 'quality': quality}
            return 404, {'error': '该档位暂无可用的完整音源'}
    try:
        if source == 'netease':
            value = _netease_audio(song_id)
        elif source == 'qq':
            value = _run_musicdl(song_id, 'qq-playback')
        else:
            value = ''
    except CatalogError as error:
        return error.status, {'error': str(error)}
    except OSError:
        return 502, {'error': '暂时无法连接音乐来源'}
    url = _audio_url(source, value)
    return (200, {'url': url}) if url else (404, {'error': '来源暂未提供可用的播放地址'})


def _source_lyrics(source, song_id):
    headers = {'User-Agent': 'Mozilla/5.0', 'Accept': 'application/json'}
    if source == 'netease':
        query = urlencode({'id': song_id, 'lv': 1})
        headers['Referer'] = 'https://music.163.com/'
        data = read_json(Request(f'https://music.163.com/api/song/lyric?{query}', headers=headers), dict)
        lrc = data.get('lrc')
        return lrc.get('lyric') if isinstance(lrc, dict) else ''

    if source != 'qq':
        return ''
    endpoint = 'https://c.y.qq.com/lyric/fcgi-bin/fcg_query_lyric_new.fcg'
    query = urlencode({'songmid': song_id, 'g_tk': 5381, 'loginUin': 0, 'hostUin': 0, 'format': 'json',
                       'inCharset': 'utf8', 'outCharset': 'utf-8', 'platform': 'yqq'})
    headers['Referer'] = 'https://y.qq.com/portal/player.html'
    data = read_json(Request(f'{endpoint}?{query}', headers=headers), dict)
    encoded = data.get('lyric')
    return base64.b64decode(encoded, validate=True).decode('utf-8-sig') if isinstance(encoded, str) else ''


def _lyric_lines(value):
    if not isinstance(value, str) or not value:
        return []
    value = unescape(value).lstrip('\ufeff')
    offset = LRC_OFFSET.search(value)
    offset_ms = int(offset[1]) if offset else 0
    timed, plain = [], []
    for line in value.splitlines():
        line = line.strip()
        if not line or LRC_METADATA.fullmatch(line):
            continue
        times = LRC_TIME.findall(line)
        if not times:
            plain.append({'time': None, 'text': line})
            continue
        text = LRC_TIME.sub('', line).strip()
        for minutes, seconds, fraction in times:
            millis = (int(minutes) * 60 + int(seconds)) * 1000 + int(fraction.ljust(3, '0'))
            timed.append({'time': max(0, millis - offset_ms) / 1000, 'text': text})
    return sorted(timed, key=lambda row: row['time']) if any(row['text'] for row in timed) else plain


def lyrics(query):
    track = _collected_track(query)
    if track is None:
        return 404, {'error': '单曲未收录'}
    try:
        value = _source_lyrics(*track['id'].split(':', 1))
    except (OSError, ValueError):
        return 502, {'error': '暂时无法读取歌词'}
    return 200, {'lines': _lyric_lines(value)}


def suggest_track_tags(item):
    if not _valid_track(item) or 'media' in item:
        raise ValueError('MusicDL 单曲资料格式不正确')
    if not site_settings.auto_tags_enabled():
        return []
    operation_status.update('正在识别音乐类型和氛围')
    # Only send the fields necessary to identify the recording.
    payload = {field: item[field] for field in ('id', 'title', 'artist', 'album', 'duration') if field in item}
    try:
        tags = _run_musicdl(json.dumps(payload, ensure_ascii=False), 'music-tags')
    except CatalogError:
        return []
    return tags if _valid_tags(tags) else []


def save_track(body, *, auto_tag=True):
    if set(body) == {'id', 'remove'} and body['remove'] is True:
        identity = body['id']
        if not isinstance(identity, str) or not IDENTITY.fullmatch(identity):
            raise ValueError('MusicDL 单曲编号不正确')
        return _store_track(identity, None)
    if set(body) != {'item'} or not _valid_track(body['item']) or 'media' in body['item']:
        raise ValueError('MusicDL 单曲资料格式不正确')
    item = body['item']
    suggestions = []
    if auto_tag and len(item.get('tags', [])) < 100 and not any(row['id'] == item['id'] for row in tracks()['tracks']):
        suggestions = suggest_track_tags(item)
    return _store_track(item['id'], item, suggestions)


def save_local_track(item):
    if not _valid_track(item) or 'media' not in item:
        raise ValueError('自建音乐资料格式不正确')
    return _store_track(item['id'], item)


@storage.transactional
def _store_track(identity, item, suggestions=()):
    previous = tracks()['tracks']
    entries = {row['id']: row for row in previous}
    is_new = item is not None and identity not in entries
    if item is None:
        entries.pop(identity, None)
    else:
        existing = entries.get(identity, {})
        if 'media' in item and existing:
            if any(existing.get(field) != value for field, value in item.items()):
                raise ValueError('媒体编号已被使用，请重新选择文件')
            return {'tracks': previous}
        if 'description' not in item and 'description' in existing:
            item = {**item, 'description': existing['description']}
        item = {**item, **{field: existing[field] for field in ('tags', 'customMarkdown') if field in existing}}
        if is_new and suggestions:
            item['tags'] = list(dict.fromkeys([*item.get('tags', []), *suggestions]))[:100]
        entries[identity] = item
    updated = list(entries.values())
    if is_new:
        updated = [entries[identity], *previous]
    if updated != previous:
        storage.write_json(str(_path()), updated)
        if is_new:
            resource_order.prepend_item('music', identity, entries)
    return {'tracks': updated}
