"""外部资料源连接、查询、音频及视频收录接口。"""

from services import (music, music_api, musicdl_catalog, photo_location, radio_catalog,
                      spotify_catalog, tmdb, tmdb_admin, work_catalog, ytdlp)
from .registry import route, _ok
from services import validation as check
from services.contracts import JsonValue, Query, Response


@route('GET', '/api/catalog/bilibili/details', locked=False)
def bili_info(q: Query, b: JsonValue, f: bytes | None) -> Response:
    return music_api.get_video_info(q.get('bvid', [None])[0])


for _action in ('status', 'search', 'details'):
    route('GET', '/api/tmdb/' + _action, locked=False)(
        lambda q, b, f, action=_action: tmdb.handle(action, q))


for _action, _handler in (('config', tmdb_admin.configure), ('test', tmdb_admin.probe), ('save', tmdb_admin.save)):
    route('POST', '/api/tmdb/' + _action, validate=check.object_body, locked=_action == 'save')(
        lambda q, b, f, handler=_handler: handler(b))


for _provider in work_catalog.PROVIDERS:
    for _action in ('search', 'details'):
        route('GET', f'/api/catalog/{_provider}/{_action}', locked=False)(
            lambda q, b, f, provider=_provider, action=_action: work_catalog.handle(provider, action, q, b))
    for _action in ('test', 'save'):
        route('POST', f'/api/catalog/{_provider}/{_action}', validate=check.object_body, locked=_action == 'save')(
            lambda q, b, f, provider=_provider, action=_action: work_catalog.handle(provider, action, q, b))


_connections = work_catalog.TOKEN_SETTINGS | musicdl_catalog.cookie_settings | {
    'spotify': spotify_catalog.settings, 'amap': photo_location.settings,
}
for _provider, _settings in _connections.items():
    route('GET', f'/api/catalog/{_provider}/status', locked=False)(
        lambda q, b, f, settings=_settings: _ok(settings.status()))
    route('POST', f'/api/catalog/{_provider}/config', validate=check.object_body, locked=False)(
        lambda q, b, f, settings=_settings: _ok(settings.save(b)))


for _provider in musicdl_catalog.cookie_settings:
    route('POST', f'/api/catalog/{_provider}/test', validate=check.object_body, locked=False)(
        lambda q, b, f, provider=_provider: musicdl_catalog.probe_cookie(provider, b))


@route('POST', '/api/catalog/spotify/test', validate=check.object_body, locked=False)
def test_spotify(q: Query, b: JsonValue, f: bytes | None) -> Response:
    return spotify_catalog.probe(b)


@route('POST', '/api/catalog/amap/test', validate=check.object_body, locked=False)
def test_amap(q: Query, b: JsonValue, f: bytes | None) -> Response:
    return photo_location.probe(b)


# 音视来源查询与收录。外部读取可耗时，写入由服务自己的事务保护。
@route('GET', '/api/catalog/musicdl/search', locked=False)
def search_musicdl(q: Query, b: JsonValue, f: bytes | None) -> Response:
    return musicdl_catalog.search(q)


@route('GET', '/api/catalog/spotify/search', locked=False)
def search_spotify(q: Query, b: JsonValue, f: bytes | None) -> Response:
    return musicdl_catalog.search_spotify(q)


@route('GET', '/api/catalog/musicdl/tracks')
def musicdl_tracks(q: Query, b: JsonValue, f: bytes | None) -> Response:
    return _ok(musicdl_catalog.tracks())


@route('POST', '/api/catalog/musicdl/tracks', validate=check.object_body, locked=False)
def save_musicdl_track(q: Query, b: JsonValue, f: bytes | None) -> Response:
    return _ok(musicdl_catalog.save_track(b))


@route('POST', '/api/catalog/musicdl/auto-tags', validate=check.fields(item=dict), locked=False)
def musicdl_auto_tags(q: Query, b: JsonValue, f: bytes | None) -> Response:
    return _ok({'tags': musicdl_catalog.suggest_track_tags(b['item'])})


@route('POST', '/api/catalog/musicdl/track-tags', validate=check.object_body)
def save_musicdl_track_tags(q: Query, b: JsonValue, f: bytes | None) -> Response:
    return musicdl_catalog.update_track_tags(b)


@route('GET', '/api/library/musicdl/playback', locked=False)
def musicdl_playback(q: Query, b: JsonValue, f: bytes | None) -> Response:
    return musicdl_catalog.playback(q)


@route('GET', '/api/library/musicdl/lyrics', locked=False)
def musicdl_lyrics(q: Query, b: JsonValue, f: bytes | None) -> Response:
    return musicdl_catalog.lyrics(q)


@route('GET', '/api/catalog/radio/shows')
def radio_shows(q: Query, b: JsonValue, f: bytes | None) -> Response:
    return _ok(radio_catalog.library())


for _path, _handler in (
    ('/api/catalog/radio/search', radio_catalog.search),
    ('/api/catalog/radio/episodes', radio_catalog.source_episodes),
    ('/api/library/radio/playback', radio_catalog.playback),
):
    route('GET', _path, locked=False)(lambda q, b, f, handler=_handler: radio_catalog.handle(handler, q))


for _path, _handler in (
    ('/api/catalog/radio/shows', radio_catalog.collect),
    ('/api/catalog/radio/shows/update', radio_catalog.update),
):
    route('POST', _path, validate=check.object_body, locked=False)(lambda q, b, f, handler=_handler: radio_catalog.handle(handler, b))


@route('POST', '/api/catalog/bilibili/save', validate=check.object_body, locked=False)
def save_bili_video(q: Query, b: JsonValue, f: bytes | None) -> Response:
    return music.save_bili_video(b)


@route('GET', '/api/catalog/bilibili/videos')
def bili_videos(q: Query, b: JsonValue, f: bytes | None) -> Response:
    return _ok(music.bili_videos())


@route('POST', '/api/catalog/bilibili/videos', validate=check.object_body)
def update_bili_video(q: Query, b: JsonValue, f: bytes | None) -> Response:
    return music.update_bili_video_tags(b)


@route('POST', '/api/catalog/bilibili/videos/delete', validate=check.object_body)
def delete_video(q: Query, b: JsonValue, f: bytes | None) -> Response:
    return music.delete_video(b)


@route('POST', '/api/catalog/bilibili/videos/refresh', validate=check.object_body, locked=False)
def refresh_video(q: Query, b: JsonValue, f: bytes | None) -> Response:
    return music.refresh_video(b)


@route('POST', '/api/catalog/bilibili/covers', validate=check.object_body, locked=False)
def fetch_bili_covers(q: Query, b: JsonValue, f: bytes | None) -> Response:
    return _ok(music.fetch_bili_covers(b))


@route('POST', '/api/catalog/ytdlp/lookup', validate=check.object_body, locked=False)
def ytdlp_lookup(q: Query, b: JsonValue, f: bytes | None) -> Response:
    return ytdlp.lookup(b)


@route('POST', '/api/catalog/ytdlp/save', validate=check.object_body, locked=False)
def ytdlp_save(q: Query, b: JsonValue, f: bytes | None) -> Response:
    return _ok(music.save_external_video(b))
