"""Text stored alongside public audio and video entries."""

DESCRIPTION_LIMIT = 20_000
MARKDOWN_LIMIT = 120_000


def source_description(value):
    return value.strip()[:DESCRIPTION_LIMIT] if isinstance(value, str) else ''


def valid_description(value):
    return isinstance(value, str) and len(value) <= DESCRIPTION_LIMIT


def valid_markdown(value):
    return isinstance(value, str) and len(value) <= MARKDOWN_LIMIT
