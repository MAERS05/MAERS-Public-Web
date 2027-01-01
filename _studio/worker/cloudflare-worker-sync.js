/**
 * 同步 Worker：KV 草稿和已发布媒体读取。
 * 绑定 MAERS_SYNC_KV，设置 SECRET_KEY。
 * 公私桶、附加桶组和读图域名的配置见项目部署说明。
 */

import { DEFAULT_BUCKET, bucketGroups, mediaBucket, objectGroup, readMetadata, sha256Hex } from './media-storage.js';
import { LOOKUP_PREFIX, handleLookup } from './catalog-lookup.js';
import { draftPhotoIssue } from '../../frontend/src/lib/draft-photo.ts';

const DRAFT_TTL = 60 * 60 * 24 * 30;
const KV_VALUE_MAX_BYTES = 25 * 1024 * 1024;
const IMAGE_SIZE_ERROR = '图片草稿超过 KV 单文件 25 MiB 上限，请压缩图片或在电脑本地后台上传';
const DRAFT_IMAGE_PREFIX = 'sync_media_';
const PULL_PAGE_SIZE = 20;
const REQUEST_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const PRIVATE_UPLOAD_PREFIX = 'photos/images/_cloud_private/';
const IMAGE_TYPES = Object.freeze({
    jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', webp: 'image/webp', avif: 'image/avif',
    gif: 'image/gif', bmp: 'image/bmp', heic: 'image/heic', heif: 'image/heif'
});
const DRAFT_MEDIA_PATH = /^(?:audios\/[0-9a-f]{32}\.(?:mp3|m4a|aac|wav|flac|ogg|opus|webm)|videos\/[0-9a-f]{32}\.(?:mp4|m4v|webm|mov|ogv)|library\/(?:audios|videos)\/[0-9a-f]{32}\.webp)$/;
const DRAFT_MEDIA_MAX_BYTES = KV_VALUE_MAX_BYTES;
const DRAFT_MEDIA_ERROR = '媒体草稿超过 KV 单文件 25 MiB 上限，无法上传，请压缩文件或在电脑本地后台上传';
const HEIC_BRANDS = new Set(['heic', 'heix', 'heim', 'heis', 'hevc', 'hevx', 'hevm', 'hevs']);
const validGroup = group => typeof group === 'string' && /^g_[0-9a-f]{32}$/.test(group);

function getKv(env) {
    return env.MAERS_SYNC_KV;
}

/** 从当前私有存储读取指定密码组令牌。 */
async function getTokenHash(env, group) {
    if (!validGroup(group)) return '';
    const object = await readMetadata(env, `_maers/private-tokens/${group}.json`);
    if (!object) return '';
    const data = await new Response(object.body).json();
    return /^[0-9a-f]{64}$/.test(data.hash) ? data.hash : '';
}

function imageResponse(object, isHead, baseHeaders) {
    const headers = new Headers(baseHeaders);
    object.writeHttpMetadata(headers);
    headers.set('etag', object.httpEtag);
    headers.set('Cache-Control', 'no-store');
    headers.set('X-Content-Type-Options', 'nosniff');
    return new Response(isHead ? null : object.body, { headers });
}

