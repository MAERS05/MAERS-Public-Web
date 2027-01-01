"""Use directory genres and recognized topic tags from program sources."""
import json
import re
import unicodedata
from html import unescape
from pathlib import Path


def _key(value):
    return ' '.join(unicodedata.normalize('NFKC', value).casefold().split())


_RULES = json.loads((Path(__file__).resolve().parents[2] / 'frontend' / 'src' / 'lib' / 'radio-tag-types.json').read_text(encoding='utf-8'))
_IGNORED = {_key(value) for value in _RULES['ignored']}
_TYPES = {_key(value): name for name, aliases in _RULES['types'].items() for value in (name, *aliases)}
_AUDIOBOOK_TYPES = set(_RULES['audiobookTypes'])


def _labels(values):
    if isinstance(values, str):
        values = re.split(r'[,，、;；]', values)
    if not isinstance(values, list):
        return []
    names = []
    for value in values:
        if isinstance(value, str):
            name = unescape(value).strip()
            if name and name.isprintable() and len(name.encode('utf-16-le')) <= 128 and name not in names:
                names.append(name)
    return names[:100]


def source_fields(genres, keywords=()):
    fields = {}
    if names := _labels(genres):
        fields['sourceGenres'] = names
    if names := _labels(keywords):
        fields['sourceTags'] = names
    return fields


def suggestions(source, kind):
    genres = _labels(source.get('sourceGenres'))
    keywords = _labels(source.get('sourceTags'))
    tags = []
    for values, official in ((genres, True), (keywords, False)):
        for value in values:
            key = _key(value)
            if key in _IGNORED or re.fullmatch(r'\d+(?:s|年|年代)?', key):
                continue
            label = _TYPES.get(key, value if official else '')
            if not official and kind == 'audiobook' and label not in _AUDIOBOOK_TYPES:
                continue
            if label and label not in tags:
                tags.append(label)
    return tags[:100]
