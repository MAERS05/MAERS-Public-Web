"""Apply typed collection drafts to the same writers as the desktop editors."""
import hashlib
import json
import re
from contextlib import closing

from . import (cloud_resources, cms, photos, relay_media, resource_categories as categories, resource_favorites,
               resource_order, validation)


def _conflict():
    return 409, {'code': 'cloud_resource_conflict', 'error': '电脑端的类别、标签或排序已变化，请核对后再合并。'}


def _reorder(current, payload, *, complete=False):
    validation.fields(previous=list, order=list)(payload)
    previous, order = payload['previous'], payload['order']
    if not all(categories._items(ids) for ids in (previous, order)):
        raise ValueError('排序草稿格式不正确')
    visible = set(order)
    if complete and (set(previous) != visible or not visible.issubset(current)):
        return None
    # Slots outside the published view (e.g. unopened groups) keep their relative position.
    shown = [key for key in current if key in visible]
    if shown != order and (complete or previous) and shown != previous:
        return None
    remaining = iter(order)
    return [next(remaining) if key in visible else key for key in current] + list(remaining)


def _category(scope, identity, current, payload, group):
    if (not categories._identifier(identity) or not {'previous', 'data'} <= payload.keys()
            or payload.keys() - {'previous', 'data', 'coverName', 'coverPosition'} - categories.COVER_SOURCE_FIELDS):
        raise ValueError('类别草稿格式不正确')
    previous, data = payload['previous'], payload['data']
    if data is not None and not isinstance(data, dict):
        raise ValueError('类别资料无效')
    if (current is None) != (previous is None) or (current is None and data is None):
        return _conflict()
    target = (data or {}).get('group')
    if group != ((current or {}).get('group') or target):
        return _conflict()
    if current:
        validation.fields(title=str, items=list)(previous)
        if not categories._items(previous['items']) or previous.get('group') != current.get('group'):
            return _conflict()
        changed = set(data) if data is not None else {'title', 'content', 'items', 'itemOrder'}
        if data is None or (categories.COVER_SOURCE_FIELDS | {'coverPosition'}).intersection(payload):
            changed.update(('cover', 'coverItemId', 'coverPosition'))
        if 'items' in changed:
            before = set(previous['items'])
            now = set(current['items']) & categories._available_items(scope)
            if not before.issubset(now) or (data is None and before != now):
                return _conflict()
            if data is None and previous.get('itemOrder', []) != [key for key in current.get('itemOrder', []) if key in now]:
                return _conflict()
        for field in changed - {'items', 'itemOrder'}:
            default = '' if field == 'content' else None
            if previous.get(field, default) != current.get(field, default):
                return _conflict()
        if data is not None and 'items' in data:
            if not categories._items(data['items']):
                raise ValueError('类别资源格式不正确')
            # Preserve valid members omitted by the public index, but not retired IDs.
            retained = now - before - set(data['items'])
            keep = [key for key in current['items'] if key in retained]
            data = {**data, 'items': [*data['items'], *keep]}
    cover = {k: payload[k] for k in (categories.COVER_SOURCE_FIELDS | {'coverPosition'}) if k in payload}
    return categories.save_category(scope, {'id': identity, 'previous': current, 'data': data, **cover})


def _tags(scope, category, payload):
    validation.tag_catalog(payload)
    previous = payload.get('previousCategories')
    validation.categories(previous)
    body = {k: payload[k] for k in ('categories', 'changes') if k in payload}
    if category:
        code, live = categories.category_tags(scope, category['id'])
        validation.strings(payload.get('tags'))
        if (code != 200 or not categories._items(payload.get('members'))
                or set(payload['members']) != (set(category['items']) & categories._available_items(scope))
                or not set(payload['tags']).issubset(live['tags'])):
            return _conflict()
    else:
        module = categories.TAG_MODULES.get(scope, scope)
        live = cms.get_tag_catalog(module)
    # Viewer catalogs group unassigned tags under 其它 and omit unused groups.
    # Retain the omitted tags, but reject a conflicting move of a visible tag.
    known = {tag for entry in previous for tag in entry['tags']}
    owners = {tag: entry['name'] for entry in previous for tag in entry['tags']}
    edited = {tag for entry in body['categories'] for tag in entry['tags']}
    edited.update(change['oldName'] for change in body.get('changes', []))
    result = [{'name': entry['name'], 'tags': list(entry['tags'])} for entry in body['categories']]
    by_name = {entry['name'].casefold(): entry for entry in result}
    names = {entry['name'].casefold() for entry in previous}
    for entry in live['categories']:
        if any(tag in known and owners[tag] != entry['name'] for tag in entry['tags']):
            return _conflict()
        extras = [tag for tag in entry['tags'] if tag not in known and tag not in edited]
        name = entry['name'].casefold()
        if name in by_name:
            by_name[name]['tags'].extend(extras)
        elif extras or (name not in names and not entry['tags']):
            result.append({'name': entry['name'], 'tags': extras})
    body['categories'] = result
    if category:
        return categories.save_category_tags(scope, category['id'], {**body, 'revision': live['revision']})
    cms.save_tag_catalog(module, {**body, 'previousCategories': live['categories']})
    return 200, {}