async function handleAvMedia(request, env, url, cors, groups) {
    const headers = new Headers({ ...cors, 'Cache-Control': 'no-store', 'Accept-Ranges': 'bytes',
        'Access-Control-Expose-Headers': 'Accept-Ranges, Content-Range', 'X-Content-Type-Options': 'nosniff' });
    const key = url.pathname.slice(1);
    const encrypted = /^av\/encrypted\/[a-f0-9]{32}\.bin$/.test(key);
    if (!encrypted && !/^av\/public\/(?:audios\/[a-f0-9]{32}\.(?:mp3|m4a|aac|wav|flac|ogg|opus|webm)|videos\/[a-f0-9]{32}\.(?:mp4|m4v|webm|mov|ogv))$/.test(key)) {
        return new Response(null, { status: 404, headers });
    }
    const range = request.headers.get('Range');
    if (range && !/^bytes=(?:\d+-\d*|-\d+)$/.test(range)) return new Response(null, { status: 416, headers });
    const route = await readMetadata(env, `_maers/av-buckets/${await sha256Hex(key)}.json`);
    if (!route) return new Response(null, { status: 404, headers });
    const record = await new Response(route.body).json();
    const group = groups.get(record.bucketId);
    if (record.key !== key || (record.bucketId !== DEFAULT_BUCKET && (!group || group.signature !== record.target))) {
        return new Response(null, { status: 404, headers });
    }
    const head = request.method === 'HEAD';
    if (encrypted && !head) {
        const token = url.searchParams.get('t') || '';
        if (!/^[a-f0-9]{64}$/.test(token) || await sha256Hex(token) !== record.tokenHash) {
            return new Response(null, { status: 403, headers });
        }
    }
    const bucket = mediaBucket(env, encrypted, group);
    if (!bucket) return new Response(null, { status: 404, headers });
    const object = head ? await bucket.head(key) : await bucket.get(key, range);
    if (!object) return new Response(null, { status: 404, headers });
    object.writeHttpMetadata(headers);
    if (encrypted) headers.set('Content-Type', 'application/octet-stream');
    if (head && headers.has('Content-Length')) headers.set('X-MAERS-Object-Length', headers.get('Content-Length'));
    return new Response(head ? null : object.body, { status: object.status || 200, headers });
}

/** 只返回公开桶中的三级图片，路径组件按单段解码。 */
async function handlePublicMedia(request, env, url, groups) {
    const cors = { 'Access-Control-Allow-Origin': '*' };
    const empty = status => new Response(null, { status, headers: { ...cors, 'Cache-Control': 'no-store' } });
    let parts;
    try { parts = url.pathname.slice(1).split('/').map(part => decodeURIComponent(part)); }
    catch { return empty(404); }
    const [, size, category, name] = parts;
    const type = IMAGE_TYPES[name?.split('.').pop().toLowerCase()];
    if (parts.length !== 4 || !['images', 'previews', 'thumbnails'].includes(size) ||
        !validMediaComponent(category) || category.toLowerCase() === '_cloud_private' ||
        !validMediaComponent(name) || !name.includes('.') || typeof type !== 'string') return empty(404);

    const key = parts.join('/');
    const bucket = mediaBucket(env, false, await objectGroup(env, groups, key));
    if (!bucket) return empty(500);
    const isHead = request.method === 'HEAD';
    const object = isHead ? await bucket.head(key) : await bucket.get(key);
    if (!object) return empty(404);
    const response = imageResponse(object, isHead, cors);
    response.headers.set('Content-Type', type);
    response.headers.delete('Content-Disposition');
    return response;
}


/** 处理私密图片请求（令牌鉴权，位于同步密码鉴权之前） */
async function handlePrivateMedia(request, env, url, corsHeaders, groups) {
    const deny = (status, msg) => new Response(msg, { status, headers: { ...corsHeaders, 'Cache-Control': 'no-store' } });
    const group = url.searchParams.get('g');
    if (!validGroup(group)) return deny(400, 'Bad group');
    const expect = await getTokenHash(env, group);
    if (!expect) return deny(500, 'Token hash not configured');

    const token = (url.searchParams.get('t') || '').trim();
    if (!token || (await sha256Hex(token)) !== expect) return deny(403, 'Forbidden');

    let key;
    try { key = decodeURIComponent(url.pathname.slice('/private/'.length)); }
    catch { return deny(400, 'Bad key'); }
    const isPhoto = /^photos\/(images|previews|thumbnails)\/[^/]+\/[^/]+$/.test(key);
    if (!isPhoto || key.includes('..') || key.includes('\\')) return deny(400, 'Bad key');
    const isHead = request.method === 'HEAD';
    if (key.startsWith(PRIVATE_UPLOAD_PREFIX) && url.searchParams.has('draft')) {
        const image = await readDraftImage(getKv(env), key);
        if (!image) return deny(404, '图片草稿已过期或已合并');
        if (image.metadata.group !== group) {
            await image.value.cancel();
            return deny(403, 'Forbidden');
        }
        return await draftImageResponse(image, corsHeaders, isHead);
    }
    if (!mediaBucket(env, true)) return deny(500, 'Private media store not configured');
    const destination = await objectGroup(env, groups, key);
    const digest = await sha256Hex(key);
    const policy = await readMetadata(env, `_maers/media-groups/${digest}.json`);
    if (!policy) return deny(403, 'Forbidden');
    const allowed = await new Response(policy.body).json();
    if (allowed.key !== key || !Array.isArray(allowed.groups) || !allowed.groups.includes(group)) return deny(403, 'Forbidden');

    const bucket = mediaBucket(env, true, destination);
    const object = isHead
        ? await bucket.head(key)
        : await bucket.get(key);
    if (!object) return deny(404, 'Not Found');

    return imageResponse(object, isHead, corsHeaders);
}

