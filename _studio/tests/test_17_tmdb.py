"""TMDB 接入回归：固定上游、凭据隔离、封面选择、本地与 Worker 一致性和 CMS 保留。"""

import copy
import http.client
import io
import json
import os
import tempfile
import threading
import urllib.error
from unittest import mock

from .sandbox import SandboxTestCase, routes, cms
from .node_runtime import NodeTestCase, MOCK_KV
from services import tmdb, cms_nodes, cms_store


MOVIE = {
    'id': 42, 'title': '测试电影', 'original_title': 'Test Film', 'overview': '测试简介',
    'release_date': '2020-01-02', 'runtime': 100, 'poster_path': '/poster.jpg',
    'genres': [{'id': 1, 'name': '剧情'}], 'production_countries': [{'name': '测试地区', 'iso_3166_1': 'US'}],
}
IMAGES = {
    'posters': [{'file_path': '/poster.jpg', 'width': 1000, 'height': 1500, 'iso_639_1': 'zh'},
                {'file_path': '/english.png', 'width': 800, 'height': 1200, 'iso_639_1': 'en'},
                {'file_path': '//evil.example/image.jpg', 'width': 800, 'height': 1200}],
    'backdrops': [{'file_path': '/wide.jpg', 'width': 1920, 'height': 1080, 'iso_639_1': None}],
}
CONFIGURATION = {'images': {'secure_base_url': 'https://image.tmdb.org/t/p/',
                           'poster_sizes': ['w92', 'w500', 'original'],
                           'backdrop_sizes': ['w300', 'w780', 'original']}}
SEARCH = {'page': 1, 'total_pages': 2, 'total_results': 21,
          'results': [{**MOVIE, 'media_type': 'movie'}, {'id': 8, 'media_type': 'person', 'name': '忽略演员'}]}


def response_fixture(path, params=None):
    if path.endswith('/images'):
        return copy.deepcopy(IMAGES)
    if path == '/configuration':
        return copy.deepcopy(CONFIGURATION)
    if path.startswith('/search/'):
        return copy.deepcopy(SEARCH)
    if path.startswith('/tv/'):
        return {**copy.deepcopy(MOVIE), 'name': '测试剧集', 'original_name': 'Test Show',
                'first_air_date': '2021-01-01', 'episode_run_time': [45]}
    return copy.deepcopy(MOVIE)


def metadata():
    with mock.patch.object(tmdb, '_request', side_effect=response_fixture):
        return tmdb.details({'type': ['movie'], 'id': ['42']})['item']


