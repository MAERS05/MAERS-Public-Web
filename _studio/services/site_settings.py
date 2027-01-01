"""读取和保存站名、浏览文案及自动标签设置。旧设置缺少文案时补用默认值。"""

import json
from pathlib import Path

import config
from . import storage


DEFAULT_NAME = 'maers'
NAME_LIMIT = 80
VIEW_TEXT_LIMIT = 300
SECTIONS = {'album', 'music', 'radio', 'video', 'videos', 'games', 'literature', 'space', 'about'}
VIEWS = {'categories', 'all', 'favorites', 'subtitle'}
DEFAULT_VIEW_TEXT_FILE = Path(__file__).with_name('site-view-text.json')


def _settings_file():
    return Path(config.DATA_DIR) / 'site-settings.json'


def _valid_name(value):
    if not isinstance(value, str):
        raise ValueError('站点名称必须是文字。')
    name = value.strip()
    if (not name or len(name.encode('utf-16-le')) // 2 > NAME_LIMIT
            or any(ord(char) < 32 or char in '\x7f\u2028\u2029' for char in name)):
        raise ValueError('请输入 1 至 80 字的单行站点名称。')
    return name


def _view_text(value):
    if not isinstance(value, dict) or not value.keys() <= SECTIONS:
        raise ValueError('浏览页文案的模块格式不正确。')
    result = {}
    for section, views in value.items():
        if not isinstance(views, dict) or not views.keys() <= VIEWS:
            raise ValueError('浏览页文案的标签页格式不正确。')
        copy = {}
        for view, entry in views.items():
            if not isinstance(entry, str):
                raise ValueError('浏览页文案必须是文字。')
            text = entry.replace('\r\n', '\n').replace('\r', '\n').strip()
            if len(text.encode('utf-16-le')) // 2 > VIEW_TEXT_LIMIT or any(
                (ord(char) < 32 and char not in '\n\t') or char == '\x7f' for char in text
            ):
                raise ValueError('每段浏览页文案最多 300 字。')
            if text:
                copy[view] = text
        if copy:
            result[section] = copy
    return result


def read():
    try:
        saved = json.loads(_settings_file().read_text(encoding='utf-8'))
    except FileNotFoundError:
        saved = {'name': DEFAULT_NAME}
    if not isinstance(saved, dict):
        raise ValueError('站点设置格式不正确。')
    view_text = saved['viewText'] if 'viewText' in saved else json.loads(DEFAULT_VIEW_TEXT_FILE.read_text(encoding='utf-8'))
    return _settings(saved.get('name'), _view_text(view_text), saved)


def _settings(name, view_text, options):
    result = {'name': _valid_name(name), 'viewText': view_text}
    if 'autoTags' in options:
        if type(options['autoTags']) is not bool:
            raise ValueError('自动打标签开关的值不正确。')
        result['autoTags'] = options['autoTags']
    return result


def auto_tags_enabled():
    return read().get('autoTags', True)


def save(value):
    if 'name' not in value and set(value) != {'autoTags'}:
        raise ValueError('请填写站点名称。')
    saved = read()
    copy = _view_text(value['viewText']) if 'viewText' in value else saved['viewText']
    result = _settings(value.get('name', saved['name']), copy, {**saved, **value})
    storage.write_json(_settings_file(), result)
    return result
