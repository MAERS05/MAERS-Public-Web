"""
MAERS Music API Module
用于集成各种音乐/视频平台的 API 获取。
"""

from .errors import internal_error
from .media_text import source_description
import urllib.request
import json
import re
import urllib.parse

# ==========================================
# BILIBILI API
# ==========================================

def is_bvid(value):
    return isinstance(value, str) and bool(re.fullmatch(r'BV[0-9A-Za-z]{10}', value))


def cover_url(value):
    if not isinstance(value, str) or not value or len(value) > 2048 or any(char.isspace() for char in value):
        return ''
    try:
        parsed = urllib.parse.urlsplit('https:' + value if value.startswith('//') else value)
    except ValueError:
        return ''
    if (parsed.scheme not in ('http', 'https') or not parsed.path or '\\' in value
            or not re.fullmatch(r'(?:i[0-9]+\.hdslb\.com|archive\.biliimg\.com)', parsed.netloc.lower())):
        return ''
    return urllib.parse.urlunsplit(('https', parsed.netloc.lower(), parsed.path, parsed.query, ''))


def get_video_info(bvid):
    if not is_bvid(bvid):
        return 400, {'error': '请填写有效的哔哩哔哩 BV 号'}
    
    try:
        print(f"  [ BILI ] 🌐 正在获取元数据 | Fetching metadata for: {bvid}")
        api_url = 'https://api.bilibili.com/x/web-interface/view?' + urllib.parse.urlencode({'bvid': bvid})
        headers = {'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/91.0.4472.124 Safari/537.36'}
        
        req = urllib.request.Request(api_url, headers=headers)
        with urllib.request.urlopen(req, timeout=5) as resp:
            data = json.loads(resp.read().decode('utf-8'))
            if data.get('code') == 0:
                v = data.get('data')
                title = v.get('title') if isinstance(v, dict) else None
                if not isinstance(title, str) or not title.strip():
                    return 502, {'error': '暂时无法获取视频标题，请稍后重试。'}
                print(f"  [ BILI ] ✅ 元数据获取成功 | Metadata retrieved: {title}")
                details = {'title': title, 'duration': v.get('duration'), 'cover': cover_url(v.get('pic'))}
                owner = v.get('owner')
                author = owner.get('name') if isinstance(owner, dict) else None
                if isinstance(author, str) and author.strip():
                    details['author'] = author.strip()[:64]
                if description := source_description(v.get('desc')):
                    details['description'] = description
                return 200, details
            else:
                print(f"  [ BILI ] ⚠️  API 响应错误 | API Error: {data.get('code')}")
                return 404, {"error": "Video not found or API error", "bili_code": data.get('code')}
    except (OSError, ValueError, KeyError, TypeError) as e:
        print(f"  [ BILI ] ❌ 网络请求失败 | Network Error: {e}")
        return internal_error(e, "music_api.py")
