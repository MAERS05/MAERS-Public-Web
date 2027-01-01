"""一级逻辑类别，独立保存标题、封面与公开资源引用。"""

import hashlib
import json
import re
from pathlib import Path

import config
from . import category_covers, cms_store, music, musicdl_catalog, space, storage


SCOPES = {'photos', 'music', 'radio', 'video', 'videos', 'literature', 'games', 'space'}
TAG_MODULES = {'music': 'musicdl', 'video': 'bilibili'}
COVER_SOURCE_FIELDS = {'image', 'coverItemId', 'storedCover'}
IDENTITY = re.compile(r'[0-9a-f]{32}')
PASSWORD_GROUP = re.compile(r'g_[a-f0-9]{32}')


def _index_path():
    return Path(config.DATA_DIR) / 'resource-categories.json'


def _read_json(path, default):
    try:
        return json.loads(path.read_text(encoding='utf-8'))
    except FileNotFoundError:
        return default


def _identifier(value):
    return isinstance(value, str) and IDENTITY.fullmatch(value)


def _title(value):
    return isinstance(value, str) and 0 < len(value.strip()) <= 100


def _items(value):
    return (isinstance(value, list) and len(value) <= 20000
            and all(isinstance(item, str) and 0 < len(item) <= 2048 and item.strip() for item in value)
            and len(set(value)) == len(value))


def _cover_name(name):
    match = category_covers.NAME.fullmatch(name) if isinstance(name, str) else None
    return bool(match and match[1] in SCOPES)


def _valid_cover_position(value):
    return (isinstance(value, dict) and value.keys() == {'x', 'y'}
            and all(type(axis) in (int, float) and 0 <= axis <= 100 for axis in value.values()))


def _apply_cover_position(category, body, source_removed=False):
    position = body.get('coverPosition')
    if position is not None:
        category['coverPosition'] = position
    elif source_removed or 'coverPosition' in body or COVER_SOURCE_FIELDS.intersection(body):
        category.pop('coverPosition', None)


def _valid_category(category):
    if (not isinstance(category, dict) or set(category) - {'content', 'tagCategories', 'itemOrder', 'coverItemId', 'coverPosition', 'group'} != {'id', 'title', 'cover', 'items'}
            or not _identifier(category['id']) or not _title(category['title']) or not _items(category['items'])):
        return False
    if 'content' in category and not isinstance(category['content'], str):
        return False
    if 'group' in category and (not isinstance(category['group'], str) or not PASSWORD_GROUP.fullmatch(category['group'])):
        return False
    if 'coverItemId' in category and (category['cover'] is not None or category['coverItemId'] not in category['items']):
        return False
    if 'coverPosition' in category and not _valid_cover_position(category['coverPosition']):
        return False
    if 'itemOrder' in category and (not _items(category['itemOrder']) or not set(category['itemOrder']) <= set(category['items'])):
        return False
    if 'tagCategories' in category:
        if not category.get('group'):
            return False
        from .validation import categories
        try:
            categories(category['tagCategories'])
        except ValueError:
            return False
    cover = category['cover']
    return cover is None or _cover_name(cover)


def _read_index():
    index = _read_json(_index_path(), {})
    if not isinstance(index, dict):
        raise ValueError('资源类别索引格式不正确')
    for scope, categories in index.items():
        if (scope not in SCOPES or not isinstance(categories, list)
                or not all(map(_valid_category, categories))
                or len({category['id'] for category in categories}) != len(categories)):
            raise ValueError('资源类别索引格式不正确')
    return index


def _check_scope(scope):
    if scope not in SCOPES:
        raise ValueError('请选择有效的收藏模块')


def read_categories(scope):
    _check_scope(scope)
    return {'categories': _read_index().get(scope, [])}


def protected_categories():
    return [category for categories in _read_index().values() for category in categories if category.get('group')]


def protected_category_details():
    """锁定类别的模块与数量摘要，仅供解锁后的管理会话读取。"""
    return [{'scope': scope, 'group': category['group'], 'title': category['title'], 'items': len(category['items'])}
            for scope, categories in _read_index().items() for category in categories if category.get('group')]


