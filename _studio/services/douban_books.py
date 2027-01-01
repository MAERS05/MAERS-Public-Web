"""豆瓣公开书目查询，参考 Talebook 的 douban_v2 元数据适配器。"""

import json
import re
import shutil
import subprocess
from datetime import date
from html import unescape
from html.parser import HTMLParser
from urllib.error import HTTPError, URLError
from urllib.parse import urlencode
from urllib.request import HTTPRedirectHandler, Request, build_opener

from .catalog_http import CatalogError, MAX_RESPONSE_BYTES, NoRedirect


SITE = 'https://book.douban.com'
SEARCH_URL = 'https://search.douban.com/book/subject_search'
BOOK_ID = re.compile(r'[1-9][0-9]{0,15}')
BOOK_URL = re.compile(r'https://book\.douban\.com/subject/(' + BOOK_ID.pattern + r')/?')
COVER_URL = re.compile(
    r'https://img[0-9]+\.doubanio\.com/view/subject/[lsm]/public/[A-Za-z0-9_-]+\.(?:jpe?g|png|webp)', re.I)
COVER_TYPES = {'image/jpeg', 'image/png', 'image/webp', 'image/avif'}
COVER_HEADERS = {
    'Referer': SITE + '/', 'Accept': 'image/avif,image/webp,image/apng,image/svg+xml,image/*,*/*;q=0.8',
    'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 '
                  '(KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
}
ISBN = re.compile(r'(?:[0-9]{9}[0-9X]|97[89][0-9]{10})')
PUBLICATION = re.compile(r'([0-9]{4})(?:[-/年]([0-9]{1,2})(?:[-/月]([0-9]{1,2}))?)?[年月日]?')


