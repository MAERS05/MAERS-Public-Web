"""图片处理流水线：解码与方向校正、EXIF 时间、唯一命名及三级图像原子写入。"""
import io
import os
import re
import struct
import time
import uuid
from datetime import datetime, timedelta

from . import storage
from .photo_paths import BASE_IMAGE_DIR, THUMB_DIR, PREVIEW_DIR

try:
    from PIL import ExifTags, Image, ImageOps
    HAS_PIL = True
except ImportError:
    HAS_PIL = False
    print("  [ PHOTOS ] ⚠️ 未检测到 Pillow 库，图片处理功能受限 | Pillow not found")
else:
    from pillow_heif import register_heif_opener
    register_heif_opener()


_LABEL_FORMAT = '%Y%m%d_%H%M%S'
# Windows 的本地时间函数仅支持部分年份。超出范围时用本机标准时区换算。
_LOCAL_EPOCH = datetime(1970, 1, 1) - timedelta(seconds=time.timezone)


class ImageDecodeError(ValueError):
    """原图无法完整解码，调用方可以保留草稿让用户重新上传。"""


def parse_photo_label(label):
    """校验文件名中的完整日期和时间，避免宽松解析补齐缺失的数字。"""
    if not re.fullmatch(r'[0-9]{8}_[0-9]{6}', label):
        raise ValueError('图片名称须为 YYYYMMDD_HHMMSS，年份为 1900–9999')
    try:
        taken = datetime.strptime(label, _LABEL_FORMAT)
    except ValueError:
        raise ValueError('请填写有效的日期和时间') from None
    if taken.year < 1900:
        raise ValueError('图片名称中的年份须在 1900–9999 之间')
    return taken


def photo_time_label(timestamp):
    try:
        taken = time.localtime(timestamp)
    except (OSError, OverflowError):
        taken = (_LOCAL_EPOCH + timedelta(seconds=timestamp)).timetuple()
    return time.strftime(_LABEL_FORMAT, taken)


def get_exif_datetime(file_data):
    """从图片二进制数据中读取 EXIF 拍摄时间，返回 (time_struct, timestamp) 或 None"""
    if not HAS_PIL:
        return None
    try:
        with Image.open(file_data if isinstance(file_data, (str, os.PathLike)) else io.BytesIO(file_data)) as img:
            exif_data = img.getexif()
            exif_details = exif_data.get_ifd(ExifTags.IFD.Exif)
        # Tag 36867 = DateTimeOriginal, 36868 = DateTimeDigitized, 306 = DateTime
        for tag_id in (36867, 36868, 306):
            raw = exif_details.get(tag_id) or exif_data.get(tag_id)
            if raw:
                try:
                    taken = datetime.strptime(str(raw).replace('\x00', '').strip(), '%Y:%m:%d %H:%M:%S')
                except (ValueError, TypeError):
                    continue
                if taken.year < 1900:
                    continue
                try:
                    timestamp = taken.timestamp()
                except (OSError, OverflowError):
                    timestamp = (taken - _LOCAL_EPOCH).total_seconds()
                return taken.timetuple(), timestamp
    except (OSError, ValueError, TypeError, AttributeError) as error:
        print(f"  [ PHOTOS ] ⚠️ EXIF 读取失败，使用当前时间 | EXIF unavailable: {type(error).__name__}")
    return None


def jpeg_with_gps_cleared(data: bytes) -> bytes | None:
    """在内存中模拟手机将 EXIF 定位值置零，供原图逐字节查重。"""
    if not HAS_PIL or not data.startswith(b'\xff\xd8\xff'):
        return None
    try:
        with Image.open(io.BytesIO(data)) as image:
            raw = image.info.get('exif', b'')
            offset = image.getexif().get(ExifTags.IFD.GPSInfo)
        if not isinstance(offset, int) or offset < 8 or not raw or not raw.startswith(b'Exif\x00\x00'):
            return None
        start = data.find(raw)
        if (start < 4 or data[start - 4:start - 2] != b'\xff\xe1'
                or int.from_bytes(data[start - 2:start], 'big') != len(raw) + 2):
            return None

        # GPS 目录的偏移量相对于 TIFF 头。短值内嵌在条目里，长值指向同一 APP1 段中的数据。
        tiff = bytearray(raw[6:])
        endian = {b'II': '<', b'MM': '>'}[bytes(tiff[:2])]
        entry = struct.Struct(endian + 'HHII')
        count, = struct.unpack_from(endian + 'H', tiff, offset)
        end = offset + 2 + count * entry.size
        if not 1 <= count <= 32 or end + 4 > len(tiff):
            return None
        widths = {1: 1, 2: 1, 3: 2, 4: 4, 5: 8, 7: 1}
        for position in range(offset + 2, end, entry.size):
            tag, kind, length, pointer = entry.unpack_from(tiff, position)
            if tag == 0:  # GPSVersionID
                continue
            size = widths[kind] * length
            value = position + 8 if size <= 4 else pointer
            if tag > 31 or not size or value + size > len(tiff) or (size > 4 and value < end + 4):
                return None
            tiff[value:value + size] = bytes(size)
        if tiff == raw[6:]:
            return data
        return data[:start + 6] + tiff + data[start + len(raw):]
    except (OSError, ValueError, TypeError, SyntaxError, KeyError, struct.error, Image.DecompressionBombError):
        return None


