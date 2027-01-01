"""从资料索引提取需要同步的媒体及密码组。发布和 Git 检查共用，仅读取传入的数据。"""

import re
from pathlib import Path

from . import local_av


def protected_groups(categories):
    groups = {}
    for category in categories:
        if group := category.get('group'):
            if not isinstance(group, str) or not isinstance(category.get('items'), list):
                raise ValueError('加密类别的密码组或成员列表格式不正确')
            for member in category['items']:
                groups.setdefault(member, set()).add(group)
    return groups


def photo_placements(data):
    if not isinstance(data, dict) or any(
            not isinstance(entry, dict) or not isinstance(entry.get('groups'), list)
            or not all(isinstance(group, str) for group in entry['groups'])
            for entry in data.values()):
        raise ValueError('私有照片同步清单格式不正确')
    return data


def _radio_files(shows):
    for show in shows:
        if show['source'] == 'local' and show['episodes']:
            url = show['episodes'][0].get('audioUrl') or ''
            if url.startswith('library/'):
                yield show['id'], url.removeprefix('library/')


def av_files(categories, tracks, shows, videos):
    music = ((row['id'], row.get('media')) for row in tracks if row['id'].startswith('local:'))
    video = ((row['media'], row['media']) for row in videos if isinstance(row, dict) and row.get('media'))
    files = {}
    for scope, kind, rows in (('music', 'audio', music), ('radio', 'audio', _radio_files(shows)),
                              ('video', 'video', video)):
        groups = protected_groups(categories.get(scope, []))
        for member, key in rows:
            identity = re.search(r'[a-f0-9]{32}$', member)
            expected = identity.group() if kind == 'audio' and identity else None
            if (kind == 'audio' and not expected) or not local_av.media_reference(kind, key, expected):
                continue
            canonical = f'{kind}s/{Path(key).name}'
            entry = files.setdefault(canonical, {'source': key, 'groups': set()})
            entry['groups'].update(groups.get(member, ()))
    return files