def _public_work_nodes(nodes):
    for node in nodes:
        if not isinstance(node, dict):
            continue
        if (node.get('type') == 'note' and isinstance(node.get('id'), str)
                and isinstance(node.get('title'), str) and node['title']):
            yield node


def _tagged_items(scope):
    if scope == 'photos':
        from . import photos
        return ((row['id'], row['tags']) for row in photos.album_rows())
    if scope == 'music':
        return ((track['id'], track.get('tags', [])) for track in musicdl_catalog.tracks()['tracks'])
    if scope == 'radio':
        from . import radio_catalog
        return ((show['id'], show.get('tags', [])) for show in radio_catalog.library()['shows'])
    if scope == 'video':
        # The canonical source stays the same when a video changes category.
        return ((video.get('bvid') or video.get('url') or video['media'], video['tags']) for video in music.bili_videos()['videos'])
    if scope == 'space':
        return ((node['id'], node['tags']) for node in space.bookmarks()['root'])
    tree = _read_json(Path(config.DATA_DIR) / f'{scope}-tree.json', {'root': []})
    return ((node['id'], node.get('tags', [])) for node in _public_work_nodes(tree['root']))


def _available_items(scope):
    return {identity for identity, _ in _tagged_items(scope)}


def remove_photo_item(identity):
    remove_item('photos', identity)


def remove_item(scope, identity):
    index = _read_index()
    changed = False
    for category in index.get(scope, []):
        if identity not in category['items']:
            continue
        category['items'].remove(identity)
        if category.get('coverItemId') == identity:
            category.pop('coverItemId')
            category.pop('coverPosition', None)
        if identity in category.get('itemOrder', []):
            category['itemOrder'].remove(identity)
        changed = True
    if changed:
        storage.write_json(str(_index_path()), index)


@storage.transactional
def reorder_categories(scope, body):
    _check_scope(scope)
    if set(body) != {'previous', 'order'} or any(not _items(body[key]) for key in ('previous', 'order')):
        raise ValueError('类别排序格式不正确')
    index = _read_index()
    categories = index.get(scope, [])
    by_id = {category['id']: category for category in categories}
    order = body['order']
    if list(by_id) == order:
        return 200, {'categories': categories}
    if list(by_id) != body['previous'] or set(order) != set(by_id):
        return 409, {'error': '类别已变化，请重新读取后再排序'}
    index[scope] = [by_id[identity] for identity in order]
    storage.write_json(str(_index_path()), index)
    return 200, {'categories': index[scope]}


def _tag_snapshot(scope, category):
    from . import cms
    members = set(category['items'])
    rows = [(identity, tags) for identity, tags in _tagged_items(scope) if identity in members]
    tags = list(dict.fromkeys(tag for _, values in rows for tag in values))
    available = set(tags)
    groups = category.get('tagCategories') if category.get('group') else None
    customized = groups is not None
    if groups is None:
        groups = cms.get_tag_catalog(TAG_MODULES.get(scope, scope))['categories']
    categories = []
    for group in groups:
        current = [tag for tag in group['tags'] if tag in available]
        if current or customized:
            categories.append({'name': group['name'], 'tags': current})
    revision = hashlib.sha256(json.dumps([category['items'], rows, categories], sort_keys=True).encode()).hexdigest()
    return {'categories': categories, 'tags': tags, 'revision': revision}


def _selected_category(scope, identity):
    _check_scope(scope)
    if not _identifier(identity):
        raise ValueError('类别编号不正确')
    index = _read_index()
    return index, next((category for category in index.get(scope, []) if category['id'] == identity), None)


@storage.transactional
def add_item(scope, identity, item):
    if not _items([item]):
        raise ValueError('资源编号不正确')
    index, category = _selected_category(scope, identity)
    if category is None:
        raise ValueError('类别已删除，请重新选择')
    if item not in category['items']:
        if item not in _available_items(scope) or len(category['items']) >= 20000:
            raise ValueError('资源不可用或类别已满')
        category['items'].insert(0, item)
        if category.get('itemOrder'):
            category['itemOrder'].insert(0, item)
        storage.write_json(str(_index_path()), index)
    return {'category': category}