class _BookRedirect(HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        if BOOK_URL.fullmatch(newurl):
            return super().redirect_request(req, fp, code, msg, headers, newurl)
        return None


def _html(url, redirect=NoRedirect):
    request = Request(url, headers={
        'User-Agent': 'MAERS-CMS/1.0', 'Accept': 'text/html', 'Accept-Language': 'zh-CN,zh;q=0.9',
    })
    try:
        with build_opener(redirect).open(request, timeout=10) as response:
            raw = response.read(MAX_RESPONSE_BYTES + 1)
            final_url = response.geturl()
        if len(raw) > MAX_RESPONSE_BYTES:
            raise CatalogError(502, '豆瓣读书返回的页面过大')
        return raw.decode('utf-8', errors='replace'), final_url
    except HTTPError as error:
        with error:
            if error.code == 404:
                raise CatalogError(404, '豆瓣读书没有找到这条资料') from None
            if error.code == 429:
                raise CatalogError(429, '豆瓣读书请求过于频繁，请稍后重试') from None
        raise CatalogError(502, '豆瓣读书暂时无法访问，请稍后重试') from None
    except TimeoutError:
        raise CatalogError(504, '豆瓣读书查询超时') from None
    except (URLError, OSError):
        raise CatalogError(502, '无法连接豆瓣读书，请检查本机后台网络') from None


def _text(value, limit):
    return unescape(value).strip()[:limit] if isinstance(value, str) else ''


def _isbn(value):
    return re.sub(r'[\s-]+', '', value).upper()


def isbn13(value):
    if not ISBN.fullmatch(value):
        return ''
    if len(value) == 10:
        digits = [int(digit) for digit in value[:9]] + [10 if value[-1] == 'X' else int(value[-1])]
        if sum(digit * (10 - index) for index, digit in enumerate(digits)) % 11:
            return ''
        value = '978' + value[:9]
    check = -sum(int(digit) * (3 if index % 2 else 1) for index, digit in enumerate(value[:12])) % 10
    converted = value[:12] + str(check)
    return converted if len(value) == 12 or value == converted else ''


def _publication_date(value):
    match = PUBLICATION.fullmatch(value)
    if not match:
        return ''
    year, month, day = match.groups()
    try:
        published = date(int(year), int(month or 1), int(day or 1)).isoformat()
    except ValueError:
        return ''
    return published[:10 if day else 7 if month else 4]


def _cover(value):
    url = _text(value, 500)
    if url.startswith('//'):
        url = 'https:' + url
    elif url.startswith('http://'):
        url = 'https://' + url.removeprefix('http://')
    return {'src': url, 'thumb': url, 'width': None, 'height': None} if COVER_URL.fullmatch(url) else None


def _read_cover(url):
    curl = shutil.which('curl')
    if curl:
        result = subprocess.run([
            curl, '--disable', '--silent', '--proto', '=https', '--max-time', '5',
            '--max-filesize', str(MAX_RESPONSE_BYTES), '--referer', COVER_HEADERS['Referer'],
            '--user-agent', COVER_HEADERS['User-Agent'], '--header', 'Accept: ' + COVER_HEADERS['Accept'],
            '--output', '-', '--write-out', '\n%{http_code} %{content_type}', url,
        ], capture_output=True, timeout=6, creationflags=getattr(subprocess, 'CREATE_NO_WINDOW', 0))
        image, _, footer = result.stdout.rpartition(b'\n')
        status, _, content_type = footer.decode('ascii', errors='replace').partition(' ')
        if result.returncode or status != '200':
            raise CatalogError(502, '豆瓣封面暂时无法访问')
        return content_type.split(';', 1)[0].strip().lower(), image

    request = Request(url, headers=COVER_HEADERS)
    with build_opener(NoRedirect).open(request, timeout=4) as response:
        return response.headers.get_content_type(), response.read(MAX_RESPONSE_BYTES + 1)


def cover_image(url):
    if len(url) > 500 or not COVER_URL.fullmatch(url):
        raise CatalogError(400, '豆瓣封面地址无效')
    try:
        content_type, image = _read_cover(url)
    except HTTPError as error:
        error.close()
        raise CatalogError(502, '豆瓣封面暂时无法访问') from None
    except (OSError, subprocess.TimeoutExpired):
        raise CatalogError(502, '无法连接豆瓣封面服务器') from None
    if content_type not in COVER_TYPES:
        raise CatalogError(502, '豆瓣未返回可用的封面图片')
    if not image or len(image) > MAX_RESPONSE_BYTES:
        raise CatalogError(502, '豆瓣封面为空或文件过大')
    return content_type, image


class _BookPage(HTMLParser):
    def __init__(self):
        super().__init__()
        self.meta = {}
        self.authors = []
        self.info = []
        self.intros = []
        self.cover = None
        self._report_depth = 0
        self._cover_depth = 0
        self._depth = 0
        self._capture = None

    def handle_starttag(self, tag, attrs):
        attrs = dict(attrs)
        if tag == 'meta':
            key, value = attrs.get('property'), attrs.get('content') or ''
            if key in ('book:author', 'og:book:author') and value:
                self.authors.append(value)
            elif key:
                self.meta.setdefault(key, value)
        elif tag == 'div':
            if self._report_depth or attrs.get('id') == 'link-report':
                self._report_depth += 1
            if self._cover_depth or attrs.get('id') == 'mainpic':
                self._cover_depth += 1
            if self._capture is not None:
                self._depth += 1
            elif attrs.get('id') == 'info':
                self._capture, self._depth = self.info, 1
            elif self._report_depth and 'intro' in (attrs.get('class') or '').split():
                self._capture, self._depth = [], 1
                self.intros.append(self._capture)
        elif tag == 'img' and self._cover_depth and self.cover is None:
            self.cover = _cover(attrs.get('src'))
        elif self._capture is not None and tag in ('br', 'p'):
            self._capture.append('\n')

    def handle_endtag(self, tag):
        if tag != 'div':
            return
        if self._report_depth:
            self._report_depth -= 1
        if self._cover_depth:
            self._cover_depth -= 1
        if self._depth:
            self._depth -= 1
            if not self._depth:
                self._capture = None

    def handle_data(self, value):
        if self._capture is not None:
            self._capture.append(re.sub(r'\s+', ' ', value))


def _book(page, identity):
    parser = _BookPage()
    parser.feed(page)
    title = _text(parser.meta.get('og:title'), 500)
    if not title or not parser.info:
        raise CatalogError(502, '豆瓣读书暂未返回完整的书目资料')
    fields = {}
    for line in ''.join(parser.info).splitlines():
        key, _, value = line.strip().replace('：', ':', 1).partition(':')
        fields[key.strip()] = value.strip()
    authors = parser.authors or [fields.get('作者', '')]
    isbn = _isbn(parser.meta.get('book:isbn') or parser.meta.get('og:book:isbn') or fields.get('ISBN', ''))
    intros = ['\n\n'.join(line.strip() for line in ''.join(parts).splitlines() if line.strip()) for parts in parser.intros]
    overview = re.sub(r'\s*[（(]展开全部[）)]\s*$', '', max(intros, key=len, default=''))
    published = fields.get('出版时间') or fields.get('出版年', '')
    cover = _cover(parser.meta.get('og:image')) or parser.cover
    if cover and parser.cover:
        cover['thumb'] = parser.cover['thumb']
    return {
        'provider': 'douban', 'id': identity, 'title': title, 'date': _publication_date(published),
        'authors': list(dict.fromkeys(_text(author, 200) for author in authors if author.strip()))[:20],
        'publisher': _text(fields.get('出版社'), 200), 'isbn': isbn if isbn13(isbn) else '',
        'overview': overview[:20000], 'cover': cover,
    }


def details(identity):
    page, _ = _html(f'{SITE}/subject/{identity}/')
    return _book(page, identity)


def _search_isbn(isbn):
    normalized = isbn13(isbn)
    if not normalized:
        raise ValueError('ISBN 校验码不正确')
    try:
        page, url = _html(f'{SITE}/isbn/{normalized}/', _BookRedirect)
    except CatalogError as error:
        if error.status == 404:
            return []
        raise
    match = BOOK_URL.fullmatch(url)
    if not match:
        raise CatalogError(502, '豆瓣读书暂未返回 ISBN 对应的书目')
    item = _book(page, match[1])
    return [item] if isbn13(item['isbn']) == normalized else []


def search(term):
    isbn = _isbn(term)
    if ISBN.fullmatch(isbn):
        return _search_isbn(isbn)
    page, _ = _html(SEARCH_URL + '?' + urlencode({'search_text': term, 'cat': '1001'}))
    marker = re.search(r'window\.__DATA__\s*=\s*', page)
    try:
        data = json.JSONDecoder().raw_decode(page, marker.end())[0] if marker else None
    except ValueError:
        data = None
    rows = data.get('items') if isinstance(data, dict) else None
    if not isinstance(rows, list):
        raise CatalogError(502, '豆瓣读书暂未返回搜索结果，请稍后重试')
    results = {}
    for row in rows:
        if not isinstance(row, dict) or row.get('tpl_name') != 'search_subject':
            continue
        identity = str(row.get('id', ''))
        title = _text(row.get('title'), 500)
        if not BOOK_ID.fullmatch(identity) or not title or identity in results:
            continue
        author, publisher, published, *_ = _text(row.get('abstract'), 1000).split(' / ') + ['', '', '']
        results[identity] = {
            'provider': 'douban', 'id': identity, 'title': title, 'authors': [author[:200]] if author else [],
            'publisher': publisher[:200], 'date': _publication_date(published), 'isbn': '', 'overview': '',
            'cover': _cover(row.get('cover_url')),
        }
        if len(results) >= 12:
            break
    return list(results.values())
