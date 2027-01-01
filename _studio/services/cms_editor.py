"""公开 CMS 正文与自定义元数据编辑；字段级基线与 Markdown 修订校验。"""
import hashlib
import re
from urllib.parse import urlsplit
from . import cms, cms_nodes, cms_store, local_media, photo_paths, storage


def _public_node(module, identity):
    node = next((item for item in cms.fetch_module_tree(module)['root']
                 if item.get('id') == identity and item.get('type') == 'note'), None)
    if node is None:
        raise ValueError('找不到这个作品')
    return node


def _raw_content(node):
    value = node.get('content') or ''
    return value


def _effective_content(module, node):
    content = _raw_content(node)
    if module in cms_store.WORK_COVER_CATEGORIES and not node.get('customBodySaved'):
        content = with_overview(content, source_overview(module, node))
    return content


def content_revision(module, node):
    return hashlib.sha256(_effective_content(module, node).encode('utf-8')).hexdigest()


def source_overview(module, node):
    catalog = node.get('catalogSource') or {}
    tmdb = node.get('tmdb')
    if module == 'videos':
        from .work_catalog import FILM_CATALOGS
        if catalog.get('provider') not in FILM_CATALOGS or (node.get('filmSourceProvider') == 'tmdb' and tmdb):
            catalog = tmdb or {}
    return (catalog.get('overview') or '').strip()


def with_overview(content, overview, previous=''):
    if not overview or overview.replace('\r\n', '\n') in content.replace('\r\n', '\n'):
        return content
    body = content.removeprefix('\ufeff')
    bom = content[:len(content) - len(body)]
    if previous and (body == previous or body.startswith(previous + '\n\n')):
        return bom + overview + body[len(previous):]
    return bom + (overview + '\n\n' + body if body.strip() else overview)


def import_work_overview(module, node, changes):
    previous = source_overview(module, node)
    overview = source_overview(module, {**node, **changes})
    if not overview or (overview == previous and node.get('customBodySaved')):
        return changes
    return {**changes, 'content': with_overview(_raw_content(node), overview, previous),
            'expectedRevision': content_revision(module, node)}


def document(module, identity):
    node = _public_node(module, identity)
    content = _effective_content(module, node)
    revision = hashlib.sha256(content.encode('utf-8')).hexdigest()
    return {'id': node['id'], 'title': node['title'], 'tags': node.get('tags') or [],
            'coverImage': node.get('coverImage') or '', 'content': content, 'revision': revision}


def _cover(value, module):
    if not isinstance(value, str) or len(value) > 4096:
        raise ValueError('封面地址格式不正确')
    value = value.strip()
    if not value:
        return ''
    parsed = urlsplit(value)
    if parsed.scheme in ('https', 'http') and parsed.hostname and not parsed.username and not parsed.password:
        if any(ord(char) < 32 for char in value):
            raise ValueError('封面链接包含无效字符')
        return value
    parts = photo_paths.media_parts(value)
    if parts[1] != 'images' or parts[2] != cms_store.WORK_COVER_CATEGORIES.get(module, '_' + module):
        raise ValueError('请上传到当前模块的封面图库，或填写完整的 http / https 图片链接')
    if local_media.is_private(value):
        raise ValueError('不能将私密图片用作公开封面')
    if not local_media.path(value).is_file():
        raise ValueError('本地封面文件不存在，请重新上传图片')
    return value


@storage.transactional
def save(module, body):
    if set(body) != {'id', 'create', 'data', 'previous'} or type(body['create']) is not bool:
        raise ValueError('无效的正文保存请求')
    identity, changes = body['id'], body['data']
    if not isinstance(identity, str) or not re.fullmatch(r'[A-Za-z0-9_-]{1,100}', identity):
        raise ValueError('作品编号不正确')
    if not isinstance(changes, dict) or not changes or set(changes) - {'title', 'tags', 'coverImage', 'content'}:
        raise ValueError('请选择需要保存的自定义内容')
    if 'title' in changes:
        if not isinstance(changes['title'], str) or not 0 < len(changes['title'].strip()) <= 200:
            raise ValueError('请填写不超过 200 字的标题')
        changes = {**changes, 'title': changes['title'].strip()}
    if 'tags' in changes:
        tags = changes['tags']
        if (not isinstance(tags, list)
                or any(not isinstance(tag, str) or not 0 < len(tag.strip()) <= 64 for tag in tags)):
            raise ValueError('最多添加 100 个标签，每个标签不超过 64 字')
        changes = {**changes, 'tags': list(dict.fromkeys(tag.strip() for tag in tags))}
    if 'coverImage' in changes:
        changes = {**changes, 'coverImage': _cover(changes['coverImage'], module)}
    if 'content' in changes and (not isinstance(changes['content'], str) or len(changes['content'].encode('utf-8')) > 2 * 1024 * 1024):
        raise ValueError('Markdown 正文必须是文本，且不超过 2 MB')
    context = cms.get_context()
    if body['create']:
        if 'title' not in changes or body['previous'] is not None:
            raise ValueError('新建作品需要填写标题')
        if len(changes.get('tags', [])) > 100:
            raise ValueError('最多添加 100 个标签')
        cms_nodes.add_node(module, changes['title'], context, node_id=identity)
    else:
        current = document(module, identity)
        if len(changes.get('tags', [])) > max(100, len(current['tags'])):
            raise ValueError('最多添加 100 个标签')
        previous = body['previous']
        if not isinstance(previous, dict):
            raise ValueError('缺少编辑基线，请重新读取正文')
        conflict = any(previous.get(key) != current[key] for key in ('title', 'tags', 'coverImage') if key in changes)
        conflict = conflict or ('content' in changes and previous.get('revision') != current['revision'])
        if conflict:
            return 409, {'code': 'document_conflict', 'error': '你正在编辑的内容已在别处修改，请先复制保留当前修改，再重新读取最新版本'}
        if 'content' in changes:
            changes = {**changes, 'expectedRevision': current['revision']}
    cms_nodes.update_node(module, identity, changes, context)
    return 200, document(module, identity)
