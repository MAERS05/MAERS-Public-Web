"""作品管理服务直接读写 JSON 索引及内联 Markdown 正文。"""

from __future__ import annotations
from .contracts import JsonValue, JsonObject, CmsContext

import json
import os
import config
from . import cms_tags, cms_store, storage

DATA_DIR = config.DATA_DIR


def _tree_path(module):
    if module not in config.CMS_MODULES:
        raise ValueError('Invalid CMS module')
    return os.path.join(DATA_DIR, f'{module}-tree.json')


@storage.serialized
def fetch_module_tree(module: str) -> JsonObject:
    path = _tree_path(module)
    return cms_store.load(path)


def validate_sources():
    """启动时确认作品索引可直接读取。"""
    for module in config.CMS_MODULES:
        cms_store.load(_tree_path(module))


@storage.serialized
def save_module_tree(module: str, tree: JsonObject) -> bool:
    storage.write_json(_tree_path(module), cms_store.validate(tree))
    return True


def get_context() -> CmsContext:
    return {'load_tree': fetch_module_tree, 'save_tree': save_module_tree}


def load_json(path: str) -> JsonValue:
    target = path if os.path.isabs(path) else os.path.join(config.PROJECT_ROOT, path)
    if not os.path.exists(target):
        return None
    with open(target, encoding='utf-8') as source:
        return json.load(source)


@storage.serialized
def save_json(path: str, data: JsonValue) -> bool:
    target = path if os.path.isabs(path) else os.path.join(config.PROJECT_ROOT, path)
    storage.write_json(target, data)
    return True

@storage.serialized
def get_tag_categories(module):
    return cms_tags.get_categories(module)


@storage.serialized
def save_tag_categories(data, module):
    return cms_tags.save_categories(module, data)


def _tag_catalog(module, include_private=False):
    from . import resource_categories
    from .validation import tag_catalog
    categories = resource_categories.shared_tag_categories(module, get_tag_categories(module), include_private=include_private)
    result = {'categories': categories}
    tag_catalog(result)
    return result


@storage.serialized
def get_tag_catalog(module):
    return _tag_catalog(module)


@storage.serialized
def get_admin_tag_catalog(module):
    return _tag_catalog(module, include_private=True)


class TagCatalogConflict(ValueError):
    pass


@storage.transactional
def save_tag_catalog(module, value, include_private=False):
    from . import resource_categories
    from .validation import tag_catalog
    tag_catalog(value)
    previous = _tag_catalog(module, include_private=include_private)['categories']
    if 'previousCategories' in value and value['previousCategories'] != previous:
        raise TagCatalogConflict('标签分类已变化，请刷新后台后再保存')
    changes = value.get('changes', [])
    if changes:
        resource_categories._update_member_tags(resource_categories._tag_scope(module), None,
                                                 lambda tags: resource_categories._change_tags(tags, changes))
    result = {'categories': value['categories']}
    if include_private:
        resource_categories.finish_shared_tag_catalog(module, changes)
        resource_categories.reconcile_admin_tag_categories(module, result['categories'], changes)
        public_categories = resource_categories.project_public_tag_catalog(module, result['categories'], changes)
        save_tag_categories(public_categories, module)
        result['categories'] = _tag_catalog(module, include_private=True)['categories']
    else:
        save_tag_categories(result['categories'], module)
        resource_categories.finish_shared_tag_catalog(module, changes)
    return result