def _resolve_photo_members(payload, aliases):
    """相册、封面和排序可能同时包含原照片和新上传的编号。合并后只保留一个成员。"""
    def resolve(item):
        return aliases[item]['id'] if isinstance(item, str) and item in aliases else item

    result = dict(payload)
    for key in ('itemId', 'coverItemId'):
        if key in result:
            result[key] = resolve(result[key])
    for key in ('items', 'itemOrder', 'members', 'previous', 'order'):
        if categories._items(result.get(key)):
            result[key] = list(dict.fromkeys(resolve(item) for item in result[key]))
    return result


def _cancel_duplicate(identity, payload, rows, group, aliases):
    """删除临时上传条目时，最多撤销这次上传新增的相册归属。"""
    validation.fields(itemId=str, previous=dict)(payload)
    validation.strings(payload['previous'].get('tags'))
    if payload['itemId'] != identity or payload.get('uploaded') is not True:
        return _conflict()
    alias = aliases[identity]
    album = next((row for row in rows if row['id'] == alias.get('addedTo')), None)
    if album and alias['id'] in album['items']:
        if album.get('group') != group:
            return _conflict()
        items = [item for item in album['items'] if item != alias['id']]
        code, result = categories.save_category('photos', {'id': album['id'], 'previous': album, 'data': {'items': items}})
        if code != 200:
            return code, result
    del aliases[identity]
    return 200, {}


def _photo_notes(identity, payload, rows, group, alias=None):
    validation.fields(id=str, path=str)(payload)
    if payload.keys() - photos.DETAIL_FIELDS - {'path'}:
        raise ValueError('照片草稿包含不支持的字段')
    if payload['id'] != identity or (alias and payload['path'] != alias['path']):
        return _conflict()
    if alias:
        identity = alias['id']
    groups = {row['group'] for row in rows if row.get('group') and identity in row['items']}
    if (groups and group not in groups) or (not groups and group):
        return _conflict()
    with closing(photos.get_db()) as db:
        row = db.execute('SELECT path, tags, auto_location FROM photos WHERE id=? AND category=?',
                         (identity, 'album')).fetchone()
    if not row:
        return _conflict()
    if alias:
        payload = {**payload, 'id': identity}
        if payload.get('previousName') == alias['path'].rsplit('/', 1)[-1]:
            payload['previousName'] = row['path'].rsplit('/', 1)[-1]
    elif row['path'].rsplit('/', 1)[-1] != payload['path'].rsplit('/', 1)[-1]:
        return _conflict()
    if 'tags' not in payload:
        return photos.edit_details(payload)
    validation.tags(payload)
    validation.strings(payload.get('previousTags'))
    from .photo_metrics import imported_tag_groups
    groups = imported_tag_groups(row['auto_location'])
    current = json.loads(row['tags'] or '[]')
    before, tags = payload['previousTags'], list(payload['tags'])
    extra = [tag for tag in current if tag not in before]
    if current != tags and ([tag for tag in current if tag in before] != before or
                            not set(extra).issubset(set().union(*groups))):
        return _conflict()
    for choices in groups:
        if len(tags) < 100 and set(tags).isdisjoint(choices):
            additions = [tag for tag in extra if tag in choices]
            tags.extend(additions[:100 - len(tags)])
    return photos.edit_details({**payload, 'tags': tags, 'previousTags': current})


