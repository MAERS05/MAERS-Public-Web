/** S3 兼容存储请求、物理桶配置和媒体归属记录。 */

export const DEFAULT_BUCKET = 'default';
const BUCKET_ID = /^[a-z0-9][a-z0-9_-]{0,31}$/;
const B2_S3_ENDPOINT = /^https:\/\/s3\.([a-z0-9-]+)\.backblazeb2\.com$/;
const R2_S3_ENDPOINT = /^https:\/\/([0-9a-f]{32})(?:\.(?:eu|us|fedramp))?\.r2\.cloudflarestorage\.com$/;

/** 计算字符串 SHA-256 十六进制摘要 */
export async function sha256Hex(text) {
    const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
    return Array.from(new Uint8Array(buf)).map(b => b.toString(16).padStart(2, '0')).join('');
}

/** 错误正文最多读取 4 KiB，仅保留 S3 错误码，避免记录凭据或对象路径。 */
async function s3RequestError(response, method, provider) {
    const reader = response.body?.getReader();
    let text = '';
    if (reader) {
        const decoder = new TextDecoder();
        let size = 0;
        try {
            while (size < 4096) {
                const { done, value } = await reader.read();
                if (done) break;
                const chunk = value.subarray(0, 4096 - size);
                size += chunk.byteLength;
                text += decoder.decode(chunk, { stream: true });
            }
        } catch { /* 正文读取失败时仍保留上游状态码。 */ }
        finally { await reader.cancel().catch(() => {}); }
    }
    return Object.assign(new Error('S3 media request failed'), {
        name: provider === 'b2' ? 'B2MediaError' : 'R2MediaError',
        upstream: { provider, method, status: response.status,
            code: /<Code>([A-Za-z0-9_.-]{1,80})<\/Code>/.exec(text)?.[1] || undefined }
    });
}

function s3Target(settings) {
    if (typeof settings === 'string') {
        try { settings = JSON.parse(settings); }
        catch { throw new Error('Invalid S3 media configuration'); }
    }
    const { provider, endpoint_url, bucket_name: bucket, access_key_id: keyId, secret_access_key: secret } = settings || {};
    const endpoint = typeof endpoint_url === 'string' ? endpoint_url.replace(/\/+$/, '') : '';
    const isB2 = provider === 'b2';
    const match = isB2 ? B2_S3_ENDPOINT.exec(endpoint) : provider === 'r2' && R2_S3_ENDPOINT.exec(endpoint);
    const bucketName = isB2 ? /^[a-zA-Z0-9-]{6,63}$/ : /^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/;
    if (!match || typeof bucket !== 'string' || !bucketName.test(bucket) ||
        typeof keyId !== 'string' || !/^[A-Za-z0-9_-]+$/.test(keyId.trim()) ||
        typeof secret !== 'string' || !secret.trim()) {
        throw new Error('Invalid S3 media configuration');
    }
    const target = isB2 ? `b2:${bucket.toLowerCase()}` : `r2:${match[1]}/${bucket}`;
    return { provider, endpoint, bucket, keyId: keyId.trim(), secret: secret.trim(),
        region: isB2 ? match[1] : 'auto', target };
}

