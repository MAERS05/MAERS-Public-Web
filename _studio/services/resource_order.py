"""Persist the display order of collections independently of their records."""

import json
from pathlib import Path

import config
from . import storage


SCOPES = {'photos', 'music', 'radio', 'video', 'videos', 'literature', 'games', 'space'}


def _path():
    return Path(config.DATA_DIR) / 'resource-order.json'


def _valid_order(ids):
    return (isinstance(ids, list)
            and all(isinstance(item, str) and item.strip() for item in ids)
            and len(set(ids)) == len(ids))


def read_orders():
    try:
        orders = json.loads(_path().read_text(encoding='utf-8'))
    except FileNotFoundError:
        return {}
    if not isinstance(orders, dict) or any(scope not in SCOPES or not _valid_order(ids) for scope, ids in orders.items()):
        raise ValueError('资源排序数据格式不正确')
    return orders


@storage.serialized
def prepend_item(scope, identity, default_order):
    orders = read_orders()
    displayed = list(dict.fromkeys([identity, *orders.get(scope, []), *default_order]))
    if orders.get(scope) != displayed:
        orders[scope] = displayed
        storage.write_json(str(_path()), orders)


@storage.serialized
def save_order(body):
    if set(body) != {'scope', 'previous', 'order'}:
        raise ValueError('排序请求格式不正确')
    scope, previous, order = body['scope'], body['previous'], body['order']
    if not isinstance(scope, str) or scope not in SCOPES or not _valid_order(previous) or not _valid_order(order):
        raise ValueError('排序数据格式不正确')
    orders = read_orders()
    current = orders.get(scope, [])
    if current == order:
        return 200, {'order': current}
    if current != previous:
        return 409, {'error': '顺序已在别处修改，请重新读取后再排序'}
    if order:
        orders[scope] = order
    else:
        orders.pop(scope, None)
    storage.write_json(str(_path()), orders)
    return 200, {'order': order}