@storage.transactional
def reorder_category_items(scope, identity, body):
    if set(body) != {'previous', 'order'} or any(not _items(body[key]) for key in ('previous', 'order')):
        raise ValueError('类别内排序格式不正确')
    index, category = _selected_category(scope, identity)
    if category is None:
        return 404, {'error': '类别已移除'}
    current, order = category.get('itemOrder', []), body['order']
    members = set(category['items']) & _available_items(scope)
    if set(order) != members or (current != order and current != body['previous']):
        return 409, {'error': '类别内的资源或顺序已变化，请重新读取后再排序'}
    if current != order:
        category['itemOrder'] = order
        storage.write_json(str(_index_path()), index)
    return 200, {'category': category}


@storage.serialized
def category_tags(scope, identity):
    _, category = _selected_category(scope, identity)
    if category is None:
        return 404, {'error': '类别已移除'}
    return 200, _tag_snapshot(scope, category)


def _change_tags(tags, changes):
    for change in changes:
        old, new = change['oldName'], change['newName']
        if old != new and old in tags:
            tags = list(dict.fromkeys(new if tag == old else tag for tag in tags if tag != old or new is not None))
    return tags


def _update_member_tags(scope, members, transform):
    if scope == 'photos':
        from . import photos
        return photos.transform_album_tags(transform, members)
    if scope == 'music':
        return musicdl_catalog.transform_track_tags(transform, members)
    if scope == 'radio':
        from . import radio_catalog
        return radio_catalog.transform_show_tags(transform, members)
    if scope == 'video':
        return music.transform_bili_tags(transform, members)
    if scope == 'space':
        return space.transform_bookmark_tags(members, transform)
    from . import cms
    tree = cms.fetch_module_tree(scope)
    changed = False
    for node in _public_work_nodes(tree['root']):
        if members is None or node['id'] in members:
            original = node.get('tags', [])
            tags = transform(original)
            if tags != original:
                node['tags'] = tags
                changed = True
    if changed:
        cms.save_module_tree(scope, tree)


@storage.transactional
def save_category_tags(scope, identity, body):
    index, category = _selected_category(scope, identity)
    if category is None:
        return 404, {'error': '类别已移除'}
    current = _tag_snapshot(scope, category)
    if body.get('revision') != current['revision']:
        return 409, {'error': '类别内的资源或标签已变化，请重新打开标签管理'}

    if not category.get('group'):
        raise ValueError('公开类别使用模块共享标签目录')
    changes = body.get('changes', [])
    tags = current['tags']
    for change in changes:
        if change['oldName'] not in tags:
            raise ValueError('只能编辑该类别内的标签')
        tags = _change_tags(tags, [change])
    allowed = set(tags)
    categories = [{'name': group['name'], 'tags': group['tags']} for group in body['categories']]
    if any(not allowed.issuperset(group['tags']) for group in categories):
        raise ValueError('只能归类该类别内的标签')

    category['tagCategories'] = categories
    storage.write_json(str(_index_path()), index)
    if changes:
        _update_member_tags(scope, set(category['items']), lambda values: _change_tags(values, changes))
    return 200, {**_tag_snapshot(scope, category), 'category': category}


def _tag_scope(module):
    return next((scope for scope, name in TAG_MODULES.items() if name == module), module)


def _merge_tag_groups(*sources):
    merged, assigned, other = {}, set(), []
    for groups in sources:
        for group in groups or []:
            name = str(group.get('name', '')).strip()
            if not name:
                continue
            if name == '其它':
                other.extend(group.get('tags', []))
                continue
            target = merged.setdefault(name.casefold(), {'name': name, 'tags': []})
            for tag in group.get('tags', []):
                if tag not in assigned:
                    target['tags'].append(tag)
                    assigned.add(tag)
    result = list(merged.values())
    remaining = [tag for tag in dict.fromkeys(other) if tag not in assigned]
    if remaining:
        result.append({'name': '其它', 'tags': remaining})
    return result


