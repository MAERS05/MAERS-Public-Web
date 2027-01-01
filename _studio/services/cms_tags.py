"""八个模块的共享标签目录。列表顺序就是显示顺序。"""

import json
from pathlib import Path

import config
from . import storage, validation

CATALOG_FILES = {
    **{module: f'cms-{module}-tag-categories.json' for module in (*config.CMS_MODULES, 'bilibili', 'musicdl', 'radio')},
    'photos': 'photos-album-tag-categories.json',
    'space': 'space-tag-categories.json',
}


def _path(module):
    if module not in CATALOG_FILES:
        raise ValueError('Invalid tag module')
    return Path(config.DATA_DIR, 'tags', CATALOG_FILES[module])


def get_categories(module):
    try:
        groups = json.loads(_path(module).read_text(encoding='utf-8'))
    except FileNotFoundError:
        return []
    validation.categories(groups)
    return groups


def save_categories(module, categories):
    validation.categories(categories)
    storage.write_json(_path(module), categories)
    return True
