"""Read single-video metadata from YouTube and Douyin."""

import json
import os
import re
import shutil
import subprocess
import tempfile
from html.parser import HTMLParser
from pathlib import Path
from urllib.error import HTTPError
from urllib.parse import parse_qs, urlencode, urljoin, urlsplit, urlunsplit
from urllib.request import Request, build_opener

import config
from . import catalog_http
from .media_text import source_description


VIDEO_PATH = re.compile(r'/(?:share/)?video/([0-9]{19})/?')
VIDEO_HOSTS = {'douyin.com', 'www.douyin.com', 'm.douyin.com', 'iesdouyin.com', 'www.iesdouyin.com'}
SHORT_HOST = 'v.douyin.com'
SHORT_PATH = re.compile(r'/[A-Za-z0-9_-]{2,40}/?')
IFRAME_API = 'https://open.douyin.com/api/douyin/v1/video/get_iframe_by_video'
DOUYIN_SHARE = 'https://jingxuan.douyin.com/m/video/'
YOUTUBE_WATCH = 'https://www.youtube.com/watch?v='
YOUTUBE_OEMBED = 'https://www.youtube.com/oembed'
YOUTUBE_ID = re.compile(r'[A-Za-z0-9_-]{11}')
YOUTUBE_HOSTS = {'youtube.com', 'www.youtube.com', 'm.youtube.com', 'music.youtube.com'}
YOUTUBE_COVER_PATH = re.compile(r'/vi(?:_webp)?/([A-Za-z0-9_-]{11})/[A-Za-z0-9_-]+\.(?:jpg|jpeg|png|webp|avif)')
COVER_HOST = re.compile(
    r'(?:[a-z0-9-]+\.)+(?:douyinpic\.com|douyinstatic\.com|byteimg\.com|pstatp\.com)'
)
SHARE_URL = re.compile(r'https?://[A-Za-z0-9:/?#\[\]@!$&()*+,;=%._~-]+', re.IGNORECASE | re.ASCII)
QUERY_LIMIT = 1600
QUERY_ERROR = '请填写哔哩哔哩链接、BV 号、抖音分享内容或 YouTube 视频链接'


class YtDlpError(Exception):
    pass


def _web_url(value, limit):
    if not isinstance(value, str) or not 0 < len(value) <= limit or re.search(r'[\x00-\x20\x7f\\]', value):
        return None
    try:
        parsed = urlsplit(value)
        return parsed if parsed.scheme in ('http', 'https') else None
    except ValueError:
        return None


def _douyin_url(parsed):
    if not parsed or parsed.netloc.lower() not in VIDEO_HOSTS:
        return ''
    match = VIDEO_PATH.fullmatch(parsed.path)
    return f'https://www.douyin.com/video/{match[1]}' if match else ''


def video_url(value):
    parsed = _web_url(value, QUERY_LIMIT)
    if not parsed:
        return ''
    host = parsed.netloc.lower()
    if host == 'youtu.be':
        video_id = parsed.path.removeprefix('/').removesuffix('/')
    elif host in YOUTUBE_HOSTS:
        if parsed.path == '/watch':
            try:
                ids = parse_qs(parsed.query, max_num_fields=64).get('v', [])
            except ValueError:
                return ''
            video_id = ids[0] if len(ids) == 1 else ''
        else:
            match = re.fullmatch(r'/(?:shorts|live|embed)/([A-Za-z0-9_-]{11})/?', parsed.path)
            video_id = match[1] if match else ''
    else:
        return _douyin_url(parsed)
    return YOUTUBE_WATCH + video_id if YOUTUBE_ID.fullmatch(video_id) else ''


def _short_url(value):
    parsed = _web_url(value, QUERY_LIMIT)
    if parsed and parsed.netloc.lower() == SHORT_HOST and SHORT_PATH.fullmatch(parsed.path):
        return f"https://{SHORT_HOST}/{parsed.path.strip('/')}/"
    return ''


def _resolve_short(url):
    opener = build_opener(catalog_http.NoRedirect)
    for _ in range(2):
        try:
            with opener.open(url, timeout=4):
                break
        except HTTPError as failure:
            with failure:
                location = failure.headers.get('Location') if 300 <= failure.code < 400 else None
            if not location:
                break
            try:
                target = urljoin(url, location)
            except ValueError:
                break
            if direct := _douyin_url(_web_url(target, QUERY_LIMIT)):
                return direct
            url = _short_url(target)
            if not url:
                break
        except OSError:
            break
    return ''


