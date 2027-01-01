"""Look up music, available full audio URLs, and provider session status."""

import json
import math
import os
import re
import sys
import time
import unicodedata
from concurrent.futures import ThreadPoolExecutor
from contextlib import redirect_stdout
from urllib.parse import parse_qsl, urlencode, urljoin, urlsplit


PAGE_SIZE = 12
QQ_SEARCH = 'music.search.SearchCgiService.DoSearchForQQMusicMobile'
NETEASE_LEVELS = {'standard': 'standard', 'high': 'exhigh', 'lossless': 'lossless'}
NETEASE_ACTUAL = {'standard': 'standard', 'higher': 'high', 'exhigh': 'high', 'lossless': 'lossless',
                  'hires': 'lossless', 'jyeffect': 'lossless', 'jymaster': 'lossless', 'sky': 'lossless'}
QQ_FILENAMES = {'standard': ('M500', '.mp3'), 'high': ('M800', '.mp3'), 'lossless': ('F000', '.flac')}


def cookie_fields(cookie):
    return dict(part.strip().split('=', 1) for part in cookie.split(';') if '=' in part)


def page_results(rows, total, offset):
    if type(total) is int and total >= 0:
        return rows, bool(rows) and offset + PAGE_SIZE < total
    return rows, isinstance(rows, list) and len(rows) >= PAGE_SIZE


def apple_results(client, keyword, offset, *, storefront='us', language=None):
    timeout = (3, 4)
    url, = client._constructsearchurls(keyword, rule={'types': 'songs'}, request_overrides={'timeout': timeout})
    parsed = urlsplit(url)
    if parsed.scheme != 'https' or parsed.netloc != 'amp-api.music.apple.com':
        raise ValueError('Unknown Apple Music search host')
    if offset or language:
        params = dict(parse_qsl(parsed.query))
        if offset:
            params['offset'] = offset
        if language:
            params['l'] = language
        url = parsed._replace(path=f'/v1/catalog/{storefront}/search', query=urlencode(params)).geturl()
    with client.session.get(url, allow_redirects=False, timeout=timeout) as response:
        response.raise_for_status()
        songs = response.json()['results'].get('songs', {})
        return songs.get('data', []), bool(songs.get('next'))


def music_name(value):
    if not isinstance(value, str):
        return ''
    return ''.join(char for char in unicodedata.normalize('NFKC', value).casefold() if char.isalnum())


def music_base_name(value):
    if not isinstance(value, str):
        return ''
    return music_name(re.sub(r'[\(（\[【].*?[\)）\]】]', '', value))


def match_apple_song(track, rows):
    title, artist, album = (music_name(track.get(field)) for field in ('title', 'artist', 'album'))
    duration = track.get('duration')
    if not title or not artist:
        return None
    matches = []
    for row in rows:
        fields = row.get('attributes', {}) if isinstance(row, dict) else {}
        if not isinstance(fields, dict) or (music_name(fields.get('name')), music_name(fields.get('artistName'))) != (title, artist):
            continue
        same_album = bool(album) and music_name(fields.get('albumName')) == album
        milliseconds = fields.get('durationInMillis')
        difference = None
        if duration is not None:
            if type(milliseconds) is not int or abs(milliseconds / 1000 - duration) > 10:
                continue
            if type(milliseconds) is int:
                difference = abs(milliseconds / 1000 - duration)
        elif not same_album:
            continue
        matches.append((same_album, difference if difference is not None else 999, fields))
    matches.sort(key=lambda entry: (not entry[0], entry[1]))
    candidates = [fields for _, _, fields in matches]
    if not candidates:
        return None
    best_rank = (not matches[0][0], matches[0][1])
    best = [fields for same_album, difference, fields in matches if (not same_album, difference) == best_rank]
    isrcs = {fields.get('isrc') for fields in best if fields.get('isrc')}
    if len(isrcs) > 1:
        return None
    return best[0]


def apple_tag_metadata(client, track):
    from requests import RequestException

    source, identity = track['id'].split(':', 1)
    if source == 'apple':
        with client.session.get('https://amp-api.music.apple.com/v1/catalog/us/songs', params={'ids': identity},
                                allow_redirects=False, timeout=(3, 4)) as response:
            response.raise_for_status()
            return next((row['attributes'] for row in response.json()['data'] if row.get('id') == identity), {})
    if not track.get('title') or not track.get('artist'):
        return {}
    query = f"{track['title']} {track['artist']}"
    markets = [('cn', 'zh-Hans'), ('tw', 'zh-Hant')] if re.search(r'[\u3400-\u9fff]', query) else [('us', None)]
    for storefront, language in markets:
        try:
            rows, _ = apple_results(client, query, 0, storefront=storefront, language=language)
            if fields := match_apple_song(track, rows):
                return fields
        except (RequestException, ValueError, TypeError, LookupError, AttributeError):
            continue
    return {}