// KV 存放待合并草稿和临时媒体，正式发布媒体由对象存储读取。
const KV_CONFIG_ERROR = 'Worker 未绑定 KV：请在 Cloudflare 后台「绑定」中添加 KV 命名空间（变量名设为 MAERS_SYNC_KV）';

class DraftKvLimit extends Error {
    constructor(message, status) {
        super(message);
        this.status = status;
    }
}

async function draftKv(kv, operation, ...args) {
    try {
        return await kv[operation](...args);
    } catch (error) {
        const message = String(error?.message || '');
        const status = Number(error?.status ?? message.match(/\bKV [A-Z]+ failed:\s*(\d{3})\b/)?.[1]);
        if (status === 507 || /(?:storage|namespace|account).{0,40}(?:full|size limit|storage limit|capacity)/i.test(message)) {
            throw new DraftKvLimit('KV 草稿空间已满，请在电脑合并草稿释放空间后重试', 507);
        }
        if (status === 413 || /value.{0,40}(?:too large|size limit|25\s*MiB)/i.test(message)) {
            throw new DraftKvLimit('云端草稿超过 KV 单条 25 MiB 上限，请在电脑本地后台保存', 413);
        }
        const action = { get: '读取', getWithMetadata: '读取', list: '列出', put: '写入', delete: '删除' }[operation];
        if (/daily|per day|quota exceeded/i.test(message)) {
            throw new DraftKvLimit(`KV 今日${action}额度已用完，免费版额度在北京时间 08:00 重置`, 429);
        }
        if (status === 429 || /too many requests|rate limit/i.test(message)) {
            throw new DraftKvLimit(`KV ${action}达到频率或额度限制，请稍后重试。若免费版当日额度已用完，请在北京时间 08:00 重置后再试`, 429);
        }
        if (status === 403) throw new DraftKvLimit(`KV 拒绝${action}，请在 Cloudflare 控制台检查 KV 用量和绑定`, 503);
        throw error;
    }
}

const utf8Bytes = value => new TextEncoder().encode(value).byteLength;

function jsonResponse(value, status, headers) {
    return new Response(JSON.stringify(value), {
        status, headers: { ...headers, 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }
    });
}

function corsHeaders(request) {
    return {
        'Access-Control-Allow-Origin': request.headers.get('Origin') || '*',
        'Vary': 'Origin',
        'Access-Control-Allow-Methods': 'GET, HEAD, POST, OPTIONS',
        'Access-Control-Allow-Headers': 'Content-Type, Range, x-sync-key, x-private-media-token',
        'Access-Control-Max-Age': '86400'
    };
}

function authorizeSync(request, env, json) {
    const secret = (env.SECRET_KEY || '').trim();
    if (!secret) return json({
        error: 'Worker 未检测到密码配置：请在 Cloudflare 控制台 Settings -> Variables and Secrets 中添加环境变量 SECRET_KEY 并填入密码'
    }, 500);
    const clientKey = (request.headers.get('x-sync-key') || '').trim();
    return !clientKey || clientKey !== secret ? json({ error: 'Unauthorized: 密码不匹配' }, 401) : null;
}

