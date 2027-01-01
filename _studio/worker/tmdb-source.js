/** TMDB 资料查询、响应校验和来源归一化。 */

export const tmdbResponse = (() => {
    /** TMDB 只读接入。令牌只来自 Worker secret，不进入查询参数、日志或响应。 */
    const API_ROOT = 'https://api.themoviedb.org/3';
    const FALLBACK_API_ROOT = 'https://api.tmdb.org/3';
    const IMAGE_ROOT = 'https://image.tmdb.org/t/p/';
    const TOKEN_NAME = 'TMDB_READ_ACCESS_TOKEN';
    const MAX_BYTES = 4 * 1024 * 1024;
    const IMAGE_PATH = /^\/[A-Za-z0-9_-]+\.(jpg|jpeg|png|webp|avif)$/i;
    const IMAGE_SIZE = /^(original|[wh][1-9][0-9]{0,4})$/;
    const ATTRIBUTION = {
        name: 'TMDB', url: 'https://www.themoviedb.org/',
        notice: 'This product uses the TMDB API but is not endorsed or certified by TMDB.'
    };

    class TmdbError extends Error {
        constructor(status, code, message) { super(message); this.status = status; this.code = code; }
    }

    function argument(params, name, fallback = '') {
        const values = params.getAll(name);
        if (values.length > 1) throw new TmdbError(400, 'invalid_request', `Invalid ${name}`);
        return (values[0] ?? fallback).trim();
    }

    function positiveId(value) {
        if (!/^[1-9][0-9]{0,9}$/.test(value) || Number(value) > 2147483647) {
            throw new TmdbError(400, 'invalid_request', 'Invalid TMDB id');
        }
        return Number(value);
    }

    function language(params) {
        const value = argument(params, 'language', 'zh-CN');
        if (!/^[a-z]{2}-[A-Z]{2}$/.test(value)) throw new TmdbError(400, 'invalid_request', 'Invalid language');
        return value;
    }

    function target(params) {
        const link = argument(params, 'url');
        if (link) {
            let parsed;
            try { parsed = new URL(link); } catch { /* 下方统一返回格式错误。 */ }
            const match = parsed?.pathname.match(/^\/(movie|tv)\/([1-9][0-9]*)(?:-[^/]*)?\/?$/);
            if (!parsed || parsed.protocol !== 'https:' || !['www.themoviedb.org', 'themoviedb.org'].includes(parsed.host)
                    || parsed.username || parsed.password || !match) {
                throw new TmdbError(400, 'invalid_request', '请填写 TMDB 的电影或剧集链接');
            }
            return [match[1], positiveId(match[2])];
        }
        const kind = argument(params, 'type');
        if (!['movie', 'tv'].includes(kind)) throw new TmdbError(400, 'invalid_request', 'type must be movie or tv');
        return [kind, positiveId(argument(params, 'id'))];
    }

    async function request(path, params, env) {
        const token = (env[TOKEN_NAME] || '').trim();
        if (!token) throw new TmdbError(503, 'tmdb_not_configured', `请在后端配置 ${TOKEN_NAME}`);
        try {
            return await requestAt(API_ROOT, path, params, token);
        } catch (error) {
            if (!(error instanceof TmdbError) || !['tmdb_unavailable', 'tmdb_timeout', 'tmdb_rate_limited', 'tmdb_invalid_response'].includes(error.code)) throw error;
        }
        return requestAt(FALLBACK_API_ROOT, path, params, token);
    }

    async function requestAt(root, path, params, token) {
        const url = new URL(root + path);
        for (const [key, value] of Object.entries(params || {})) url.searchParams.set(key, String(value));
        try {
            const response = await fetch(url, {
                headers: { Authorization: `Bearer ${token}`, Accept: 'application/json', 'User-Agent': 'MAERS-CMS/1.0' },
                redirect: 'manual', signal: AbortSignal.timeout(6000)
            });
            if (!response.ok) {
                const contentType = (response.headers.get('content-type') || '').toLowerCase();
                await response.body?.cancel();
                if (response.status === 401 || (response.status === 403 && !contentType.startsWith('text/html'))) {
                    throw new TmdbError(502, 'tmdb_auth_failed', 'TMDB 凭据无效或无权访问，请检查 API 读取访问令牌');
                }
                if (response.status === 404) throw new TmdbError(404, 'tmdb_not_found', 'TMDB 中没有找到该作品');
                if (response.status === 429) throw new TmdbError(429, 'tmdb_rate_limited', 'TMDB 请求过于频繁，请稍后重试');
                throw new TmdbError(502, 'tmdb_unavailable', 'TMDB 暂时不可用，请稍后重试');
            }
            const reader = response.body.getReader(), decoder = new TextDecoder('utf-8', { fatal: true });
            let text = '', bytes = 0;
            try {
                while (true) {
                    const { done, value } = await reader.read();
                    if (done) break;
                    bytes += value.byteLength;
                    if (bytes > MAX_BYTES) throw new TmdbError(502, 'tmdb_invalid_response', 'TMDB 返回了过大的资料');
                    text += decoder.decode(value, { stream: true });
                }
                text += decoder.decode();
            } finally { await reader.cancel().catch(() => {}); }
            const data = JSON.parse(text);
            if (!data || Array.isArray(data) || typeof data !== 'object') throw new SyntaxError('Invalid object');
            return data;
        } catch (error) {
            if (error instanceof TmdbError) throw error;
            if (['TimeoutError', 'AbortError'].includes(error.name)) throw new TmdbError(504, 'tmdb_timeout', '请求 TMDB 超时，请稍后重试');
            if (error instanceof SyntaxError) throw new TmdbError(502, 'tmdb_invalid_response', 'TMDB 返回了无效资料');
            throw new TmdbError(502, 'tmdb_unavailable', '无法连接 TMDB，请检查后端网络');
        }
    }

    function summary(row, kind) {
        const result = {
            id: row.id, mediaType: kind,
            title: row[kind === 'movie' ? 'title' : 'name'] || '',
            originalTitle: row[kind === 'movie' ? 'original_title' : 'original_name'] || '',
            overview: row.overview || '', releaseDate: row[kind === 'movie' ? 'release_date' : 'first_air_date'] || '',
            url: `https://www.themoviedb.org/${kind}/${row.id}`
        };
        if (!Number.isInteger(row.id) || row.id <= 0 || row.id > 2147483647
                || ['title', 'originalTitle', 'overview', 'releaseDate'].some(field => typeof result[field] !== 'string')) {
            throw new TmdbError(502, 'tmdb_invalid_response', 'TMDB 返回了无效资料');
        }
        return result;
    }

    function coverCandidates(images, configuration) {
        const result = [], seen = new Set();
        for (const [kind, field] of [['poster', 'posters'], ['backdrop', 'backdrops']]) {
            const sizes = [...new Set([...(configuration.images[`${kind}_sizes`] || []).filter(size => typeof size === 'string' && IMAGE_SIZE.test(size)), 'original'])];
            for (const image of images[field] || []) {
                const path = image.file_path || '', { width, height } = image;
                if (!IMAGE_PATH.test(path) || seen.has(path) || !Number.isInteger(width) || !Number.isInteger(height) || Math.min(width, height) <= 0 || Math.max(width, height) > 100000) continue;
                seen.add(path);
                const previewSize = sizes.find(size => size !== 'original') || 'original';
                result.push({
                    filePath: path, kind, width, height, aspectRatio: width / height, language: image.iso_639_1 ?? null,
                    format: path.split('.').pop().toLowerCase(),
                    previewSize, previewUrl: IMAGE_ROOT + previewSize + path,
                    variants: sizes.map(size => ({ size, url: IMAGE_ROOT + size + path }))
                });
            }
        }
        return result;
    }

    async function search(params, env) {
        const query = argument(params, 'query'), kind = argument(params, 'type', 'multi');
        if (!query || query.length > 200) throw new TmdbError(400, 'invalid_request', '请输入不超过 200 字的影视名称');
        if (!['multi', 'movie', 'tv'].includes(kind)) throw new TmdbError(400, 'invalid_request', 'type must be multi, movie or tv');
        const page = positiveId(argument(params, 'page', '1'));
        if (page > 500) throw new TmdbError(400, 'invalid_request', 'page must be between 1 and 500');
        const raw = await request(`/search/${kind}`, { query, language: language(params), page, include_adult: 'false' }, env);
        return {
            results: raw.results.filter(row => ['movie', 'tv'].includes(row.media_type || kind)).map(row => ({
                ...summary(row, row.media_type || kind),
                coverUrl: IMAGE_PATH.test(row.poster_path || '') ? IMAGE_ROOT + 'w500' + row.poster_path : null
            })), page: raw.page, totalPages: raw.total_pages, totalResults: raw.total_results
        };
    }

    function sourceCredits(raw, kind) {
        const result = [];
        const credits = raw[kind === 'tv' ? 'aggregate_credits' : 'credits'] || {};
        const writingJobs = new Set(['Writer', 'Screenplay', 'Story', 'Novel', 'Author', 'Original Story', 'Original Film Writer', 'Comic Book', 'Characters']);
        const add = (name, job) => {
            if (name && job && !result.some(person => person.name === name && person.job === job)) result.push({ name, job });
        };
        for (const person of credits.crew || []) {
            for (const entry of kind === 'tv' ? person.jobs || [] : [person]) {
                if (entry.job === 'Director' || writingJobs.has(entry.job) || person.department === 'Writing') add(person.name, entry.job);
            }
        }
        for (const person of raw.created_by || []) add(person.name, 'Creator');
        return result;
    }

    async function details(params, env) {
        const [kind, id] = target(params), locale = language(params);
        const [raw, images, configuration] = await Promise.all([
            request(`/${kind}/${id}`, { language: locale, append_to_response: kind === 'tv' ? 'aggregate_credits' : 'credits' }, env),
            request(`/${kind}/${id}/images`, null, env), request('/configuration', null, env)
        ]);
        const covers = coverCandidates(images, configuration), preferred = raw.poster_path || raw.backdrop_path;
        const selected = covers.find(cover => cover.filePath === preferred) || covers[0];
        const cover = selected ? { filePath: selected.filePath, kind: selected.kind, width: selected.width, height: selected.height, size: 'original', previewSize: selected.previewSize } : null;
        const item = {
            ...summary(raw, kind), genres: (raw.genres || []).map(genre => genre.name),
            countries: (raw.production_countries || []).map(country => country.name),
            countryCodes: (raw.production_countries || []).map(country => country.iso_3166_1),
            languages: raw.original_language ? [raw.original_language] : [],
            duration: kind === 'movie' ? raw.runtime ?? null : raw.episode_run_time?.[0] ?? null,
            credits: sourceCredits(raw, kind), cover
        };
        if (['genres', 'countries'].some(field => item[field].length > 100 || item[field].some(value => typeof value !== 'string' || value.length > 200))
                || item.countryCodes.length > 100 || item.countryCodes.some(code => typeof code !== 'string' || !/^[A-Z]{2}$/.test(code))
                || item.languages.length > 100 || item.languages.some(code => typeof code !== 'string' || !/^[a-z]{2,3}$/.test(code))
                || (item.duration !== null && (!Number.isInteger(item.duration) || item.duration < 0 || item.duration > 10000))
                || item.credits.length > 1000 || item.credits.some(person => ['name', 'job'].some(key => typeof person[key] !== 'string' || !person[key] || person[key].length > 200))) {
            throw new TmdbError(502, 'tmdb_invalid_response', 'TMDB 返回了无效资料');
        }
        return { item, covers };
    }

    async function tmdbResponse(action, { url, env, json }) {
        try {
            const result = action === 'status' ? { configured: Boolean((env[TOKEN_NAME] || '').trim()) }
                : await ({ search, details })[action](url.searchParams, env);
            return json({ provider: 'tmdb', ...result, attribution: ATTRIBUTION });
        } catch (error) {
            if (error instanceof TmdbError) return json({ error: error.message, code: error.code }, error.status);
            return json({ error: 'TMDB 返回了无效资料', code: 'tmdb_invalid_response' }, 502);
        }
    }
    return tmdbResponse;
})();
