"""图片逻辑路径：组件名、真实目录边界与引用格式的统一校验。"""
import os
import posixpath
import re
import stat
from urllib.parse import unquote, urlsplit

BASE_IMAGE_DIR = "photos/images"
THUMB_DIR = "photos/thumbnails"
PREVIEW_DIR = "photos/previews"
SHARED_ALBUM = 'album'
RESERVED_MEDIA_NAMES = {'CON', 'PRN', 'AUX', 'NUL', 'CONIN$', 'CONOUT$',
                        *(f'{prefix}{suffix}' for prefix in ('COM', 'LPT') for suffix in '123456789¹²³')}


def media_component(value):
    """拒绝路径分隔符、父目录、绝对路径及 Windows 特殊文件名。"""
    if not isinstance(value, str) or not value.strip() or value.startswith(' '):
        raise ValueError('Invalid media name')
    if value.endswith((' ', '.')) or re.search(r'[\\/:*?"<>|\x00-\x1f]', value):
        raise ValueError('Invalid media name')
    if value.partition('.')[0].rstrip(' ').upper() in RESERVED_MEDIA_NAMES:
        raise ValueError('Invalid media name')
    return value


def media_parts(key):
    if not isinstance(key, str) or '\\' in key:
        raise ValueError('Invalid media path')
    parts = key.split('/')
    if len(parts) != 4 or parts[0] != 'photos' or parts[1] not in ('images', 'thumbnails', 'previews'):
        raise ValueError('Invalid media path')
    media_component(parts[2])
    media_component(parts[3])
    return parts


def media_path(key, project_root):
    """所有本地媒体读写都限制在三级图片目录，解析联接后再次检查边界。"""
    return _resolved_path(media_parts(key), project_root)


def _resolved_path(parts, project_root):
    root = os.path.realpath(os.path.join(project_root, 'photos'))
    boundary = os.path.realpath(os.path.join(project_root, *parts[:2]))
    path = os.path.realpath(os.path.join(project_root, *parts))
    if (os.path.commonpath([root, boundary]) != root
            or os.path.commonpath([boundary, path]) != boundary):
        raise ValueError('Media path escapes storage directory')
    return path


def validate_gallery_paths(keys, project_root):
    """按目录检查索引引用。普通文件共享目录边界检查，链接等特殊路径单独解析。"""
    directories = {}
    for key in keys:
        *directory, filename = media_parts(key)
        directories.setdefault(tuple(directory), set()).add(filename)

    for directory, names in directories.items():
        folder = _resolved_path(directory, project_root)
        try:
            with os.scandir(folder) as entries:
                for entry in entries:
                    if entry.name not in names or not entry.is_file(follow_symlinks=False):
                        continue
                    if os.name == 'nt' and entry.stat(follow_symlinks=False).st_file_attributes & stat.FILE_ATTRIBUTE_REPARSE_POINT:
                        continue
                    names.remove(entry.name)
        except FileNotFoundError:
            # 仅存于云端的图片可以没有本机目录，父目录边界已检查。
            continue
        except OSError:
            # 无法枚举目录时仍逐项校验已知文件名。
            pass
        for name in names:
            _resolved_path((*directory, name), project_root)


def normalize_media_reference(value):
    """按浏览器 URL 语义统一图片引用：先去参数，再解码并消除相对路径片段。"""
    if not value:
        return ''
    path = urlsplit(str(value).replace('\\', '/')).path
    path = posixpath.normpath(unquote(path)).lstrip('/')
    media = re.search(r'(?:^|/)(photos/(?:images|previews|thumbnails)/.*)$', path)
    return media.group(1) if media else path


IMAGE_EXTENSIONS = ('.jpg', '.jpeg', '.png', '.webp', '.avif', '.gif', '.bmp', '.heic', '.heif')


def media_references(text):
    """收集正文及配置中的图片引用，排除反引号及中文标点，严格要求有效图片后缀。"""
    raw = re.findall(r'photos/(?:images|thumbnails|previews)/[^\s<>`"\'\x27)\]、，；：！？]+', text)
    raw.extend(re.findall(r'<[^<>\r\n]*?(photos/(?:images|thumbnails|previews)/[^<>\r\n]+)>', text))
    result = []
    for key in raw:
        norm = normalize_media_reference(key)
        if any(norm.lower().endswith(ext) for ext in IMAGE_EXTENSIONS):
            result.append(key)
    return result
