"""
后端全局配置：项目路径常量、数据目录、端口与外部服务参数（单一数据源）。
"""

import os
from urllib.parse import urlsplit

# 本地管理服务。
HOST = '127.0.0.1'
PORT = 8001
ADMIN_UI_VERSION = '124'
FRONTEND_ORIGINS = set()
for _origin in os.environ.get('MAERS_FRONTEND_ORIGINS', '').split(','):
    if not _origin.strip():
        continue
    _origin = _origin.strip().rstrip('/')
    _url = urlsplit(_origin)
    if (_url.scheme not in ('http', 'https') or not _url.hostname or _url.username is not None
            or _url.password is not None or _url.path or _url.query or _url.fragment):
        raise ValueError('MAERS_FRONTEND_ORIGINS must contain exact HTTP(S) origins')
    FRONTEND_ORIGINS.add(_origin)

# 路径配置
BASE_DIR = os.path.dirname(os.path.abspath(__file__))
PROJECT_ROOT = os.path.dirname(BASE_DIR)
DATA_DIR = os.path.join(PROJECT_ROOT, 'data')
CMS_MODULES = ('literature', 'games', 'videos')

# 数据真源与可重建的 SQLite 索引。
PHOTOS_ROOT = os.path.join(PROJECT_ROOT, 'photos')
GALLERY_DB  = os.path.join(DATA_DIR, 'gallery.db')
MUSIC_DATA  = os.path.join(DATA_DIR, 'music-data.json')
SPACE_DATA  = os.path.join(DATA_DIR, 'space-tree.json')


if __name__ == '__main__':
    # 桌面启动器读取同一份后端配置。
    import sys
    if sys.argv[1:] == ['--port']:
        print(PORT)
    elif sys.argv[1:] == ['--admin-version']:
        print(ADMIN_UI_VERSION)
    else:
        raise SystemExit('Usage: config.py --port | --admin-version')