def _apply(body, group):
    """核对草稿范围、当前成员和密码组，再调用本机编辑使用的服务。"""
    if set(body) != {'scope', 'operation', 'id', 'payload'}:
        raise ValueError('云端管理草稿格式无效')
    validation.fields(scope=str, operation=str, payload=dict)(body)
    scope, operation, identity, payload = (body[k] for k in ('scope', 'operation', 'id', 'payload'))
    if scope not in categories.SCOPES or not isinstance(identity, str):
        raise ValueError('云端管理范围无效')
    rows = categories.read_categories(scope)['categories']
    current = next((row for row in rows if row['id'] == identity), None)
    aliases = relay_media.photo_aliases(group) if scope == 'photos' else {}
    if aliases and operation in ('category', 'attach', 'item-order', 'order', 'category-tags'):
        payload = _resolve_photo_members(payload, aliases)
        if operation == 'category':
            for key in ('previous', 'data'):
                if isinstance(payload.get(key), dict):
                    payload[key] = _resolve_photo_members(payload[key], aliases)
    if operation == 'delete-resource':
        if identity in aliases:
            return _cancel_duplicate(identity, payload, rows, group, aliases)
        return cloud_resources.delete_resource(scope, identity, payload, rows, group)
    if operation == 'favorite':
        if identity in aliases:
            identity = aliases[identity]['id']
        groups = {row['group'] for row in rows if row.get('group') and identity in row['items']}
        if (groups and group not in groups) or (not groups and group):
            return _conflict()
        validation.fields(saved=bool)(payload)
        return 200, resource_favorites.save({'scope': scope, 'id': identity, 'saved': payload['saved']})
    if operation == 'category':
        return _category(scope, identity, current, payload, group)
    if operation == 'photo-notes' and scope == 'photos':
        return _photo_notes(identity, payload, rows, group, aliases.get(identity))
    if operation in ('category-order', 'order', 'tags'):
        if identity or (group and not any(row.get('group') == group for row in rows)):
            return _conflict()
        if operation == 'tags':
            return _tags(scope, None, payload)
        previous = ([row['id'] for row in rows] if operation == 'category-order'
                    else resource_order.read_orders().get(scope, []))
        if operation == 'order' and 'version' in payload:
            original = json.dumps(previous, separators=(',', ':'), ensure_ascii=False).encode()
            if payload['version'] != hashlib.sha256(original).hexdigest():
                return _conflict()
        order = _reorder(previous, payload, complete=operation == 'category-order')
        if order is None:
            return _conflict()
        if operation == 'category-order':
            return categories.reorder_categories(scope, {'previous': previous, 'order': order})
        return resource_order.save_order({'scope': scope, 'previous': previous, 'order': order})
    if identity and (not current or current.get('group') != group):
        return _conflict()
    if operation == 'upload' and scope == 'photos':
        validation.fields(path=str, photoId=str, name=str)(payload)
        if (not identity and group) or not re.fullmatch(r'[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}', payload['photoId']):
            raise ValueError('照片草稿编号无效')
        path = payload['path']
        folder = '_cloud_private' if group else 'album'
        name = photos.media_component(path.rsplit('/', 1)[-1])
        if path != f'photos/images/{folder}/{name}':
            raise ValueError('图片来源与相册不匹配')
        photo_id = payload['photoId']
        if photo_id in aliases:
            return _conflict()
        result = photos.register_photo({'category': 'album', 'name': name, 'path': path},
                                       photo_id=photo_id, category_id=identity, group=group)
        if result.get('msg') == 'duplicate_found':
            alias = {'id': result['id'], 'path': path}
            if current and result['id'] not in current['items']:
                alias['addedTo'] = identity
            relay_media.photo_aliases(group, create=True)[photo_id] = alias
            return 200, {'msg': 'duplicate_found'}
        return 200, {}
    if not current:
        raise ValueError('类别编号无效')
    if operation == 'attach':
        validation.fields(itemId=str)(payload)
        return 200, categories.add_item(scope, identity, payload['itemId'])
    if operation == 'item-order':
        members = set(current['items']) & categories._available_items(scope)
        order = _reorder([key for key in current.get('itemOrder', []) if key in members], payload)
        if order is None or not members.issuperset(order):
            return _conflict()
        remaining = members - set(order)
        order.extend(key for key in current['items'] if key in remaining)
        return categories.reorder_category_items(scope, identity, {'previous': current.get('itemOrder', []), 'order': order})
    if operation == 'category-tags' and group:
        return _tags(scope, current, payload)
    raise ValueError('不支持的云端类别操作')


def apply(body, group=None):
    code, result = _apply(body, group)
    # The relay persists receipts: never copy category contents or decrypted data into them.
    if code == 200 and result.get('msg') == 'duplicate_found':
        return 200, {'status': 'success', 'msg': 'duplicate_found'}
    return (code, {'status': 'success'}) if 200 <= code < 300 else (code, result)