# Different Apple storefronts localize the same genre names.
APPLE_GENRES = {
    'pop': '流行', 'pop music': '流行', '流行乐': '流行', '流行樂': '流行', '流行音樂': '流行', '流行音乐': '流行',
    '国际流行': '流行', '國際流行': '流行', '國際流行樂': '流行',
    'mandopop': '华语流行', '国语流行乐': '华语流行', '國語流行樂': '华语流行', '華語流行樂': '华语流行',
    '国语流行': '华语流行', '國語流行': '华语流行', '華語流行': '华语流行',
    '华语流行乐': '华语流行', '华语流行音乐': '华语流行', '華語流行音樂': '华语流行',
    'cantopop': '粤语流行', 'cantopop/hk-pop': '粤语流行', '粤语流行乐': '粤语流行', '粵語流行樂': '粤语流行',
    'rock': '摇滚', '摇滚乐': '摇滚', '搖滾樂': '摇滚', 'alternative': '另类', '另类音乐': '另类', '另類音樂': '另类',
    'electronic': '电子', '电子音乐': '电子', '電子音樂': '电子', 'dance': '舞曲', 'dance music': '舞曲',
    'hip-hop/rap': '嘻哈', 'hip hop/rap': '嘻哈', '嘻哈/说唱': '嘻哈', '嘻哈/饒舌': '嘻哈',
    'r&b/soul': 'R&B / 灵魂乐', 'r&b': 'R&B / 灵魂乐', 'jazz': '爵士', '爵士乐': '爵士', '爵士樂': '爵士',
    'classical': '古典', '古典音乐': '古典', '古典音樂': '古典', 'soundtrack': '原声', 'soundtracks': '原声',
    '原声音乐': '原声', '原聲音樂': '原声', '原声带': '原声带', '原聲帶': '原声带',
    '电视原声带': '电视原声带', '電視原聲帶': '电视原声带', 'tv soundtrack': '电视原声带',
    'instrumental': '器乐', '器乐': '器乐', '器樂': '器乐',
    'new age': '新世纪', 'country': '乡村', 'folk': '民谣', 'blues': '布鲁斯',
    'singer/songwriter': '唱作', 'latin': '拉丁', 'metal': '金属', 'world': '世界音乐',
    'k-pop': '韩国流行', '韩国流行': '韩国流行', '韓國流行樂': '韩国流行', '韩国流行乐': '韩国流行', 'korean pop': '韩国流行', 'korean music': '韩国流行',
    'j-pop': '日本流行', '日本流行': '日本流行', '日本流行樂': '日本流行', '日本流行乐': '日本流行', 'japanese pop': '日本流行', 'japanese music': '日本流行',
    'indie pop': '独立流行', 'indie rock': '独立摇滚', 'pop/rock': 'Pop/Rock', '流行/摇滚': 'Pop/Rock',
}


def apple_genre_tags(fields):
    genres = fields.get('genreNames')
    if not isinstance(genres, list):
        return []
    tags = []
    for genre in genres:
        if not isinstance(genre, str) or not 0 < len(genre.strip()) <= 64:
            continue
        genre = genre.strip()
        if genre.casefold() in {'music', '音乐', '音樂'}:
            continue
        tag = APPLE_GENRES.get(genre.casefold(), genre)
        if tag not in tags:
            tags.append(tag)
    return tags


