"""作品 JSON 真源的读入与结构校验。"""

from __future__ import annotations
from .contracts import JsonObject

import json
import os


WORK_COVER_CATEGORIES = {'videos': 'filmcovers', 'literature': 'literaturecovers', 'games': 'gamecovers'}


def _validate_node(node, seen):
    """校验作品节点的字段。"""
    if not isinstance(node, dict) or not isinstance(node.get('id'), str) or not node['id']:
        raise ValueError('Invalid node id')
    if node['id'] in seen or node['id'] == 'root':
        raise ValueError('Duplicate or reserved node id')
    seen.add(node['id'])
    if node.get('type') != 'note' or not isinstance(node.get('title'), str):
        raise ValueError('Invalid node type or title')
    tags = node.get('tags', [])
    if not isinstance(tags, list) or any(not isinstance(tag, str) for tag in tags):
        raise ValueError('Node tags must be strings')
    content = node.get('content', '')
    if not isinstance(content, str):
        raise ValueError('Invalid node content')
    if node.get('coverImage') is not None and not isinstance(node['coverImage'], str):
        raise ValueError('Invalid cover image')
    if 'tmdb' in node:
        from .tmdb import validate_metadata
        validate_metadata(node['tmdb'])
    if 'catalogSource' in node:
        from .work_catalog import validate_source
        validate_source(node['catalogSource'])
    if 'filmSourceProvider' in node and node['filmSourceProvider'] not in ('tmdb', 'wmdb', 'neodb'):
        raise ValueError('Invalid film source provider')
    if 'customBodySaved' in node and not isinstance(node['customBodySaved'], bool):
        raise ValueError('Invalid custom body state')
    if 'children' in node:
        raise ValueError('CMS folders are no longer supported')


def validate(tree: JsonObject) -> JsonObject:
    if not isinstance(tree, dict) or not isinstance(tree.get('root'), list):
        raise ValueError('CMS tree must contain a root array')
    seen = set()
    for node in tree['root']:
        _validate_node(node, seen)
    return tree


def load(path: str) -> JsonObject:
    if not os.path.exists(path):
        raise FileNotFoundError('CMS source is missing; restore it before continuing')
    with open(path, encoding='utf-8') as source:
        return validate(json.load(source))