def cover_url(value, url):
    parsed = _web_url(value, 2048)
    if not parsed or not parsed.path:
        return ''
    host = parsed.netloc.lower()
    if url.startswith(YOUTUBE_WATCH):
        match = YOUTUBE_COVER_PATH.fullmatch(parsed.path)
        if not re.fullmatch(r'i[0-9]?\.ytimg\.com|img\.youtube\.com', host) or not match or match[1] != url[len(YOUTUBE_WATCH):]:
            return ''
    elif not COVER_HOST.fullmatch(host):
        return ''
    return urlunsplit(('https', host, parsed.path, parsed.query, ''))


def duration_seconds(value):
    return round(value) if type(value) in (int, float) and 0.5 <= value <= 86400 * 7 else None


def _run(args, timeout):
    executable = shutil.which('yt-dlp')
    if not executable:
        raise YtDlpError('本机找不到 yt-dlp，请安装后重启后台')
    try:
        return subprocess.run(
            [executable, '--ignore-config', '--no-plugin-dirs', *args],
            stdin=subprocess.DEVNULL, capture_output=True, encoding='utf-8', errors='replace',
            timeout=timeout, creationflags=subprocess.CREATE_NO_WINDOW if os.name == 'nt' else 0,
        )
    except subprocess.TimeoutExpired:
        raise YtDlpError('读取视频资料超时，请稍后重试') from None
    except OSError:
        raise YtDlpError('本机无法启动 yt-dlp，请检查安装') from None


def _youtube_metadata(url):
    video_id = url.removeprefix(YOUTUBE_WATCH)
    result = _run([
        '--no-cache-dir', '--simulate', '--no-playlist', '--ignore-no-formats-error', '--no-warnings',
        '--socket-timeout', '7', '--retries', '0', '--extractor-retries', '0', '--encoding', 'utf-8',
        '--use-extractors', 'youtube', '--print', '%(.{id,title,thumbnail,duration,description,uploader,channel})j',
        '--js-runtimes', 'node', '--', url,
    ], 14)
    if result.returncode != 0:
        raise YtDlpError('暂时无法读取 YouTube 资料，请确认视频可访问，或手动收录')
    try:
        data = json.loads(result.stdout)
        title = data.get('title', '')
        if str(data.get('id')) != video_id or not isinstance(title, str) or not title.strip():
            raise ValueError('Incomplete video metadata')
        cover = cover_url(data.get('thumbnail'), url)
        metadata = {'title': title.strip()[:500], 'cover': cover, 'duration': duration_seconds(data.get('duration'))}
        author = data.get('uploader') or data.get('channel')
        if isinstance(author, str) and author.strip():
            metadata['author'] = author.strip()[:64]
        if description := source_description(data.get('description')):
            metadata['description'] = description
        if not cover:
            metadata['warning'] = '已读取标题，可以补填封面图片链接'
        return metadata
    except (ValueError, AttributeError):
        raise YtDlpError('YouTube 返回的资料不完整，可以手动收录') from None


def _public_json(endpoint):
    try:
        return catalog_http.read_json(endpoint, dict)
    except HTTPError as failure:
        failure.close()
    except (OSError, ValueError):
        pass
    return {}


def _douyin_caption(url):
    video_id = url.rsplit('/', 1)[-1]
    result = _public_json(f'{IFRAME_API}?video_id={video_id}')
    data = result.get('data')
    return source_description(data.get('video_title')) if result.get('err_no') == 0 and isinstance(data, dict) else ''


class _DouyinShareMetadata(HTMLParser):
    def __init__(self):
        super().__init__()
        self.meta = {}

    def handle_starttag(self, tag, attrs):
        if tag != 'meta':
            return
        attributes = dict(attrs)
        name = attributes.get('property') or attributes.get('name')
        if name in ('og:type', 'og:url', 'og:title') and (content := attributes.get('content')):
            self.meta.setdefault(name, content)