function handlePing({ env, kv, json }) {
    return json({
        status: 'ok', msg: 'Connected successfully', kv_ready: Boolean(kv),
        public_media_ready: Boolean(mediaBucket(env, false)),
        private_media_ready: Boolean(mediaBucket(env, true)),
        password_groups_version: 1
    });
}

/** 相同请求写同一个键，即使响应丢失或两次写入交错也只占一个队列位置。 */
async function putDraftOnce(kv, payload) {
    const key = `sync_request_${payload.requestId}`;
    const encoded = JSON.stringify(payload);
    const existing = await draftKv(kv, 'get', key, 'json');
    if (existing) return JSON.stringify(existing) === encoded;
    const bytes = encoded.length < 16384 ? encoded.length * 3 : utf8Bytes(encoded);
    if (bytes > KV_VALUE_MAX_BYTES) {
        throw new DraftKvLimit('云端草稿超过 KV 单条 25 MiB 上限，请在电脑本地后台保存', 413);
    }
    await draftKv(kv, 'put', key, encoded, { expirationTtl: DRAFT_TTL, metadata: { bytes } });
    return true;
}

function validRequest({ requestId, timestamp } = {}) {
    return typeof requestId === 'string' && REQUEST_ID.test(requestId) &&
        Number.isSafeInteger(timestamp) && timestamp > 0 && timestamp <= 8640000000000000;
}

function validDraft(payload) {
    return Boolean(payload && validRequest(payload) && payload.module === 'studio-cloud' &&
        ['save', 'save-private'].includes(payload.action) && payload.data &&
        typeof payload.data === 'object' && !Array.isArray(payload.data));
}

async function handleDraftPush({ request, kv, json }) {
    if (!kv) return json({ error: KV_CONFIG_ERROR }, 500);
    if (Number(request.headers.get('content-length')) > KV_VALUE_MAX_BYTES) {
        return json({ error: '云端草稿超过 KV 单条 25 MiB 上限，请在电脑本地后台保存' }, 413);
    }
    const payload = await request.json();
    if (!validDraft(payload)) {
        return json({ error: '草稿请求格式无效' }, 400);
    }
    const { module, action, data, timestamp, requestId } = payload;
    if (!await putDraftOnce(kv, { module, action, data, timestamp, requestId })) {
        return json({ error: '草稿编号已用于另一项操作' }, 409);
    }
    return json({ success: true, id: requestId });
}

// 草稿分页也汇总临时媒体地址，后台可以从同一次拉取结果恢复预览。
async function handlePull({ kv, json, url }) {
    if (!kv) return json({ error: KV_CONFIG_ERROR }, 500);
    const items = [];
    const media = [];
    let bytes = 0;
    const offset = Number(url.searchParams.get('offset') || 0);
    if (!Number.isInteger(offset) || offset < 0 || offset >= PULL_PAGE_SIZE) {
        return json({ error: '草稿分页位置无效' }, 400);
    }
    const cursor = url.searchParams.get('cursor') || undefined;
    const page = await draftKv(kv, 'list', { prefix: 'sync_', cursor, limit: PULL_PAGE_SIZE });
    for (let i = offset; i < page.keys.length; i++) {
        const key = page.keys[i];
        if (key.name.startsWith(DRAFT_IMAGE_PREFIX)) {
            if (validDraftImageKey(key.metadata?.key)) media.push([key.metadata.key, previewUrl(url, key.metadata)]);
            continue;
        }
        if (!key.name.startsWith('sync_request_') || !REQUEST_ID.test(key.name.slice('sync_request_'.length))) continue;
        const size = key.metadata?.bytes;
        if (!Number.isSafeInteger(size) || size < 1 || size > KV_VALUE_MAX_BYTES) continue;
        // 大正文分开返回，避免一页累积多个接近 25 MiB 的草稿。
        if (items.length && bytes + size > KV_VALUE_MAX_BYTES) {
            return json({ success: true, items, media, cursor: cursor || '', offset: i });
        }
        const data = await draftKv(kv, 'get', key.name, 'json');
        if (!validDraft(data)) continue;
        items.push({ key: key.name, data });
        bytes += size;
    }
    const next = page.list_complete === false && page.cursor ? page.cursor : undefined;
    return json({ success: true, items, media, ...(next ? { cursor: next } : {}) });
}

