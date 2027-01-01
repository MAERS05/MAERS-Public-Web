"""本机照片地名表，使用 GeoNames 的 WGS84 坐标（CC BY 4.0）。"""

import math
import os
import re
import shutil
import sqlite3
import tempfile
from contextlib import closing
from io import TextIOWrapper
from pathlib import Path
from urllib.request import urlopen
from zipfile import ZipFile

from . import storage_journal


_DOWNLOAD = 'https://download.geonames.org/export/dump/'
_EXTRACTS = ('cities500', 'CN')
_LANDMARK_CODES = {'AIRP', 'CSTL', 'MNMT', 'MT', 'MUS', 'PAL', 'PEAK', 'PK', 'RSTN', 'TMPL', 'UNIV', 'ZOO'}
_CHINESE_NAME = re.compile(r'[\u3400-\u4dbf\u4e00-\u9fff][\u3400-\u4dbf\u4e00-\u9fff·・0-9]*')
_EARTH_RADIUS = 6_371_008.8
_PLACE_RADIUS = 3_000
_LANDMARK_RADIUS = 80


def _database_path():
    return Path(storage_journal.local_root(), 'photo-gazetteer.sqlite3')


def lookup(lat, lon):
    """按球面距离查找邻近地名。地标仅在坐标很接近时使用。"""
    path = _database_path()
    lat_r, lon_r = math.radians(lat), math.radians(lon)
    latitude_window = math.degrees(_PLACE_RADIUS / _EARTH_RADIUS)
    max_place = math.sin(_PLACE_RADIUS / (2 * _EARTH_RADIUS)) ** 2
    max_landmark = math.sin(_LANDMARK_RADIUS / (2 * _EARTH_RADIUS)) ** 2
    nearest_place = nearest_landmark = None
    try:
        with closing(sqlite3.connect(path.as_uri() + '?mode=ro', uri=True, timeout=0.1)) as db:
            candidates = db.execute('SELECT name, lat, lon, landmark FROM places WHERE lat BETWEEN ? AND ?',
                                    (lat - latitude_window, lat + latitude_window))
            for name, place_lat, place_lon, landmark in candidates:
                place_lat = math.radians(place_lat)
                distance = (math.sin((place_lat - lat_r) / 2) ** 2
                            + math.cos(lat_r) * math.cos(place_lat)
                            * math.sin((math.radians(place_lon) - lon_r) / 2) ** 2)
                if landmark and distance < max_landmark:
                    nearest_landmark, max_landmark = name, distance
                elif not landmark and distance < max_place:
                    nearest_place, max_place = name, distance
    except (sqlite3.Error, OSError, TypeError, ValueError):
        return None
    return f'{nearest_landmark}附近' if nearest_landmark else nearest_place


def _place_rows(lines):
    for line in lines:
        fields = line.rstrip('\r\n').split('\t')
        if len(fields) != 19:
            continue
        place_id, name, _, aliases, lat, lon, kind, code, country = fields[:9]
        landmark = code in _LANDMARK_CODES
        if not landmark and (kind != 'P' or code in {'PPLH', 'PPLQ', 'PPLS', 'PPLW'}):
            continue
        if country in {'CN', 'HK', 'MO', 'TW'} and not _CHINESE_NAME.fullmatch(name):
            name = next((alias for alias in aliases.split(',') if _CHINESE_NAME.fullmatch(alias)), name)
        # 预留「附近」两个字符，适配标签编辑器的长度限制。
        if not name or len(name.encode('utf-16-le')) > (124 if landmark else 128):
            continue
        lat, lon = float(lat), float(lon)
        if -90 <= lat <= 90 and -180 <= lon <= 180:
            yield int(place_id), name, lat, lon, int(landmark)


def rebuild():
    """从 GeoNames 下载并重建本机表。下载失败时保留上一次的表。"""
    target = _database_path()
    target.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.NamedTemporaryFile(dir=target.parent, prefix='photo-gazetteer-', suffix='.sqlite3', delete=False) as handle:
        build = Path(handle.name)
    try:
        with closing(sqlite3.connect(build)) as db, db:
            db.execute('CREATE TABLE places (id INTEGER PRIMARY KEY, name TEXT NOT NULL, lat REAL NOT NULL,'
                       ' lon REAL NOT NULL, landmark INTEGER NOT NULL)')
            for extract in _EXTRACTS:
                with tempfile.TemporaryFile(dir=target.parent) as archive:
                    with urlopen(f'{_DOWNLOAD}{extract}.zip', timeout=40) as response:
                        shutil.copyfileobj(response, archive)
                    archive.seek(0)
                    with ZipFile(archive) as zipped, TextIOWrapper(zipped.open(f'{extract}.txt'), encoding='utf-8') as lines:
                        db.executemany('INSERT OR IGNORE INTO places VALUES (?, ?, ?, ?, ?)', _place_rows(lines))
            db.execute('CREATE INDEX place_lat ON places (lat)')
            count = db.execute('SELECT count(*) FROM places').fetchone()[0]
            if not count:
                raise ValueError('GeoNames 未提供可用地名')
        os.replace(build, target)
        return count, target
    finally:
        build.unlink(missing_ok=True)


if __name__ == '__main__':
    count, path = rebuild()
    print(f'GeoNames 离线地名表已更新，共 {count:,} 条\n{path}')