def admin_visible_tag_categories(scope):
    """Tag groups from encrypted categories that are unlocked in this admin session."""
    from . import private_session
    if scope not in SCOPES:
        return []
    index = _read_index().get(scope, [])
    groups = [category for category in index if category.get('group') and private_session.active()]
    extra = []
    if groups:
        rows = list(_tagged_items(scope))
        for category in groups:
            extra.extend(category.get('tagCategories', []))
            members = set(category['items'])
            tags = [tag for identity, values in rows if identity in members for tag in values]
            if tags:
                extra.append({'name': '其它', 'tags': tags})
    return extra


def shared_tag_categories(module, groups, include_private=False):
    """管理会话可把已解锁加密类别的标签并入编辑目录。"""
    if not include_private:
        return groups
    extra = admin_visible_tag_categories(_tag_scope(module))
    return _merge_tag_groups(groups, extra) if extra else groups


def _category_tag_groups(groups, tags, keep_empty=()):
    available = set(tags)
    assigned = set()
    result = []
    for group in groups:
        name = str(group.get('name', '')).strip()
        if not name or name == '其它':
            continue
        selected = [tag for tag in group.get('tags', []) if tag in available and tag not in assigned]
        if selected or name.casefold() in keep_empty:
            result.append({'name': name, 'tags': selected})
            assigned.update(selected)
    remaining = [tag for tag in tags if tag not in assigned]
    if remaining:
        result.append({'name': '其它', 'tags': remaining})
    return result


def _encrypted_tag_names(scope, changes):
    tags = []
    categories = [category for category in _read_index().get(scope, []) if category.get('group')]
    if categories:
        rows = list(_tagged_items(scope))
        for category in categories:
            tags.extend(tag for group in category.get('tagCategories', []) for tag in group.get('tags', []))
            members = set(category['items'])
            tags.extend(tag for identity, values in rows if identity in members for tag in values)
    return set(_change_tags(list(dict.fromkeys(tags)), changes))


def project_public_tag_catalog(module, groups, changes):
    from . import cms
    scope = _tag_scope(module)
    if scope not in SCOPES:
        return groups
    public_groups = cms.get_tag_catalog(module)['categories']
    public_tags = {tag for group in public_groups for tag in _change_tags(group.get('tags', []), changes)}
    private_tags = _encrypted_tag_names(scope, changes)
    public_names = {str(group.get('name', '')).strip().casefold() for group in public_groups}
    result = []
    for group in groups:
        name = str(group.get('name', '')).strip()
        if not name:
            continue
        original = group.get('tags', [])
        tags = list(dict.fromkeys(tag for tag in original if tag in public_tags or tag not in private_tags))
        private_only = bool(original) and not tags and all(tag in private_tags for tag in original)
        if private_only and name.casefold() not in public_names:
            continue
        result.append({'name': name, 'tags': tags})
    return result


def reconcile_admin_tag_categories(module, groups, changes):
    from . import private_session
    scope = _tag_scope(module)
    if scope not in SCOPES:
        return
    index = _read_index()
    categories = [category for category in index.get(scope, [])
                  if category.get('group') and private_session.active()]
    changed = False
    if categories:
        rows = list(_tagged_items(scope))
        for category in categories:
            members = set(category['items'])
            tags = list(dict.fromkeys(tag for identity, values in rows if identity in members
                                      for tag in _change_tags(values, changes)))
            current = category.get('tagCategories') or []
            keep = {str(group.get('name', '')).strip().casefold() for group in current
                    if str(group.get('name', '')).strip()}
            updated = _category_tag_groups(groups, tags, keep)
            if updated != current:
                category['tagCategories'] = updated
                changed = True
    if changed:
        storage.write_json(str(_index_path()), index)


def finish_shared_tag_catalog(module, changes):
    scope = _tag_scope(module)
    if scope not in SCOPES:
        return
    index = _read_index()
    changed = False
    for category in index.get(scope, []):
        groups = category.get('tagCategories')
        if groups is None:
            continue
        for group in groups:
            tags = _change_tags(group['tags'], changes)
            if tags != group['tags']:
                group['tags'] = tags
                changed = True
    if changed:
        storage.write_json(str(_index_path()), index)


@storage.serialized
def read_cover(name):
    if not _cover_name(name):
        raise ValueError('类别封面编号不正确')
    thumb = category_covers.thumbnail(name)
    if thumb is None:
        raise FileNotFoundError(name)
    return thumb.read_bytes()


