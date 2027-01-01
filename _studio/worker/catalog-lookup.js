/** 云端只读目录路由及可选 Python 查询服务转接。 */

import { tmdbResponse } from './tmdb-source.js';
import { catalogSources } from './catalog-sources.js';

// 外部资料查询有独立的路由清单。可在 Worker 内完成，也可转接 Python 查询服务。
export const LOOKUP_PREFIX = '/api/drafts/lookup';
const LOOKUP_GET = /^\/api\/(?:tmdb\/(?:status|search|details)|catalog\/(?:(?:wmdb|steam|igdb|weread|douban|neodb)\/(?:search|details)|(?:musicdl|spotify)\/search|radio\/(?:search|episodes)|bilibili\/details))$/;
const LOOKUP_POST = new Set(['/api/catalog/ytdlp/lookup', '/api/catalog/musicdl/auto-tags', '/api/space/fetch_meta']);

function lookupBridge(env) {
    const key = (env.MAERS_LOOKUP_KEY || '').trim();
    const base = URL.canParse(env.MAERS_LOOKUP_URL || '') ? new URL(env.MAERS_LOOKUP_URL) : null;
    if (!key || base?.protocol !== 'https:' || base.username || base.password || base.search || base.hash || base.pathname !== '/') {
        return null;
    }
    return { base, key };
}

async function readLookupBody(request) {
    const reader = request.body?.getReader();
    if (!reader) throw new catalogSources.LookupError(400, '缺少查询参数');
    const buffer = new Uint8Array(8192);
    let length = 0;
    try {
        for (;;) {
            const { value, done } = await reader.read();
            if (done) break;
            if (length + value.length > buffer.length) {
                await reader.cancel().catch(() => {});
                throw new catalogSources.LookupError(413, '查询请求过大');
            }
            buffer.set(value, length);
            length += value.length;
        }
    } finally {
        reader.releaseLock();
    }
    const body = buffer.subarray(0, length);
    try {
        const input = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(body));
        if (!input || typeof input !== 'object' || Array.isArray(input)) throw new TypeError('Expected object');
        return { body, input };
    } catch {
        throw new catalogSources.LookupError(400, '查询参数格式不正确');
    }
}

async function forwardLookup(bridge, path, url, method, body, headers, json) {
    const upstreamHeaders = { Authorization: 'Bearer ' + bridge.key, Accept: 'application/json' };
    if (body) upstreamHeaders['Content-Type'] = 'application/json';
    try {
        const response = await fetch(new URL(path + url.search, bridge.base), {
            method, headers: upstreamHeaders, body, redirect: 'manual', signal: AbortSignal.timeout(45_000),
        });
        if (response.status === 401) {
            await response.body?.cancel();
            return json({ error: '查询服务密钥不一致，请检查 MAERS_LOOKUP_KEY' }, 502);
        }
        if ((response.status >= 300 && response.status < 400) ||
            !response.headers.get('Content-Type')?.startsWith('application/json')) {
            await response.body?.cancel();
            return json({ error: '线上查询服务未返回资料' }, 502);
        }
        return new Response(response.body, {
            status: response.status,
            headers: { ...headers, 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' },
        });
    } catch {
        return json({ error: '无法连接线上查询服务，请稍后重试' }, 502);
    }
}

function lookupFailure(error, json) {
    if (!(error instanceof catalogSources.LookupError)) return json({ error: '查询服务暂时无法读取来源资料' }, 502);
    const status = [401, 403].includes(error.status) ? 502 : error.status;
    return json({ error: error.message }, status);
}

export async function handleLookup({ request, url, env, headers, json }) {
    const path = '/api' + url.pathname.slice(LOOKUP_PREFIX.length);
    const method = request.method;
    if (!(method === 'GET' && LOOKUP_GET.test(path)) && !(method === 'POST' && LOOKUP_POST.has(path))) {
        return json({ error: '不支持此查询接口' }, 404);
    }
    if (url.search.length > 4096) return json({ error: '查询参数过长' }, 400);
    const bridge = lookupBridge(env);
    const tmdb = path.startsWith('/api/tmdb/');
    if (tmdb && ((env.TMDB_READ_ACCESS_TOKEN || '').trim() || !bridge)) {
        return tmdbResponse(path.split('/').at(-1), { url, env, json });
    }
    let body, input;
    if (method === 'POST') {
        try { ({ body, input } = await readLookupBody(request)); }
        catch (error) { return lookupFailure(error, json); }
    }
    let nativeError;
    if (!tmdb) {
        try {
            const data = await catalogSources.lookup(path, url.searchParams, input, env, Boolean(bridge));
            if (data !== null) return json(data);
        } catch (error) {
            if (!bridge || (error instanceof catalogSources.LookupError && ![401, 403, 502, 503, 504].includes(error.status))) {
                return lookupFailure(error, json);
            }
            nativeError = error;
        }
    }
    if (!bridge) return json({ error: '此来源需要线上查询服务，请在同步 Worker 配置 MAERS_LOOKUP_URL 和 MAERS_LOOKUP_KEY' }, 503);
    const response = await forwardLookup(bridge, path, url, method, body, headers, json);
    if (response.ok) return response;
    if (path === '/api/catalog/radio/episodes' && url.searchParams.get('source') === 'itunes' && !url.searchParams.has('catalog')
        && (response.status === 404 || response.status >= 500)) {
        try {
            const data = await catalogSources.lookup(path, url.searchParams, input, env, false);
            if (data) {
                await response.body?.cancel().catch(() => {});
                return json(data);
            }
        } catch { /* Keep the bridge error if the iTunes catalog is unavailable. */ }
    }
    if (path === '/api/catalog/ytdlp/lookup' && response.status >= 500) {
        try {
            const data = await catalogSources.lookup(path, url.searchParams, input, { YOUTUBE_API_KEY: '' }, false);
            if (data.title) {
                await response.body?.cancel().catch(() => {});
                return json(data);
            }
        } catch { /* Keep the existing lookup server's error if the public API is unavailable. */ }
    }
    if (!nativeError) return response;
    await response.body?.cancel().catch(() => {});
    return lookupFailure(nativeError, json);
}
