/** 同步 Worker 可直接访问的外部目录和资料来源。 */

export const catalogSources = (() => {
    const names = {
        wmdb: 'WMDB', steam: 'Steam 商店', igdb: 'IGDB', weread: '微信读书', douban: '豆瓣读书',
        neodb: 'NeoDB', spotify: 'Spotify', itunes: 'iTunes', bilibili: '哔哩哔哩',
        youtube: 'YouTube', douyin: '抖音', website: '网站', dns: '公共 DNS',
    };
    const steamLocale = { l: 'schinese', cc: 'CN' };
    const neoOrigins = ['https://neodb.social', 'https://film.upstairs.cn', 'https://eggplant.place'];
    const neoCategories = { videos: ['movie', 'tv'], games: ['game'], literature: ['book'] };
    const links = {
        wmdb: /^https?:\/\/movie\.douban\.com\/subject\/([0-9]+)(?:[/?#]|$)/i,
        steam: /^https?:\/\/store\.steampowered\.com\/app\/([0-9]+)(?:[/?#]|$)/i,
        douban: /^https?:\/\/book\.douban\.com\/subject\/([0-9]+)(?:[/?#]|$)/i,
    };
    const images = {
        wmdb: /^https:\/\/img\.wmdb\.tv\/movie\/poster\/(?:[a-z0-9_-]+\/)*[a-z0-9_-]+\.(?:jpe?g|png|webp|avif)$/i,
        steam: /^https:\/\/(?:shared\.(?:akamai|fastly)|cdn\.(?:akamai|cloudflare))\.steamstatic\.com\/(?:store_item_assets\/)?steam\/apps\/[1-9][0-9]{0,9}\/(?:[a-f0-9]{40}\/)?[a-z0-9_-]+\.(?:jpe?g|png|webp)(?:\?t=[0-9]{1,14})?$/i,
        igdb: /^https:\/\/images\.igdb\.com\/igdb\/image\/upload\/t_(?:cover_big|original)\/[a-zA-Z0-9_-]{1,80}\.jpg$/,
        weread: /^https:\/\/(?:cdn\.weread\.qq\.com\/weread\/cover|wfqqreader-1252317822\.(?:image|picsh)\.myqcloud\.com\/cover)\/(?:[a-z0-9._~%=-]+\/)+[a-z0-9._~%=-]+\.(?:png|jpe?g|webp|avif)$/i,
        douban: /^https:\/\/img[0-9]+\.doubanio\.com\/view\/subject\/[lsm]\/public\/[a-z0-9_-]+\.(?:jpe?g|png|webp|avif)$/i,
        neodb: /^https:\/\/(?:neodb\.social|film\.upstairs\.cn|eggplant\.place)\/m\/(?:[a-z0-9_-]+\/)+[a-z0-9_-]+\.(?:jpe?g|png|webp|avif)$/i,
    };
    const datePattern = /^[0-9]{1,4}(?:-[0-9]{1,2}(?:-[0-9]{1,2})?)?$/;
    const isbnPattern = /^(?:[0-9]{9}[0-9X]|[0-9]{13})$/;
    const wereadLink = /^https:\/\/weread\.qq\.com\/(?:book-detail|web\/(?:bookDetail|reader)\/[a-zA-Z0-9_-]+)(?:\?[a-zA-Z0-9._~%=&+-]+)?$/;
    const slugPattern = /^[a-z0-9_-]{1,250}$/;

    class LookupError extends Error {
        constructor(status, message) {
            super(message);
            this.status = status;
        }
    }

    const invalid = source => new LookupError(502, `${names[source]} 返回了无效资料`);
    const clean = (value, limit) => typeof value === 'string' ? value.trim().slice(0, limit) : '';
    const list = value => Array.isArray(value) ? value : [];
    const distinct = values => [...new Set(values)];
    const identity = value => typeof value === 'string' || Number.isSafeInteger(value) ? String(value) : '';
    const date = value => typeof value === 'string' && datePattern.test(value) ? value : '';
    const isbn = value => clean(value, 40).replace(/[\s-]+/g, '').toUpperCase();
    const bookNumber = value => isbnPattern.test(value) ? value : '';
    const namesList = (value, limit) => distinct(list(value).map(name =>
        clean(name?.name || name?.description || name, limit)).filter(Boolean)).slice(0, 20);
    const neoNames = (value, limit) => namesList(typeof value === 'string' ? [value] : value, limit);
    const filmMinutes = seconds => Number.isInteger(seconds) && seconds > 0 && seconds <= 600000
        ? Math.max(1, Math.round(seconds / 60)) : null;
    const notFound = source => new LookupError(404, `${names[source]} 中没有找到这条资料`);

    function entityText(value) {
        const entities = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };
        return value.replace(/&(#x[\da-f]{1,6}|#\d{1,7}|amp|lt|gt|quot|apos|nbsp);/gi, (match, key) => {
            if (!key.startsWith('#')) return entities[key.toLowerCase()];
            const code = key[1].toLowerCase() === 'x' ? Number.parseInt(key.slice(2), 16) : Number(key.slice(1));
            return code > 0 && code <= 0x10ffff && (code < 0xd800 || code > 0xdfff) ? String.fromCodePoint(code) : match;
        });
    }

    function arg(params, key, fallback = '') {
        const values = params.getAll(key);
        if (values.length > 1) throw new LookupError(400, '查询参数格式不正确');
        return (values[0] ?? fallback).trim();
    }

    function limitQuery(value, maximum) {
        if (!value || value.length > maximum) throw new LookupError(400, `请输入不超过 ${maximum} 字的查询内容`);
        return value;
    }

    function endpoint(origin, path, params = {}) {
        const url = new URL(path, origin);
        url.search = new URLSearchParams(params).toString();
        return url;
    }

    function webUrl(value, base) {
        if (typeof value !== 'string' || !value || value.length > 2048 || /[\s\\\u0000-\u001f\u007f]/.test(value)) return null;
        try {
            const url = new URL(value, base);
            if (['http:', 'https:'].includes(url.protocol) && !url.username && !url.password) return url;
        } catch { /* Ignore invalid URLs from a source. */ }
        return null;
    }

    async function fetchSource(source, url, options = {}) {
        try {
            return await fetch(url, {
                ...options, redirect: 'manual', signal: AbortSignal.timeout(7500),
                headers: { 'User-Agent': 'MAERS-CMS/1.0', Accept: 'application/json', ...options.headers },
            });
        } catch (error) {
            if (['TimeoutError', 'AbortError'].includes(error?.name)) throw new LookupError(504, `请求 ${names[source]} 超时`);
            throw new LookupError(502, `无法连接 ${names[source]}，请稍后重试`);
        }
    }

    async function checkResponse(source, response) {
        if (response.ok) return;
        await response.body?.cancel().catch(() => {});
        if (response.status === 404) throw notFound(source);
        if (response.status === 429) throw new LookupError(429, `${names[source]} 请求过于频繁，请稍后重试`);
        if (response.status === 401 || response.status === 403) {
            throw new LookupError(response.status, `${names[source]} 拒绝了请求，请检查来源权限或凭据`);
        }
        throw new LookupError(502, `${names[source]} 暂时不可用，请稍后重试`);
    }

    async function bufferText(response, maximum, truncate = false, encoding = 'utf-8') {
        const reader = response.body?.getReader();
        if (!reader) return '';
        let decoder;
        try { decoder = new TextDecoder(encoding); } catch { decoder = new TextDecoder(); }
        let text = '', size = 0;
        try {
            for (;;) {
                const { value, done } = await reader.read();
                if (done) return text + decoder.decode();
                if (size + value.byteLength > maximum) {
                    if (!truncate) throw new LookupError(502, '查询来源返回的资料过大');
                    return text + decoder.decode(value.subarray(0, maximum - size));
                }
                size += value.byteLength;
                text += decoder.decode(value, { stream: true });
            }
        } finally {
            await reader.cancel().catch(() => {});
            reader.releaseLock();
        }
    }

    async function getJson(source, url, options = {}, checkHeaders) {
        const response = await fetchSource(source, url, options);
        await checkResponse(source, response);
        try {
            checkHeaders?.(response.headers);
            const data = JSON.parse(await bufferText(response, 4 * 1024 * 1024));
            if (!data || typeof data !== 'object' || Array.isArray(data)) throw invalid(source);
            return data;
        } catch (error) {
            await response.body?.cancel().catch(() => {});
            if (error instanceof LookupError) throw error;
            if (['TimeoutError', 'AbortError'].includes(error?.name)) throw new LookupError(504, `请求 ${names[source]} 超时`);
            throw invalid(source);
        }
    }

    function cover(source, src, thumb = src) {
        const valid = value => typeof value === 'string' && value.length <= 500 && images[source].test(value);
        return valid(src) ? { src, thumb: valid(thumb) ? thumb : src, width: null, height: null } : null;
    }

    function results(source, rows, map) {
        if (!Array.isArray(rows)) throw invalid(source);
        const entries = rows.slice(0, 20).map(map).filter(Boolean);
        return [...new Map(entries.map(item => [item.id, item])).values()];
    }

    function details(source, item, expected, covers = item?.cover ? [item.cover] : []) {
        if (!item || (expected && item.id !== expected)) throw invalid(source);
        return { item: { ...item, cover: covers[0] ?? null }, covers };
    }

    function idOkay(source, id) {
        if (source === 'wmdb') return /^[0-9]{1,16}$/.test(id);
        if (source === 'weread') return /^[1-9][0-9]{0,19}$/.test(id);
        if (source === 'douban') return /^[1-9][0-9]{0,15}$/.test(id);
        return /^[1-9][0-9]{0,9}$/.test(id) && Number(id) <= (source === 'steam' ? 4294967295 : 2147483647);
    }

    function detailId(source, params) {
        let id = arg(params, 'id');
        const url = arg(params, 'url');
        if (url) {
            const match = !id && links[source]?.exec(url);
            if (!match) throw new LookupError(400, `请填写 ${names[source]} 支持的作品链接`);
            id = match[1];
        }
        if (!idOkay(source, id)) throw new LookupError(400, `${names[source]} 的资料编号不正确`);
        return id;
    }

    function wmdbLocales(value) {
        return list(value).filter(entry => entry && typeof entry === 'object')
            .sort((a, b) => Number(b.lang === 'Cn') - Number(a.lang === 'Cn'));
    }

    const wmdbTags = value => namesList(clean(value, 1600).split(/[/／,，、|]+/).map(part => part.trim()).filter(part => part.length <= 64), 64);
    const wmdbCovers = localized => distinct(localized.map(row => row.poster)).map(url => cover('wmdb', url)).filter(Boolean);

    function wmdbItem(row) {
        const id = identity(row?.doubanId);
        const localized = wmdbLocales(row?.data);
        const local = localized.find(entry => clean(entry.name, 500)) ?? {};
        const originalTitle = clean(row?.originalName, 500), title = clean(local.name, 500) || originalTitle;
        if (!idOkay('wmdb', id) || !title) return null;
        const authors = namesList(list(row.director).slice(0, 20).map(person =>
            wmdbLocales(person?.data).find(localizedName => clean(localizedName.name, 200))?.name), 200);
        const genres = wmdbTags(local.genre), type = clean(row.type, 40).toLowerCase();
        const mediaType = type === 'anime' || genres.some(name => ['动画', 'Animation'].includes(name)) ? 'anime'
            : /series|^(?:tv|television)$/.test(type) ? 'tv' : 'movie';
        return { provider: 'wmdb', id, title, originalTitle, mediaType, date: date(clean(row.dateReleased, 30)) || date(clean(row.year, 30)),
            overview: clean(local.description, 20000), authors, genres, countries: wmdbTags(local.country),
            languages: wmdbTags(local.language), duration: filmMinutes(row.duration), cover: wmdbCovers(localized)[0] ?? null };
    }

    async function wmdbDetails(id) {
        const row = await getJson('wmdb', endpoint('https://api.wmdb.tv', '/movie/api', { id }));
        return details('wmdb', wmdbItem(row), id, wmdbCovers(wmdbLocales(row.data)));
    }

    async function wmdbSearch(query) {
        if (query.length >= 7 && idOkay('wmdb', query)) return [(await wmdbDetails(query)).item];
        const lang = /[\p{Script=Han}]/u.test(query) ? 'Cn' : 'En';
        const value = await getJson('wmdb', endpoint('https://api.wmdb.tv', '/api/v1/movie/search', { q: query, limit: 12, lang }));
        return results('wmdb', value.data, wmdbItem);
    }

    function steamPlatforms(value) {
        return Object.entries({ windows: 'Windows', mac: 'macOS', linux: 'Linux' })
            .filter(([key]) => value?.[key] === true).map(([, label]) => label);
    }

    async function steamSearch(query) {
        const response = await getJson('steam', endpoint('https://store.steampowered.com', '/api/storesearch/', { term: query, ...steamLocale }));
        return results('steam', response.items, row => {
            const id = identity(row?.id), title = clean(row?.name, 500);
            if (row?.type !== 'app' || !idOkay('steam', id) || !title) return null;
            return { provider: 'steam', id, title, authors: [], date: '', overview: '',
                platforms: steamPlatforms(row.platforms), cover: cover('steam', row.tiny_image) };
        });
    }

    function calendarDate(year, month = '1', day = '1') {
        const value = `${year.padStart(4, '0')}-${month.padStart(2, '0')}-${day.padStart(2, '0')}`;
        const parsed = new Date(value + 'T00:00:00Z');
        return Number.isFinite(parsed.getTime()) && parsed.toISOString().startsWith(value) && Number(year) > 0 ? value : '';
    }

    async function steamArt(id) {
        const input = { ids: [{ appid: Number(id) }], context: { language: steamLocale.l, country_code: steamLocale.cc },
            data_request: { include_assets: true } };
        const reply = await getJson('steam', endpoint('https://api.steampowered.com', '/IStoreBrowseService/GetItems/v1/', { input_json: JSON.stringify(input) }));
        const assets = list(reply.response?.store_items).find(row => identity(row?.appid) === id)?.assets;
        const layout = clean(assets?.asset_url_format, 200).replace(/^store_item_assets\//, '');
        if (!layout.startsWith(`steam/apps/${id}/\${FILENAME}`)) return [];
        const asset = key => assets[key] ? `https://shared.akamai.steamstatic.com/store_item_assets/${layout.replace('${FILENAME}', assets[key])}` : '';
        return ['library_capsule', 'main_capsule', 'header'].map(key => cover('steam', asset(key + '_2x'), asset(key))
            || cover('steam', asset(key))).filter(Boolean);
    }

    async function steamDetails(id) {
        const reply = await getJson('steam', endpoint('https://store.steampowered.com', '/api/appdetails', { appids: id, ...steamLocale }));
        if (reply[id]?.success === false) throw notFound('steam');
        const row = reply[id]?.data, title = clean(row?.name, 500);
        if (reply[id]?.success !== true || !title || identity(row?.steam_appid) !== id) throw invalid('steam');
        const release = clean(row.release_date?.date, 60);
        const parts = /^(\d{4})\s*年\s*(\d{1,2})\s*月\s*(\d{1,2})\s*日$/.exec(release);
        const artwork = await steamArt(id).catch(() => []);
        if (!artwork.length) {
            const header = cover('steam', row.header_image);
            if (header) artwork.push(header);
        }
        const developers = namesList(row.developers, 200), genres = namesList(row.genres, 64);
        return details('steam', { provider: 'steam', id, title, authors: developers.length ? developers : namesList(row.publishers, 200),
            date: parts ? calendarDate(parts[1], parts[2], parts[3]) : date(release),
            overview: entityText(clean(row.short_description, 20000)), platforms: steamPlatforms(row.platforms),
            ...(genres.length ? { genres } : {}) }, id,
        [...new Map(artwork.map(image => [image.src, image])).values()]);
    }

    async function tokenRequest(source, url, payload, token) {
        const headers = { 'Content-Type': 'application/json' };
        if (token) headers.Authorization = `Bearer ${token}`;
        try {
            return await getJson(source, url, { method: 'POST', body: JSON.stringify(payload), headers }, responseHeaders => {
                if (source === 'igdb' && token && responseHeaders.get('X-RateLimit-Tier') === 'anonymous') {
                    throw new LookupError(502, 'Pipeworx 未验证此 API Key，请检查同步 Worker 的配置');
                }
            });
        } catch (error) {
            if (error.status === 401 || error.status === 403) throw new LookupError(502, `${names[source]} API Key 无效或无权访问`);
            throw error;
        }
    }

    const igdbRequest = (path, payload, env) => tokenRequest('igdb', `https://gateway.pipeworx.io/v1/tools/${path}`,
        payload, clean(env.PIPEWORX_API_KEY, 4096));

    function igdbItem(row) {
        const id = identity(row?.id), title = clean(row?.name, 500), slug = row?.slug;
        if (!idOkay('igdb', id) || !title || typeof slug !== 'string' || !slugPattern.test(slug)) return null;
        const developers = namesList(row.developers, 200), genres = namesList(row.genres, 64);
        return { provider: 'igdb', id, slug, title, authors: developers.length ? developers : namesList(row.publishers, 200), platforms: namesList(row.platforms, 100),
            date: date(clean(row.first_release_date, 10)), overview: clean(row.summary, 20000) || clean(row.storyline, 20000),
            cover: cover('igdb', row.cover_url), ...(genres.length ? { genres } : {}) };
    }

    async function igdbDetails(params, env) {
        const link = arg(params, 'url');
        let reference;
        if (link) {
            const match = /^https?:\/\/(?:www\.)?igdb\.com\/games\/([a-z0-9_-]{1,250})\/?(?:[?#][^\s]*)?$/.exec(link);
            if (arg(params, 'id') || link.length > 500 || !match) throw new LookupError(400, '请填写 IGDB 游戏条目链接');
            reference = { slug: match[1] };
        } else {
            reference = { id: Number(detailId('igdb', params)) };
        }
        const value = await igdbRequest('igdb_game', reference, env);
        if (value.found === false) throw notFound('igdb');
        const item = igdbItem(value.game);
        if (reference.slug && item?.slug !== reference.slug) throw invalid('igdb');
        return details('igdb', item, reference.id && String(reference.id));
    }

    async function wereadRequest(api, fields, env) {
        const token = clean(env.WEREAD_API_KEY, 4096);
        if (!token) throw new LookupError(503, '请在同步 Worker 配置 WEREAD_API_KEY');
        const value = await tokenRequest('weread', 'https://i.weread.qq.com/api/agent/gateway',
            { api_name: api, skill_version: '1.0.6', ...fields }, token);
        if (value.errcode !== undefined && value.errcode !== 0) throw invalid('weread');
        return value;
    }

    function wereadItem(row) {
        const id = identity(row?.bookId), title = clean(row?.title, 500);
        if (!idOkay('weread', id) || !title) return null;
        const authors = neoNames(row.author, 200), published = row.publishTime;
        const issued = Number.isInteger(published) && published && published >= -2208988800 && published <= 4102444800
            ? new Date(published * 1000).toISOString().slice(0, 10) : clean(published, 40).split(/[ T]/)[0];
        const url = [row.deepLink, row.readerLink].map(value => clean(value, 500)).find(value => wereadLink.test(value)) ?? '';
        const genres = neoNames(row.category, 64);
        return { provider: 'weread', id, title, authors, date: date(issued), overview: clean(row.intro, 20000),
            publisher: clean(row.publisher, 200), isbn: bookNumber(isbn(row.isbn)), url, cover: cover('weread', row.cover),
            ...(genres.length ? { genres } : {}) };
    }

    function neoReference(value, allowed, base) {
        const url = webUrl(value, base);
        if (!url || !neoOrigins.includes(url.origin)) return null;
        const match = /^\/(movie|tv(?:\/season|\/episode)?|book|game|podcast)\/([a-zA-Z0-9]{1,22})\/?$/.exec(url.pathname);
        const category = match?.[1].split('/')[0];
        if (!allowed.includes(category)) return null;
        const path = `/${match[1]}/${match[2]}`;
        return { origin: url.origin, id: match[2], path, category, url: url.origin + path };
    }

    function neoItem(row, allowed, origin) {
        const reference = neoReference(row?.url, allowed, origin);
        const title = clean(row?.title, 500) || clean(row?.display_title, 500);
        if (!reference || reference.id !== row.uuid || !title) return null;
        const { category, id, url } = reference;
        const peopleKey = { movie: 'director', tv: 'director', book: 'author', game: 'developer' }[category];
        const item = { provider: 'neodb', id, title, category, url, authors: neoNames(row[peopleKey], 200), date: date(clean(row.release_date, 10)),
            overview: clean(row.description, 20000) || clean(row.brief, 20000), cover: cover('neodb', row.cover_image_url) };
        if (category === 'book') {
            const year = row.pub_year, month = row.pub_month;
            if (Number.isInteger(year) && year >= 1 && year <= 9999) {
                item.date = String(year).padStart(4, '0') + (Number.isInteger(month) && month >= 1 && month <= 12 ? `-${String(month).padStart(2, '0')}` : '');
            }
            item.publisher = neoNames(row.publisher || row.pub_house, 200).join('、').slice(0, 200);
            item.isbn = bookNumber(isbn(row.isbn));
        } else if (category === 'game') {
            item.platforms = neoNames(row.platform, 100);
            if (!item.authors.length) item.authors = neoNames(row.publisher, 200);
            const genres = neoNames(row.genre, 64);
            if (genres.length) item.genres = genres;
        } else {
            item.originalTitle = clean(row.orig_title, 500);
            item.genres = neoNames(row.genre, 64);
            item.mediaType = item.genres.some(value => ['动画', '動畫', 'animation'].includes(value.toLowerCase())) ? 'anime' : category;
            item.countries = neoNames(row.origin_country || row.area, 64);
            item.languages = neoNames(row.language, 64);
            item.duration = filmMinutes(row.length);
        }
        return item;
    }

    async function neoSearch(query, allowed, item) {
        const at = async origin => {
            const reply = await getJson('neodb', endpoint(origin, '/api/catalog/search', { category: allowed.join(','), query }));
            return results('neodb', reply.data, row => item(row, allowed, origin));
        };
        try { return await at(neoOrigins[0]); }
        catch (error) {
            if (![404, 429, 502, 504].includes(error.status)) throw error;
            return at(neoOrigins[1]);
        }
    }

    async function workSource(source, action, params, env) {
        const searching = action === 'search';
        const query = searching ? limitQuery(arg(params, 'query'), 200) : '';
        if (source === 'wmdb') return searching ? { results: await wmdbSearch(query) } : wmdbDetails(detailId(source, params));
        if (source === 'steam') return searching ? { results: await steamSearch(query) } : steamDetails(detailId(source, params));
        if (source === 'igdb') {
            if (!searching) return igdbDetails(params, env);
            const value = await igdbRequest('igdb_search_games', { query, limit: 12 }, env);
            return { results: results(source, value.games, igdbItem) };
        }
        if (source === 'weread') {
            if (!searching) {
                const id = detailId(source, params);
                return details(source, wereadItem(await wereadRequest('/book/info', { bookId: id }, env)), id);
            }
            const value = await wereadRequest('/store/search', { keyword: query, context: query, scope: 10 }, env);
            if (!Array.isArray(value.results)) throw invalid(source);
            return { results: results(source, value.results.flatMap(group => list(group?.books).map(book => book?.bookInfo)), wereadItem) };
        }
        if (source === 'douban') return searching ? { results: await doubanSearch(query) } : doubanDetails(detailId(source, params));
        const module = arg(params, 'module');
        const allowed = Object.hasOwn(neoCategories, module) ? neoCategories[module] : null;
        if (!allowed) throw new LookupError(400, '请选择有效的 NeoDB 收藏分类');
        if (searching) return { results: await neoSearch(query, allowed, neoItem) };
        const reference = neoReference(arg(params, 'url'), allowed);
        if (arg(params, 'id') || !reference) throw new LookupError(400, '请填写当前分类对应的 NeoDB 条目链接');
        const row = await getJson('neodb', new URL('/api' + reference.path, reference.origin));
        const item = neoItem(row, allowed, reference.origin);
        if (item?.category !== reference.category) throw invalid('neodb');
        return details('neodb', item, reference.id);
    }

    const doubanOrigin = 'https://book.douban.com';
    const doubanHtml = { headers: { Accept: 'text/html', 'Accept-Language': 'zh-CN,zh;q=0.9' } };

    async function readHtml(source, response, maximum = 4 * 1024 * 1024, truncate = false) {
        await checkResponse(source, response);
        const type = (response.headers.get('Content-Type') || '').toLowerCase();
        if (type && !/^(?:text\/html|application\/xhtml\+xml)(?:;|$)/.test(type)) {
            await response.body?.cancel().catch(() => {});
            throw invalid(source);
        }
        const charset = /charset\s*=\s*["']?([a-z0-9_-]+)/.exec(type)?.[1];
        return bufferText(response, maximum, truncate, charset);
    }

    async function inspectHtml(rewriter, text) {
        const input = new Response(text, { headers: { 'Content-Type': 'text/html; charset=utf-8' } });
        await rewriter.transform(input).arrayBuffer();
    }

    function isbn13(value) {
        if (!isbnPattern.test(value)) return '';
        const digits = [...value].map(digit => digit === 'X' ? 10 : Number(digit));
        if (value.length === 10) {
            if (digits.reduce((sum, digit, index) => sum + digit * (10 - index), 0) % 11) return '';
            const base = '978' + value.slice(0, 9);
            const sum = [...base].reduce((total, digit, index) => total + Number(digit) * (index % 2 ? 3 : 1), 0);
            return base + (10 - sum % 10) % 10;
        }
        return digits.reduce((sum, digit, index) => sum + digit * (index % 2 ? 3 : 1), 0) % 10 === 0 ? value : '';
    }

    function publicationDate(value) {
        const match = /^([0-9]{1,4})(?:[-/年]([0-9]{1,2})(?:[-/月]([0-9]{1,2}))?)?日?$/.exec(value);
        if (!match) return '';
        const [, year, month, day] = match;
        return calendarDate(year, month, day).slice(0, day ? 10 : month ? 7 : 4);
    }

    function doubanCover(value) {
        const src = clean(value, 500).replace(/^(?:http:)?\/\//, 'https://');
        return cover('douban', src);
    }

    async function doubanDetails(id) {
        const response = await fetchSource('douban', `${doubanOrigin}/subject/${id}/`, doubanHtml);
        const html = await readHtml('douban', response);
        const meta = new Map(), people = [], intros = [];
        let info = '', image = null;
        const rewriter = new HTMLRewriter()
            .on('meta[property]', { element(element) {
                const key = element.getAttribute('property'), value = element.getAttribute('content');
                if (['book:author', 'og:book:author'].includes(key) && value) people.push(value);
                else if (!meta.has(key)) meta.set(key, value);
            } })
            .on('#mainpic img', { element(element) { image ||= doubanCover(element.getAttribute('src')); } })
            .on('#info', { text(chunk) { info += chunk.text.replace(/\s+/g, ' '); } })
            .on('#info br', { element() { info += '\n'; } })
            .on('#link-report .intro', {
                element() { intros.push(''); },
                text(chunk) { intros[intros.length - 1] += chunk.text.replace(/\s+/g, ' '); },
            })
            .on('#link-report .intro p', { element() { intros[intros.length - 1] += '\n'; } })
            .on('#link-report .intro br', { element() { intros[intros.length - 1] += '\n'; } });
        await inspectHtml(rewriter, html);
        const title = clean(entityText(meta.get('og:title') || ''), 500);
        if (!title || !info.trim()) throw invalid('douban');
        const fields = new Map(info.split('\n').flatMap(line => {
            const match = /^\s*([^:：]+)[:：]\s*(.+)$/.exec(line);
            return match ? [[match[1].trim(), entityText(match[2].trim())]] : [];
        }));
        const number = isbn(meta.get('book:isbn') || meta.get('og:book:isbn') || fields.get('ISBN'));
        const overview = intros.map(value => entityText(value).split('\n').map(line => line.trim()).filter(Boolean).join('\n\n'))
            .sort((left, right) => right.length - left.length)[0] || '';
        const poster = doubanCover(meta.get('og:image')) || image;
        if (poster && image) poster.thumb = image.thumb;
        return details('douban', { provider: 'douban', id, title, date: publicationDate(fields.get('出版时间') || fields.get('出版年') || ''),
            authors: namesList(people.length ? people.map(entityText) : [fields.get('作者')], 200), publisher: clean(fields.get('出版社'), 200),
            isbn: isbn13(number) ? number : '', overview: overview.replace(/\s*[（(]展开全部[）)]\s*$/, '').slice(0, 20000), cover: poster }, id);
    }

    function embeddedJson(text, start) {
        let depth = 0, string = false, escaped = false;
        if (text[start] !== '{') return null;
        for (let index = start; index < text.length; index += 1) {
            const char = text[index];
            if (string) {
                if (escaped) escaped = false;
                else if (char === '\\') escaped = true;
                else if (char === '"') string = false;
                continue;
            }
            if (char === '"') string = true;
            else if (char === '{' || char === '[') depth += 1;
            else if (char === '}' || char === ']') {
                depth -= 1;
                if (depth === 0) return JSON.parse(text.slice(start, index + 1));
            }
        }
        return null;
    }

    async function doubanIsbn(number) {
        const normalized = isbn13(number);
        if (!normalized) throw new LookupError(400, 'ISBN 校验码不正确');
        const response = await fetchSource('douban', `${doubanOrigin}/isbn/${normalized}/`, doubanHtml);
        const url = webUrl(response.headers.get('Location'), doubanOrigin);
        await response.body?.cancel().catch(() => {});
        if (response.status === 404) return [];
        const id = url?.origin === doubanOrigin && /^\/subject\/([1-9][0-9]{0,15})\/?$/.exec(url.pathname)?.[1];
        if (response.status < 300 || response.status >= 400 || !id) throw invalid('douban');
        const { item } = await doubanDetails(id);
        return isbn13(item.isbn) === normalized ? [item] : [];
    }

    async function doubanSearch(query) {
        const number = isbn(query);
        if (isbnPattern.test(number)) return doubanIsbn(number);
        const url = endpoint('https://search.douban.com', '/book/subject_search', { search_text: query, cat: '1001' });
        const html = await readHtml('douban', await fetchSource('douban', url, doubanHtml));
        const marker = /window\.__DATA__\s*=\s*/.exec(html);
        let data;
        try { data = marker && embeddedJson(html, marker.index + marker[0].length); }
        catch { throw invalid('douban'); }
        return results('douban', data?.items, row => {
            const id = identity(row?.id), title = clean(entityText(clean(row?.title, 800)), 500);
            if (row?.tpl_name !== 'search_subject' || !idOkay('douban', id) || !title) return null;
            const [author = '', publisher = '', published = ''] = entityText(clean(row.abstract, 1000)).split(' / ');
            return { provider: 'douban', id, title, authors: author.trim() ? [clean(author, 200)] : [], publisher: clean(publisher, 200),
                date: publicationDate(published.trim()), isbn: '', overview: '', cover: doubanCover(row.cover_url) };
        }).slice(0, 12);
    }

    const spotifyCover = /^https:\/\/(?:i\.scdn\.co|image-cdn-ak\.spotifycdn\.com)\/image\/[0-9a-f]{40}$/;
    let spotifyToken;

    async function spotifyAccess(credentials, rejected) {
        if (spotifyToken?.credentials === credentials && spotifyToken.token !== rejected && Date.now() < spotifyToken.expiresAt) {
            return spotifyToken.token;
        }
        const value = await getJson('spotify', 'https://accounts.spotify.com/api/token', {
            method: 'POST', body: 'grant_type=client_credentials',
            headers: { Authorization: `Basic ${btoa(credentials)}`, 'Content-Type': 'application/x-www-form-urlencoded' },
        });
        const token = value.access_token, expires = value.expires_in;
        if (typeof token !== 'string' || !/^[a-zA-Z0-9._~+/-]+=*$/.test(token) || !Number.isInteger(expires) || expires <= 0) {
            throw invalid('spotify');
        }
        spotifyToken = { credentials, token, expiresAt: Date.now() + (expires - 30) * 1000 };
        return token;
    }

    function spotifyTrack(row) {
        const id = row?.id, title = clean(row?.name, 300);
        if (typeof id !== 'string' || !/^[a-zA-Z0-9]{22}$/.test(id) || !title) return null;
        const cover = list(row.album?.images).map(image => image?.url).find(url => typeof url === 'string' && spotifyCover.test(url)) || '';
        const artist = namesList(list(row.artists).map(person => person?.name), 120).join('、').slice(0, 500);
        const duration = Number.isInteger(row.duration_ms) ? Math.round(row.duration_ms / 1000) : 0;
        const track = { id: `spotify:${id}`, title, artist, album: clean(row.album?.name, 300), cover };
        if (duration > 0 && duration <= 86400) track.duration = duration;
        return track;
    }

    async function spotifySearch(params, env) {
        const query = limitQuery(arg(params, 'query'), 120), page = arg(params, 'page', '1');
        if (!/^[1-9][0-9]{0,7}$/.test(page) || Number(page) > 101) throw new LookupError(400, 'Spotify 搜索页码不正确');
        const id = clean(env.SPOTIFY_CLIENT_ID, 129), secret = clean(env.SPOTIFY_CLIENT_SECRET, 129);
        const credentials = `${id}:${secret}`;
        if (!/^[a-zA-Z0-9_-]{1,128}:[a-zA-Z0-9_-]{1,128}$/.test(credentials)) {
            throw new LookupError(503, '请在同步 Worker 配置 SPOTIFY_CLIENT_ID 和 SPOTIFY_CLIENT_SECRET');
        }
        const market = clean(env.SPOTIFY_MARKET, 3).toUpperCase() || 'HK';
        if (!/^[A-Z]{2}$/.test(market)) throw new LookupError(503, 'SPOTIFY_MARKET 应为两位国家或地区代码');
        const limit = 10, offset = (Number(page) - 1) * limit;
        const url = endpoint('https://api.spotify.com', '/v1/search', { q: query, type: 'track', market, limit, offset });
        const search = async token => (await getJson('spotify', url, { headers: { Authorization: `Bearer ${token}` } })).tracks;
        let tracks;
        try {
            const token = await spotifyAccess(credentials);
            try { tracks = await search(token); }
            catch (error) {
                if (error.status !== 401) throw error;
                tracks = await search(await spotifyAccess(credentials, token));
            }
        } catch (error) {
            if (error.status === 401) throw new LookupError(502, 'Spotify 认证失败，请检查应用凭据');
            if (error.status === 403) throw new LookupError(502, 'Spotify 应用无权查询，请检查应用权限和 Premium 状态');
            throw error;
        }
        if (!Array.isArray(tracks?.items)) throw invalid('spotify');
        const reply = { results: results('spotify', tracks.items.slice(0, limit), spotifyTrack), unavailable: [] };
        if (tracks.next && offset + limit <= 1000) reply.nextPages = { spotify: Number(page) + 1 };
        return reply;
    }

    function plain(value, limit) {
        return clean(entityText(clean(value, limit * 2).replace(/<\/p\s*>|<br\s*\/?>/gi, '\n').replace(/<[^>]*>/g, '')), limit);
    }

    function radioLabels(values) {
        if (typeof values === 'string') values = values.split(/[,，、;；]/);
        if (!Array.isArray(values)) return [];
        return distinct(values.filter(value => typeof value === 'string').map(value => entityText(value).trim())
            .filter(value => value && value.length <= 64 && !/[\p{C}]/u.test(value))).slice(0, 100);
    }

    function showItem(source, id, url, { title, author, cover, description, feed, genres, tags }) {
        title = plain(title, 500);
        if (!title) return null;
        const item = { id: `podcast:${source}:${id}`, kind: 'podcast', source, title, author: plain(author, 500),
            cover: webUrl(cover, url)?.href || '', url, customMarkdown: plain(description, 20000),
            episodes: [] };
        const feedUrl = webUrl(feed);
        if (feedUrl) item.feedUrl = feedUrl.href;
        const sourceGenres = radioLabels(genres), sourceTags = radioLabels(tags);
        if (sourceGenres.length) item.sourceGenres = sourceGenres;
        if (sourceTags.length) item.sourceTags = sourceTags;
        return item;
    }

    function neoShow(row, allowed, origin) {
        const reference = neoReference(row?.url, allowed, origin);
        if (!reference || reference.id !== row.uuid) return null;
        const hosts = row.host || row.hosts;
        return showItem('neodb', reference.id, reference.url, {
            title: row.title || row.display_title, author: neoNames(hosts, 500).join('、'), cover: row.cover_image_url,
            description: row.description || row.brief, feed: row.feed_url, genres: row.genre, tags: row.tags,
        });
    }

    function itunesShow(row, country) {
        const id = identity(row?.collectionId || row?.trackId);
        if (row?.kind !== 'podcast' || !/^[1-9][0-9]{0,19}$/.test(id)) return null;
        return showItem('itunes', id, `https://podcasts.apple.com/${country}/podcast/id${id}`, {
            title: row.collectionName || row.trackName, author: row.artistName,
            cover: row.artworkUrl600 || row.artworkUrl100, feed: row.feedUrl,
            genres: Array.isArray(row.genres) ? [row.primaryGenreName, ...row.genres] : row.primaryGenreName || row.genres,
        });
    }

    async function itunesResults(path, params) {
        const response = await getJson('itunes', endpoint('https://itunes.apple.com', path, params));
        if (!Array.isArray(response.results)) throw invalid('itunes');
        return response.results;
    }

    async function radioSearch(params) {
        const source = arg(params, 'source'), kind = arg(params, 'kind', 'podcast'), query = arg(params, 'query');
        if (source === 'ximalaya' && ['podcast', 'audiobook'].includes(kind)) return null;
        if (kind !== 'podcast' || !['neodb', 'itunes'].includes(source)) throw new LookupError(400, '请选择当前栏目支持的资料来源');
        const link = webUrl(query);
        if (source === 'neodb') {
            const allowed = ['podcast'];
            if (!link) return { results: await neoSearch(limitQuery(query, 120), allowed, neoShow) };
            const reference = neoReference(query, allowed);
            if (!reference) return { results: [] };
            const row = await getJson('neodb', new URL('/api' + reference.path, reference.origin));
            const item = neoShow(row, allowed, reference.origin);
            if (item?.id !== `podcast:neodb:${reference.id}`) throw invalid('neodb');
            return { results: [item] };
        }
        if (link) {
            const match = ['podcasts.apple.com', 'itunes.apple.com'].includes(link.host)
                && /^\/(?:([a-z]{2})\/)?podcast\/(?:[^/]+\/)?id([1-9][0-9]{0,19})\/?$/.exec(link.pathname);
            if (!match) return { results: [] };
            const country = match[1] || 'us';
            const rows = await itunesResults('/lookup', { id: match[2], country });
            const item = rows.map(row => itunesShow(row, country)).find(show => show?.id === `podcast:itunes:${match[2]}`);
            if (!item) throw notFound('itunes');
            return { results: [item] };
        }
        const search = { term: limitQuery(query, 120), media: 'podcast', entity: 'podcast', limit: 20 };
        const rows = await itunesResults('/search', { ...search, country: 'cn' });
        if (rows.length) return { results: results('itunes', rows, row => itunesShow(row, 'cn')) };
        return { results: results('itunes', await itunesResults('/search', { ...search, country: 'us' }), row => itunesShow(row, 'us')) };
    }

    async function radioEpisodes(params, useBridge) {
        const source = arg(params, 'source'), kind = arg(params, 'kind', 'podcast');
        const url = arg(params, 'url'), page = arg(params, 'page', '1'), catalog = arg(params, 'catalog');
        const supported = source === 'ximalaya' ? ['podcast', 'audiobook'].includes(kind)
            : kind === 'podcast' && ['neodb', 'itunes'].includes(source);
        if (!supported || !/^[1-9][0-9]{0,3}$/.test(page)) {
            throw new LookupError(400, '电台单集查询参数不正确');
        }
        if (catalog && catalog !== source && !(catalog === 'feed' && source !== 'ximalaya')) {
            throw new LookupError(400, '电台单集查询参数不正确');
        }
        if (source === 'ximalaya' || catalog === 'feed' || useBridge && source === 'itunes' && !catalog) return null;
        if (source === 'neodb') {
            const reference = neoReference(url, ['podcast']);
            if (!reference) throw new LookupError(400, '请选择有效的 NeoDB 播客');
            const data = await getJson('neodb', endpoint(reference.origin, `/api${reference.path}/episode/`, { page }));
            const rows = data.data || data.episodes;
            if (!Array.isArray(rows)) throw invalid('neodb');
            const episodes = rows.flatMap(row => {
                const id = row?.uuid, title = plain(row?.title || row?.display_title, 500);
                if (typeof id !== 'string' || !/^[A-Za-z0-9]{1,22}$/.test(id) || !title) return [];
                const duration = row.length ?? row.duration;
                return [{ id, title, url: webUrl(row.link)?.href || `${reference.origin}/podcast/episode/${id}`,
                    audioUrl: webUrl(row.media_url)?.href || '', duration: Number.isInteger(duration) && duration >= 0 ? duration : null }];
            });
            const hasMore = Number(page) < Number(data.pages || 1);
            // NeoDB 可能只登记了频道和 RSS。首次取得空目录时，请查询服务读取频道的订阅源。
            if (useBridge && !catalog && !episodes.length && !hasMore) return null;
            return { episodes, hasMore, catalog: 'neodb' };
        }
        const link = webUrl(url);
        const match = link && ['podcasts.apple.com', 'itunes.apple.com'].includes(link.host)
            && /^\/(?:([a-z]{2})\/)?podcast\/(?:[^/]+\/)?id([1-9][0-9]{0,19})\/?$/.exec(link.pathname);
        if (!match) throw new LookupError(400, '请选择有效的 iTunes 节目');
        const rows = await itunesResults('/lookup', { id: match[2], country: match[1] || 'us', entity: 'podcastEpisode', limit: 200 });
        const episodes = rows.flatMap(row => {
            const id = identity(row?.trackId), title = plain(row?.trackName, 500), audio = webUrl(row?.episodeUrl);
            if (row?.kind !== 'podcast-episode' || identity(row.collectionId) !== match[2] || !/^[1-9][0-9]{0,19}$/.test(id) || !title || !audio) return [];
            const duration = row.trackTimeMillis;
            return [{ id, title, audioUrl: audio.href, url: webUrl(row.trackViewUrl)?.href || '',
                duration: Number.isInteger(duration) && duration >= 0 ? Math.floor(duration / 1000) : null }];
        });
        const end = Number(page) * 20;
        return { episodes: episodes.slice(end - 20, end), hasMore: end < episodes.length, catalog: 'itunes' };
    }

    const bilibiliHeaders = { Referer: 'https://www.bilibili.com/',
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36' };

    function bilibiliVideo(row, bvid) {
        const title = clean(row?.title, 500);
        if (!title || (row.bvid && row.bvid !== bvid)) throw invalid('bilibili');
        const image = webUrl(typeof row.pic === 'string' && row.pic.startsWith('//') ? 'https:' + row.pic : row.pic);
        const cover = image && /^(?:i[0-9]+\.hdslb\.com|archive\.biliimg\.com)$/.test(image.host)
            ? `https://${image.host}${image.pathname}${image.search}` : '';
        const result = { title, cover, duration: Number.isInteger(row.duration) && row.duration > 0 ? row.duration : null };
        const author = clean(row.owner?.name, 64);
        if (author) result.author = author;
        if (clean(row.desc, 20000)) result.description = clean(row.desc, 20000);
        return result;
    }

    async function bilibiliPage(bvid) {
        const url = `https://www.bilibili.com/video/${bvid}/`;
        const response = await fetchSource('bilibili', url, { headers: { ...bilibiliHeaders, Accept: 'text/html' } });
        const html = await readHtml('bilibili', response, 384 * 1024, true);
        const marker = /(?:window\.)?__INITIAL_STATE__\s*=\s*/.exec(html);
        if (marker) {
            let row;
            try { row = embeddedJson(html, marker.index + marker[0].length)?.videoData; } catch { /* Use the page metadata. */ }
            if (row?.bvid === bvid && clean(row.title, 500)) return bilibiliVideo(row, bvid);
        }
        const meta = {};
        const rewriter = new HTMLRewriter().on('meta[property]', { element(element) {
            const name = element.getAttribute('property');
            if (['og:title', 'og:description', 'og:image', 'og:url'].includes(name)) meta[name] = element.getAttribute('content');
        } });
        await inspectHtml(rewriter, html);
        const origin = webUrl(meta['og:url']);
        if (origin?.hostname !== 'www.bilibili.com' || origin.pathname.replace(/\/$/, '') !== `/video/${bvid}`) throw invalid('bilibili');
        return bilibiliVideo({ title: entityText(meta['og:title'] || ''), pic: meta['og:image'], desc: entityText(meta['og:description'] || '') }, bvid);
    }

    async function bilibiliDetails(params) {
        const bvid = arg(params, 'bvid');
        if (!/^BV[0-9A-Za-z]{10}$/.test(bvid)) throw new LookupError(400, '请填写有效的哔哩哔哩 BV 号');
        try {
            const response = await getJson('bilibili', endpoint('https://api.bilibili.com', '/x/web-interface/view', { bvid }),
                { headers: bilibiliHeaders });
            if ([-404, 62002, 62004].includes(response.code)) throw notFound('bilibili');
            if (response.code !== 0) throw invalid('bilibili');
            return bilibiliVideo(response.data, bvid);
        } catch (error) {
            if (error.status === 404 || error.status === 429) throw error;
            try { return await bilibiliPage(bvid); }
            catch { throw new LookupError(502, `已识别 ${bvid}，哔哩哔哩暂未返回可用的视频资料`); }
        }
    }

    const youtubeHosts = ['youtube.com', 'www.youtube.com', 'm.youtube.com', 'music.youtube.com'];
    const douyinHosts = ['douyin.com', 'www.douyin.com', 'm.douyin.com', 'iesdouyin.com', 'www.iesdouyin.com'];
    const shortDouyin = url => url?.host === 'v.douyin.com' && /^\/[a-zA-Z0-9_-]{2,40}\/?$/.test(url.pathname);
    const douyinId = url => url && douyinHosts.includes(url.host)
        ? /^\/(?:share\/)?video\/([0-9]{19})\/?$/.exec(url.pathname)?.[1] : undefined;

    function videoReference(input) {
        const error = '请填写哔哩哔哩链接、BV 号、抖音分享内容或 YouTube 视频链接';
        if (!input || Object.keys(input).length !== 1 || typeof input.url !== 'string' || !input.url || input.url.length > 1600) {
            throw new LookupError(400, error);
        }
        const matches = input.url.matchAll(/https?:\/\/[a-zA-Z0-9:/?#\[\]@!$&()*+,;=%._~-]+/gi);
        for (const [value] of matches) {
            const url = webUrl(value.replace(/[.,;!?)]+$/, ''));
            if (!url) continue;
            let id;
            if (url.host === 'youtu.be') id = /^\/([a-zA-Z0-9_-]{11})\/?$/.exec(url.pathname)?.[1];
            else if (youtubeHosts.includes(url.host)) {
                if (url.pathname === '/watch') {
                    const ids = url.searchParams.getAll('v');
                    if (ids.length === 1) id = ids[0];
                } else id = /^\/(?:shorts|live|embed)\/([a-zA-Z0-9_-]{11})\/?$/.exec(url.pathname)?.[1];
            }
            if (id && /^[a-zA-Z0-9_-]{11}$/.test(id)) return { source: 'youtube', id };
            id = douyinId(url);
            if (id) return { source: 'douyin', id };
            if (shortDouyin(url)) return { source: 'douyin', short: `https://v.douyin.com/${url.pathname.split('/')[1]}/` };
        }
        throw new LookupError(400, error);
    }

    async function resolveDouyinShort(url) {
        for (let count = 0; count < 2; count += 1) {
            const response = await fetchSource('douyin', url);
            const location = response.status >= 300 && response.status < 400 ? response.headers.get('Location') : null;
            await response.body?.cancel().catch(() => {});
            const target = webUrl(location, url);
            const id = douyinId(target);
            if (id) return id;
            if (!shortDouyin(target)) break;
            url = `https://v.douyin.com/${target.pathname.split('/')[1]}/`;
        }
        throw new LookupError(502, '无法打开抖音短链，请粘贴视频页链接重试');
    }

    function youtubeImage(value, id) {
        const image = webUrl(value);
        const match = image && /^\/vi(?:_webp)?\/([a-zA-Z0-9_-]{11})\/[a-zA-Z0-9_-]+\.(?:jpe?g|png|webp|avif)$/.exec(image.pathname);
        return match?.[1] === id && /^(?:i[0-9]?\.ytimg\.com|img\.youtube\.com)$/.test(image.host)
            ? `https://${image.host}${image.pathname}${image.search}` : '';
    }

    function durationIso(value) {
        const match = typeof value === 'string' && /^P(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?)?$/.exec(value);
        if (!match) return null;
        const seconds = Number(match[1] || 0) * 86400 + Number(match[2] || 0) * 3600 + Number(match[3] || 0) * 60 + Number(match[4] || 0);
        return seconds > 0 && seconds <= 86400 * 7 ? seconds : null;
    }

    async function youtubeDetails(id, key) {
        const url = `https://www.youtube.com/watch?v=${id}`;
        if (key) {
            const response = await getJson('youtube', endpoint('https://www.googleapis.com', '/youtube/v3/videos', {
                id, part: 'snippet,contentDetails', key,
            }));
            const item = list(response.items).find(row => row?.id === id);
            const title = clean(item?.snippet?.title, 500);
            if (!title) throw notFound('youtube');
            const images = item.snippet.thumbnails;
            const cover = ['maxres', 'standard', 'high', 'medium', 'default'].map(size => youtubeImage(images?.[size]?.url, id)).find(Boolean) || '';
            const result = { url, title, cover, duration: durationIso(item.contentDetails?.duration) };
            const description = clean(item.snippet.description, 20000);
            if (description) result.description = description;
            const author = clean(item.snippet.channelTitle, 64);
            if (author) result.author = author;
            if (!cover) result.warning = '已读取标题，可以补填封面图片链接';
            return result;
        }
        const response = await getJson('youtube', endpoint('https://www.youtube.com', '/oembed', { url, format: 'json' }));
        const title = clean(response.title, 500), cover = youtubeImage(response.thumbnail_url, id);
        if (!title) throw invalid('youtube');
        const result = { url, title, cover, duration: null };
        const author = clean(response.author_name, 64);
        if (author) result.author = author;
        if (!cover) result.warning = '已读取标题，可以补填封面图片链接';
        return result;
    }

    async function douyinShareDetails(id) {
        const origin = 'https://jingxuan.douyin.com';
        const path = `/m/video/${id}`;
        // The public mobile share page includes the video poster in its Open Graph metadata.
        const response = await fetchSource('douyin', origin + path, { headers: {
            Accept: 'text/html',
            'User-Agent': 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_6 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.6 Mobile/15E148 Safari/604.1',
        } });
        const html = await readHtml('douyin', response, 128 * 1024, true);
        const meta = {};
        await inspectHtml(new HTMLRewriter().on('meta', { element(element) {
            const property = element.getAttribute('property') || element.getAttribute('name');
            if (['og:type', 'og:url', 'og:title', 'og:image'].includes(property) && !meta[property]) {
                meta[property] = element.getAttribute('content');
            }
        } }), html);
        const canonical = webUrl(meta['og:url']);
        if (meta['og:type'] !== 'video' || canonical?.origin !== origin || canonical.pathname.replace(/\/$/, '') !== path) return null;
        const image = webUrl(entityText(meta['og:image'] || ''));
        const cover = image?.protocol === 'https:' && !image.port && image.pathname !== '/'
            && /^(?:[a-z0-9-]+\.)+(?:douyinpic\.com|douyinstatic\.com|byteimg\.com|pstatp\.com)$/.test(image.hostname)
            ? image.origin + image.pathname + image.search : '';
        const title = clean(entityText(meta['og:title'] || '').replace(/\s*-抖音精选$/, ''), 500);
        return { title, cover };
    }

    async function videoDetails(input, env, useBridge) {
        const reference = videoReference(input);
        const youtubeKey = clean(env.YOUTUBE_API_KEY, 256);
        if (useBridge && (reference.source !== 'youtube' || !youtubeKey)) return null;
        if (reference.source === 'youtube') {
            try { return await youtubeDetails(reference.id, youtubeKey); }
            catch (error) {
                if (useBridge) throw error;
                if (youtubeKey) {
                    try { return await youtubeDetails(reference.id, ''); } catch { /* Keep manual collection available. */ }
                }
                return { url: `https://www.youtube.com/watch?v=${reference.id}`, title: '', cover: '', duration: null,
                    warning: '暂时无法读取 YouTube 资料，可以手动收录' };
            }
        }
        const id = reference.id || await resolveDouyinShort(reference.short);
        const url = `https://www.douyin.com/video/${id}`;
        const api = endpoint('https://open.douyin.com', '/api/douyin/v1/video/get_iframe_by_video', { video_id: id });
        const [response, share] = await Promise.all([
            getJson('douyin', api).catch(() => null),
            douyinShareDetails(id).catch(() => null),
        ]);
        const caption = response?.err_no === 0 ? clean(response.data?.video_title, 20000) : '';
        const title = share?.title || clean(caption.split('\n', 1)[0], 500);
        const description = (caption.startsWith(title) ? caption.slice(title.length) : caption).trim();
        const cover = share?.cover || '';
        const result = { url, title, cover, duration: null };
        if (description) result.description = description;
        if (!title || !cover) result.warning = title ? '已从抖音读取标题，可以补填封面图片链接' : '暂时无法读取抖音资料，可以手动收录';
        return result;
    }

    function publicHost(url) {
        return url && !url.port && url.hostname.length <= 253
            && /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+(?:[a-z]{2,63}|xn--[a-z0-9-]{2,59})$/i.test(url.hostname)
            && !/\.(?:localhost|local|internal|lan|home|onion|test|invalid|example)$/i.test(url.hostname);
    }

    function publicIp(record) {
        if (record.type === 28) return /^[23][0-9a-f]{3}:/i.test(record.data) && !/^2001:(?:db8|0):/i.test(record.data);
        if (record.type !== 1 || typeof record.data !== 'string' || !/^\d{1,3}(?:\.\d{1,3}){3}$/.test(record.data)) return false;
        const octets = record.data.split('.').map(Number);
        const [a, b, c] = octets;
        return octets.every(part => part <= 255) && a > 0 && a < 224 && ![10, 127].includes(a)
            && !(a === 100 && b >= 64 && b <= 127) && !(a === 169 && b === 254)
            && !(a === 172 && b >= 16 && b <= 31) && !(a === 192 && (b === 168 || (b === 0 && [0, 2].includes(c))))
            && !(a === 198 && (b === 18 || b === 19 || (b === 51 && c === 100))) && !(a === 203 && b === 0 && c === 113);
    }

    async function verifyPublicHost(url) {
        if (!publicHost(url)) throw new LookupError(400, '仅支持抓取公开网站');
        const request = type => getJson('dns', endpoint('https://cloudflare-dns.com', '/dns-query', { name: url.hostname, type }),
            { headers: { Accept: 'application/dns-json' } });
        const replies = await Promise.all([request('A'), request('AAAA')]);
        const records = replies.filter(reply => reply.Status === 0).flatMap(reply => list(reply.Answer))
            .filter(answer => answer?.type === 1 || answer?.type === 28);
        if (!records.length || records.some(record => !publicIp(record))) throw new LookupError(400, '仅支持抓取公开网站');
    }

    async function publicHtml(initial) {
        let url = initial;
        for (let redirects = 0; redirects < 4; redirects += 1) {
            await verifyPublicHost(url);
            const response = await fetchSource('website', url, { headers: { Accept: 'text/html, application/xhtml+xml' } });
            const location = response.status >= 300 && response.status < 400 ? response.headers.get('Location') : null;
            if (!location) {
                if (!response.ok) {
                    await response.body?.cancel().catch(() => {});
                    const status = response.status;
                    if (status === 401 || status === 403) throw new LookupError(status, '抓取请求被拒绝（HTTP ' + status + '），可以手动填写网站资料。');
                    if (status === 429) throw new LookupError(status, '抓取请求被限流（HTTP 429），请稍后重试。');
                    throw new LookupError(status, '未能读取网页（HTTP ' + status + '），可稍后重试或手动填写。');
                }
                return { url, html: await readHtml('website', response, 128 * 1024, true) };
            }
            await response.body?.cancel().catch(() => {});
            url = webUrl(location, url);
        }
        throw new LookupError(502, '网站重定向次数过多');
    }

    async function websiteMetadata(input) {
        const value = typeof input?.url === 'string' ? input.url.trim() : '';
        const initial = value && webUrl(value.includes('://') ? value : 'https://' + value);
        if (!publicHost(initial)) throw new LookupError(400, '请填写有效的公开网站地址');
        let page, warning;
        try { page = await publicHtml(initial); }
        catch (error) {
            if (error instanceof LookupError && error.status === 400) throw error;
            if (error?.status === 504 || ['TimeoutError', 'AbortError'].includes(error?.name)) {
                warning = '读取网站超时，可稍后重试或手动填写。';
            } else {
                warning = error instanceof LookupError ? error.message : '未能读取网站信息，可稍后重试或手动填写。';
            }
        }
        const url = page?.url || initial;
        const googleIcon = endpoint('https://www.google.com', '/s2/favicons', { sz: 128, domain: url.hostname }).href;
        let title = '', socialTitle = '', description = '', icon = '', vector = '';
        if (page) {
            const rewriter = new HTMLRewriter()
                .on('title', { text(chunk) { title += chunk.text; } })
                .on('meta', { element(element) {
                    const name = (element.getAttribute('name') || element.getAttribute('property') || '').toLowerCase();
                    const value = element.getAttribute('content') || '';
                    if (name === 'og:title') socialTitle = value;
                    if (['description', 'og:description'].includes(name) && value.trim()) description = value;
                } })
                .on('link[rel]', { element(element) {
                    const names = element.getAttribute('rel').toLowerCase().split(/\s+/);
                    if (vector || !names.some(name => ['icon', 'apple-touch-icon'].includes(name))) return;
                    const candidate = webUrl(entityText(element.getAttribute('href') || '').trim(), url);
                    if (!publicHost(candidate)) return;
                    const mime = (element.getAttribute('type') || '').split(';', 1)[0].trim().toLowerCase();
                    if (mime === 'image/svg+xml' || candidate.pathname.toLowerCase().endsWith('.svg')) vector = candidate.href;
                    else if (!icon) icon = candidate.href;
                } });
            await inspectHtml(rewriter, page.html);
        }
        return { title: clean(entityText(title).replace(/\s+/g, ' '), 200) || clean(entityText(socialTitle), 200) || url.hostname.slice(0, 200),
            description: clean(entityText(description), 2000), icon_url: vector || icon
                || (page ? new URL('/favicon.ico', url).href : googleIcon), google_icon: googleIcon, fetched: Boolean(page),
            ...(warning ? { warning } : {}) };
    }

    async function lookup(path, params, input, env, useBridge) {
        const [, , group, source, action] = path.split('/');
        if (group === 'space') return websiteMetadata(input);
        if (source === 'ytdlp') return videoDetails(input, env, useBridge);
        if (source === 'spotify') return spotifySearch(params, env);
        if (source === 'radio') return action === 'episodes' ? radioEpisodes(params, useBridge) : radioSearch(params);
        if (source === 'bilibili') return bilibiliDetails(params);
        if (source === 'musicdl') return null;
        return workSource(source, action, params, env);
    }

    return { LookupError, lookup };
})();