def write_generated(image, path, image_format=None, **options):
    """在内存中完整编码后原子落盘，不把半张衍生图发布到真源。"""
    image_format = image_format or Image.registered_extensions().get(os.path.splitext(path)[1].lower())
    if not image_format:
        raise ValueError('Unsupported image format')
    output = io.BytesIO()
    image.save(output, image_format, **options)
    storage.write_bytes(path, output.getvalue())


def open_upload_image(file_data):
    """解码上传原图并校正方向，识别失败时返回可操作的错误。"""
    try:
        with Image.open(io.BytesIO(file_data)) as source:
            return ImageOps.exif_transpose(source)
    except (OSError, ValueError, SyntaxError) as error:
        if file_data.startswith(b'\xff\xd8\xff') and b'\xff\xd9' not in file_data:
            raise ImageDecodeError('JPEG 数据被截断，缺少结束标记。请重新选择原图或导出新副本后上传。') from error
        raise ImageDecodeError('无法读取图片，格式不支持或文件已损坏') from error


def image_dimensions(path):
    if HAS_PIL:
        try:
            with Image.open(path) as image:
                return image.size
        except (OSError, ValueError, SyntaxError, Image.DecompressionBombError):
            pass
    return 0, 0


def new_upload_name(file_data, extension, need_convert, fallback_label=None):
    exif_result = get_exif_datetime(file_data)
    timestamp = exif_result[1] if exif_result else None
    if exif_result:
        time_label = time.strftime(_LABEL_FORMAT, exif_result[0])
        print(f"  [ PHOTOS ] 📅 使用 EXIF 拍摄时间 | Using EXIF date: {time_label}")
    else:
        time_label = (parse_photo_label(fallback_label).strftime(_LABEL_FORMAT)
                      if fallback_label else photo_time_label(time.time()))
        print(f"  [ PHOTOS ] 📅 EXIF 不可用，使用当前时间 | Using current date: {time_label}")
    photo_id = str(uuid.uuid4())
    extension = '.avif' if need_convert else extension
    name = f"{time_label}_{photo_id.replace('-', '')}{extension}"
    return photo_id, name, timestamp


class ImagePipeline:
    """只接收经过校验的路径解析器，图像处理不依赖图库数据库。"""

    def __init__(self, media_path):
        self.media_path = media_path

    def prepare_directories(self, category, name):
        for directory in (BASE_IMAGE_DIR, THUMB_DIR, PREVIEW_DIR):
            os.makedirs(os.path.dirname(self.media_path(f'{directory}/{category}/{name}')), exist_ok=True)

    def generate_derivatives(self, image, category, stem, *, existing=None):
        """上传与云端登记共用尺寸、质量和原子写入策略，保留各自的文件编号规则。"""
        paths = []
        for index, (directory, extension, size, quality) in enumerate((
                (THUMB_DIR, 'webp', 600, 80), (PREVIEW_DIR, 'avif', 2560, 70))):
            path = f'{directory}/{category}/{stem}.{extension}'
            if existing and existing[index] and existing[index] != path:
                # 云端同主文件名的变体可能采用路径摘要，修复时继续使用记录中的位置。
                saved = existing[index]
                if saved.startswith(f'{directory}/{category}/') and saved.endswith('.' + extension):
                    path = saved
            with image.copy() as resized:
                resized.thumbnail((size, size))
                if extension == 'webp' and resized.mode in ('RGBA', 'P'):
                    with resized.convert('RGB') as converted:
                        write_generated(converted, self.media_path(path), 'WEBP', quality=quality)
                else:
                    write_generated(resized, self.media_path(path), extension.upper(), quality=quality)
            paths.append(path)
        return tuple(paths)

    def write_upload_images(self, file_data, category, name, need_convert, is_restore, *,
                            derivatives=None, tag_photo=False, private=False):
        path = f'{BASE_IMAGE_DIR}/{category}/{name}'
        if not HAS_PIL:
            storage.write_bytes(self.media_path(path), file_data)
            return (path, path), []
        if need_convert:
            try:
                import pillow_avif
            except ImportError:
                # 某些 Pillow 版本自带 AVIF 支持，编码器由后续实际保存验证。
                print("  [ PHOTOS ] ℹ️ 使用 Pillow 内置编码器 | Using Pillow image codecs")
        with open_upload_image(file_data) as image:
            try:
                if need_convert or (is_restore and name.endswith('.avif')):
                    write_generated(image, self.media_path(path), 'AVIF', quality=70)
                else:
                    storage.write_bytes(self.media_path(path), file_data)
                tags = []
                if tag_photo:
                    from .photo_metrics import upload_tags
                    tags, _ = upload_tags(image, private=private)
                return self.generate_derivatives(image, category, os.path.splitext(name)[0], existing=derivatives), tags
            except (OSError, ValueError, SyntaxError) as error:
                raise ValueError('图片处理失败，原有数据未改动，请检查图片与本机存储后重试') from error