// 合并或主动丢弃完成后，客户端用回执编号从队列移除对应草稿。
async function handleAck({ request, kv, json }) {
    if (!kv) return json({ error: KV_CONFIG_ERROR }, 500);
    const { keys, media = [] } = await request.json();
    if (!Array.isArray(keys) || !Array.isArray(media) ||
        keys.some(key => typeof key !== 'string' || !key.startsWith('sync_request_') || !REQUEST_ID.test(key.slice('sync_request_'.length))) ||
        media.some(key => !validDraftImageKey(key))) {
        return json({ error: '草稿确认格式无效' }, 400);
    }
    if (keys.length + media.length > 50) return json({ error: '每次最多确认 50 个 KV 项目' }, 400);
    for (const path of media) await draftKv(kv, 'delete', await draftImageKey(path));
    for (const key of keys) await draftKv(kv, 'delete', key);
    return json({ success: true, deleted: keys.length });
}

/** 只读取文件头，按实际图片类型决定扩展名与响应类型。 */
async function imageFormat(file) {
    const bytes = await file.slice(0, 64).arrayBuffer();
    const header = String.fromCharCode(...new Uint8Array(bytes));
    if (header.startsWith('\xff\xd8\xff')) return 'jpg';
    if (header.startsWith('\x89PNG\r\n\x1a\n')) return 'png';
    if (header.startsWith('GIF87a') || header.startsWith('GIF89a')) return 'gif';
    if (header.startsWith('BM')) return 'bmp';
    if (header.startsWith('RIFF') && header.slice(8, 12) === 'WEBP') return 'webp';
    if (header.slice(4, 8) !== 'ftyp' || bytes.byteLength < 16) return '';

    const major = header.slice(8, 12);
    if (major === 'avif' || major === 'avis') return 'avif';
    if (HEIC_BRANDS.has(major)) return 'heic';
    if (major !== 'mif1' && major !== 'msf1') return '';

    const end = Math.min(new DataView(bytes).getUint32(0), bytes.byteLength);
    const brands = [];
    for (let offset = 16; offset + 4 <= end; offset += 4) brands.push(header.slice(offset, offset + 4));
    if (brands.includes('avif') || brands.includes('avis')) return 'avif';
    return brands.some(brand => HEIC_BRANDS.has(brand)) ? 'heic' : 'heif';
}

function uploadName(file, format, id) {
    const extension = file.name.split('.').pop().toLowerCase();
    const now = new Date();
    const pad = value => String(value).padStart(2, '0');
    const day = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}`;
    const time = `${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
    // 保留 JPEG 与 HEIF 家族的原扩展名。
    const matches = IMAGE_TYPES[extension] === IMAGE_TYPES[format] ||
        (/^hei[cf]$/.test(extension) && /^hei[cf]$/.test(format));
    const ext = matches ? extension : format;
    return `${day}_${time}_${id.replace(/-/g, '')}.${ext}`;
}