def _douyin_share_title(url):
    share = DOUYIN_SHARE + url.rsplit('/', 1)[-1]
    request = Request(share, headers={
        'Accept': 'text/html',
        'User-Agent': ('Mozilla/5.0 (iPhone; CPU iPhone OS 18_6 like Mac OS X) AppleWebKit/605.1.15 '
                       '(KHTML, like Gecko) Version/18.6 Mobile/15E148 Safari/604.1'),
    })
    try:
        with build_opener(catalog_http.NoRedirect).open(request, timeout=6) as response:
            page = _DouyinShareMetadata()
            page.feed(response.read(128 * 1024).decode('utf-8', errors='replace'))
    except HTTPError as failure:
        failure.close()
        return ''
    except OSError:
        return ''
    if page.meta.get('og:type') == 'video' and page.meta.get('og:url', '').rstrip('/') == share:
        return page.meta.get('og:title', '').removesuffix('-抖音精选').strip()[:500]
    return ''


def _browser_path():
    installs = (
        ('chrome', 'Google/Chrome/Application/chrome.exe'),
        ('msedge', 'Microsoft/Edge/Application/msedge.exe'),
    )
    for name, relative in installs:
        if executable := shutil.which(name):
            return executable
        for variable in ('ProgramFiles', 'ProgramFiles(x86)', 'LOCALAPPDATA'):
            if root := os.environ.get(variable):
                candidate = Path(root, relative)
                if candidate.is_file():
                    return str(candidate)
    return shutil.which('google-chrome') or shutil.which('chromium')


def _embedded_metadata(url):
    node, browser = shutil.which('node'), _browser_path()
    if not (node and browser):
        return '', ''
    script = Path(config.BASE_DIR, 'tools', 'douyin_cover.mjs')
    video_id = url.rsplit('/', 1)[-1]
    try:
        with tempfile.TemporaryDirectory(ignore_cleanup_errors=True) as profile:
            result = subprocess.run(
                [node, str(script), browser, profile, video_id],
                stdin=subprocess.DEVNULL, capture_output=True, encoding='utf-8', errors='replace',
                timeout=11, creationflags=subprocess.CREATE_NO_WINDOW if os.name == 'nt' else 0,
            )
        if result.returncode != 0:
            return '', ''
        metadata = json.loads(result.stdout)
    except (OSError, subprocess.TimeoutExpired, ValueError):
        return '', ''
    if not isinstance(metadata, dict):
        return '', ''
    author = metadata.get('author')
    return cover_url(metadata.get('cover'), url), author.strip()[:64] if isinstance(author, str) else ''


def _youtube_preview(url):
    try:
        data = _youtube_metadata(url)
    except YtDlpError as failure:
        data = {'title': '', 'cover': '', 'duration': None, 'warning': str(failure)}
    if not data['cover']:
        query = urlencode({'url': url, 'format': 'json'})
        fallback = _public_json(f'{YOUTUBE_OEMBED}?{query}')
        title = fallback.get('title')
        if not data['title'] and isinstance(title, str) and title.strip():
            data['title'] = title.strip()[:500]
            data['warning'] = '已读取标题，可以补填封面图片链接'
        if not data.get('author'):
            author = fallback.get('author_name')
            if isinstance(author, str) and author.strip():
                data['author'] = author.strip()[:64]
        data['cover'] = cover_url(fallback.get('thumbnail_url'), url)
        if data['title'] and data['cover']:
            data.pop('warning', None)
    return {'url': url, **data}


def _douyin_preview(url):
    caption = _douyin_caption(url)
    title = _douyin_share_title(url) or caption.partition('\n')[0].strip()[:500]
    cover, author = _embedded_metadata(url) if title else ('', '')
    preview = {'url': url, 'title': title, 'cover': cover, 'duration': None}
    if author:
        preview['author'] = author
    if description := caption.removeprefix(title).strip():
        preview['description'] = description
    if not cover:
        preview['warning'] = ('已从抖音读取标题，可以补填封面图片链接' if title
                              else '暂时无法读取抖音资料，可以手动收录')
    return preview


def lookup(body):
    value = body.get('url')
    if set(body) != {'url'} or not isinstance(value, str) or not 0 < len(value) <= QUERY_LIMIT:
        raise ValueError(QUERY_ERROR)
    for match in SHARE_URL.finditer(value):
        candidate = match.group().rstrip('.,;!?)…')
        url = video_url(candidate)
        if not url and (short := _short_url(candidate)):
            url = _resolve_short(short)
            if not url:
                return 502, {'error': '无法打开抖音短链，请粘贴视频页链接重试'}
        if url:
            preview = _youtube_preview(url) if url.startswith(YOUTUBE_WATCH) else _douyin_preview(url)
            return 200, preview
    raise ValueError(QUERY_ERROR)