DEEZER_GENRES = {
    'pop': '流行', 'rock': '摇滚', 'dance': '舞曲', 'electronic': '电子', 'electro': '电子',
    'rap/hip hop': '嘻哈', 'hip hop/rap': '嘻哈', 'rap': '嘻哈', 'hip hop': '嘻哈',
    'r&b': 'R&B / 灵魂乐', 'r&b/soul': 'R&B / 灵魂乐', 'soul': 'R&B / 灵魂乐',
    'folk': '民谣', 'country': '乡村', 'jazz': '爵士', 'classical': '古典',
    'soundtrack': '原声', 'film/games': '原声', 'alternative': '另类', 'metal': '金属',
    'blues': '布鲁斯', 'latin': '拉丁', 'world': '世界音乐', 'new age': '新世纪',
    'k-pop': '韩国流行', 'j-pop': '日本流行', 'mandopop': '华语流行', 'cantopop': '粤语流行',
    'japanese music': '日本流行', 'korean music': '韩国流行', 'pop/rock': 'Pop/Rock',
    'tv soundtrack': '电视原声带',
    'ポップス': '流行', 'ポップ': '流行', 'ロック': '摇滚', 'ダンス': '舞曲', 'エレクトロニック': '电子',
    'ラップ/ヒップホップ': '嘻哈', 'r&b/ソウル': 'R&B / 灵魂乐', 'フォーク': '民谣',
    'カントリー': '乡村', 'ジャズ': '爵士', 'クラシック': '古典', 'サウンドトラック': '原声',
    '流行乐': '流行', '摇滚乐': '摇滚', '民谣': '民谣', '乡村': '乡村', '爵士': '爵士', '古典': '古典',
    '原声': '原声', '另类': '另类',
}


def deezer_genre_tags(fields):
    names = fields.get('genreNames') if isinstance(fields, dict) else None
    if not isinstance(names, list):
        return []
    tags = []
    for name in names:
        if not isinstance(name, str) or not 0 < len(name.strip()) <= 64:
            continue
        tag = DEEZER_GENRES.get(name.strip().casefold())
        if tag and tag not in tags:
            tags.append(tag)
    return tags


def match_deezer_track(track, rows):
    title = music_name(track.get('title'))
    base_title = music_base_name(track.get('title'))
    artist = music_name(track.get('artist'))
    album = music_name(track.get('album'))
    duration = track.get('duration')
    tokens = {music_name(part) for part in re.split(r'[、,，/&;；]+', track.get('artist') or '') if music_name(part)}
    if not title or not tokens or not isinstance(rows, list):
        return None
    candidates = []
    for row in rows:
        if not isinstance(row, dict):
            continue
        row_title = music_name(row.get('title'))
        exact_title = row_title == title
        loose_title = not exact_title and bool(base_title) and music_base_name(row.get('title')) == base_title
        if not exact_title and not loose_title:
            continue
        row_artist = row.get('artist') if isinstance(row.get('artist'), dict) else {}
        row_artist_name = row_artist.get('name') if isinstance(row_artist.get('name'), str) else ''
        row_tokens = {music_name(part) for part in re.split(r'[、,，/&;；]+', row_artist_name) if music_name(part)}
        artist_ok = music_name(row_artist_name) == artist or bool(tokens & row_tokens)
        row_album = row.get('album') if isinstance(row.get('album'), dict) else {}
        same_album = bool(album) and music_name(row_album.get('title')) == album
        row_duration = row.get('duration')
        difference = abs(row_duration - duration) if duration is not None and type(row_duration) is int else None
        if loose_title and not artist_ok and not same_album:
            continue
        if loose_title and not same_album and (difference is None or difference > 10):
            continue
        if duration is not None and not artist_ok and not same_album and (difference is None or difference > 10):
            continue
        elif duration is None and not (artist_ok or same_album):
            continue
        score = (0 if exact_title else 1, 0 if artist_ok and same_album else 1 if artist_ok else 2 if same_album else 3)
        candidates.append((score, difference if difference is not None else 999, row))
    if not candidates:
        return None
    candidates.sort(key=lambda entry: (*entry[0], entry[1]))
    return candidates[0][2]


def _deezer_json(path, **params):
    import requests
    headers = {'Accept': 'application/json', 'Accept-Language': 'en-US,en;q=0.9',
               'User-Agent': 'MaersPersonalWeb/1.0'}
    with requests.get(f'https://api.deezer.com/{path}', params=params or None, headers=headers,
                      allow_redirects=False, timeout=(3, 4)) as response:
        response.raise_for_status()
        return response.json()


def deezer_tag_metadata(track):
    from requests import RequestException
    try:
        data = _deezer_json('search', q=f"{track.get('title', '')} {track.get('artist', '')}".strip(), limit=10)
    except (OSError, RequestException, ValueError, TypeError, LookupError, AttributeError):
        return {}
    rows = data.get('data') if isinstance(data, dict) else None
    row = match_deezer_track(track, rows if isinstance(rows, list) else [])
    if not row or row.get('id') is None:
        return {}
    try:
        detail = _deezer_json(f"track/{row['id']}")
    except (OSError, RequestException, ValueError, TypeError, LookupError, AttributeError):
        return {}
    if not isinstance(detail, dict):
        return {}
    isrc = detail.get('isrc')
    fields = {'isrc': isrc if isinstance(isrc, str) else '', 'genreNames': []}
    album = detail.get('album') if isinstance(detail.get('album'), dict) else {}
    if album.get('id') is not None:
        try:
            album_data = _deezer_json(f"album/{album['id']}")
            genres = ((album_data.get('genres') or {}).get('data')) if isinstance(album_data, dict) else None
            if isinstance(genres, list):
                fields['genreNames'] = [g.get('name') for g in genres
                                        if isinstance(g, dict) and isinstance(g.get('name'), str)]
        except (OSError, RequestException, ValueError, TypeError, LookupError, AttributeError):
            pass
    return fields