/** B2 和 R2 共用 S3 Signature V4，图片上传保持流式传输。 */
function s3Bucket({ provider, endpoint, region, bucket, keyId, secret }, prefix = '') {
    const encoder = new TextEncoder();
    const hex = bytes => Array.from(new Uint8Array(bytes), value => value.toString(16).padStart(2, '0')).join('');
    const hmac = async (key, value) => {
        const imported = await crypto.subtle.importKey('raw', key, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
        return crypto.subtle.sign('HMAC', imported, encoder.encode(value));
    };
    const encode = value => encodeURIComponent(value).replace(/[!'()*]/g,
        character => '%' + character.charCodeAt(0).toString(16).toUpperCase());
    const send = async (method, key, body, options = {}) => {
        if (typeof key !== 'string' || key.includes('\\') || key.split('/').some(part => !part || part === '.' || part === '..')) {
            throw new Error('Invalid S3 media key');
        }
        const url = new URL(`${endpoint}/${bucket}/${prefix}${key.split('/').map(encode).join('/')}`);
        const date = new Date().toISOString().replace(/[:-]|\.\d{3}/g, '');
        const scope = `${date.slice(0, 8)}/${region}/s3/aws4_request`;
        const signedHeaders = 'host;x-amz-content-sha256;x-amz-date';
        const canonical = `${method}\n${url.pathname}\n\nhost:${url.host}\nx-amz-content-sha256:UNSIGNED-PAYLOAD\nx-amz-date:${date}\n\n${signedHeaders}\nUNSIGNED-PAYLOAD`;
        const digest = hex(await crypto.subtle.digest('SHA-256', encoder.encode(canonical)));
        const dayKey = await hmac(encoder.encode('AWS4' + secret), date.slice(0, 8));
        const regionKey = await hmac(dayKey, region);
        const serviceKey = await hmac(regionKey, 's3');
        const signingKey = await hmac(serviceKey, 'aws4_request');
        const signature = hex(await hmac(signingKey, `AWS4-HMAC-SHA256\n${date}\n${scope}\n${digest}`));
        const headers = new Headers({
            'x-amz-date': date, 'x-amz-content-sha256': 'UNSIGNED-PAYLOAD',
            Authorization: `AWS4-HMAC-SHA256 Credential=${keyId}/${scope}, SignedHeaders=${signedHeaders}, Signature=${signature}`
        });
        if (options.httpMetadata?.contentType) headers.set('Content-Type', options.httpMetadata.contentType);
        if (options.httpMetadata?.cacheControl) headers.set('Cache-Control', options.httpMetadata.cacheControl);
        if (options.range) headers.set('Range', options.range);
        // 签名绑定 HTTP 方法；绕过边缘缓存，防止 HEAD 在回源时变成 GET。
        const response = await fetch(url.toString(), { method, headers, body, redirect: 'manual', cache: 'no-store' });
        if (response.status === 404 && ['GET', 'HEAD'].includes(method)) {
            await response.body?.cancel();
            return null;
        }
        if (!response.ok && !(options.range && response.status === 416)) {
            throw await s3RequestError(response, method, provider);
        }
        if (method === 'PUT') {
            await response.body?.cancel();
            return;
        }
        const unsatisfiable = response.status === 416;
        if (unsatisfiable) await response.body?.cancel();
        return { body: unsatisfiable ? null : response.body, status: response.status,
            httpEtag: response.headers.get('etag') || '',
            writeHttpMetadata(target) {
                for (const name of ['content-type', 'content-length', 'content-encoding', 'content-range']) {
                    const value = response.headers.get(name);
                    if (value && (!unsatisfiable || name === 'content-range')) target.set(name, value);
                }
            } };
    };
    return { get: (key, range) => send('GET', key, undefined, { range }), head: key => send('HEAD', key),
        put: (key, body, options) => send('PUT', key, body, options) };
}

function s3Group(target, paths = { public: '', private: 'private/' }) {
    if (!paths || !['', 'public/'].includes(paths.public) || !['', 'private/'].includes(paths.private) || paths.public === paths.private) {
        throw new Error('Invalid media bucket paths');
    }
    const signature = `${paths.private === '' ? 'private-root' : paths.public ? 'scoped' : 'shared'}:${target.target}`;
    return { locations: { public: { target, prefix: paths.public }, private: { target, prefix: paths.private } }, signature };
}

export function bucketGroups(env) {
    const groups = new Map();
    const config = JSON.parse(env.MEDIA_BUCKET_GROUPS || '{}');
    if (!config || typeof config !== 'object' || Array.isArray(config)) throw new Error('Invalid bucket groups');
    if (env.MEDIA_S3 === undefined) {
        if (Object.keys(config).length) throw new Error('Bucket groups require a default S3 bucket');
        return groups;
    }
    const primary = JSON.parse(env.MEDIA_S3);
    const primaryId = primary.id ?? DEFAULT_BUCKET;
    if (!BUCKET_ID.test(primaryId)) throw new Error('Invalid default bucket ID');
    const target = s3Target(primary);
    groups.set(primaryId, s3Group(target, primary.paths));
    const seen = new Set([target.target]);
    for (const [id, group] of Object.entries(config)) {
        if (!group?.bucket || groups.has(id) || Object.keys(group).some(key => !['bucket', 'paths'].includes(key))) throw new Error('Invalid storage bucket group');
        if (id === DEFAULT_BUCKET || !BUCKET_ID.test(id)) throw new Error('Invalid bucket ID');
        const target = s3Target(group.bucket);
        if (seen.has(target.target)) throw new Error('Storage buckets must be separate');
        seen.add(target.target);
        groups.set(id, s3Group(target, group.paths));
    }
    const routes = primary.routes ?? {};
    if (!routes || typeof routes !== 'object' || Array.isArray(routes)) throw new Error('Invalid default bucket route');
    if (primaryId === DEFAULT_BUCKET) {
        if (Object.keys(routes).length) throw new Error('Invalid default bucket route');
    } else {
        const route = routes[DEFAULT_BUCKET];
        if (Object.keys(routes).length !== 1 || !route || route.private !== primaryId || route.public === primaryId) {
            throw new Error('Invalid default bucket route');
        }
        const publicLocation = groups.get(route.public)?.locations.public;
        const privateLocation = groups.get(route.private)?.locations.private;
        if (!publicLocation || !privateLocation) throw new Error('Invalid default bucket route');
        groups.set(DEFAULT_BUCKET, { locations: { public: publicLocation, private: privateLocation },
            signature: `${publicLocation.target.target}|${privateLocation.target.target}` });
    }
    return groups;
}

/** 读取配置中的物理 S3 桶；逻辑默认路由由 bucketGroups 解析。 */
export function mediaBucket(env, privateScope, group = null) {
    const scope = privateScope ? 'private' : 'public';
    const location = (group || bucketGroups(env).get(DEFAULT_BUCKET))?.locations[scope];
    return location ? s3Bucket(location.target, location.prefix) : null;
}

async function routeKey(key) {
    return `_maers/photo-buckets/${await sha256Hex(key)}.json`;
}

export async function readMetadata(env, key) {
    return mediaBucket(env, true)?.get(key) || null;
}

export async function objectGroup(env, groups, key) {
    if (groups.size <= 1) return null;
    const object = await readMetadata(env, await routeKey(key));
    if (!object) return null;
    const record = await new Response(object.body).json();
    const group = groups.get(record.bucketId);
    if (!group || group.signature !== record.target) throw new Error('Object bucket configuration changed');
    return group;
}
