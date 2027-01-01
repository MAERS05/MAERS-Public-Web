"""资料路径和测试图片夹具。"""

import functools
import io
import json
import os
import sys

TESTS_DIR = os.path.dirname(os.path.abspath(__file__))
STUDIO_DIR = os.path.dirname(TESTS_DIR)
PROJECT_ROOT = os.path.dirname(STUDIO_DIR)

if STUDIO_DIR not in sys.path:
    sys.path.insert(0, STUDIO_DIR)


DEFAULT_EXCLUDE_DIRS = ('.git', '__pycache__', 'node_modules')


def abs_path(rel_path):
    """项目相对路径 -> 绝对路径"""
    return os.path.join(PROJECT_ROOT, rel_path)


def exists(rel_path):
    return os.path.exists(abs_path(rel_path))


def read_json(path):
    """读取 JSON；相对路径视为项目内路径，绝对路径直接读取（不缓存，适用于沙盒）"""
    full = path if os.path.isabs(path) else abs_path(path)
    with open(full, 'r', encoding='utf-8') as f:
        return json.load(f)


def list_files_by_ext(base_rel, ext, exclude_dirs=DEFAULT_EXCLUDE_DIRS):
    """递归列出 base_rel 下指定后缀的文件（返回以 / 分隔的项目相对路径，已排序）"""
    exclude = set(exclude_dirs)
    start_dir = abs_path(base_rel) if base_rel else PROJECT_ROOT
    results = []
    for root, dirs, files in os.walk(start_dir):
        dirs[:] = [d for d in dirs if d not in exclude]
        for fname in files:
            if fname.endswith(ext):
                rel = os.path.relpath(os.path.join(root, fname), PROJECT_ROOT)
                results.append(rel.replace('\\', '/'))
    return sorted(results)


@functools.lru_cache(maxsize=None)
def make_test_png_bytes(color=(64, 128, 255), size=(800, 600)):
    """生成内存测试 PNG 字节流"""
    from PIL import Image
    buf = io.BytesIO()
    Image.new('RGB', size, color=color).save(buf, format='PNG')
    return buf.getvalue()
