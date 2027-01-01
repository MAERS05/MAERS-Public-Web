"""路由输入校验：请求形状、必填字段与持久化快照结构。"""

import re


def object_body(body):
    if not isinstance(body, dict):
        raise ValueError('Body must be an object')


def fields(**schema):
    def validate(body):
        object_body(body)
        for name, expected in schema.items():
            value = body.get(name)
            if not isinstance(value, expected) or (expected is str and not value.strip()):
                raise ValueError(f'Invalid or missing {name}')
            if expected is int and (isinstance(value, bool) or value < 0):
                raise ValueError(f'Invalid {name}')
    return validate


def strings(value):
    if not isinstance(value, list) or any(not isinstance(item, str) for item in value):
        raise ValueError('Expected an array of strings')


def records(value):
    if not isinstance(value, list) or any(not isinstance(item, dict) for item in value):
        raise ValueError('Expected an array of objects')


def categories(value):
    records(value)
    for item in value:
        fields(name=str, tags=list)(item)
        strings(item['tags'])


def tag_catalog(value):
    fields(categories=list)(value)
    categories(value['categories'])
    names = set()
    for group in value['categories']:
        name = group['name'].strip()
        if len(name) > 40 or name.casefold() in names:
            raise ValueError('分类名称不能重复，且不超过 40 字')
        names.add(name.casefold())
    changes = value.get('changes', [])
    records(changes)
    if len(changes) > 500:
        raise ValueError('一次最多修改 500 个自定义标签')
    for change in changes:
        if set(change) != {'oldName', 'newName'}:
            raise ValueError('Invalid tag change')
        names = [change['oldName']] + ([change['newName']] if change['newName'] is not None else [])
        if any(not isinstance(name, str) or not 0 < len(name.strip()) <= 64 or name != name.strip() for name in names):
            raise ValueError('自定义标签名称请填写 1–64 字')


def tags(value):
    fields(id=str, tags=list)(value)
    strings(value['tags'])


def scope(value, modules):
    if value not in modules:
        raise ValueError('Invalid module scope')
    return value
