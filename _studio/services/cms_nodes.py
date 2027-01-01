"""CMS 作品节点操作：正文内联在 JSON 中，支持新增、编辑与删除。"""

from __future__ import annotations
from .contracts import JsonObject, CmsContext

import hashlib
import uuid
from . import storage, cms_store, resource_order


class MarkdownConflictError(ValueError):
    def __init__(self, revision):
        super().__init__('正文已被其他编辑更新，请选择保留电脑版本或用云端草稿覆盖')
        self.revision = revision


def unique_title(siblings, title, node_id=None):
    """同级作品不能重名，忽略首尾空白。"""
    if not isinstance(title, str) or not title.strip():
        raise ValueError('名称不能为空')
    title = title.strip()
    if any(node['id'] != node_id and str(node.get('title', '')).strip() == title for node in siblings):
        raise ValueError('当前模块已存在同名作品，请使用其他名称')
    return title


def _find(tree, node_id):
    siblings = tree['root']
    for index, node in enumerate(siblings):
        if node['id'] == node_id:
            return siblings, index, node
    raise ValueError('Node not found')


@storage.transactional
def add_node(module: str, title: str, context: CmsContext, node_id: str | None = None) -> bool:
    tree = context['load_tree'](module)
    node_id = node_id or f'n_{uuid.uuid4().hex}'
    if any(node['id'] == node_id for node in tree['root']):
        raise ValueError('Node id already exists')
    title = unique_title(tree['root'], title)
    node = {'id': node_id, 'type': 'note', 'title': title, 'tags': [],
            'content': '', 'coverImage': None}
    tree['root'].insert(0, node)
    context['save_tree'](module, tree)
    if module in cms_store.WORK_COVER_CATEGORIES:
        resource_order.prepend_item(module, node_id, (entry['id'] for entry in tree['root']))
    return True


@storage.transactional
def delete_node(module: str, node_id: str, context: CmsContext) -> bool:
    tree = context['load_tree'](module)
    siblings, index, node = _find(tree, node_id)
    del siblings[index]
    context['save_tree'](module, tree)
    cover = node.get('coverImage')
    if module in cms_store.WORK_COVER_CATEGORIES and isinstance(cover, str) and cover:
        from . import cms_covers
        cms_covers.delete_unused_work_covers(module, [cover])
    return True


def _set_metadata(node, update_data):
    for key in ('title', 'tags', 'coverImage', 'tmdb', 'catalogSource', 'filmSourceProvider'):
        if key in update_data:
            node[key] = update_data[key]


def _check_public_revision(module, node, update_data):
    expected = update_data.get('expectedRevision')
    if expected is None or 'content' not in update_data:
        return
    from . import cms_editor
    revision = cms_editor.content_revision(module, node)
    if expected != revision:
        raise MarkdownConflictError(revision)


@storage.transactional
def update_node(module: str, node_id: str, update_data: JsonObject, context: CmsContext,
                *, import_tags=None) -> bool:
    if not isinstance(update_data, dict):
        raise ValueError('data must be an object')
    if 'tmdb' in update_data:
        from .tmdb import validate_metadata
        validate_metadata(update_data['tmdb'])
    if 'catalogSource' in update_data:
        from .work_catalog import validate_source
        validate_source(update_data['catalogSource'], module)
    if 'filmSourceProvider' in update_data and (
            module != 'videos' or update_data['filmSourceProvider'] not in ('tmdb', 'wmdb', 'neodb')):
        raise ValueError('影视来源不正确')
    tree = context['load_tree'](module)
    siblings, _, node = _find(tree, node_id)
    if module in cms_store.WORK_COVER_CATEGORIES and (update_data.get('tmdb') or update_data.get('catalogSource')):
        from . import site_settings, work_catalog
        first_source = not (node.get('tmdb') or node.get('catalogSource'))
        should_import = (module == 'videos' and first_source) if import_tags is None else import_tags
        if should_import and site_settings.auto_tags_enabled():
            update_data = {**update_data, 'tags': work_catalog.append_source_tags(module, {**node, **update_data})}
    if 'title' in update_data:
        update_data = {**update_data, 'title': unique_title(siblings, update_data['title'], node_id)}
    public_work = module in cms_store.WORK_COVER_CATEGORIES and node['type'] == 'note'
    if public_work and 'content' not in update_data and (update_data.get('tmdb') or update_data.get('catalogSource')):
        from . import cms_editor
        update_data = cms_editor.import_work_overview(module, node, update_data)
    _check_public_revision(module, node, update_data)
    if 'content' in update_data:
        content = update_data['content']
        if not isinstance(content, str):
            raise ValueError('Content must be text')
        node['content'] = content
    if public_work and isinstance(update_data.get('content'), str):
        node['customBodySaved'] = True
    _set_metadata(node, update_data)
    context['save_tree'](module, tree)
    return True
