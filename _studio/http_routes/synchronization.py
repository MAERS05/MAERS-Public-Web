"""合并云端草稿并将待发布媒体同步到当前存储。"""

import re
from services import cloud_categories, cloud_resources, private_session, resource_categories
from .registry import route, _ok
from services import validation as check
from services.contracts import JsonValue, Query, Response


@route('POST', '/api/relay/cloud-resource', validate=check.object_body)
def apply_cloud_resource(q: Query, b: JsonValue, f: bytes | None) -> Response:
    if 'enc' not in b and 'group' not in b:
        return cloud_categories.apply(b) if 'operation' in b else cloud_resources.apply(b)
    group = b.get('group')
    if set(b) != {'group', 'enc'} or not isinstance(group, str) or not resource_categories.PASSWORD_GROUP.fullmatch(group):
        raise ValueError('加密资料草稿格式无效')
    cipher = b['enc']
    if not isinstance(cipher, str) or not re.fullmatch(r'enc:[A-Za-z0-9+/=]+\.[A-Za-z0-9+/=]+', cipher):
        raise ValueError('私密草稿密文格式无效')
    if not private_session.group_unlocked(group):
        raise PermissionError('请在电脑本地后台解锁草稿所属密码组后重新合并')
    draft = private_session.decrypt(cipher, group)
    if not isinstance(draft, dict):
        raise ValueError('私密草稿载荷格式无效')
    if 'operation' in draft:
        return cloud_categories.apply(draft, group)
    scope, identity, changes = draft.get('scope'), draft.get('id'), draft.get('changes')
    if (not isinstance(scope, str) or scope not in resource_categories.SCOPES or draft.get('create') is not False or not isinstance(identity, str)
            or not isinstance(changes, dict) or not isinstance(draft.get('previous'), dict)):
        raise ValueError('加密资料草稿格式无效')
    member_id = draft['previous'].get('source') if scope == 'video' else identity
    if not any(category.get('group') == group and member_id in category['items']
               for category in resource_categories.read_categories(scope)['categories']):
        return 409, {'error': '资料所属的加密类别已变化，请更新站点后重新编辑。'}
    code, result = cloud_resources.apply(draft, group=group)
    return (code, {'status': 'success'}) if 200 <= code < 300 else (code, result)


@route('POST', '/api/relay/publish-storage', validate=check.object_body)
def publish_cloud_storage(q: Query, b: JsonValue, f: bytes | None) -> Response:
    return _ok(cloud_resources.publish_storage(b.get('worker')))