/** 图片路径组件沿用本地登记的文件名边界。 */
function validMediaComponent(value) {
    return typeof value === 'string' && Boolean(value) && value === value.trim() &&
        !value.includes('..') && !value.endsWith('.') && !/[\\/:*?"<>|\x00-\x1f]/.test(value) &&
        !/^(?:con|prn|aux|nul|com[0-9]|lpt[0-9])$/i.test(value.split('.')[0]);
}

function photoBucket(env, scope) {
    const settings = JSON.parse(env.MEDIA_PHOTO_BUCKETS || '{}');
    if (!settings || typeof settings !== 'object' || Array.isArray(settings)) {
        throw new Error('Invalid photo bucket settings');
    }
    return settings[scope] ?? DEFAULT_BUCKET;
}

function validDraftImageKey(key) {
    if (typeof key !== 'string') return false;
    const [root, size, category, name, ...rest] = key.split('/');
    return !rest.length && root === 'photos' && size === 'images' &&
        validMediaComponent(category) && validMediaComponent(name) &&
        Object.hasOwn(IMAGE_TYPES, name.split('.').pop().toLowerCase());
}

async function draftImageKey(path) {
    return DRAFT_IMAGE_PREFIX + await sha256Hex(path);
}

async function readDraftImage(kv, path) {
    if (!kv || !validDraftImageKey(path)) return null;
    const image = await draftKv(kv, 'getWithMetadata', await draftImageKey(path), 'stream');
    if (!image.value) return null;
    if (image.metadata?.key === path) return image;
    await image.value.cancel();
    return null;
}

async function draftImageResponse(image, headers, isHead = false) {
    const { type, size, bucketId, bucketTarget } = image.metadata;
    if (isHead) await image.value.cancel();
    return new Response(isHead ? null : image.value, { headers: {
        ...headers, 'Content-Type': type, 'X-Maers-Image-Size': String(size),
        'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff',
        'X-Maers-Bucket': bucketId, ...(bucketTarget ? { 'X-Maers-Bucket-Target': bucketTarget } : {})
    } });
}

function previewUrl(url, metadata) {
    const path = metadata.key.split('/').map(encodeURIComponent).join('/');
    return metadata.group ? `${url.origin}/private/${path}?draft=1` :
        `${url.origin}/api/drafts/preview/${path}?p=${metadata.previewToken}`;
}

async function handleDraftImageRead({ request, env, kv, json, url, headers }) {
    if (!kv) return json({ error: KV_CONFIG_ERROR }, 500);
    const path = url.searchParams.get('path');
    if (!validDraftImageKey(path)) return json({ error: '图片草稿路径无效' }, 400);
    const group = url.searchParams.get('g');
    if (path.startsWith(PRIVATE_UPLOAD_PREFIX)) {
        if (!validGroup(group) || !await canReadDraftGroup(request, env, group)) {
            return json({ error: '请在电脑解锁图片所属密码组，并确认已同步该组的图片令牌' }, 403);
        }
    } else if (group) {
        return json({ error: '图片草稿不属于此密码组' }, 403);
    }
    const image = await readDraftImage(kv, path);
    if (!image) return json({ code: 'draft_image_missing', error: '图片草稿暂不可用，可能尚未同步到当前节点或已超过 30 天' }, 404);
    if ((image.metadata.group || null) !== group) {
        await image.value.cancel();
        return json({ error: '图片草稿不属于此密码组' }, 403);
    }
    return draftImageResponse(image, headers);
}

async function handleDraftPreview(request, kv, url, headers) {
    const missing = status => new Response(null, { status, headers: { ...headers, 'Cache-Control': 'no-store' } });
    const token = url.searchParams.get('p');
    if (!REQUEST_ID.test(token || '')) return missing(404);
    let path;
    try { path = decodeURIComponent(url.pathname.slice('/api/drafts/preview/'.length)); }
    catch { return missing(404); }
    if (path.startsWith(PRIVATE_UPLOAD_PREFIX)) return missing(404);
    const image = await readDraftImage(kv, path);
    if (!image) return missing(404);
    if (image.metadata.group || image.metadata.previewToken !== token) {
        await image.value.cancel();
        return missing(404);
    }
    return draftImageResponse(image, headers, request.method === 'HEAD');
}

function validDraftMediaPath(path) {
    return typeof path === 'string' && DRAFT_MEDIA_PATH.test(path);
}

async function draftMediaKey(path) {
    return `media_draft_${await sha256Hex(path)}`;
}

async function handleDraftMediaUpload({ request, kv, json, url }) {
    if (!kv) return json({ error: KV_CONFIG_ERROR }, 500);
    const path = url.searchParams.get('path');
    if (!validDraftMediaPath(path)) return json({ error: '媒体草稿路径无效' }, 400);
    const size = Number(url.searchParams.get('size'));
    if (!Number.isSafeInteger(size) || size <= 0 || size > DRAFT_MEDIA_MAX_BYTES) {
        return json({ error: DRAFT_MEDIA_ERROR }, 413);
    }
    if (Number(request.headers.get('content-length') || '0') > DRAFT_MEDIA_MAX_BYTES) {
        return json({ error: DRAFT_MEDIA_ERROR }, 413);
    }
    const body = await request.arrayBuffer().catch(() => null);
    if (!body || body.byteLength !== size) return json({ error: '媒体文件上传不完整，请重试。' }, 400);
    await draftKv(kv, 'put', await draftMediaKey(path), body, {
        expirationTtl: DRAFT_TTL,
        metadata: { path, size, type: path.startsWith('library/') ? 'image/webp' : 'application/octet-stream' }
    });
    return json({ success: true });
}

async function handleDraftMediaRead({ kv, json, url, headers }) {
    if (!kv) return json({ error: KV_CONFIG_ERROR }, 500);
    const path = url.searchParams.get('path');
    if (!validDraftMediaPath(path)) return json({ error: '媒体草稿路径无效' }, 400);
    const media = await draftKv(kv, 'getWithMetadata', await draftMediaKey(path), 'stream');
    if (!media.value || media.metadata?.path !== path) {
        return json({ code: 'draft_media_missing', error: '媒体草稿不存在或已过期' }, 404);
    }
    const size = media.metadata.size;
    if (!Number.isSafeInteger(size) || size <= 0 || size > DRAFT_MEDIA_MAX_BYTES) {
        await media.value.cancel();
        return json({ error: '媒体草稿元数据无效' }, 500);
    }
    return new Response(media.value, { status: 200, headers: {
        ...headers, 'Content-Type': 'application/octet-stream', 'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff', 'X-Maers-Media-Size': String(size)
    } });
}

async function handleDraftMediaDelete({ request, kv, json }) {
    if (!kv) return json({ error: KV_CONFIG_ERROR }, 500);
    const value = await request.json().catch(() => null);
    if (!value || !Array.isArray(value.paths) || value.paths.length > 20 ||
        value.paths.some(path => !validDraftMediaPath(path))) {
        return json({ error: '媒体草稿路径无效' }, 400);
    }
    let deleted = 0;
    for (const path of value.paths) {
        const media = await draftKv(kv, 'getWithMetadata', await draftMediaKey(path), 'arrayBuffer');
        if (!media.value || media.metadata?.path !== path) continue;
        await draftKv(kv, 'delete', await draftMediaKey(path));
        deleted += 1;
    }
    return json({ success: true, deleted });
}

async function canReadDraftGroup(request, env, group) {
    const token = request.headers.get('x-private-media-token') || '';
    if (!/^[a-f0-9]{64}$/.test(token)) return false;
    const expected = await getTokenHash(env, group);
    return Boolean(expected) && await sha256Hex(token) === expected;
}

async function handleDraftUpload({ request, env, json, kv, url, groups }) {
    if (!kv) return json({ error: KV_CONFIG_ERROR }, 500);
    const group = url.searchParams.get('g');
    if (group !== null && (!validGroup(group) || !await canReadDraftGroup(request, env, group))) {
        return json({ error: '请解锁密码组，并在电脑端同步该组的图片令牌' }, 403);
    }
    // 表单还有文件名和分类，按原图的实际字节数执行 KV 上限。
    if (Number(request.headers.get('content-length')) > KV_VALUE_MAX_BYTES + 1024 * 1024) {
        return json({ error: IMAGE_SIZE_ERROR }, 413);
    }
    const form = await request.formData().catch(() => null);
    if (!form) return json({ error: '图片上传表单无效' }, 400);
    const file = form.get('file');
    if (!(file instanceof File) || !file.size) return json({ error: '请选择有效图片' }, 400);
    if (file.size > KV_VALUE_MAX_BYTES) return json({ error: IMAGE_SIZE_ERROR }, 413);
    const format = await imageFormat(file);
    if (!format) return json({ error: '不支持该图片格式' }, 415);
    if (format === 'jpg') {
        const issue = await draftPhotoIssue(file);
        if (issue) return json({ code: 'draft_image_decode_failed', error: issue }, 400);
    }

    const category = group ? '_cloud_private' : form.get('category');
    if (!validMediaComponent(category) || (!group && /^(?:private|_cloud_private$)/i.test(category))) {
        return json({ error: '图片分类无效，私密图片请从已解锁的密码组上传' }, 400);
    }
    const id = crypto.randomUUID();
    const name = group ? `${id}.${format}` : uploadName(file, format, id);
    const key = `photos/images/${category}/${name}`;
    const bucketId = photoBucket(env, group ? 'private' : 'public');
    const target = bucketId === DEFAULT_BUCKET ? null : groups.get(bucketId);
    if (bucketId !== DEFAULT_BUCKET && !target) return json({ error: '未知的存储桶代号，请同步 Worker 的桶组配置' }, 400);
    if (!group && target && env.PUBLIC_MEDIA_READS !== 'true') {
        return json({ error: '发布到附加桶组需要启用 Worker 的公开读图入口' }, 503);
    }
    const placement = { bucketId, ...(target ? { bucketTarget: target.signature } : {}) };
    const metadata = { key, type: IMAGE_TYPES[format], size: file.size, ...placement,
        ...(group ? { group } : { previewToken: crypto.randomUUID() }) };
    if (utf8Bytes(JSON.stringify(metadata)) > 1024) {
        return json({ error: '图片分类或桶组信息超过 KV 元数据上限，请缩短分类名称' }, 413);
    }
    await draftKv(kv, 'put', await draftImageKey(key), file.stream(), { expirationTtl: DRAFT_TTL, metadata });
    return json({ success: true, id, name, relPath: key, path: previewUrl(url, metadata) });
}

const ROUTES = Object.freeze({
    'GET /api/ping': handlePing,
    'POST /api/drafts/push': handleDraftPush,
    'GET /api/pull': handlePull,
    'POST /api/ack': handleAck,
    'POST /api/drafts/upload': handleDraftUpload,
    'GET /api/drafts/media': handleDraftImageRead,
    'POST /api/drafts/media-file': handleDraftMediaUpload,
    'GET /api/drafts/media-file': handleDraftMediaRead,
    'POST /api/drafts/media-file/delete': handleDraftMediaDelete
});

export default {
    async fetch(request, env) {
        const headers = corsHeaders(request);
        if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers });
        const url = new URL(request.url);
        const json = (value, status = 200) => jsonResponse(value, status, headers);
        try {
            const groups = bucketGroups(env);
            if (request.method === 'GET' || request.method === 'HEAD') {
                if (url.pathname.startsWith('/api/drafts/preview/')) return await handleDraftPreview(request, getKv(env), url, headers);
                if (url.pathname.startsWith('/private/')) return await handlePrivateMedia(request, env, url, headers, groups);
                if (url.pathname.startsWith('/av/')) return await handleAvMedia(request, env, url, headers, groups);
                if (env.PUBLIC_MEDIA_READS === 'true' && url.pathname.startsWith('/photos/')) {
                    return await handlePublicMedia(request, env, url, groups);
                }
            }
            const denied = authorizeSync(request, env, json);
            if (denied) return denied;
            if (url.pathname.startsWith(LOOKUP_PREFIX + '/')) return await handleLookup({ request, url, env, headers, json });
            const handler = ROUTES[`${request.method} ${url.pathname}`];
            if (!handler) return json({ error: 'Endpoint Not Found' }, 404);
            return await handler({ request, env, url, headers, json, kv: getKv(env), groups });
        } catch (error) {
            if (error instanceof DraftKvLimit) return json({ error: error.message }, error.status);
            // 统一失败响应，不将存储凭据、内部路径或异常正文返回客户端。
            console.error('[MAERS.Sync] 请求处理失败', { method: request.method, error: error?.name || 'Error',
                upstream: ['B2MediaError', 'R2MediaError'].includes(error?.name) ? error.upstream : undefined,
                frames: error?.stack?.split('\n').slice(1, 4).map(frame => frame.trim()) });
            return jsonResponse({ error: 'Worker 请求处理失败，请稍后重试' }, 500,
                { ...headers, 'Cache-Control': 'no-store' });
        }
    }
};
