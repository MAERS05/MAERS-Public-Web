"""本机 TMDB 图形后台：配置、只读实测与原子保存影视资料。"""
import re
import time
from datetime import datetime, timezone
from . import cms, cms_nodes, storage, tmdb, tmdb_settings, work_catalog


def configure(body):
    return 200, tmdb_settings.save(body)


def probe(body):
    if set(body) - {'token'}:
        raise ValueError('无效的连接实测请求')
    override = tmdb_settings.validate_token(body['token']) if 'token' in body else None
    started = time.monotonic()
    try:
        configuration = tmdb._request('/configuration', token=override)
        if not isinstance(configuration.get('images'), dict):
            raise tmdb.TmdbError(502, 'tmdb_invalid_response', 'TMDB 图片配置格式不正确')
        return 200, {'ok': True, 'elapsedMs': round((time.monotonic() - started) * 1000),
                     'checkedAt': datetime.now(timezone.utc).isoformat(),
                     'message': 'TMDB 认证与图片配置读取成功'}
    except tmdb.TmdbError as error:
        return error.status, {'error': str(error), 'code': error.code}


@storage.transactional
def save(body):
    if set(body) - {'importTags'} != {'id', 'create', 'title', 'item', 'coverMode', 'previous'} or type(body.get('importTags', False)) is not bool:
        raise ValueError('无效的影视资料保存请求')
    identity = body['id']
    if (not isinstance(identity, str) or not re.fullmatch(r'[A-Za-z0-9_-]{1,100}', identity)
            or type(body['create']) is not bool or body['coverMode'] not in ('keep', 'tmdb')):
        raise ValueError('无效的影视作品或封面选项')
    tmdb.validate_metadata(body['item'])
    if body['item'] is None:
        raise ValueError('请先选择 TMDB 作品')
    if body['coverMode'] == 'tmdb' and body['item']['cover'] is None:
        raise ValueError('请先选择一张来源封面')
    context = cms.get_context()
    changes = {'tmdb': body['item']}
    if body['create']:
        title = body['title']
        if not isinstance(title, str) or not 0 < len(title.strip()) <= 200 or body['previous'] is not None:
            raise ValueError('请填写不超过 200 字的作品标题')
        cms_nodes.add_node('videos', title.strip(), context, node_id=identity)
    else:
        node = cms_nodes._find(context['load_tree']('videos'), identity)[2]
        if node.get('type') != 'note':
            raise ValueError('本页面只管理公开影视作品')
        previous = {'tmdb': node.get('tmdb'), 'coverImage': node.get('coverImage') or ''}
        if (node.get('catalogSource') or {}).get('provider') in work_catalog.FILM_CATALOGS:
            previous = work_catalog.film_source_snapshot(node)
            changes['filmSourceProvider'] = 'tmdb'
        if body['previous'] != previous:
            return 409, {'code': 'snapshot_conflict', 'error': '来源资料或封面已在别处修改，请刷新作品列表后重新选择'}
    if body['coverMode'] == 'tmdb':
        changes['coverImage'] = ''
    cms_nodes.update_node('videos', identity, changes, context, import_tags=body.get('importTags'))
    return 200, {'status': 'success', 'id': identity}
