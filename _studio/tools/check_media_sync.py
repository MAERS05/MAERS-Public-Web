"""在 Git 提交和推送前核对本机待办、相册加密状态和自建音视频的发布清单。"""

from __future__ import annotations

import json
import os
import subprocess
import sys
from collections import Counter
from io import BytesIO
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
if str(ROOT / '_studio') not in sys.path:
    sys.path.insert(0, str(ROOT / '_studio'))

from services import media_index

OUTBOX = Path("_studio") / ".local" / "media-outbox.json"
INDEXES = {
    'resource-categories.json': {}, 'photos-data.json': {}, 'private-gallery-photos.json': {},
    'musicdl-tracks.json': [], 'radio.json': {}, 'music-data.json': [], 'av-storage.json': {},
}


def pending_jobs(root=ROOT):
    path = Path(root) / OUTBOX
    try:
        jobs = json.loads(path.read_text(encoding="utf-8"))
    except FileNotFoundError:
        return []
    except (OSError, ValueError) as error:
        raise ValueError(f"无法读取媒体待同步队列：{error}") from None
    if not isinstance(jobs, list) or any(
        not isinstance(job, dict) or not isinstance(job.get("action"), str)
        or not isinstance(job.get("key"), str) for job in jobs
    ):
        raise ValueError("媒体待同步队列格式不正确，请先打开本机后台检查同步状态")
    return jobs


def describe(jobs):
    actions = Counter(job.get("action") for job in jobs)
    kinds = [f"{label} {count} 项" for action, label, count in (
        ("ensure", "待上传或核对", actions.get("ensure", 0)),
        ("upload", "待上传", actions.get("upload", 0)),
        ("delete", "待删除", actions.get("delete", 0)),
    ) if count]
    others = sum(count for action, count in actions.items() if action not in ("ensure", "upload", "delete"))
    if others:
        kinds.append(f"其他 {others} 项")
    keys = [str(job.get("key", "")) for job in jobs]
    files = [0, 0, 0]
    for key in keys:
        if key.startswith("photos/images/"):
            files[0] += 1
        elif key.startswith("photos/thumbnails/"):
            files[1] += 1
        elif key.startswith("photos/previews/"):
            files[2] += 1
    media = []
    if files[0]:
        media.append(f"照片原图 {files[0]} 个")
    if files[1]:
        media.append(f"缩略图 {files[1]} 个")
    if files[2]:
        media.append(f"预览图 {files[2]} 个")
    other_files = len(jobs) - sum(files)
    if other_files:
        media.append(f"其他媒体 {other_files} 个")
    return "；".join(kinds), "、".join(media)


def read_indexes(root, revision=None):
    """工作区直接读文件，暂存区和推送目标按 Git 对象读取，避免混用不同版本的清单。"""
    data = INDEXES.copy()
    if revision is not None:
        requests = ''.join(f'{revision}:data/{name}\n' for name in data)
        result = subprocess.run(['git', 'cat-file', '--batch'], cwd=root, input=requests.encode('ascii'),
                                env=os.environ.copy(), capture_output=True, check=True)
        blobs = BytesIO(result.stdout)
    for name, default in INDEXES.items():
        if revision is None:
            try:
                content = (root / 'data' / name).read_bytes()
            except FileNotFoundError:
                continue
        else:
            header = blobs.readline().split()
            if header[-1:] == [b'missing']:
                continue
            if len(header) != 3 or header[1] != b'blob':
                raise ValueError(f'无法读取 Git 中的 {name}')
            content = blobs.read(int(header[2]))
            if blobs.read(1) != b'\n':
                raise ValueError(f'Git 中的 {name} 不完整')
        try:
            data[name] = json.loads(content)
        except ValueError as error:
            raise ValueError(f'无法解析 data/{name}：{error}') from None
        if not isinstance(data[name], type(default)):
            raise ValueError(f'data/{name} 格式不正确')
    return data


def pending_publication(indexes):
    categories = indexes['resource-categories.json']
    desired = media_index.protected_groups(categories.get('photos', []))
    published = media_index.photo_placements(indexes['private-gallery-photos.json'])
    album = indexes['photos-data.json'].get('album')
    photos = {row['id'] for row in album} if album is not None else set(desired)
    pending = Counter()
    for identity in (photos & desired.keys()) | published.keys():
        prior = published.get(identity, {})
        if (prior.get('cleanup') or identity not in photos
                or set(prior.get('groups', [])) != desired.get(identity, set())):
            pending['照片'] += 1

    files = media_index.av_files(categories, indexes['musicdl-tracks.json'], indexes['radio.json'].get('shows', []),
                                 indexes['music-data.json'])
    av = indexes['av-storage.json']
    for name in files.keys() | av.keys():
        entry = av.get(name, {})
        groups = files.get(name, {}).get('groups', set())
        if (name not in files or entry.get('cleanup') or not entry.get('url')
                or entry.get('scope') != ('private' if groups else 'public')
                or set(entry.get('wrapped', {})) != groups):
            pending['音频' if name.startswith('audios/') else '视频'] += 1
    return pending


def check(root=ROOT, *, revisions=()):
    root = Path(root)
    guidance = "请先打开本机后台，在「云端同步」中点击「同步到云端存储」，完成后再提交或推送。"
    try:
        jobs = pending_jobs(root)
        if jobs:
            kinds, media = describe(jobs)
            return (f"已阻止 Git 操作：检测到 {len(jobs)} 个媒体文件尚未同步到云端存储。\n"
                    f"待同步任务：{kinds}；涉及：{media}。\n{guidance}"), 1
        for revision in (None, *revisions):
            pending = pending_publication(read_indexes(root, revision))
            if not pending:
                continue
            details = '、'.join(f'{label} {pending[label]} 项' for label in ('照片', '音频', '视频') if pending[label])
            if revision is None:
                location, hint = '本机资料', guidance
            elif revision == '':
                location, hint = '暂存区', '请核对云端同步状态，重新暂存更新后的资料索引和同步清单，再提交。'
            else:
                location, hint = f'待推送版本 {revision[:12]}', '请核对云端同步状态，提交更新后的资料索引和同步清单，再推送。'
            return (f'已阻止 Git 操作：{location}有媒体尚未同步到云端存储。\n'
                    f'加密状态、发布记录或旧文件清理待同步：{details}。\n{hint}'), 1
    except (OSError, ValueError, TypeError, KeyError, AttributeError, IndexError, subprocess.CalledProcessError) as error:
        return f"已阻止 Git 操作：无法核对媒体同步状态。{error}", 1
    return "", 0


def main():
    if hasattr(sys.stderr, "reconfigure"):
        sys.stderr.reconfigure(encoding="utf-8", errors="replace")
    revisions = []
    if sys.argv[1:] == ['--pre-commit']:
        revisions.append('')
    elif sys.argv[1:] == ['--pre-push']:
        if hasattr(sys.stdin, 'reconfigure'):
            sys.stdin.reconfigure(encoding='utf-8', errors='replace')
        for line in sys.stdin:
            fields = line.split()
            if len(fields) != 4:
                print('已阻止 Git 操作：无法读取待推送的版本。', file=sys.stderr)
                return 1
            local_ref, oid, _, _ = fields
            if local_ref != '(delete)' and oid not in revisions:
                revisions.append(oid)
    message, code = check(revisions=revisions)
    if message:
        print(message, file=sys.stderr)
    return code


if __name__ == "__main__":
    sys.exit(main())