def mood_tags(features):
    """按项目定义的低、中、高阈值组合 Recco 音乐特征。"""
    def level(name, low, high, *, minimum=None, maximum=None):
        value = features.get(name)
        if (type(value) not in (int, float) or not math.isfinite(value)
                or (minimum is not None and value < minimum) or (maximum is not None and value > maximum)):
            return None
        if value < low:
            return 'low'
        return 'high' if value >= high else 'medium'

    valence = level('valence', 0.35, 0.65, minimum=0, maximum=1)
    energy = level('energy', 0.35, 0.65, minimum=0, maximum=1)
    loudness = level('loudness', -14, -8)
    tempo = level('tempo', 90, 120, minimum=0.001)
    rules = (
        ('悲伤', valence == 'low' and energy == 'low'),
        ('忧伤', valence == 'low' and energy == 'medium'),
        ('平静', valence == 'medium' and energy == 'low'),
        ('舒缓', energy == 'low' and tempo == 'low'),
        ('柔和', energy == 'low' and loudness == 'low'),
        ('轻松', valence == 'high' and energy == 'low'),
        ('欢快', valence == 'high' and energy == 'medium'),
        ('活力', energy == 'high' and tempo == 'high'),
        ('热烈', valence == 'high' and energy == 'high'),
        ('紧张', valence == 'low' and energy == 'high'),
        ('强烈', energy == 'high' and loudness == 'high'),
    )
    return [tag for tag, matched in rules if matched]


def recco_tags(isrc):
    import requests

    if not isinstance(isrc, str) or not re.fullmatch(r'[A-Z]{2}[A-Z0-9]{3}[0-9]{7}', isrc):
        return []
    with requests.get('https://api.reccobeats.com/v1/audio-features', params={'ids': isrc},
                      headers={'Accept': 'application/json'}, allow_redirects=False, timeout=(3, 4)) as response:
        response.raise_for_status()
        rows = response.json().get('content', [])
    matches = [mood_tags(row) for row in rows if isinstance(row, dict) and row.get('isrc') == isrc]
    return [tag for tag in matches[0] if all(tag in tags for tags in matches)] if matches else []


def music_tags(track, client=None):
    """按相符曲目的类型来源和音频特征生成标签建议。"""
    from requests import RequestException

    tags = []
    isrcs = []
    apple_fields = {}
    try:
        if client is None:
            from musicdl.modules.sources.apple import AppleMusicClient
            client = AppleMusicClient(work_dir=os.getcwd(), search_size_per_page=PAGE_SIZE,
                                      search_size_per_source=PAGE_SIZE, disable_print=True)
        apple_fields = apple_tag_metadata(client, track)
        tags = apple_genre_tags(apple_fields)
    except (OSError, RequestException, ValueError, TypeError, LookupError, AttributeError):
        apple_fields = {}
    if isinstance(apple_fields.get('isrc'), str) and apple_fields['isrc']:
        isrcs.append(apple_fields['isrc'])
    mood = []
    for isrc in isrcs:
        try:
            mood.extend(recco_tags(isrc))
        except (OSError, RequestException, ValueError, TypeError, LookupError, AttributeError):
            pass
    if not tags or not mood:
        try:
            deezer = deezer_tag_metadata(track)
        except (OSError, RequestException, ValueError, TypeError, LookupError, AttributeError):
            deezer = {}
        if not tags:
            tags = deezer_genre_tags(deezer)
        deezer_isrc = deezer.get('isrc') if isinstance(deezer, dict) else None
        if isinstance(deezer_isrc, str) and deezer_isrc and deezer_isrc not in isrcs:
            isrcs.append(deezer_isrc)
            if not mood:
                try:
                    mood.extend(recco_tags(deezer_isrc))
                except (OSError, RequestException, ValueError, TypeError, LookupError, AttributeError):
                    pass
    tags.extend(mood)
    return list(dict.fromkeys(tags))


