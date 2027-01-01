"""
空间模块服务：外链元数据抓取与 space 数据维护。
"""

from __future__ import annotations
from .contracts import JsonObject

import hashlib
import ipaddress
import json
import os
import socket
import urllib.parse
import urllib.request
from contextlib import contextmanager
from email.message import Message
from html.parser import HTMLParser

import urllib3

from . import cms, resource_order, storage

# ================= 配置 =================
SERVICE_DIR = os.path.dirname(os.path.abspath(__file__))
BASE_DIR = os.path.dirname(SERVICE_DIR)  # _studio/
PROJECT_ROOT = os.path.dirname(BASE_DIR)
DATA_DIR = os.path.join(PROJECT_ROOT, 'data')
PROXY_DNS_RANGE = ipaddress.ip_network('198.18.0.0/15')

# ================= HTML Parser for Metadata =================
class MetaParser(HTMLParser):
    def __init__(self):
        super().__init__()
        self.title = ''
        self.social_title = ''
        self.description = ''
        self.icons = []
        self.in_title = False

    def handle_starttag(self, tag, attrs):
        attrs = dict(attrs)
        if tag == 'title' and not self.title:
            self.in_title = True
        elif tag == 'meta':
            name = (attrs.get('name') or attrs.get('property') or '').lower()
            content = (attrs.get('content') or '').strip()
            if name in ('description', 'og:description') and content:
                self.description = content
            elif name == 'og:title':
                self.social_title = content
        elif tag == 'link':
            rels = (attrs.get('rel') or '').lower().split()
            href = (attrs.get('href') or '').strip()
            if href and ('icon' in rels or 'apple-touch-icon' in rels):
                mime = (attrs.get('type') or '').partition(';')[0].strip().lower()
                self.icons.append((href, mime))

    def handle_data(self, data):
        if self.in_title:
            self.title += data

    def handle_endtag(self, tag):
        if tag == 'title':
            self.in_title = False


def _public_address(host, port):
    addresses = []
    for _, _, _, _, destination in socket.getaddrinfo(host, port, type=socket.SOCK_STREAM):
        address = ipaddress.ip_address(destination[0])
        if isinstance(address, ipaddress.IPv6Address) and address.ipv4_mapped:
            address = address.ipv4_mapped
        if address.is_global and not address.is_multicast and not address.is_reserved:
            return str(address)
        addresses.append(address)
    # Some system proxies return synthetic DNS addresses. Use their configured HTTP proxy for these names.
    domain, _, suffix = host.rstrip('.').rpartition('.')
    if (domain and suffix[:1].isalpha() and suffix not in ('localhost', 'local', 'internal', 'lan')
            and addresses and all(address in PROXY_DNS_RANGE for address in addresses)):
        return None
    raise ValueError('仅支持抓取公开网站')


@contextmanager
def public_response(url, accept):
    for _ in range(4):
        parsed = urllib.parse.urlsplit(url)
        host = parsed.hostname.encode('idna').decode('ascii')
        port = parsed.port if parsed.port is not None else (443 if parsed.scheme == 'https' else 80)
        address = _public_address(host, port)
        timeout = urllib3.Timeout(connect=4, read=5)
        authority = f'[{host}]' if ':' in host else host
        if parsed.port is not None:
            authority += f':{port}'
        target = urllib.parse.urlunsplit(('', '', parsed.path or '/', parsed.query, ''))
        if address is None:
            proxy = urllib.request.getproxies().get(parsed.scheme, '')
            if urllib.parse.urlsplit(proxy).hostname not in ('localhost', '127.0.0.1', '::1') or urllib.request.proxy_bypass(host):
                raise ValueError('无法通过系统代理连接网站')
            pool = urllib3.ProxyManager(proxy, timeout=timeout)
            target = urllib.parse.urlunsplit((parsed.scheme, authority, parsed.path or '/', parsed.query, ''))
        elif parsed.scheme == 'https':
            pool = urllib3.HTTPSConnectionPool(address, port, timeout=timeout, server_hostname=host)
        else:
            pool = urllib3.HTTPConnectionPool(address, port, timeout=timeout)
        with pool, pool.request('GET', target, headers={
            'Host': authority, 'User-Agent': 'Mozilla/5.0 (compatible; MAERS Website Metadata)',
            'Accept': accept, 'Accept-Encoding': 'identity',
        }, redirect=False, retries=False, assert_same_host=False, preload_content=False) as response:
            location = response.get_redirect_location()
            if location:
                url = _http_url(urllib.parse.urljoin(url, location), '网址')
                continue
            yield url, response
            return
    raise ValueError('网站重定向次数过多')


