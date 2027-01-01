"""影视、书单和游戏的来源查询及本地关联回归。"""
import io
import json
from pathlib import Path
from unittest import mock
from urllib.error import HTTPError
from urllib.parse import parse_qs, urlsplit

from services import douban_books, work_catalog
from .helpers import make_test_png_bytes
from .sandbox import SandboxTestCase


class Test18_WorkCatalog(SandboxTestCase):
    def test_douban_search_isbn_details_and_save(self):
        route = '/api/catalog/douban'
        url = 'https://book.douban.com/subject/2567698/'
        cover = 'https://img3.doubanio.com/view/subject/s/public/sample.jpg'
        original = 'https://img3.doubanio.com/view/subject/l/public/sample.webp'
        page = f'''
            <meta property="og:title" content="示例书">
            <meta property="book:author" content="甲 &amp; 乙">
            <meta property="book:isbn" content="9787536692930">
            <meta property="og:image" content="{original}">
            <div id="mainpic"><a><img src="{cover}"></a></div>
            <div id="info"><span>出版社:</span> 示例出版社<br><span>出版时间:</span> 2008-1</div>
            <div id="link-report"><div class="intro"><p>简短简介（展开全部）</p></div>
              <span class="all hidden"><div class="intro"><p>第一段完整简介。</p><p>第二段完整简介。</p></div></span>
            </div><div class="intro"><p>作者简介与书目简介互不混用。</p></div>
        '''
        candidates = {'items': [
            {'tpl_name': 'search_subject', 'id': 2567698, 'title': '示例书',
             'abstract': '甲 / 示例出版社 / 2008-1 / 23.00元', 'cover_url': cover},
            {'tpl_name': 'search_subject', 'id': 2567698, 'title': '重复'},
        ]}
        with mock.patch.object(douban_books, '_html', side_effect=[
                ('window.__DATA__ = ' + json.dumps(candidates) + ';', douban_books.SEARCH_URL),
                (page, url), (page, url)]) as read:
            status, result = self.call_get(route + '/search', {'query': ['示例书']})
            self.assertEqual(status, 200)
            match, = result['results']
            self.assertEqual((match['id'], match['date'], match['publisher']), ('2567698', '2008-01', '示例出版社'))
            self.assertEqual(match['cover']['thumb'], cover)
            self.assertEqual(parse_qs(urlsplit(read.call_args.args[0]).query)['search_text'], ['示例书'])

            status, result = self.call_get(route + '/search', {'query': ['7-5366-9293-5']})
            self.assertEqual(status, 200)
            exact, = result['results']
            self.assertEqual(exact['isbn'], '9787536692930')
            self.assertEqual(read.call_args.args[0], 'https://book.douban.com/isbn/9787536692930/')

            self.assertEqual(self.call_get(route + '/details', {'url': [url.replace('.com', '.com.example.net')]})[0], 400)
            status, result = self.call_get(route + '/details', {'url': [url + '?from=search']})
            self.assertEqual(status, 200)
            item = result['item']
            self.assertEqual(item, exact)
            self.assertEqual(item['date'], '2008-01')
            self.assertEqual(item['authors'], ['甲 & 乙'])
            self.assertEqual(item['overview'], '第一段完整简介。\n\n第二段完整简介。')
            self.assertEqual(result['covers'][0]['src'], original)
            self.assertEqual(result['covers'][0]['thumb'], cover)
            self.assertEqual(read.call_count, 3)

        body = {'id': 'douban-book', 'create': True, 'title': item['title'], 'item': item,
                'coverMode': 'source', 'previous': None}
        with mock.patch.object(douban_books, 'cover_image', return_value=('image/png', make_test_png_bytes())) as download:
            self.assertEqual(self.call_post(route + '/save', body=body)[0], 200)
            download.assert_called_once_with(original)
        saved = self.fetch_tree('literature')['root'][0]
        self.assertEqual(saved['catalogSource'], item)
        self.assertTrue(saved['coverImage'].startswith('photos/images/literaturecovers/'))

        neodb_cover = 'https://neodb.social/m/book/sample.jpg'
        wrong_source = {**item, 'cover': {**item['cover'], 'src': neodb_cover, 'thumb': neodb_cover}}
        self.assertEqual(self.call_post(route + '/save', body={**body, 'item': wrong_source})[0], 400)

    def test_removed_ludoteca_leaves_saved_games_available(self):
        route = '/api/catalog/ludoteca'
        for action in ('search', 'details'):
            self.assertEqual(self.call_get(f'{route}/{action}')[0], 404)
        for action in ('test', 'save'):
            self.assertEqual(self.call_post(f'{route}/{action}')[0], 404)
        cover = 'https://ludoteca.dev/portadas/portal-2-v-a5d53473.webp'
        item = {'provider': 'ludoteca', 'id': 'LDT-9', 'title': 'Portal 2', 'date': '2011-04-18',
                'authors': ['Valve'], 'platforms': ['Windows'], 'overview': 'Game overview',
                'cover': {'thumb': cover, 'src': cover, 'width': None, 'height': None}}
        node = {'id': 'legacy-game', 'title': '传送门 2', 'type': 'note', 'catalogSource': item, 'tags': []}
        Path(self.data_path('games-tree.json')).write_text(json.dumps({'root': [node]}), encoding='utf-8')
        work_catalog.validate_source(item, 'games')
        self.assertEqual(self.fetch_tree('games')['root'][0]['catalogSource'], item)

    def test_neodb_uses_the_collection_catalog_and_saves_source_metadata(self):
        route = '/api/catalog/neodb'
        cover = 'https://neodb.social/m/item/2026/11/cover.jpg'
        common = {'title': '示例资料', 'description': '来源简介', 'cover_image_url': cover, 'uuid': 'NeoDBExample'}
        foreign_album = {**common, 'uuid': 'ForeignAlbum', 'url': '/album/ForeignAlbum'}
        samples = (
            ('videos', 'movie,tv', '/tv/season/NeoDBExample',
             {'director': ['导演'], 'genre': ['悬疑'], 'length': 2700}, {'mediaType': 'tv', 'authors': ['导演'], 'duration': 45}),
            ('literature', 'book', '/book/NeoDBExample',
             {'author': ['作者'], 'publisher': ['出版社'], 'pub_year': 2008, 'isbn': '978-7536692930'},
             {'authors': ['作者'], 'publisher': '出版社', 'isbn': '9787536692930', 'date': '2008'}),
            ('games', 'game', '/game/NeoDBExample', {'developer': ['开发商'], 'platform': ['PC']},
             {'authors': ['开发商'], 'platforms': ['PC']}),
        )
        for module, category, path, metadata, expected in samples:
            with self.subTest(module=module):
                row = {**common, **metadata, 'url': path}
                url = 'https://neodb.social' + path
                scope = {'module': [module]}
                with mock.patch.object(work_catalog, 'read_json', side_effect=[{'data': [row, foreign_album]}, row, {'data': [row]}]) as transport:
                    status, result = self.call_get(route + '/search', {**scope, 'query': ['示例']})
                    self.assertEqual(status, 200)
                    item, = result['results']
                    self.assertEqual({key: item[key] for key in expected}, expected)
                    self.assertEqual(item['url'], url)
                    self.assertEqual(item['cover']['src'], cover)
                    self.assertEqual(parse_qs(urlsplit(transport.call_args.args[0].full_url).query), {'category': [category], 'query': ['示例']})
                    self.assertIsNone(transport.call_args.args[0].get_header('Authorization'))
                    self.assertEqual(self.call_get(route + '/details', {**scope, 'url': [url + '?from=share']}),
                                     (200, {'item': item, 'covers': [item['cover']]}))
                    self.assertEqual(transport.call_args.args[0].full_url, 'https://neodb.social/api' + path)
                    self.assertEqual(self.call_get(route + '/details', {**scope, 'url': ['https://neodb.social.example' + path]})[0], 400)
                    self.assertEqual(self.call_post(route + '/test', body={'module': module})[0], 200)

                identity = f'neo_{module}'
                document = {'title': '自己的标题', 'tags': ['自定义'], 'content': '自己的正文', 'coverImage': 'https://example.org/own.png'}
                status, before = self.call_post('/api/cms/document', scope, {'id': identity, 'create': True, 'previous': None, 'data': document})
                self.assertEqual(status, 200)
                node = self.fetch_tree(module)['root'][0]
                previous = work_catalog.film_source_snapshot(node) if module == 'videos' else {'catalogSource': None, 'coverImage': document['coverImage']}
                request = {'id': identity, 'create': False, 'title': '', 'item': item, 'module': module, 'coverMode': 'keep', 'previous': previous}
                self.assertEqual(self.call_post(route + '/save', body={**request, 'module': 'music'})[0], 400)
                self.assertEqual(self.call_post(route + '/save', body=request)[0], 200)
                self.assertEqual(self.call_post(route + '/save', body=request)[0], 409)
                node = self.fetch_tree(module)['root'][0]
                self.assertEqual(node['catalogSource'], item)
                if module == 'videos':
                    self.assertEqual(node['filmSourceProvider'], 'neodb')
                    before = {**before, 'tags': ['自定义', '悬疑']}
                    tmdb_item = {'id': 42, 'mediaType': 'tv', 'title': 'TMDB 标题', 'originalTitle': '', 'overview': '',
                                 'releaseDate': '', 'url': 'https://www.themoviedb.org/tv/42', 'genres': [],
                                 'countries': [], 'duration': None, 'cover': None}
                    tmdb_request = {'id': identity, 'create': False, 'title': '', 'item': tmdb_item, 'coverMode': 'keep',
                                    'previous': work_catalog.film_source_snapshot(node)}
                    self.assertEqual(self.call_post('/api/tmdb/save', body=tmdb_request)[0], 200)
                    updated = self.fetch_tree(module)['root'][0]
                    self.assertEqual((updated['filmSourceProvider'], updated['catalogSource']), ('tmdb', item))
                code, saved_document = self.call_get('/api/cms/document', {**scope, 'id': [identity]})
                self.assertEqual(code, 200)
                self.assertEqual(saved_document['content'], item['overview'] + '\n\n' + document['content'])
                self.assertEqual({key: saved_document[key] for key in ('title', 'tags', 'coverImage')},
                                 {key: before[key] for key in ('title', 'tags', 'coverImage')})

    def test_imported_film_tags_are_independent_and_refetch_only_appends_missing_names(self):
        item = {'id': 'SampleFilm', 'url': 'https://neodb.social/movie/SampleFilm', 'provider': 'neodb', 'category': 'movie',
                'title': '寻梦环游记', 'mediaType': 'anime', 'originalTitle': 'Coco', 'authors': [], 'date': '',
                'overview': '', 'cover': None, 'genres': ['comedy', 'animation'], 'countries': ['US'], 'languages': ['en', 'es'], 'duration': None}
        tags = ['自定义', '动画', '喜剧', '美国', '英语', '西班牙语']
        node = {'id': 'film', 'type': 'note', 'title': '我的标题', 'tags': tags, 'catalogSource': item}
        path = Path(self.data_path('videos-tree.json'))
        path.write_text(json.dumps({'root': [node]}), encoding='utf-8')
        scope = {'module': ['videos'], 'id': ['film']}
        _, document = self.call_get('/api/cms/document', scope)
        self.assertEqual(document['tags'], tags)
        self.assertEqual(self.load_json(path), {'root': [node]})

        ordered = ['西班牙语', '喜剧', '自定义', '动画', '英语']
        body = {'id': 'film', 'create': False, 'data': {'tags': ordered}, 'previous': document}
        self.assertEqual(self.call_post('/api/cms/document', scope, body)[1]['tags'], ordered)
        self.assertEqual(self.call_get('/api/cms/document', scope)[1]['tags'], ordered)

        def save_source(import_tags):
            current = self.fetch_tree('videos')['root'][0]
            return self.call_post('/api/catalog/neodb/save', body={
                'id': 'film', 'create': False, 'module': 'videos', 'title': '', 'item': item, 'coverMode': 'keep',
                'previous': work_catalog.film_source_snapshot(current), 'importTags': import_tags,
            })[0]

        self.assertEqual(save_source(False), 200)
        self.assertEqual(self.call_get('/api/cms/document', scope)[1]['tags'], ordered)
        for _ in range(2):
            self.assertEqual(save_source(True), 200)
            self.assertEqual(self.call_get('/api/cms/document', scope)[1]['tags'], [*ordered, '美国'])

        categories = [{'name': '题材', 'tags': ['动画', '喜剧']}, {'name': '其它', 'tags': ['英语', '西班牙语', '新名字']}]
        self.assertEqual(self.call_post('/api/cms/tag_catalog', scope, {
            'categories': categories, 'changes': [{'oldName': '美国', 'newName': None}, {'oldName': '自定义', 'newName': '新名字'}],
        }), (200, {'categories': categories}))
        self.assertEqual(self.call_get('/api/cms/tag_catalog', scope)[1]['categories'], categories)
        self.assertEqual(self.call_get('/api/cms/document', scope)[1]['tags'], ['西班牙语', '喜剧', '新名字', '动画', '英语'])

    def test_wmdb_search_details_and_source_switch_keep_custom_data(self):
        route = '/api/catalog/wmdb'
        cover = 'https://img.wmdb.tv/movie/poster/example.jpg'
        row = {'doubanId': '1292052', 'originalName': 'Example Series', 'type': 'Series',
               'dateReleased': '2026-03-02', 'duration': 2700,
               'data': [
                   {'lang': 'En', 'name': 'Example Series', 'poster': 'https://other.example/poster.jpg'},
                   {'lang': 'Cn', 'name': '示例剧集', 'poster': cover, 'description': '来源简介',
                    'genre': '剧情/悬疑', 'country': '中国大陆 / 中国香港', 'language': '汉语普通话'},
               ], 'director': [{'data': [{'lang': 'Cn', 'name': '示例导演'}]}]}
        with mock.patch.object(work_catalog, '_request', side_effect=[{'data': [row]}, {'data': [row]}, {'data': []}, row, row]) as transport:
            status, results = self.call_get(route + '/search', {'query': ['示例剧集']})
            self.assertEqual(status, 200)
            item, = results['results']
            self.assertEqual((item['mediaType'], item['title'], item['authors'], item['duration']), ('tv', '示例剧集', ['示例导演'], 45))
            self.assertEqual((item['genres'], item['countries'], item['languages']), (['剧情', '悬疑'], ['中国大陆', '中国香港'], ['汉语普通话']))
            self.assertEqual(item['cover']['src'], cover)
            self.assertEqual(self.call_get(route + '/search', {'query': ['Example Series']})[0], 200)
            self.assertEqual(self.call_get(route + '/search', {'query': ['1917']}), (200, {'results': []}))
            self.assertEqual(self.call_get(route + '/details', {'url': ['https://movie.douban.com/subject/1292052/']}),
                             (200, {'item': item, 'covers': [item['cover']]}))
            self.assertEqual(self.call_post(route + '/test')[0], 200)
            self.assertEqual(self.call_get(route + '/details', {'url': ['https://other.example/subject/1292052/']})[0], 400)
            self.assertEqual(transport.call_args_list, [
                mock.call('wmdb', '/api/v1/movie/search', {'q': '示例剧集', 'limit': 12, 'lang': 'Cn'}),
                mock.call('wmdb', '/api/v1/movie/search', {'q': 'Example Series', 'limit': 12, 'lang': 'En'}),
                mock.call('wmdb', '/api/v1/movie/search', {'q': '1917', 'limit': 12, 'lang': 'En'}),
                mock.call('wmdb', '/movie/api', {'id': '1292052'}),
                mock.call('wmdb', '/movie/api', {'id': '1292052'}),
            ])

        scope = {'module': ['videos']}
        document = {'title': '我的标题', 'tags': ['自定义标签'], 'content': '自己的正文', 'coverImage': 'https://example.org/own.png'}
        status, before = self.call_post('/api/cms/document', scope, {'id': 'film', 'create': True, 'previous': None, 'data': document})
        self.assertEqual(status, 200)
        tmdb_item = {'id': 42, 'mediaType': 'tv', 'title': 'TMDB 标题', 'originalTitle': '', 'overview': 'TMDB 简介',
                     'releaseDate': '2026-03-02', 'url': 'https://www.themoviedb.org/tv/42', 'genres': [],
                     'countries': [], 'duration': None, 'cover': None}
        seed = {'id': 'film', 'create': False, 'title': '', 'item': tmdb_item, 'coverMode': 'keep',
                'previous': {'tmdb': None, 'coverImage': document['coverImage']}}
        self.assertEqual(self.call_post('/api/tmdb/save', body=seed)[0], 200)
        node = self.fetch_tree('videos')['root'][0]
        attach = {**seed, 'item': item, 'previous': work_catalog.film_source_snapshot(node)}
        self.assertEqual(self.call_post(route + '/save', body=attach)[0], 200)
        self.assertEqual(self.call_post(route + '/save', body=attach)[0], 409)
        node = self.fetch_tree('videos')['root'][0]
        self.assertEqual((node['filmSourceProvider'], node['catalogSource'], node['tmdb']), ('wmdb', item, tmdb_item))
        self.assertEqual(self.call_get('/api/cms/document', {**scope, 'id': ['film']})[1]['content'],
                         item['overview'] + '\n\n' + document['content'])
        self.assertEqual(self.call_post('/api/tmdb/save', body={**seed, 'previous': work_catalog.film_source_snapshot(node)})[0], 200)
        node = self.fetch_tree('videos')['root'][0]
        self.assertEqual((node['filmSourceProvider'], node['catalogSource']), ('tmdb', item))
        code, saved_document = self.call_get('/api/cms/document', {**scope, 'id': ['film']})
        self.assertEqual(code, 200)
        self.assertEqual(saved_document['content'], 'TMDB 简介\n\n自己的正文')
        self.assertEqual({key: saved_document[key] for key in ('title', 'tags', 'coverImage')},
                         {key: before[key] for key in ('title', 'tags', 'coverImage')})

    def test_weread_token_search_details_and_save(self):
        route = '/api/catalog/weread'
        token = 'wrk-example-test-key'
        query = {'query': ['三体']}
        record = {
            'bookId': '3300045871', 'title': '三体', 'author': '刘慈欣', 'publisher': '重庆出版社',
            'publishTime': '2008-01-01 00:00:00', 'isbn': '978-7536692930', 'intro': '来源简介', 'category': '科幻小说',
            'cover': 'https://cdn.weread.qq.com/weread/cover/12/YueWen_3300045871/t6_cover.jpg',
            'deepLink': 'https://weread.qq.com/book-detail?type=1&v=abc123',
        }
        requests = []

        def open_gateway(request, timeout):
            self.assertEqual(request.full_url, 'https://i.weread.qq.com/api/agent/gateway')
            self.assertEqual(request.get_method(), 'POST')
            self.assertEqual(request.get_header('Authorization'), 'Bearer ' + token)
            payload = json.loads(request.data)
            requests.append(payload)
            if payload['api_name'] == '/store/search':
                value = {'results': [{'scope': 17, 'books': [{'bookInfo': record}]}]}
            else:
                value = record
            return io.BytesIO(json.dumps(value).encode('utf-8'))

        with (mock.patch.dict('os.environ', {'WEREAD_API_KEY': ''}),
              mock.patch('services.local_crypto_access._protect', side_effect=lambda data, decrypt=False: data[::-1]),
              mock.patch.object(work_catalog.urllib.request, 'build_opener') as opener):
            opener.return_value.open.side_effect = open_gateway
            self.assertEqual(self.call_get(route + '/search', query)[0], 503)
            self.assertEqual(self.call_post(route + '/test', body={'token': token})[0], 200)
            status = {'configured': True, 'source': 'local', 'localConfigured': True}
            self.assertEqual(self.call_post(route + '/config', body={'token': token}), (200, status))
            self.assertEqual(self.call_get(route + '/status'), (200, status))

            code, search = self.call_get(route + '/search', query)
            self.assertEqual(code, 200, search)
            self.assertEqual(search['results'][0]['title'], '三体')
            self.assertEqual(requests[-1], {'api_name': '/store/search', 'skill_version': '1.0.6',
                                            'keyword': '三体', 'context': '三体', 'scope': 10})
            code, detail = self.call_get(route + '/details', {'id': [record['bookId']]})
            self.assertEqual(code, 200, detail)
            item = detail['item']
            self.assertEqual(requests[-1]['bookId'], record['bookId'])
            self.assertEqual((item['publisher'], item['date'], item['isbn'], item['url']),
                             ('重庆出版社', '2008-01-01', '9787536692930', record['deepLink']))
            self.assertEqual(detail['covers'][0]['src'], record['cover'])

            body = {'id': 'weread-book', 'create': True, 'title': '三体', 'item': item,
                    'coverMode': 'keep', 'previous': None}
            self.assertEqual(self.call_post('/api/catalog/neodb/save', body={**body, 'module': 'literature'})[0], 400)
            self.assertEqual(self.call_post(route + '/save', body=body)[0], 200)
            saved = self.fetch_tree('literature')['root'][0]
            self.assertEqual(saved['catalogSource'], item)
            self.assertEqual(saved['tags'], ['刘慈欣', '科幻小说'])
            self.assertEqual(self.call_post('/api/admin/site-settings', body={'name': '测试', 'autoTags': False})[0], 200)
            untagged = {**body, 'id': 'weread-without-auto-tags', 'title': '另一本'}
            self.assertEqual(self.call_post(route + '/save', body=untagged)[0], 200)
            stored = next(row for row in self.fetch_tree('literature')['root'] if row['id'] == untagged['id'])
            self.assertEqual(stored['tags'], [])

    def test_removed_googlebooks_still_loads_saved_source_metadata(self):
        route = '/api/catalog/googlebooks'
        for action in ('status', 'search', 'details'):
            self.assertEqual(self.call_get(f'{route}/{action}')[0], 404)
        for action in ('config', 'test', 'save'):
            self.assertEqual(self.call_post(f'{route}/{action}')[0], 404)
        cover = 'https://books.google.com/books/content?id=AbCdEf123_X&printsec=frontcover&img=1&zoom=1'
        item = {'provider': 'googlebooks', 'id': 'AbCdEf123_X', 'publisher': '示例出版社', 'isbn': '9780141439518',
                'title': '来源标题', 'date': '', 'authors': [], 'overview': '来源简介',
                'cover': {'thumb': cover, 'src': cover, 'width': None, 'height': None}}
        node = {'id': 'legacy', 'title': '我的标题', 'type': 'note', 'catalogSource': item, 'tags': []}
        Path(self.data_path('literature-tree.json')).write_text(json.dumps({'root': [node]}), encoding='utf-8')
        work_catalog.validate_source(item, 'literature')
        self.assertEqual(self.fetch_tree('literature')['root'][0]['catalogSource'], item)

    def test_igdb_search_details_and_save_use_pipeworx(self):
        route = '/api/catalog/igdb'
        gateway = 'https://gateway.pipeworx.io/v1/tools/'
        cover = 'https://images.igdb.com/igdb/image/upload/t_cover_big/cob9kr.jpg'
        row = {'id': 113112, 'slug': 'hades--1', 'name': 'Hades', 'first_release_date': '2020-09-17',
               'summary': 'Game overview', 'developers': ['Supergiant Games'],
               'genres': [{'name': 'Indie'}, {'name': '动作'}, {'name': '角色扮演'}],
               'platforms': ['PC (Microsoft Windows)', 'Nintendo Switch'], 'cover_url': cover}
        search = {'games': [row, row]}
        details = {'found': True, 'game': row}
        with (mock.patch.dict('os.environ', {'PIPEWORX_API_KEY': ''}),
              mock.patch.object(work_catalog, 'read_json', side_effect=[search, details, details, {'found': False}]) as transport):
            status, found = self.call_get(route + '/search', {'query': ['Hades']})
            self.assertEqual(status, 200)
            item, = found['results']
            self.assertEqual((item['provider'], item['id'], item['title'], item['slug']), ('igdb', '113112', 'Hades', 'hades--1'))
            self.assertEqual((item['date'], item['authors'], item['platforms']),
                             ('2020-09-17', ['Supergiant Games'], row['platforms']))
            request = transport.call_args.args[0]
            self.assertEqual((request.full_url, request.get_method(), json.loads(request.data)),
                             (gateway + 'igdb_search_games', 'POST', {'query': 'Hades', 'limit': 12}))
            self.assertIsNone(request.get_header('Authorization'))

            expected = (200, {'item': item, 'covers': [item['cover']]})
            self.assertEqual(item['cover']['src'], cover)
            self.assertEqual(self.call_get(route + '/details', {'id': ['113112']}), expected)
            request = transport.call_args.args[0]
            self.assertEqual((request.full_url, json.loads(request.data)), (gateway + 'igdb_game', {'id': 113112}))
            self.assertEqual(self.call_get(route + '/details', {'url': ['https://www.igdb.com/games/hades--1?ref=search']}), expected)
            self.assertEqual(json.loads(transport.call_args.args[0].data), {'slug': 'hades--1'})
            self.assertEqual(self.call_get(route + '/details', {'url': ['https://www.igdb.com.example/games/hades--1']})[0], 400)
            self.assertEqual(transport.call_count, 3)
            self.assertEqual(self.call_get(route + '/details', {'id': ['999']})[0], 404)

        identity = 'igdb-game'
        body = {'id': identity, 'create': True, 'title': '哈迪斯', 'item': item, 'coverMode': 'keep', 'previous': None}
        self.assertEqual(self.call_post(route + '/save', body=body), (200, {'status': 'success', 'id': identity}))
        saved = self.fetch_tree('games')['root'][0]
        self.assertEqual((saved['title'], saved['catalogSource']), ('哈迪斯', item))
        self.assertEqual(saved['tags'], ['Supergiant Games', '动作', '角色扮演', 'PC (Microsoft Windows)', 'Nintendo Switch'])
        status, document = self.call_get('/api/cms/document', {'module': ['games'], 'id': [identity]})
        self.assertEqual(status, 200)
        self.assertIn(row['summary'], document['content'])

    def test_pipeworx_key_is_optional_and_applies_to_search_and_details(self):
        route = '/api/catalog/igdb'
        key = 'pwx_saved_test_key_1234'
        temporary_key = 'pwx_temporary_key_test'
        environment_key = 'pwx_environment_key_test'
        anonymous = {'configured': False, 'source': None, 'localConfigured': False}
        local = {'configured': True, 'source': 'local', 'localConfigured': True}
        row = {'id': 72, 'name': 'Portal 2', 'slug': 'portal-2'}
        query = {'query': ['Portal 2']}

        def read_game(request, response_type, *, timeout=10, include_headers=False):
            if request.full_url.endswith('/igdb_game'):
                value = {'found': True, 'game': row}
            else:
                value = {'games': [row]}
            return (value, {'X-RateLimit-Tier': 'free'}) if include_headers else value

        with (mock.patch.dict('os.environ', {'PIPEWORX_API_KEY': ''}),
              mock.patch('services.local_crypto_access._protect', side_effect=lambda data, decrypt=False: data[::-1]),
              mock.patch.object(work_catalog, 'read_json', side_effect=read_game) as transport):
            self.assertEqual(self.call_get(route + '/status'), (200, anonymous))
            self.assertEqual(self.call_post(route + '/test', body={}), (400, {'error': '请先填写或保存 Pipeworx API Key'}))
            transport.assert_not_called()
            self.assertEqual(self.call_post(route + '/test', body={'token': temporary_key})[0], 200)
            self.assertEqual(transport.call_args.args[0].get_header('Authorization'), 'Bearer ' + temporary_key)
            self.assertEqual(self.call_get(route + '/status'), (200, anonymous))

            self.assertEqual(self.call_post(route + '/config', body={'token': key}), (200, local))
            self.assertEqual(self.call_get(route + '/status'), (200, local))
            self.assertEqual(self.call_post(route + '/test', body={})[0], 200)
            self.assertEqual(transport.call_args.args[0].get_header('Authorization'), 'Bearer ' + key)
            self.assertEqual(self.call_get(route + '/search', query)[0], 200)
            self.assertEqual(self.call_get(route + '/details', {'id': ['72']})[0], 200)
            for call in transport.call_args_list[-2:]:
                request = call.args[0]
                self.assertEqual(urlsplit(request.full_url).hostname, 'gateway.pipeworx.io')
                self.assertEqual(request.get_header('Authorization'), 'Bearer ' + key)
                self.assertNotIn('_apiKey', json.loads(request.data))

            transport.side_effect = HTTPError('https://gateway.pipeworx.io/v1/tools/igdb_search_games',
                                              401, 'Unauthorized', None, io.BytesIO())
            code, failure = self.call_post(route + '/test', body={})
            self.assertEqual(code, 502)
            self.assertIn('Pipeworx API Key 无效', failure['error'])
            transport.side_effect = None
            transport.return_value = {'games': [row]}, {'X-RateLimit-Tier': 'anonymous'}
            code, failure = self.call_post(route + '/test', body={'token': temporary_key})
            self.assertEqual(code, 502)
            self.assertIn('退回匿名额度', failure['error'])
            transport.side_effect = read_game

            with mock.patch.dict('os.environ', {'PIPEWORX_API_KEY': environment_key}):
                environment = {'configured': True, 'source': 'environment', 'localConfigured': False}
                self.assertEqual(self.call_post(route + '/config', body={'remove': True}), (200, environment))
                self.assertEqual(self.call_get(route + '/search', query)[0], 200)
                self.assertEqual(transport.call_args.args[0].get_header('Authorization'), 'Bearer ' + environment_key)
            self.assertEqual(self.call_get(route + '/search', query)[0], 200)
            self.assertIsNone(transport.call_args.args[0].get_header('Authorization'))

    def test_steam_game_search_is_keyless_and_replaces_steamgriddb_routes(self):
        route = '/api/catalog/steam'
        for provider in ('steam', 'steamgriddb'):
            self.assertEqual(self.call_get(f'/api/catalog/{provider}/status')[0], 404)
            self.assertEqual(self.call_post(f'/api/catalog/{provider}/config')[0], 404)
        for action in ('search', 'details'):
            self.assertEqual(self.call_get(f'/api/catalog/steamgriddb/{action}')[0], 404)
        for action in ('test', 'save'):
            self.assertEqual(self.call_post(f'/api/catalog/steamgriddb/{action}')[0], 404)
        store = {'items': [
            {'type': 'app', 'id': 156, 'name': '示例游戏', 'platforms': {'windows': True}},
            {'type': 'app', 'id': 156, 'name': '示例游戏', 'platforms': {'windows': True}},
            {'type': 'bundle', 'id': 157, 'name': '示例合集'},
        ]}
        with mock.patch.object(work_catalog, 'read_json', side_effect=[store, store, {'items': []}]) as transport:
            for term in ('示例游戏', 'Game + Two'):
                code, found = self.call_get(route + '/search', {'query': [term]})
                self.assertEqual(code, 200)
                item, = found['results']
                self.assertEqual((item['provider'], item['id'], item['title'], item['platforms']),
                                 ('steam', '156', '示例游戏', ['Windows']))
                request = transport.call_args.args[0]
                parsed = urlsplit(request.full_url)
                self.assertEqual((parsed.netloc, parsed.path), ('store.steampowered.com', '/api/storesearch/'))
                self.assertEqual(parse_qs(parsed.query), {'term': [term], 'l': ['schinese'], 'cc': ['CN']})
                self.assertIsNone(request.get_header('Authorization'))
            self.assertEqual(self.call_get(route + '/search', {'query': ['unknown']}), (200, {'results': []}))

    def test_steam_game_details_use_store_link_and_official_covers(self):
        route = '/api/catalog/steam/details'
        cdn = 'https://shared.akamai.steamstatic.com/store_item_assets/steam/apps/156/'
        header = cdn + 'header.jpg?t=1234'
        detail = {'156': {'success': True, 'data': {
            'steam_appid': 156, 'name': '示例游戏', 'developers': ['Studio'], 'short_description': '动作 &amp; 冒险',
            'release_date': {'date': '2026 年 10 月 28 日'}, 'platforms': {'windows': True, 'linux': True},
            'header_image': header,
        }}}
        prefix = 'a' * 40 + '/'
        artwork = {'response': {'store_items': [{'appid': 156, 'assets': {
            'asset_url_format': 'steam/apps/156/${FILENAME}?t=1234', 'library_capsule': prefix + 'library.jpg',
            'library_capsule_2x': prefix + 'library_2x.jpg', 'main_capsule': '../../outside.jpg', 'header': 'header.jpg',
        }}]}}
        with mock.patch.object(work_catalog, 'read_json', side_effect=[detail, artwork, detail, TimeoutError()]) as transport:
            self.assertEqual(self.call_get(route, {'url': ['https://store.steampowered.com.evil.example/app/156']})[0], 400)
            code, selected = self.call_get(route, {'url': ['https://store.steampowered.com/app/156/Example/?l=english']})
            self.assertEqual(code, 200)
            item = selected['item']
            self.assertEqual((item['id'], item['date'], item['authors'], item['overview'], item['platforms']),
                             ('156', '2026-10-28', ['Studio'], '动作 & 冒险', ['Windows', 'Linux']))
            self.assertEqual([cover['src'] for cover in selected['covers']], [cdn + prefix + 'library_2x.jpg?t=1234', header])
            self.assertEqual(item['cover']['thumb'], cdn + prefix + 'library.jpg?t=1234')
            requests = [call.args[0] for call in transport.call_args_list]
            self.assertEqual(urlsplit(requests[0].full_url).path, '/api/appdetails')
            self.assertEqual(urlsplit(requests[1].full_url).netloc, 'api.steampowered.com')
            self.assertTrue(all(request.get_header('Authorization') is None for request in requests))
            self.assertEqual(self.call_get(route, {'id': ['156']})[1]['item']['cover']['src'], header)

    def test_attaching_sources_preserves_custom_fields_and_checks_snapshot(self):
        for provider, module, source_id, cover in (
            ('weread', 'literature', '3300045871', 'https://cdn.weread.qq.com/weread/cover/12/YueWen_3300045871/t6_cover.jpg'),
            ('steam', 'games', '620', 'https://shared.akamai.steamstatic.com/store_item_assets/steam/apps/620/library_600x900_2x.jpg?t=1234'),
        ):
            with self.subTest(provider=provider):
                query = {'module': [module]}
                custom = {'title': 'My Title', 'tags': ['custom'], 'content': '## Note', 'coverImage': 'https://example.org/my.png'}
                code, document = self.call_post('/api/cms/document', query, {
                    'id': module, 'create': True, 'previous': None, 'data': custom,
                })
                self.assertEqual(code, 200, document)
                item = {'provider': provider, 'id': source_id, 'title': 'Source title', 'authors': [],
                        'date': '', 'overview': 'Source synopsis',
                        'cover': {'thumb': cover, 'src': cover, 'width': None, 'height': None}}
                if provider == 'weread':
                    item.update(publisher='Example Press', isbn='', url='')
                else:
                    item['platforms'] = ['Windows']
                body = {'id': module, 'create': False, 'title': 'Ignored title', 'item': item, 'coverMode': 'keep',
                        'previous': {'catalogSource': None, 'coverImage': custom['coverImage']}}
                route = f'/api/catalog/{provider}/save'
                self.assertEqual(self.call_post(route, body=body)[0], 200)
                get_query = {**query, 'id': [module]}
                code, stored = self.call_get('/api/cms/document', get_query)
                self.assertEqual(code, 200)
                self.assertEqual(stored['content'], 'Source synopsis\n\n## Note')
                self.assertEqual({key: stored[key] for key in ('title', 'tags', 'coverImage')},
                                 {key: document[key] for key in ('title', 'tags', 'coverImage')})
                self.assertEqual(self.fetch_tree(module)['root'][0]['catalogSource'], item)
                self.assertEqual(self.call_post(route, body=body)[0], 409)
                updated = {**body, 'coverMode': 'source', 'previous': {'catalogSource': item, 'coverImage': custom['coverImage']}}
                self.assertEqual(self.call_post(route, body=updated)[0], 200)
                stored = self.call_get('/api/cms/document', get_query)[1]
                self.assertEqual(stored['coverImage'], '')
                self.assertEqual(stored['content'], 'Source synopsis\n\n## Note')
                self.assertEqual(self.call_post('/api/cms/document', query, {
                    'id': module, 'create': False, 'previous': stored, 'data': {'content': ''},
                })[0], 200)
                self.assertEqual(self.call_post(route, body={**updated, 'previous': {
                    'catalogSource': item, 'coverImage': '',
                }})[0], 200)
                self.assertEqual(self.call_get('/api/cms/document', get_query)[1]['content'], '')
