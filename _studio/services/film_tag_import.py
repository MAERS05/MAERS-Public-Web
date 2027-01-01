"""复制影视来源标签到独立的标签列表。"""
import json
import shutil
import subprocess
from pathlib import Path


SCRIPT = Path(__file__).resolve().parents[1] / 'tools' / 'film_tags.mjs'
SOURCE_KEYS = ('tmdb', 'catalogSource', 'filmSourceProvider')


def append_source_tags(node):
    tags = node.get('tags', [])
    if not isinstance(tags, list) or any(not isinstance(tag, str) for tag in tags):
        raise ValueError('标签必须为文字列表')
    executable = shutil.which('node')
    if not executable:
        raise RuntimeError('需要 Node.js 来转换影视来源标签')
    source = {key: node[key] for key in SOURCE_KEYS if key in node}
    result = subprocess.run([executable, '--experimental-strip-types', str(SCRIPT)], input=json.dumps([source]),
                            encoding='utf-8', capture_output=True, check=True, timeout=20,
                            creationflags=getattr(subprocess, 'CREATE_NO_WINDOW', 0))
    imported = [tag for tag in json.loads(result.stdout)[0] if 0 < len(tag) <= 64]
    return list(dict.fromkeys([*tags, *imported]))