class Test17_Tmdb(SandboxTestCase):
    def test_not_configured_is_actionable_and_status_does_not_expose_token(self):
        with mock.patch.dict(os.environ, {tmdb.TOKEN_ENV: ''}):
            code, result = self.call_get('/api/tmdb/search', {'query': ['测试']})
            self.assertEqual((code, result['code']), (503, 'tmdb_not_configured'))
        with mock.patch.dict(os.environ, {tmdb.TOKEN_ENV: 'private-test-token'}):
            code, result = self.call_get('/api/tmdb/status')
            self.assertEqual((code, result['configured']), (200, True))
            self.assertNotIn('private-test-token', json.dumps(result))
        self.assertFalse(routes.ROUTES['GET']['/api/tmdb/details'].locked)

    def test_input_validation_never_sends_arbitrary_urls_or_duplicate_parameters(self):
        queries = [
            {'url': ['https://evil.example/movie/42']},
            {'url': ['https://www.themoviedb.org@evil.example/movie/42']},
            {'url': ['https://www.themoviedb.org/movie/42/images']},
            {'type': ['person'], 'id': ['42']}, {'type': ['movie'], 'id': ['../42']},
            {'type': ['movie'], 'id': ['42', '43']},
            {'type': ['movie'], 'id': ['42'], 'language': ['zh-CN&api_key=bad']},
        ]
        with mock.patch.object(tmdb, '_request') as request:
            for query in queries:
                self.assertEqual(self.call_get('/api/tmdb/details', query)[0], 400, query)
            self.assertEqual(self.call_get('/api/tmdb/search', {'query': ['x'], 'page': ['501']})[0], 400)
            request.assert_not_called()

    def test_search_and_details_keep_one_main_item_and_all_cover_candidates(self):
        with mock.patch.object(tmdb, '_request', side_effect=response_fixture) as request:
            code, search = self.call_get('/api/tmdb/search', {'query': ['测试电影']})
            self.assertEqual(code, 200)
            self.assertEqual([item['mediaType'] for item in search['results']], ['movie'])
            self.assertEqual(search['totalPages'], 2)
            code, detail = self.call_get('/api/tmdb/details', {'url': ['https://www.themoviedb.org/movie/42-test']})
            self.assertEqual(code, 200)
            self.assertEqual(detail['item']['title'], '测试电影')
            self.assertEqual(detail['item']['cover']['filePath'], '/poster.jpg')
            self.assertEqual([cover['kind'] for cover in detail['covers']], ['poster', 'poster', 'backdrop'])
            self.assertEqual(detail['covers'][2]['variants'][1]['size'], 'w780')
            self.assertEqual(request.call_args_list[-2], mock.call('/movie/42/images'))
            self.assertNotIn('episodes', detail['item'])
            code, show = self.call_get('/api/tmdb/details', {'type': ['tv'], 'id': ['42']})
            self.assertEqual((code, show['item']['title'], show['item']['duration']), (200, '测试剧集', 45))

    def test_http_transport_uses_bearer_timeout_bounded_body_and_sanitized_errors(self):
        opener = mock.Mock()
        opener.open.return_value = io.BytesIO(json.dumps(MOVIE).encode())
        with (mock.patch.dict(os.environ, {tmdb.TOKEN_ENV: 'private-test-token'}),
              mock.patch.object(tmdb, '_endpoints', tmdb.EndpointFailover(tmdb.API_ROOT, tmdb.FALLBACK_API_ROOT)),
              mock.patch.object(tmdb.urllib.request, 'build_opener', return_value=opener)):
            self.assertEqual(tmdb._request('/movie/42')['id'], 42)
            args, kwargs = opener.open.call_args
            self.assertEqual(args[0].get_header('Authorization'), 'Bearer private-test-token')
            self.assertNotIn('private-test-token', args[0].full_url)
            self.assertEqual(kwargs['timeout'], 6)
            for status, expected in [(401, 502), (403, 502), (404, 404), (429, 429), (500, 502), (302, 502)]:
                opener.open.side_effect = urllib.error.HTTPError(
                    'https://api.themoviedb.org', status, 'private-test-token', {}, io.BytesIO(b'private-test-token'))
                before = opener.open.call_count
                code, result = self.call_get('/api/tmdb/details', {'type': ['movie'], 'id': ['42']})
                self.assertEqual(code, expected)
                self.assertEqual(opener.open.call_count - before, 1 if status in (401, 403, 404) else 2)
                self.assertNotIn('private-test-token', json.dumps(result))
            opener.open.side_effect = urllib.error.URLError(TimeoutError())
            self.assertEqual(self.call_get('/api/tmdb/search', {'query': ['x']})[0], 504)
            opener.open.side_effect = None
            opener.open.return_value = io.BytesIO(b'x' * (tmdb.MAX_RESPONSE_BYTES + 1))
            code, result = self.call_get('/api/tmdb/search', {'query': ['x']})
            self.assertEqual((code, result['code']), (502, 'tmdb_invalid_response'))

            opener.open.reset_mock()
            movie = json.dumps(MOVIE).encode()
            opener.open.side_effect = [TimeoutError(), io.BytesIO(movie), io.BytesIO(movie)]
            self.assertEqual(tmdb._request('/movie/42')['id'], 42)
            self.assertEqual(tmdb._request('/movie/42')['id'], 42)
            self.assertEqual([call.args[0].full_url for call in opener.open.call_args_list], [
                tmdb.API_ROOT + '/movie/42', tmdb.FALLBACK_API_ROOT + '/movie/42', tmdb.FALLBACK_API_ROOT + '/movie/42',
            ])

    def test_save_preserves_custom_title_cover_and_inline_markdown(self):
        self.add_node('film', '自定义标题', module='videos')
        self.cms('update', {'id': 'film', 'data': {'coverImage': 'photos/images/filmcovers/own.png',
                                                  'content': '自己的笔记'}}, module='videos')
        original = self.fetch_tree('videos')['root'][0]
        source = metadata()
        source['cover'].update(filePath='/wide.jpg', kind='backdrop', size='w780', previewSize='w300', width=1920, height=1080)
        for _ in range(2):
            self.assertEqual(self.cms('update', {'id': 'film', 'data': {'tmdb': source}}, module='videos')[0], 200)
        saved = self.fetch_tree('videos')['root'][0]
        self.assertEqual(saved['tmdb'], source)
        self.assertEqual((saved['title'], saved['coverImage']),
                         (original['title'], original['coverImage']))
        self.assertEqual(saved['content'], '测试简介\n\n自己的笔记')
        self.assertEqual(self.cms('update', {'id': 'film', 'data': {'coverImage': None}}, module='videos')[0], 200)
        self.assertEqual(self.fetch_tree('videos')['root'][0]['tmdb'], source)

    def test_source_metadata_rejects_secret_fields_and_unsafe_cover_paths_atomically(self):
        self.add_node('film', '保留标题', module='videos')
        before = self.fetch_tree('videos')
        for change in ({'token': 'secret'}, {'cover': {'url': 'http://127.0.0.1/private'}},
                       {'id': True}, {'url': 'https://evil.example'}):
            source = {**metadata(), **change}
            code, _ = self.cms('update', {'id': 'film', 'data': {'title': '不应写入', 'tmdb': source}}, module='videos')
            self.assertEqual(code, 400)
            self.assertEqual(self.fetch_tree('videos'), before)

    def test_missing_images_and_invalid_upstream_metadata(self):
        def without_images(path, params=None):
            return {'posters': [], 'backdrops': []} if path.endswith('/images') else response_fixture(path, params)
        with mock.patch.object(tmdb, '_request', side_effect=without_images):
            code, value = self.call_get('/api/tmdb/details', {'type': ['movie'], 'id': ['42']})
            self.assertEqual((code, value['item']['cover'], value['covers']), (200, None, []))
        for bad in ({'runtime': -1}, {'id': True}, {'genres': [{'name': 17}]}, {'title': ['wrong']}):
            def malformed(path, params=None):
                value = response_fixture(path, params)
                return {**value, **bad} if path == '/movie/42' else value
            with mock.patch.object(tmdb, '_request', side_effect=malformed):
                code, value = self.call_get('/api/tmdb/details', {'type': ['movie'], 'id': ['42']})
                self.assertEqual((code, value['code']), (502, 'tmdb_invalid_response'))

    def test_http_tmdb_status_requires_the_local_session_token(self):
        import server
        httpd = server.LocalServer(0, server.Handler)
        thread = threading.Thread(target=httpd.serve_forever, kwargs={'poll_interval': 0.01}, daemon=True)
        thread.start()
        try:
            with (mock.patch.dict(os.environ, {tmdb.TOKEN_ENV: ''}),
                  mock.patch.object(server, 'routes', routes)):
                for headers, expected in (({}, 403), ({'X-MAERS-Token': 'wrong'}, 403),
                                          ({'X-MAERS-Token': httpd.session_token}, 200)):
                    connection = http.client.HTTPConnection(*httpd.server_address, timeout=3)
                    try:
                        connection.request('GET', '/api/tmdb/status', headers=headers)
                        response = connection.getresponse()
                        self.assertEqual(response.status, expected, response.read().decode())
                    finally:
                        connection.close()
        finally:
            httpd.shutdown()
            httpd.server_close()
            thread.join(timeout=2)