def apple_audio_urls(client, song_ids):
    with client.session.get('https://amp-api.music.apple.com/v1/catalog/us/songs',
                            params={'ids': ','.join(song_ids), 'extend': 'extendedAssetUrls'},
                            allow_redirects=False, timeout=(3, 4)) as response:
        response.raise_for_status()
        songs = response.json()['data']
    urls = {}
    for song in songs:
        song_id = song.get('id')
        assets = song.get('attributes', {}).get('extendedAssetUrls') or {}
        if song_id in song_ids and (url := assets.get('enhancedHls')):
            urls[song_id] = url
    return urls


def spotify_results(client, keyword, offset):
    request, = client._constructsearchurls(keyword, request_overrides={'timeout': (3, 4)})
    request['inputs']['offset'] = offset
    results = request['api'](**request['inputs'])['data']['searchV2']
    tracks = results.get('tracksV2') or results['tracks']
    return page_results(tracks.get('items', []), tracks.get('totalCount'), offset)


def source_results(client, keyword, source, netease_cookie='', page=1):
    import requests

    # MusicDL's normal search also resolves downloadable audio. Use its search request only.
    offset = (page - 1) * PAGE_SIZE
    if source == 'apple':
        return apple_results(client, keyword, offset)
    if source == 'spotify':
        return spotify_results(client, keyword, offset)
    options = {'highlight': 0} if source == 'qq' else None
    request, = client._constructsearchurls(keyword, rule=options)
    url = request['url']
    parsed = urlsplit(url)
    hosts = {'netease': {'music.163.com'}, 'qq': {'u.y.qq.com', 'u6.y.qq.com'}}
    if parsed.scheme != 'https' or parsed.netloc not in hosts[source]:
        raise ValueError('Unknown MusicDL source host')
    headers = {'User-Agent': 'MAERS-CMS/1.0', 'Accept': 'application/json',
               'Referer': 'https://y.qq.com/' if source == 'qq' else 'https://music.163.com/'}
    if source == 'netease' and netease_cookie:
        headers['Cookie'] = netease_cookie
    data = request['data']
    if page > 1:
        if source == 'qq':
            body = json.loads(data)
            body[QQ_SEARCH]['param']['page_num'] = page
            data = json.dumps(body, ensure_ascii=False, separators=(',', ':')).encode('utf-8')
        else:
            data = {**data, 'offset': offset}
    response = requests.post(url, data=data, headers=headers, allow_redirects=False, timeout=(4, 6))
    if response.status_code != 200:
        raise ValueError('Music search unavailable')
    payload = response.json()
    if source == 'netease':
        if payload.get('code') != 200:
            raise ValueError('NetEase search unavailable')
        result = payload['result']
        return page_results(result.get('songs', []), result.get('songCount'), offset)
    result = payload[QQ_SEARCH]
    if result['code'] != 0:
        raise ValueError('QQ Music search unavailable')
    data = result['data']
    return page_results(data['body'].get('item_song', []), (data.get('meta') or {}).get('sum'), offset)


def netease_audio_sources(song_ids, quality='standard', cookie=''):
    import requests
    from musicdl.modules.utils.neteaseutils import EapiCryptoUtils

    endpoint = 'https://interface3.music.163.com/eapi/song/enhance/player/url/v1'
    client = {'os': 'pc', **cookie_fields(cookie)}
    params = EapiCryptoUtils.encryptparams(url=endpoint, payload={
        'ids': [int(song_id) for song_id in song_ids], 'level': NETEASE_LEVELS[quality],
        'encodeType': 'flac' if quality == 'lossless' else 'mp3', 'header': json.dumps(client),
    })
    headers = {'User-Agent': 'MAERS-CMS/1.0', 'Accept': 'application/json', 'Referer': 'https://music.163.com/'}
    with requests.post(endpoint, data={'params': params}, headers=headers, cookies=client,
                       allow_redirects=False, timeout=(3, 4)) as response:
        if response.status_code != 200:
            return {}
        payload = response.json()
    if payload.get('code') != 200:
        return {}
    sources = {}
    for entry in payload['data']:
        song_id = str(entry.get('id'))
        if song_id not in song_ids or entry.get('code') != 200 or entry.get('freeTrialInfo') is not None or not entry.get('url'):
            continue
        actual = NETEASE_ACTUAL.get(entry.get('level'))
        if actual is None:
            bitrate = entry.get('br')
            if entry.get('type') == 'flac':
                actual = 'lossless'
            elif type(bitrate) is int and bitrate > 0:
                actual = 'high' if bitrate >= 192000 else 'standard'
        sources[song_id] = {'url': entry['url'], 'quality': actual}
    return sources


