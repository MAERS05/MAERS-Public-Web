"""资源类别和收藏、标签目录、作品、网站及照片的日常编辑接口。"""

import config
from services import cms, cms_editor, cms_nodes, cms_tags, photos, resource_categories, resource_favorites, resource_order, space
from .registry import route, _ok
from services import validation as check
from services.contracts import JsonValue, Query, Response


def _module(query):
    return check.scope(query.get('module', [''])[0], config.CMS_MODULES)


def _tag_module(query):
    return check.scope(query.get('module', [''])[0], cms_tags.CATALOG_FILES)


# 管理端共用的顺序、收藏、类别和标签，按模块写入各自索引。
@route('GET', '/api/catalog/resource-order')
def resource_orders(q: Query, b: JsonValue, f: bytes | None) -> Response:
    return _ok({'orders': resource_order.read_orders()})


@route('POST', '/api/catalog/resource-order', validate=check.object_body)
def save_resource_order(q: Query, b: JsonValue, f: bytes | None) -> Response:
    return resource_order.save_order(b)


@route('GET', '/api/catalog/resource-favorites')
def read_resource_favorites(q: Query, b: JsonValue, f: bytes | None) -> Response:
    return _ok({'favorites': resource_favorites.read()})


@route('POST', '/api/catalog/resource-favorites', validate=check.object_body)
def save_resource_favorite(q: Query, b: JsonValue, f: bytes | None) -> Response:
    return _ok(resource_favorites.save(b))


@route('GET', '/api/catalog/resource-categories')
def read_resource_categories(q: Query, b: JsonValue, f: bytes | None) -> Response:
    return _ok(resource_categories.read_categories(q.get('scope', [''])[0]))


@route('POST', '/api/catalog/resource-categories', validate=check.object_body)
def save_resource_category(q: Query, b: JsonValue, f: bytes | None) -> Response:
    return resource_categories.save_category(q.get('scope', [''])[0], b)


@route('GET', '/api/catalog/resource-category-covers')
def list_resource_category_covers(q: Query, b: JsonValue, f: bytes | None) -> Response:
    return _ok(resource_categories.list_covers())


@route('POST', '/api/catalog/resource-categories/order', validate=check.object_body)
def reorder_resource_categories(q: Query, b: JsonValue, f: bytes | None) -> Response:
    return resource_categories.reorder_categories(q.get('scope', [''])[0], b)


@route('POST', '/api/catalog/resource-category-items', validate=check.object_body)
def add_resource_category_item(q: Query, b: JsonValue, f: bytes | None) -> Response:
    return _ok(resource_categories.add_item(q.get('scope', [''])[0], q.get('id', [''])[0], b.get('itemId')))


@route('POST', '/api/catalog/resource-category-item-order', validate=check.object_body)
def reorder_resource_category_items(q: Query, b: JsonValue, f: bytes | None) -> Response:
    return resource_categories.reorder_category_items(q.get('scope', [''])[0], q.get('id', [''])[0], b)


@route('GET', '/api/catalog/resource-category-tags')
def read_resource_category_tags(q: Query, b: JsonValue, f: bytes | None) -> Response:
    return resource_categories.category_tags(q.get('scope', [''])[0], q.get('id', [''])[0])


@route('POST', '/api/catalog/resource-category-tags', validate=check.tag_catalog)
def save_resource_category_tags(q: Query, b: JsonValue, f: bytes | None) -> Response:
    return resource_categories.save_category_tags(q.get('scope', [''])[0], q.get('id', [''])[0], b)


# 作品编辑、照片上下传和云端草稿合并共用本机写入服务。
@route('GET', '/api/cms/fetch')
def cms_fetch(q: Query, b: JsonValue, f: bytes | None) -> Response:
    module = _module(q)
    tree = cms.fetch_module_tree(module)
    if module == 'games':
        tree = {
            **tree,
            'root': [
                {**node, 'platforms': node['catalogSource']['platforms']}
                if isinstance(node.get('catalogSource'), dict) and 'platforms' in node['catalogSource'] else node
                for node in tree['root']
            ],
        }
    return _ok(tree)


@route('GET', '/api/cms/document')
def cms_document(q: Query, b: JsonValue, f: bytes | None) -> Response:
    return _ok(cms_editor.document(_module(q), q.get('id', [''])[0]))


@route('POST', '/api/cms/document', validate=check.object_body)
def save_cms_document(q: Query, b: JsonValue, f: bytes | None) -> Response:
    return cms_editor.save(_module(q), b)


@route('GET', '/api/cms/tag_catalog')
def tag_catalog(q: Query, b: JsonValue, f: bytes | None) -> Response:
    return _ok(cms.get_admin_tag_catalog(_tag_module(q)))


@route('POST', '/api/cms/tag_catalog', validate=check.tag_catalog)
def save_tag_catalog(q: Query, b: JsonValue, f: bytes | None) -> Response:
    try:
        return _ok(cms.save_tag_catalog(_tag_module(q), b, include_private=True))
    except cms.TagCatalogConflict as error:
        return 409, {'error': str(error)}


@route('POST', '/api/cms/node', validate=check.fields(id=str))
def cms_node(q: Query, b: JsonValue, f: bytes | None) -> Response:
    if q.get('action') != ['delete']:
        raise ValueError('Unknown action')
    changed = cms_nodes.delete_node(_module(q), b['id'], cms.get_context())
    return _ok() if changed else (400, {'error': 'No changes made'})


@route('POST', '/upload', validate=check.object_body)
def upload(q: Query, b: JsonValue, f: bytes | None) -> Response:
    if not f:
        raise ValueError('No file data received')
    return _ok(photos.handle_upload(q, f))


@route('POST', '/api/photos/delete', validate=check.fields(id=str))
def delete_photo_by_id(q: Query, b: JsonValue, f: bytes | None) -> Response:
    return _ok(photos.delete_by_id(b['id']))


@route('POST', '/api/photos/update_tags', validate=check.object_body)
def photo_details(q: Query, b: JsonValue, f: bytes | None) -> Response:
    return photos.edit_details(b)


@route('POST', '/api/space/fetch_meta', validate=check.fields(url=str), locked=False)
def fetch_meta(q: Query, b: JsonValue, f: bytes | None) -> Response:
    return _ok(space.fetch_url_metadata(b['url']))


@route('GET', '/api/space/bookmarks')
def space_bookmarks(q: Query, b: JsonValue, f: bytes | None) -> Response:
    return _ok(space.bookmarks())


@route('POST', '/api/space/bookmarks', validate=check.object_body)
def change_space_bookmark(q: Query, b: JsonValue, f: bytes | None) -> Response:
    return space.change_bookmark(b)