@storage.serialized
def list_covers():
    return {'covers': [name for name in category_covers.stored_names() if _cover_name(name)]}


@storage.transactional
def save_category(scope, body):
    _check_scope(scope)
    required = {'id', 'previous', 'data'}
    cover_fields = body.keys() - required - {'coverPosition'}
    if not required <= body.keys() or len(cover_fields) > 1 or cover_fields - COVER_SOURCE_FIELDS:
        raise ValueError('类别请求格式不正确')
    if body.get('coverPosition') is not None and not _valid_cover_position(body['coverPosition']):
        raise ValueError('封面显示位置不正确')
    identity, previous, data = body['id'], body['previous'], body['data']
    if not _identifier(identity) or (previous is not None and not _valid_category(previous)):
        raise ValueError('类别编号或原有资料格式不正确')

    index = _read_index()
    categories = index.get(scope, [])
    current = next((category for category in categories if category['id'] == identity), None)
    if previous != current:
        return 409, {'error': '类别已在别处修改，请重新打开后再保存'}
    old_cover = current['cover'] if current else None
    if data is None:
        if cover_fields or 'coverPosition' in body:
            raise ValueError('移除类别时不能同时修改封面')
        if current is None:
            return 200, {'categories': categories}
        updated = [category for category in categories if category['id'] != identity]
        cover = None
    else:
        if (not isinstance(data, dict) or data.keys() - {'title', 'content', 'items', 'group'}
                or (current is None and not {'title', 'items'} <= data.keys())):
            raise ValueError('请填写类别名称，并选择有效的资源')
        if 'content' in data and not isinstance(data['content'], str):
            raise ValueError('类别正文必须为文本')
        entry = {**(current or {}), **data}
        title, items = entry['title'], entry['items']
        if not _title(title) or not _items(items):
            raise ValueError('请填写类别名称，并选择有效的资源')
        if 'items' in data and items and not set(items) <= _available_items(scope):
            raise ValueError('有资源已移除或不再公开，请刷新后重新选择')
        cover = old_cover
        cover_item = entry.get('coverItemId')
        if 'image' in body:
            cover = category_covers.save(scope, identity, body['image']) if body['image'] is not None else None
            cover_item = None
        if 'storedCover' in body:
            name = body['storedCover']
            try:
                exists = _cover_name(name) and category_covers.thumbnail(name) is not None
            except FileNotFoundError:
                exists = False
            if not exists:
                raise ValueError('请选择目录里已有的自定义封面')
            cover, cover_item = name, None
        if 'coverItemId' in body:
            cover_item = body['coverItemId']
            if not isinstance(cover_item, str) or cover_item not in items or cover_item not in _available_items(scope):
                raise ValueError('请从当前类别中选择可用的封面资源')
            cover = None
        category = {**entry, 'id': identity, 'title': title.strip(), 'cover': cover}
        if 'group' in data:
            group = data['group']
            if group is None:
                category.pop('group', None)
                if private_tags := category.pop('tagCategories', None):
                    from . import cms
                    module = TAG_MODULES.get(scope, scope)
                    cms.save_tag_categories(_merge_tag_groups(cms.get_tag_categories(module), private_tags), module)
            elif group != (current or {}).get('group'):
                from . import category_protection
                category_protection.prepare_group(group, photos=scope == 'photos')
        if cover_item is not None and cover_item in items:
            category['coverItemId'] = cover_item
        else:
            category.pop('coverItemId', None)
        _apply_cover_position(category, body, cover_item is not None and cover_item not in items)
        if 'itemOrder' in category:
            members = set(items)
            retained = [item for item in category['itemOrder'] if item in members]
            if retained:
                category['itemOrder'] = retained
            else:
                category.pop('itemOrder')
        updated = [category if old['id'] == identity else old for old in categories] if current else [*categories, category]

    if updated != categories:
        if updated or scope == 'photos':
            index[scope] = updated
        else:
            index.pop(scope, None)
        storage.write_json(str(_index_path()), index)
    return 200, {'categories': updated}