class MetadataPageError(ValueError):
    pass


def _metadata_page(url):
    with public_response(url, 'text/html, application/xhtml+xml') as (url, response):
        content_type = Message()
        content_type['Content-Type'] = response.headers.get('Content-Type', 'text/html')
        status = response.status
        if status in (401, 403):
            raise MetadataPageError(f'抓取请求被拒绝（HTTP {status}），可以手动填写网站资料。')
        if status == 429:
            raise MetadataPageError('抓取请求被限流（HTTP 429），请稍后重试。')
        if status != 200:
            raise MetadataPageError(f'未能读取网页（HTTP {status}），可稍后重试或手动填写。')
        if content_type.get_content_type() not in ('text/html', 'application/xhtml+xml'):
            raise MetadataPageError('这个网址未返回 HTML 网页，可以手动填写网站资料。')
        data = response.read(128 * 1024)
        charset = content_type.get_content_charset() or 'utf-8'
        try:
            return url, data.decode(charset, errors='replace')
        except LookupError:
            return url, data.decode('utf-8', errors='replace')


def _metadata_icon(url, icons):
    first = ''
    for href, mime in icons:
        try:
            icon = _http_url(urllib.parse.urljoin(url, href), '图标链接')
        except ValueError:
            continue
        if mime == 'image/svg+xml' or urllib.parse.urlsplit(icon).path.lower().endswith('.svg'):
            return icon
        first = first or icon
    return first


def fetch_url_metadata(url):
    """Fetch the title, description and icon link of a public website."""
    url = _http_url(url, '网址')
    parser = MetaParser()
    warning = ''
    try:
        url, html = _metadata_page(url)
        parser.feed(html)
        parser.close()
    except MetadataPageError as error:
        warning = str(error)
    except (TimeoutError, urllib3.exceptions.TimeoutError):
        warning = '读取网站超时，可稍后重试或手动填写。'
    except socket.gaierror:
        warning = '暂时无法解析该网站的域名，请检查网址后重试。'
    except (OSError, urllib3.exceptions.HTTPError):
        warning = '服务器无法连接该网站，可稍后重试或手动填写。'
    except ValueError:
        warning = '无法读取该公开网址，请检查网址及其跳转。'

    fetched = not warning
    host = urllib.parse.urlsplit(url).hostname
    google_icon = 'https://www.google.com/s2/favicons?' + urllib.parse.urlencode({'sz': 128, 'domain': host})
    default_icon = urllib.parse.urljoin(url, '/favicon.ico') if fetched else google_icon
    icon_url = _metadata_icon(url, parser.icons) or default_icon
    title = ' '.join(parser.title.split()) or parser.social_title or host
    return {'title': title[:200], 'description': parser.description[:2000], 'icon_url': icon_url,
            'google_icon': google_icon, 'fetched': fetched, **({'warning': warning} if warning else {})}

# ================= Tree Operations =================
def load_tree() -> JsonObject:
    """Load space-tree.json"""
    tree_path = os.path.join(DATA_DIR, 'space-tree.json')
    if not os.path.exists(tree_path):
        return {"root": []}
    data = cms.load_json(tree_path)
    _validate_tree(data)
    return data


def _validate_tree(data):
    from . import validation
    validation.fields(root=list)(data)
    if set(data) != {'root'}:
        raise ValueError('网站索引格式不正确')
    ids = set()
    for node in data['root']:
        validation.fields(id=str, type=str, name=str, url=str, tags=list)(node)
        if (set(node) != {'id', 'type', 'name', 'url', 'content', 'icon', 'tags'} or node['type'] != 'link'
                or any(not isinstance(node[field], str) for field in ('content', 'icon')) or node['id'] in ids):
            raise ValueError('网站索引格式不正确')
        validation.strings(node['tags'])
        ids.add(node['id'])