class Test17_TmdbWorker(NodeTestCase):
    def test_worker_lookup_auth_candidates_and_error_contract_match_python(self):
        with mock.patch.object(tmdb, '_request', side_effect=response_fixture):
            expected = tmdb.handle('details', {'type': ['movie'], 'id': ['42']})[1]
        fixtures = {'/3/movie/42': MOVIE, '/3/movie/42/images': IMAGES, '/3/configuration': CONFIGURATION,
                    '/3/search/multi': SEARCH}
        self.run_node_esm('const fixtures=' + json.dumps(fixtures) + ';\nconst expected=' + json.dumps(expected) + ';\n' + r"""
        const {default:worker}=await import('./_studio/worker/cloudflare-worker-sync.js');
        let mode='ok', calls=[];
        globalThis.fetch=async(input,options)=>{
            const url=new URL(input);calls.push({url,options});
            assert.ok(['https://api.themoviedb.org','https://api.tmdb.org'].includes(url.origin));
            assert.equal(options.headers.Authorization,'Bearer private-test-token');
            assert.equal(options.redirect,'manual');
            if(mode==='failover' && url.hostname==='api.themoviedb.org')return new Response('',{status:503});
            if(mode==='timeout')throw new DOMException('secret','TimeoutError');
            if(mode==='invalid')return new Response('not JSON');
            if(mode==='oversize')return new Response('x'.repeat(4*1024*1024+1));
            if(mode!=='ok' && mode!=='failover')return new Response('private-test-token',{status:Number(mode)});
            return Response.json(fixtures[url.pathname]);
        };
        const env={SECRET_KEY:'sync-test',TMDB_READ_ACCESS_TOKEN:'private-test-token'};
        const call=(path,settings=env,headers={'x-sync-key':'sync-test'})=>worker.fetch(new Request('https://relay.example'+path,{headers}),settings,{});
        assert.equal((await call('/api/drafts/lookup/tmdb/details?type=movie&id=42',env,{})).status,401);
        assert.equal(calls.length,0);
        assert.equal((await call('/api/drafts/lookup/tmdb/search?query=test',{SECRET_KEY:'sync-test'})).status,503);
        assert.deepEqual(await (await call('/api/drafts/lookup/tmdb/details?type=movie&id=42')).json(),expected);
        assert.equal(calls.find(call=>call.url.pathname.endsWith('/images')).url.search,'');
        const status=await (await call('/api/drafts/lookup/tmdb/status')).json();
        assert.equal(status.configured,true);assert.ok(!JSON.stringify(status).includes('private-test-token'));
        const search=await (await call('/api/drafts/lookup/tmdb/search?query=test')).json();
        assert.equal(search.results.length,1);assert.equal(search.results[0].mediaType,'movie');
        mode='failover';const before=calls.length;
        assert.equal((await call('/api/drafts/lookup/tmdb/search?query=test')).status,200);
        assert.deepEqual(calls.slice(before).map(call=>call.url.hostname),['api.themoviedb.org','api.tmdb.org']);
        for(const path of ['/api/drafts/lookup/tmdb/details?url=https://evil.example/movie/42',
            '/api/drafts/lookup/tmdb/details?type=movie&id=42&id=43','/api/drafts/lookup/tmdb/search?query=test&page=501']) {
            const count=calls.length;assert.equal((await call(path)).status,400);assert.equal(calls.length,count);
        }
        for(const [fixture,status,code] of [['401',502,'tmdb_auth_failed'],['404',404,'tmdb_not_found'],
            ['429',429,'tmdb_rate_limited'],['500',502,'tmdb_unavailable'],['302',502,'tmdb_unavailable'],
            ['timeout',504,'tmdb_timeout'],['invalid',502,'tmdb_invalid_response'],['oversize',502,'tmdb_invalid_response']]) {
            mode=fixture;const response=await call('/api/drafts/lookup/tmdb/search?query=test');
            assert.equal(response.status,status);const data=await response.json();assert.equal(data.code,code);
            assert.ok(!JSON.stringify(data).includes('private-test-token'));
        }
        """)

    def test_cloud_draft_keeps_chosen_cover_and_custom_fields_without_local_backend(self):
        self.run_node_esm('const source=' + json.dumps(metadata()) + ';\n' + MOCK_KV + r"""
        const {default:worker}=await import('./_studio/worker/cloudflare-worker-sync.js');
        const kv=memoryKV(),env={SECRET_KEY:'sync-test',MAERS_SYNC_KV:kv};
        const payload={module:'studio-cloud',action:'save',requestId:crypto.randomUUID(),timestamp:Date.now(),
            data:{scope:'videos',id:'film',create:true,previous:null,changes:{title:'custom',coverImage:'photos/images/filmcovers/own.png',tmdb:source}}};
        const response=await worker.fetch(new Request('https://relay.example/api/drafts/push',{
            method:'POST',headers:{'x-sync-key':'sync-test','Content-Type':'application/json'},body:JSON.stringify(payload)}),env,{});
        assert.equal(response.status,200);
        const result=await response.json(),stored=await kv.get('sync_request_'+result.id,'json');
        assert.deepEqual(stored,payload);
        """)

    def test_viewing_export_preserves_custom_content_and_uses_only_safe_source_covers(self):
        with tempfile.TemporaryDirectory(prefix='maers_tmdb_viewer_') as root:
            self.run_node_esm('const root=' + json.dumps(root) + ';\nconst source=' + json.dumps(metadata()) + ';\n' + r"""
            const {mkdirSync,writeFileSync}=await import('node:fs');
            const {join}=await import('node:path');
            const {librarySource,tmdbPoster}=await import('./frontend/tooling/library-source.ts');
            const {catalogSourceUrl}=await import('./frontend/src/lib/catalog-source.ts');
            const node={id:'a',type:'note',title:'自定义标题',tags:[],content:'',coverImage:null,tmdb:source};
            const poster=tmdbPoster(node);
            assert.equal(poster.src,'https://image.tmdb.org/t/p/original/poster.jpg');
            assert.equal(poster.thumb,'https://image.tmdb.org/t/p/w92/poster.jpg');
            assert.equal(tmdbPoster({...node,coverImage:'photos/images/filmcovers/own.png'}),null);
            assert.equal(tmdbPoster({...node,tmdb:{...source,cover:{...source.cover,filePath:'//evil.example/p.png'}}}),null);
            assert.equal(tmdbPoster({...node,tmdb:{...source,cover:{...source.cover,size:'../private'}}}),null);
            mkdirSync(join(root,'data'),{recursive:true});
            writeFileSync(join(root,'data','music-data.json'),'[]');writeFileSync(join(root,'data','photos-data.json'),'{}');
            writeFileSync(join(root,'data','videos-tree.json'),JSON.stringify({root:[node,
                {...node,id:'b',title:'手动改名',content:'# 自己的简介\n自己的正文',coverImage:'photos/images/filmcovers/own.png'},
                {...node,id:'cleared',content:'',customBodySaved:true}]}));
            const coverUrl='https://ludoteca.dev/portadas/portal-2-v-a5d53473.webp';
            const cover={src:coverUrl,thumb:coverUrl,width:null,height:null};
            const ludoteca={provider:'ludoteca',id:'LDT-9',title:'Portal 2',authors:['Valve'],
                date:'2011-04-18',overview:'来源简介',platforms:['Windows'],cover};
            const game={id:'game',type:'note',title:'传送门 2',tags:['解谜'],catalogSource:ludoteca};
            const customCover='https://neodb.social/m/game/2025/own.webp';
            const steamCover='https://shared.akamai.steamstatic.com/store_item_assets/steam/apps/620/library_600x900.jpg?t=1234';
            const steam={...ludoteca,provider:'steam',id:'620',cover:{...cover,src:steamCover,thumb:steamCover}};
            writeFileSync(join(root,'data','games-tree.json'),JSON.stringify({root:[game,
                {...game,id:'mixed',coverImage:customCover},{...game,id:'steam',catalogSource:steam}]}));
            const bookCover={...cover,src:'https://img3.doubanio.com/view/subject/l/public/sample.webp',
                thumb:'https://img3.doubanio.com/view/subject/s/public/sample.jpg'};
            const book={provider:'douban',id:'2567698',title:'示例书',authors:['作者'],date:'2008-01',
                publisher:'出版社',isbn:'9787536692930',overview:'来源简介',cover:bookCover};
            writeFileSync(join(root,'data','literature-tree.json'),JSON.stringify({root:[
                {id:'book',type:'note',title:'自定义书名',tags:[],catalogSource:book}]}));
            writeFileSync(join(root,'data','spotify-tracks.json'),JSON.stringify([{id:'legacy',title:'旧曲目'}]));
            const song={id:'netease:123',title:'单曲',artist:'歌手',album:'专辑',cover:'https://p1.music.126.net/example=/123.jpg',duration:195};
            const tagged={...song,id:'netease:456',tags:['轻音乐']};
            writeFileSync(join(root,'data','musicdl-tracks.json'),JSON.stringify([song, tagged,
                {...song,id:'netease:345',cover:'https://example.org/cover.jpg'}]));
            mkdirSync(join(root,'data','tags'),{recursive:true});
            writeFileSync(join(root,'data','tags','cms-musicdl-tag-categories.json'),JSON.stringify([{name:'风格',tags:['轻音乐','私密']}]));
            const emitted=[],plugin=librarySource(root);
            plugin.generateBundle.call({emitFile:value=>emitted.push(value)});
            const films=JSON.parse(emitted.find(asset=>asset.fileName==='library/videos.json').source).films;
            assert.equal(films.length,3);assert.equal(films[0].title,'自定义标题');
            assert.equal(films[0].customMarkdown,'测试简介');assert.equal(films[0].poster.src,poster.src);
            assert.equal(films[0].tmdbUrl,'https://www.themoviedb.org/movie/42');
            assert.deepEqual(films[0].tags,[]);
            assert.equal(films[1].title,'手动改名');
            assert.equal(films[1].customMarkdown,'测试简介\n\n# 自己的简介\n自己的正文');
            assert.equal(films.find(film=>film.id==='cleared').customMarkdown,'');
            assert.equal(films[1].poster,null);
            const games=JSON.parse(emitted.find(asset=>asset.fileName==='library/games.json').source).works;
            assert.deepEqual(games[0].catalogSource,ludoteca);
            assert.deepEqual(games[0].poster,cover);
            assert.equal(catalogSourceUrl(games[0].catalogSource),'https://ludoteca.dev/id/LDT-9');
            assert.equal(games[1].poster.src,customCover);
            assert.equal(games[1].catalogSource.overview,ludoteca.overview);
            assert.deepEqual(games[1].tags,['解谜']);
            assert.deepEqual(games[2].catalogSource,steam);
            assert.equal(games[2].poster.src,steamCover);
            assert.equal(catalogSourceUrl(games[2].catalogSource),'https://store.steampowered.com/app/620/');
            const books=JSON.parse(emitted.find(asset=>asset.fileName==='library/literature.json').source).works;
            assert.equal(books[0].title,'自定义书名');
            assert.deepEqual(books[0].catalogSource,book);
            assert.deepEqual(books[0].poster,bookCover);
            assert.equal(catalogSourceUrl(books[0].catalogSource),'https://book.douban.com/subject/2567698/');
            assert.equal(emitted.some(asset=>asset.fileName==='library/spotify.json'),false);
            const audio=JSON.parse(emitted.find(asset=>asset.fileName==='library/musicdl-tracks.json').source);
            assert.deepEqual(audio.tracks,[song,tagged]);
            assert.deepEqual(audio.tagCategories,[{name:'风格',tags:['轻音乐']}]);
            """, node_args=('--experimental-strip-types',))
