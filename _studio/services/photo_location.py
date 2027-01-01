"""从原片的 EXIF GPS 生成一个地点标签。地图服务只接收坐标。"""

import hashlib
import math
import os
import time
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timezone
from pathlib import Path
from urllib.error import HTTPError
from urllib.parse import urlencode, urlsplit
from urllib.request import Request

from . import catalog_http, photo_gazetteer, storage_journal
from .api_token_settings import ApiTokenSettings


settings = ApiTokenSettings('amap', '高德地图', 'Web 服务 Key', 'AMAP_WEB_SERVICE_KEY')
_PUBLIC_OSM = 'https://nominatim.openstreetmap.org'
_worker = ThreadPoolExecutor(max_workers=1, thread_name_prefix='photo-location')
_next_osm_request = 0.0
_WAIT_SECONDS = 4


def _text(value):
    # OSM 的地名有时同时列出简体和繁体，取首个名称。
    return ' '.join(value.partition(';')[0].split()) if isinstance(value, str) else ''


def _ref(value):
    if isinstance(value, bytes):
        value = value.decode('ascii')
    return _text(value).strip('\x00').upper()


def _degrees(parts, direction, positive, negative, limit):
    if not isinstance(parts, (tuple, list)) or len(parts) != 3:
        raise ValueError('Invalid GPS components')
    degrees, minutes, seconds = map(float, parts)
    if not (0 <= degrees <= limit and 0 <= minutes < 60 and 0 <= seconds < 60):
        raise ValueError('Invalid GPS components')
    value = degrees + minutes / 60 + seconds / 3600
    if value > limit or direction not in (positive, negative):
        raise ValueError('Invalid GPS coordinate')
    return -value if direction == negative else value


def _coordinates(image):
    from PIL import ExifTags
    gps = image.getexif().get_ifd(ExifTags.IFD.GPSInfo)
    if not gps or _ref(gps.get(9)) == 'V':
        return None
    lat = _degrees(gps[2], _ref(gps[1]), 'N', 'S', 90)
    lon = _degrees(gps[4], _ref(gps[3]), 'E', 'W', 180)
    if lat == lon == 0:
        return None
    return lat, lon


def _label(city, *details):
    # 与编辑器的单个标签 64 个 UTF-16 码元限制一致。
    for detail in (*details, city):
        if not detail:
            continue
        label = f'{city} · {detail}' if city and city != detail else detail
        if len(label.encode('utf-16-le')) <= 128:
            return label
    return None


def _distance(value):
    try:
        distance = float(value)
        if distance >= 0:
            return distance
    except (TypeError, ValueError):
        pass
    return math.inf


def _amap_request(path, key, **params):
    query = urlencode({'key': key, **params})
    response = catalog_http.read_json(f'https://restapi.amap.com/v3/{path}?{query}', dict, timeout=2)
    if response.get('status') != '1':
        raise ValueError('高德地图查询失败，请检查 Web 服务 Key 和可用额度')
    return response


def _amap(lat, lon, key):
    converted = _amap_request('assistant/coordinate/convert', key, coordsys='gps',
                              locations=f'{lon:.6f},{lat:.6f}')
    x, y = map(float, converted['locations'].split(','))
    if not (-180 <= x <= 180 and -90 <= y <= 90):
        return None
    result = _amap_request('geocode/regeo', key, location=f'{x:.6f},{y:.6f}', radius=100, extensions='all')
    place = result.get('regeocode') or {}
    address = place.get('addressComponent') or {}
    province = _text(address.get('province'))
    if not province or _text(address.get('country')) not in ('', '中国', 'China'):
        return None
    city = _text(address.get('city')) or province
    # distance=0 表示坐标落在区域内。多层嵌套时选面积最小的命名区域。
    inside = [area for area in place.get('aois') or []
              if _distance(area.get('distance')) == 0 and _text(area.get('name'))]
    area = min(inside, key=lambda item: _distance(item.get('area')), default={})
    building = _text((address.get('building') or {}).get('name'))
    street = address.get('streetNumber') or {}
    road = _text(street.get('street'))
    number = _text(street.get('number')) if _distance(street.get('distance')) <= 30 else ''
    return _label(city, building, _text(area.get('name')), road + number if road and number else '',
                  _text((address.get('neighborhood') or {}).get('name')), road,
                  _text(address.get('township')), _text(address.get('district')))


def _near_osm_object(result, lat, lon):
    bounds = result.get('boundingbox')
    if bounds and result.get('osm_type') != 'node':
        south, north, west, east = map(float, bounds)
        return south <= lat <= north and west <= lon <= east
    if result.get('lat') is None or result.get('lon') is None:
        return False
    dy = float(result['lat']) - lat
    dx = (float(result['lon']) - lon) * math.cos(math.radians(lat))
    return math.hypot(dx, dy) * 111_320 <= 20