@storage.serialized
def save_tree(data: JsonObject) -> bool:
    _validate_tree(data)
    cms.save_json(os.path.join(DATA_DIR, 'space-tree.json'), data)
    return True


def _snapshot(tree):
    root = tree['root']
    encoded = json.dumps(root, ensure_ascii=True, sort_keys=True).encode('ascii')
    return {'root': root, 'revision': hashlib.sha256(encoded).hexdigest()}


def bookmarks():
    return _snapshot(load_tree())


@storage.serialized
def transform_bookmark_tags(members, transform):
    tree = load_tree()
    changed = 0
    for node in tree['root']:
        if members is not None and node['id'] not in members:
            continue
        tags = transform(node['tags'])
        if tags != node['tags']:
            node['tags'] = tags
            changed += 1
    if changed:
        save_tree(tree)
    return changed


def find_bookmark(nodes, identity):
    return next((node for node in nodes if node['id'] == identity), None)


def _http_url(value, label):
    if not isinstance(value, str) or not 0 < len(value.strip()) <= 2048:
        raise ValueError(f'请填写有效的{label}')
    value = value.strip()
    if '://' not in value:
        value = 'https://' + value
    try:
        parsed = urllib.parse.urlsplit(value)
        _ = parsed.port
        if (len(value) > 2048 or parsed.scheme not in ('http', 'https') or not parsed.hostname
                or parsed.username is not None or parsed.password is not None or '\\' in value
                or any(char.isspace() or ord(char) < 32 for char in value)):
            raise ValueError
    except ValueError:
        raise ValueError(f'请填写有效的{label}') from None
    return value


def _website(data):
    if not isinstance(data, dict) or set(data) != {'name', 'url', 'content', 'icon', 'tags'}:
        raise ValueError('网站资料格式不正确')
    for key, maximum in (('name', 200), ('content', 2000), ('icon', 2048)):
        if not isinstance(data[key], str) or len(data[key].strip()) > maximum:
            raise ValueError('网站名称、简介或图标格式不正确')
    tags = data['tags']
    if (not isinstance(tags, list) or len(tags) > 100
            or any(not isinstance(tag, str) or not 0 < len(tag.strip()) <= 64 for tag in tags)):
        raise ValueError('最多添加 100 个标签，每个标签不超过 64 字')
    url = _http_url(data['url'], '网址')
    icon = _http_url(data['icon'], '图标链接') if data['icon'].strip() else ''
    return {'type': 'link', 'name': data['name'].strip() or urllib.parse.urlsplit(url).hostname,
            'url': url, 'content': data['content'].strip(), 'icon': icon,
            'tags': list(dict.fromkeys(tag.strip() for tag in tags))}


@storage.transactional
def change_bookmark(body):
    identity, action, revision = body.get('id'), body.get('action'), body.get('revision')
    if (not isinstance(identity, str) or not 0 < len(identity) <= 200
            or not isinstance(revision, str) or len(revision) != 64 or action not in ('create', 'update', 'delete')):
        raise ValueError('网站收藏请求格式不正确')
    expected = {'id', 'action', 'revision'}
    if action != 'delete':
        expected.add('data')
    if set(body) != expected:
        raise ValueError('网站收藏请求格式不正确')

    tree = load_tree()
    if revision != _snapshot(tree)['revision']:
        return 409, {'error': '网站收藏已在别处修改，请重新读取后保存', 'code': 'snapshot_conflict'}
    entry = find_bookmark(tree['root'], identity)
    if action == 'create' and entry:
        return 409, {'error': '这个网站资料编号已存在', 'code': 'snapshot_conflict'}
    if action != 'create' and entry is None:
        return 404, {'error': '找不到这个网站'}

    if action == 'delete':
        tree['root'].remove(entry)
    elif entry is not None:
        entry.update(_website(body['data']))
    else:
        tree['root'].append({'id': identity, **_website(body['data'])})
    save_tree(tree)
    snapshot = _snapshot(tree)
    if action == 'create':
        default_order = (node['id'] for node in snapshot['root'])
        resource_order.prepend_item('space', identity, default_order)
    return 200, snapshot