def full_audio_urls(client, source, rows):
    if source in ('netease', 'apple'):
        field, pattern = 'id', r'[1-9][0-9]{0,19}'
    elif source == 'qq':
        field, pattern = 'mid', r'[A-Za-z0-9]{1,30}'
    else:
        return {}
    ids = (str(row.get(field, '')) for row in rows if isinstance(row, dict))
    song_ids = list(dict.fromkeys(song_id for song_id in ids if re.fullmatch(pattern, song_id)))
    if not song_ids:
        return {}
    if source == 'apple':
        return apple_audio_urls(client, song_ids)
    if source == 'netease':
        return {song_id: audio['url'] for song_id, audio in netease_audio_sources(song_ids).items()}
    return qq_audio_urls(song_ids)


def lookup(keyword, netease_cookie='', source=None, page=1):
    """查询单曲并统一标题、作者与播放候选，供后台按来源分页。"""
    import requests
    from musicdl.modules.sources.apple import AppleMusicClient
    from musicdl.modules.sources.netease import NeteaseMusicClient
    from musicdl.modules.sources.qq import QQMusicClient
    from musicdl.modules.sources.spotify import SpotifyMusicClient

    settings = {'work_dir': os.getcwd(), 'search_size_per_page': PAGE_SIZE, 'search_size_per_source': PAGE_SIZE, 'disable_print': True}
    clients = {'netease': NeteaseMusicClient, 'qq': QQMusicClient, 'apple': AppleMusicClient, 'spotify': SpotifyMusicClient}
    if source:
        clients = {source: clients[source]}

    def fetch(source, cls):
        client = cls(**settings)
        rows, more = source_results(client, keyword, source, netease_cookie, page)
        urls = {}
        if isinstance(rows, list):
            rows = rows[:PAGE_SIZE]
            try:
                urls = full_audio_urls(client, source, rows)
            except (OSError, requests.RequestException, TypeError, ValueError, LookupError, AttributeError):
                pass
        return rows, more, urls

    with ThreadPoolExecutor(max_workers=len(clients)) as pool:
        jobs = {source: pool.submit(fetch, source, cls) for source, cls in clients.items()}
        results = {}
        audio_urls = {}
        has_more = {}
        for source, job in jobs.items():
            try:
                rows, more, urls = job.result()
                if isinstance(rows, list):
                    results[source] = rows
                    audio_urls.update({f'{source}:{song_id}': url for song_id, url in urls.items()})
                    if more:
                        has_more[source] = True
            except (OSError, requests.RequestException, TypeError, ValueError, LookupError, AttributeError):
                continue
        if audio_urls:
            results['fullAudioUrls'] = audio_urls
        if has_more:
            results['hasMore'] = has_more
        return results


def netease_login_status(cookie):
    import requests
    from musicdl.modules.utils.neteaseutils import WeapiCryptoUtils

    csrf = next((part.removeprefix('__csrf=') for part in cookie.split('; ') if part.startswith('__csrf=')), '')
    data = WeapiCryptoUtils.encryptparams({'csrf_token': csrf})
    headers = {'User-Agent': 'MAERS-CMS/1.0', 'Accept': 'application/json',
               'Referer': 'https://music.163.com/', 'Cookie': cookie}
    try:
        with requests.post('https://music.163.com/weapi/nuser/account/get', data=data, headers=headers,
                           allow_redirects=False, timeout=(4, 6)) as response:
            if response.status_code in (401, 403):
                return False
            if response.status_code != 200:
                return None
            payload = response.json()
    except (requests.RequestException, ValueError):
        return None
    if not isinstance(payload, dict):
        return None
    if payload.get('code') in (301, 401, 403):
        return False
    if payload.get('code') != 200:
        return None
    profile = payload.get('profile')
    user_id = profile.get('userId') if isinstance(profile, dict) else None
    return type(user_id) is int and user_id > 0


def qq_request(module, method, params, cookie):
    import requests
    from musicdl.modules.utils.qqutils import Credential, QQMusicClientUtils

    credential = Credential.fromcookiesdict(cookie_fields(cookie)) if cookie else Credential()
    payload = QQMusicClientUtils.buildrequestdata(params=params, module=module, method=method,
                                                 credential=credential, common_override={'ct': '19'})
    headers = {'User-Agent': 'MAERS-CMS/1.0', 'Accept': 'application/json', 'Referer': 'https://y.qq.com/'}
    if cookie:
        headers['Cookie'] = cookie
    with requests.post(QQMusicClientUtils.endpoint, json=payload, headers=headers,
                       allow_redirects=False, timeout=(4, 6)) as response:
        return response.status_code, response.json() if response.status_code == 200 else {}