def _osm_label(result, lat, lon):
    address = result.get('address') or {}
    city = (_text(address.get('city')) or _text(address.get('town')) or _text(address.get('village'))
            or _text(address.get('municipality')) or _text(address.get('county')) or _text(address.get('state')))
    near = _near_osm_object(result, lat, lon)
    category = result.get('category')
    # 最近的餐馆、商店等点位不能证明拍摄者就在店内。
    landmark = category in ('tourism', 'historic', 'building', 'leisure', 'man_made', 'natural', 'railway')
    name = _text(address.get('building')) if near else ''
    if near and (landmark or (category == 'amenity' and result.get('osm_type') in ('way', 'relation'))):
        name = _text(result.get('name')) or _text(address.get(category)) or name
    road = _text(address.get('road')) or _text(address.get('pedestrian'))
    number = _text(address.get('house_number')) if near else ''
    street = road
    if number and road:
        street = road + number if address.get('country_code') in ('cn', 'tw', 'jp') else f'{number} {road}'
    return _label(city, name, street, _text(address.get('neighbourhood')),
                  _text(address.get('quarter')), _text(address.get('suburb')),
                  _text(address.get('city_district')), _text(address.get('district')))


def _nominatim(lat, lon, private):
    global _next_osm_request
    base = os.environ.get('MAERS_NOMINATIM_URL', _PUBLIC_OSM).strip().rstrip('/')
    if not base or (private and urlsplit(base).hostname == 'nominatim.openstreetmap.org'):
        return None
    query = urlencode({'lat': f'{lat:.6f}', 'lon': f'{lon:.6f}', 'zoom': 18, 'format': 'jsonv2',
                       'addressdetails': 1, 'layer': 'address,poi,manmade,natural', 'accept-language': 'zh-CN,zh,en'})
    url = f'{base}/reverse?{query}'
    # 缓存键和文件内容都省去原始坐标。所有请求在同一工作线程中串行执行。
    cache = Path(storage_journal.local_root(), 'nominatim', hashlib.sha256(url.encode()).hexdigest())
    try:
        saved = cache.read_text(encoding='utf-8')
        if len(saved.encode('utf-16-le')) <= 128:
            return saved or None
    except (OSError, UnicodeError):
        pass
    wait = _next_osm_request - time.monotonic()
    if wait > 1.1:
        return None
    if wait > 0:
        time.sleep(wait)
    _next_osm_request = time.monotonic() + 1.1
    request = Request(url, headers={'User-Agent': 'MAERS-Public-Web/1.0 (photo geotagging)'})
    try:
        result = catalog_http.read_json(request, dict, timeout=2.5)
    except HTTPError as error:
        if error.code in (403, 429):
            delay = error.headers.get('Retry-After', '') if error.headers else ''
            _next_osm_request = time.monotonic() + max(60, int(delay) if delay.isdecimal() else 0)
        raise
    if 'error' in result or not result.get('address'):
        return None
    label = _osm_label(result, lat, lon)
    try:
        storage_journal.atomic(cache, (label or '').encode('utf-8'))
    except OSError:
        pass
    return label


def _lookup(lat, lon, private):
    # 外接矩形仅用于排除远离国内的坐标，境内覆盖再由高德返回的行政区确认。
    if 3 <= lat <= 54 and 73 <= lon <= 136:
        try:
            key = settings.token()
            label = _amap(lat, lon, key) if key else None
        except (OSError, ValueError, KeyError, TypeError, AttributeError):
            # 高德不可用或不覆盖时，用原始 GPS 尝试 Nominatim。
            label = None
        if label:
            return label
    return _nominatim(lat, lon, private)


def start_lookup(image, private):
    """从原图提取 GPS，并让联网查询与生成衍生图并行。"""
    try:
        point = _coordinates(image)
        if point:
            return point, _worker.submit(_lookup, *point, private)
    except Exception:
        # 不完整的 GPS 目录或不可读的 EXIF 都不影响图片处理。
        return None


def finish_lookup(pending):
    """在线查询达到等待上限后使用本机地名表，返回可选标签。"""
    if pending is None:
        return None
    point, online = pending
    try:
        label = online.result(timeout=_WAIT_SECONDS)
        if label:
            return label
    except Exception:
        # 超时后立即离线查询，避免等待 DNS 或补写标签。
        online.cancel()
    return photo_gazetteer.lookup(*point)


def probe(body):
    if set(body) - {'token'}:
        raise ValueError('无效的高德连接实测请求')
    key = settings.validate(body['token']) if 'token' in body else settings.token()
    if not key:
        raise ValueError('请先填写高德地图 Web 服务 Key')
    started = time.monotonic()
    try:
        # 固定公共地标，实测不读取相册。
        label = _amap(39.90872, 116.39748, key)
    except Exception:
        return 502, {'error': '高德地图查询失败，请检查网络、Web 服务 Key 和可用额度。'}
    if not label:
        return 502, {'error': '高德地图未返回测试地点。'}
    return 200, {'ok': True, 'elapsedMs': round((time.monotonic() - started) * 1000),
                 'checkedAt': datetime.now(timezone.utc).isoformat(), 'message': label}
