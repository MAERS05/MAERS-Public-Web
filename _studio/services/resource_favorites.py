"""Persist the owner's selections independently of visitor browsing state."""

import json
from pathlib import Path

import config
from . import resource_categories, storage, validation


def _path():
    return Path(config.DATA_DIR) / 'resource-favorites.json'


def read():
    try:
        favorites = json.loads(_path().read_text(encoding='utf-8'))
    except FileNotFoundError:
        return {}
    if (not isinstance(favorites, dict) or any(
            scope not in resource_categories.SCOPES or not resource_categories._items(ids)
            for scope, ids in favorites.items())):
        raise ValueError('收藏记录格式不正确')
    return favorites


@storage.serialized
def save(body):
    validation.fields(scope=str, id=str, saved=bool)(body)
    scope, identity, saved = body['scope'], body['id'], body['saved']
    if scope not in resource_categories.SCOPES or not identity.strip():
        raise ValueError('收藏资源无效')
    if saved and identity not in resource_categories._available_items(scope):
        raise ValueError('资源不存在，请重新读取')
    favorites = read()
    ids = favorites.get(scope, [])
    if saved == (identity in ids):
        return {'favorites': favorites}
    if saved:
        updated = [*ids, identity]
        if not resource_categories._items(updated):
            raise ValueError('收藏记录超出允许范围')
        favorites[scope] = updated
    else:
        remaining = [item for item in ids if item != identity]
        if remaining:
            favorites[scope] = remaining
        else:
            favorites.pop(scope, None)
    storage.write_json(_path(), favorites)
    return {'favorites': favorites}