def qq_login_status(cookie):
    from requests import RequestException

    try:
        status, payload = qq_request('music.UserInfo.userInfoServer', 'GetLoginUserInfo', {}, cookie)
        if status in (401, 403):
            return False
        result = payload.get('music.UserInfo.userInfoServer.GetLoginUserInfo') or {}
        if result.get('code') in (1000, 104401, 104400):
            return False
        if result.get('code') == 0:
            return bool((result.get('data') or {}).get('info'))
    except (RequestException, ValueError, AttributeError):
        return None
    return None


def qq_audio_sources(song_ids, quality='standard', cookie=''):
    from musicdl.modules.utils.qqutils import QQMusicClientUtils

    prefix, extension = QQ_FILENAMES[quality]
    params = {'filename': [f'{prefix}{song_id}{song_id}{extension}' for song_id in song_ids],
              'guid': QQMusicClientUtils.randomguid(), 'songmid': song_ids, 'songtype': [0] * len(song_ids)}
    status, payload = qq_request('music.vkey.GetVkey', 'UrlGetVkey', params, cookie)
    if status != 200:
        return {}
    data = (payload.get('music.vkey.GetVkey.UrlGetVkey') or {}).get('data') or {}
    sources = {}
    for entry in data.get('midurlinfo') or []:
        song_id = entry.get('songmid')
        if song_id not in song_ids or entry.get('result') != 0 or entry.get('freeTrialInfo') is not None:
            continue
        path = entry.get('purl') or entry.get('wifiurl')
        if isinstance(path, str) and path:
            filename = urlsplit(path).path.rsplit('/', 1)[-1]
            actual = next((tier for tier, (start, end) in QQ_FILENAMES.items()
                           if filename.startswith(start) and filename.endswith(end)), None)
            sources.setdefault(song_id, {'url': urljoin(QQMusicClientUtils.music_domain, path), 'quality': actual})
    return sources


def qq_audio_urls(song_ids):
    from requests import RequestException

    try:
        return {song_id: audio['url'] for song_id, audio in qq_audio_sources(song_ids).items()}
    except (RequestException, ValueError, TypeError, AttributeError):
        return {}


def qq_playback(song_id):
    return qq_audio_urls([song_id]).get(song_id, '')


def music_playback(payload):
    from requests import RequestException

    sources = {'netease': netease_audio_sources, 'qq': qq_audio_sources}
    source, song_id, quality = payload['source'], payload['id'], payload['quality']
    try:
        return sources[source]([song_id], quality, payload['cookie']).get(song_id, {})
    except (RequestException, ValueError, TypeError, LookupError, AttributeError):
        return {'unavailable': True}


def ximalaya_catalog(payload):
    """接收父进程的频道或单集资料查询，在独立环境中调用喜马拉雅适配器。"""
    from requests import RequestException
    from musicdl.modules.audiobooks.ximalaya import XimalayaMusicClient

    client = XimalayaMusicClient(allowed_search_types=['album'], search_size_per_source=PAGE_SIZE,
                                 search_size_per_page=PAGE_SIZE, disable_print=True)

    def request(url, referer, params=None):
        headers = {**client.default_search_headers, 'Referer': referer, 'xm-sign': client.getxmsign()}
        with client.session.get(url, params=params, headers=headers, timeout=(3, 4), allow_redirects=False) as response:
            response.raise_for_status()
            return response.json()

    site = 'https://www.ximalaya.com'
    operation = payload['operation']

    def search_albums(keyword):
        url, = client._constructsearchurls(keyword)
        if urlsplit(url).netloc != 'www.ximalaya.com' or urlsplit(url).scheme != 'https':
            raise ValueError('Unexpected Ximalaya search host')
        result = request(url, site)
        data = result.get('data') or {}
        search_result = (data.get('result') or {}).get('response') or data.get('album') or {}
        rows = search_result.get('docs')
        if result.get('ret') not in (None, 0, 200) or not isinstance(rows, list):
            raise ValueError('Ximalaya search unavailable')
        return rows

    if operation == 'search':
        return {'rows': search_albums(payload['query'])}

    identity = payload['id']
    if not re.fullmatch(r'[1-9][0-9]{0,19}', identity):
        raise ValueError('Invalid Ximalaya identifier')
    def episode_page():
        page = payload.get('page', 1)
        size = 20 if 'page' in payload else 1
        if type(page) is not int or not 1 <= page <= 9999:
            raise ValueError('Invalid Ximalaya episode page')
        referer = f'{site}/album/{identity}'
        def page_result(rows, data):
            total = data.get('totalCount', data.get('trackTotalCount'))
            has_more = page * size < total if type(total) is int else len(rows) >= size
            return {'rows': rows[:size], 'hasMore': bool(rows) and has_more}
        try:
            result = request(f'{site}/revision/play/v1/show', referer,
                             {'id': identity, 'num': page, 'sort': 0, 'size': size, 'ptype': 0})
            data = result.get('data') or {}
            if result.get('ret') == 200 and isinstance(data.get('tracksAudioPlay'), list):
                return page_result(data['tracksAudioPlay'], data)
        except (RequestException, ValueError):
            pass
        result = request('https://mobile.ximalaya.com/mobile/v1/album/track/', referer,
                         {'albumId': identity, 'pageId': page, 'pageSize': size})
        data = result.get('data') or {}
        if result.get('ret') == 0 and isinstance(data.get('list'), list):
            return page_result(data['list'], data)
        raise ValueError('Ximalaya episodes unavailable')

    if operation == 'episodes':
        return episode_page()

    if operation == 'playback':
        referer = f'{site}/sound/{identity}'
        try:
            data = request(f'https://m.ximalaya.com/tracks/{identity}.json', referer)
            if data.get('ret') in (None, 0, 200) and not data.get('isPaid'):
                if url := data.get('play_path_64') or data.get('play_path_32') or data.get('play_path'):
                    return {'url': url}
        except (RequestException, ValueError):
            pass
        try:
            result = request(f'{site}/revision/play/v1/audio', referer, {'id': identity, 'ptype': 1})
            data = result.get('data') or {}
            if result.get('ret') == 200 and not data.get('isPaid') and data.get('src'):
                return {'url': data['src']}
        except (RequestException, ValueError):
            pass
        try:
            headers = {'Accept': 'application/json, text/plain, */*',
                       'User-Agent': 'ting_6.7.9(GM1900,Android29)',
                       'Referer': referer, 'xm-sign': client.getxmsign()}
            with client.session.get(f'{site}/mobile-playpage/track/v3/baseInfo/{int(time.time() * 1000)}',
                                    params={'device': 'www2', 'trackQualityLevel': '2', 'trackId': identity},
                                    headers=headers, timeout=(3, 4), allow_redirects=False) as response:
                response.raise_for_status()
                result = response.json()
            info = result.get('trackInfo') if isinstance(result, dict) else None
            if (isinstance(result, dict) and result.get('ret') == 0 and isinstance(info, dict)
                    and info.get('isAuthorized')):
                order = XimalayaMusicClient.QUALITY_ORDER
                candidates = [item for item in (info.get('playUrlList') or [])
                              if isinstance(item, dict) and isinstance(item.get('url'), str)]
                candidates.sort(key=lambda item: order.index(item['type']) if item.get('type') in order else len(order))
                for item in candidates:
                    url = client.decryptplayurl(item['url'])
                    if isinstance(url, str) and url.startswith('https://'):
                        return {'url': url}
        except (RequestException, ValueError, TypeError, AttributeError):
            pass
        return {'url': None}
    raise ValueError('Unknown Ximalaya operation')


if __name__ == '__main__':
    with redirect_stdout(sys.stderr):
        value = sys.stdin.buffer.read().decode('utf-8')
        if sys.argv[1:] == ['qq-playback']:
            result = qq_playback(value)
        elif sys.argv[1:] == ['netease-test']:
            result = netease_login_status(value)
        elif sys.argv[1:] == ['qq-test']:
            result = qq_login_status(value)
        elif sys.argv[1:] == ['music-playback']:
            result = music_playback(json.loads(value))
        elif sys.argv[1:] == ['music-tags']:
            result = music_tags(json.loads(value))
        elif sys.argv[1:] == ['ximalaya']:
            from requests import RequestException
            try:
                result = ximalaya_catalog(json.loads(value))
            except (RequestException, ValueError):
                result = {'unavailable': True}
        else:
            payload = json.loads(value)
            result = lookup(payload['query'], payload['cookie'], payload.get('source'), payload.get('page', 1))
    print(json.dumps(result))
