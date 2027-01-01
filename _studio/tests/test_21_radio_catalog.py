"""电台查询、独立单集收录、资料编辑和播放回归。"""

import json
from contextlib import contextmanager
from io import BytesIO
from types import SimpleNamespace
from unittest import mock
from urllib.parse import parse_qs, urlsplit

from services import itunes_podcasts, musicdl_catalog, radio_catalog, space, work_catalog
from .sandbox import SandboxTestCase


class Test21_RadioCatalog(SandboxTestCase):
    catalog = '/api/catalog/radio'
    playback = '/api/library/radio/playback'

    def search(self, kind, source, term):
        return self.call_get(self.catalog + '/search', {'kind': [kind], 'source': [source], 'query': [term]})

    def collect(self, kind, source, item, **fields):
        return self.call_post(self.catalog + '/shows', body={'kind': kind, 'source': source, 'item': item, **fields})

    def test_standalone_rss_source_has_been_removed(self):
        feed = 'https://example.com/show/feed.xml'
        with mock.patch.object(space, 'public_response') as request:
            self.assertEqual(self.call_get(self.catalog + '/search', {'source': ['rss'], 'query': [feed]})[0], 400)
            self.assertEqual(self.call_post(self.catalog + '/shows', body={'source': 'rss', 'item': {'feedUrl': feed}})[0], 400)
            request.assert_not_called()
            self.assertEqual(self.call_get(self.catalog + '/shows'), (200, {'shows': []}))

    def test_itunes_public_catalog_collects_the_selected_publisher_episode(self):
        page = 'https://podcasts.apple.com/us/podcast/example/id42?i=57'
        feed = 'https://example.com/feed.xml'
        index = {'kind': 'podcast', 'collectionId': 42, 'collectionName': 'Indexed title', 'feedUrl': feed,
                 'artistName': 'Indexed author', 'trackCount': 8, 'primaryGenreName': 'Society & Culture',
                 'genres': ['Podcasts', 'Society & Culture', 'Performing Arts']}
        rss = b'''<rss xmlns:itunes="http://www.itunes.com/dtds/podcast-1.0.dtd"><channel>
          <title>Publisher show</title><itunes:author>Publisher host</itunes:author>
          <description>Publisher text</description><itunes:image href="/cover.jpg"/>
          <item><title>Later</title><pubDate>Tue, 02 Jan 2024 00:00:00 GMT</pubDate><enclosure url="later.mp3"/></item>
          <item><title>First</title><pubDate>Mon, 01 Jan 2024 00:00:00 GMT</pubDate><enclosure url="first.mp3"/></item>
        </channel></rss>'''

        def transport(request, response_type):
            url = urlsplit(request.full_url)
            self.assertEqual((url.scheme, url.netloc, response_type), ('https', 'itunes.apple.com', dict))
            self.assertIsNone(request.get_header('Authorization'))
            params = parse_qs(url.query)
            if url.path == '/search':
                self.assertEqual({key: params[key] for key in ('term', 'media', 'entity')},
                                 {'term': ['sample'], 'media': ['podcast'], 'entity': ['podcast']})
                if params['country'] == ['cn']:
                    return {'results': []}
                self.assertEqual(params['country'], ['us'])
            else:
                self.assertEqual((url.path, params), ('/lookup', {'id': ['42'], 'country': ['us']}))
            return {'results': [{**index, 'kind': 'podcast-episode'}, index]}

        @contextmanager
        def response(url, accept):
            self.assertEqual(url, feed)
            yield url, SimpleNamespace(status=200, read=BytesIO(rss).read)

        with (mock.patch.object(itunes_podcasts, 'read_json', side_effect=transport) as request,
              mock.patch.object(space, 'public_response', response)):
            self.assertEqual(self.search('podcast', 'podcastindex', 'sample')[0], 400)
            self.assertEqual(self.call_get('/api/catalog/podcastindex/status')[0], 404)
            self.assertEqual(self.search('podcast', 'ximalaya', page), (200, {'results': []}))
            request.assert_not_called()
            code, result = self.search('podcast', 'itunes', 'sample')
            self.assertEqual(code, 200)
            item, = result['results']
            self.assertEqual(item, self.search('podcast', 'itunes', page)[1]['results'][0])
            self.assertEqual(item['sourceGenres'], ['Society & Culture', 'Podcasts', 'Performing Arts'])
            code, options = self.call_get(self.catalog + '/episodes', {'source': ['itunes'], 'url': [item['url']]})
            self.assertEqual(code, 200)
            self.assertEqual([row['title'] for row in options['episodes']], ['First', 'Later'])
            selection = {'id': options['episodes'][1]['id'], 'page': 1, 'catalog': options['catalog']}
            code, show = self.collect('podcast', 'itunes', item, episodeSelection=selection)
            self.assertEqual(code, 200)
            identity = f"podcast:itunes:42:{selection['id']}"
            self.assertEqual(show['id'], identity)
            self.assertEqual((show['source'], show['url']), ('itunes', 'https://podcasts.apple.com/us/podcast/id42'))
            self.assertEqual((show['title'], show['author'], show['cover']),
                             ('Publisher show', 'Publisher host', 'https://example.com/cover.jpg'))
            self.assertEqual(show['tags'], ['社会与文化', '表演艺术'])
            self.assertNotIn('sourceGenres', show)
            episode, = show['episodes']
            self.assertEqual(episode['title'], 'Later')
            self.assertNotIn('episodeCount', show)
            self.assertEqual(self.call_get(self.playback, {'id': [identity], 'episode': [episode['id']]}),
                             (200, {'url': 'https://example.com/later.mp3'}))
            self.assertEqual(self.call_post(self.catalog + '/shows/update', body={'id': identity, 'customMarkdown': 'Notes'})[0], 200)
            self.assertEqual(self.call_post(self.catalog + '/shows/refresh', body={'id': identity})[0], 404)
            self.assertEqual(self.call_get(self.catalog + '/shows')[1]['shows'][0]['customMarkdown'], 'Notes')

    def test_itunes_uses_the_catalog_when_the_feed_is_unavailable(self):
        url = 'https://podcasts.apple.com/us/podcast/id42'
        show = {'kind': 'podcast', 'collectionId': 42, 'collectionName': 'Publisher show', 'feedUrl': 'https://example.com/feed.xml'}
        episodes = [{'kind': 'podcast-episode', 'collectionId': 42, 'trackId': 57, 'trackName': 'Chosen episode',
                     'episodeUrl': 'https://example.com/chosen.mp3', 'trackTimeMillis': 120000},
                    {'kind': 'podcast-episode', 'collectionId': 43, 'trackId': 58, 'trackName': 'Other show',
                     'episodeUrl': 'https://example.com/other.mp3'}]
        with (mock.patch.object(itunes_podcasts, 'detail', return_value=show),
              mock.patch.object(itunes_podcasts, 'episodes', return_value=episodes),
              mock.patch.object(radio_catalog, '_read_feed', side_effect=ValueError('RSS 订阅内容太大'))):
            code, options = self.call_get(self.catalog + '/episodes', {'source': ['itunes'], 'url': [url]})
            self.assertEqual((code, options['catalog']), (200, 'itunes'))
            self.assertEqual([(row['id'], row['duration']) for row in options['episodes']], [('57', 120)])
            code, saved = self.collect('podcast', 'itunes', {'url': url}, episodeSelection={'id': '57', 'page': 1, 'catalog': 'itunes'})
            self.assertEqual((code, saved['episodes']), (200, options['episodes']))

    def test_neodb_selects_the_linked_feed_episode_and_preserves_user_text(self):
        feed = 'https://example.com/show/feed.xml'
        rss = b'''<rss xmlns:itunes="http://www.itunes.com/dtds/podcast-1.0.dtd"><channel>
          <title>The program</title><itunes:author>The host</itunes:author>
          <description><![CDATA[<p>An introduction</p>]]></description>
          <itunes:image href="/cover.jpg"/><link>https://example.com/show/</link>
          <item><title>Later</title><guid>later</guid><pubDate>Tue, 02 Jan 2024 00:00:00 GMT</pubDate><enclosure url="later.mp3"/></item>
          <item><title>One</title><guid>one</guid><pubDate>Mon, 01 Jan 2024 00:00:00 GMT</pubDate><enclosure type="audio/mpeg" url="one.mp3"/></item>
        </channel></rss>'''
        @contextmanager
        def response(url, accept):
            self.assertEqual(url, feed)
            self.assertIn('application/rss+xml', accept)
            yield url, SimpleNamespace(status=200, read=BytesIO(rss).read)

        row = {'uuid': 'Program', 'url': '/podcast/Program', 'title': 'The program', 'host': ['The host'],
               'description': 'An introduction', 'cover_image_url': 'https://example.com/cover.jpg', 'feed_url': feed,
               'genre': ['Society &amp; Culture'], 'tags': ['2020s', '2024', '中国', '历史', '文化', 'The host', '2020 年代', 'kindle']}
        with mock.patch.object(space, 'public_response', response), mock.patch.object(work_catalog, '_request', return_value=row):
            code, data = self.call_get(self.catalog + '/search', {
                'source': ['neodb'], 'query': ['https://neodb.social/podcast/Program'],
            })
            self.assertEqual(code, 200)
            item, = data['results']
            self.assertEqual((item['author'], item['customMarkdown'], item['cover']),
                             ('The host', 'An introduction', 'https://example.com/cover.jpg'))
            self.assertEqual(self.collect('podcast', 'neodb', item, categoryId='0' * 32)[0], 400)
            self.assertEqual(self.call_get(self.catalog + '/shows'), (200, {'shows': []}))
            category_api = '/api/catalog/resource-categories'
            category_scope = {'scope': ['radio']}
            category = '1' * 32
            self.assertEqual(self.call_post(category_api, category_scope, {
                'id': category, 'previous': None, 'data': {'title': 'Selected', 'items': []},
            })[0], 200)
            code, options = self.call_get(self.catalog + '/episodes', {'source': ['neodb'], 'url': [item['url']]})
            self.assertEqual(code, 200)
            selection = {'id': options['episodes'][1]['id'], 'page': 1, 'catalog': options['catalog']}
            code, show = self.collect('podcast', 'neodb', item, categoryId=category, episodeSelection=selection)
            self.assertEqual(code, 200)
            identity = show['id']
            self.assertEqual(show['tags'], ['社会与文化', '历史', '文化'])
            self.assertNotIn('sourceTags', show)
            self.assertEqual(self.call_get(category_api, category_scope)[1]['categories'][0]['items'], [identity])
            episode, = show['episodes']
            self.assertEqual(episode['audioUrl'], 'https://example.com/show/later.mp3')
            self.assertNotIn('episodeCount', show)
            self.assertEqual(self.collect('podcast', 'neodb', item, episodeSelection=selection)[0], 409)
            self.assertEqual(self.call_post(self.catalog + '/shows/update', body={
                'id': identity, 'title': 'My program', 'customMarkdown': '**My text**',
            })[0], 400)
            self.assertEqual(self.call_post(self.catalog + '/shows/update', body={
                'id': identity, 'customMarkdown': '**My text**', 'tags': [' Notes ', 'Notes', 'Other'],
            })[0], 200)
            self.assertEqual(self.call_post(self.catalog + '/shows/refresh', body={'id': identity})[0], 404)
            updated = self.call_get(self.catalog + '/shows')[1]['shows'][0]
            self.assertEqual((updated['customMarkdown'], updated['tags']), ('**My text**', ['Notes', 'Other']))
            self.assertEqual(updated['episodes'], [episode])
            self.assertEqual(self.call_get(category_api, category_scope)[1]['categories'][0]['items'], [identity])
            self.assertEqual(self.call_post(self.catalog + '/shows/update', body={'id': identity, 'remove': True})[0], 200)
            self.assertEqual(self.call_get(category_api, category_scope)[1]['categories'][0]['items'], [])

    def test_neodb_can_collect_a_podcast_through_its_episode_catalog(self):
        row = {'uuid': 'Program', 'url': '/podcast/Program', 'title': 'NeoDB podcast', 'host': ['Host']}
        pages = []

        def transport(provider, path, params=None, *, origin):
            self.assertEqual(provider, 'neodb')
            self.assertEqual(origin, 'https://neodb.social')
            if path == '/api/catalog/search':
                self.assertEqual(params['category'], 'podcast')
                return {'data': [{**row, 'genre': ['History']}, {**row, 'url': '/album/Program'}]}
            if path == '/api/podcast/Program':
                return row
            self.assertEqual(path, '/api/podcast/Program/episode/')
            pages.append(params['page'])
            return {'data': [{'uuid': 'Newest', 'title': 'Newest'}] if params['page'] == 1 else [
                {'uuid': 'Later', 'title': 'Later'}, {'uuid': 'Episode', 'title': 'One', 'media_url': 'https://example.com/one.mp3'},
            ], 'count': 112, 'pages': 6}

        with mock.patch.object(work_catalog, '_request', side_effect=transport):
            code, result = self.search('podcast', 'neodb', 'NeoDB')
            self.assertEqual(code, 200)
            item, = result['results']
            selection={'id':'Episode','page':6,'catalog':'neodb'}
            code, show = self.collect('podcast', 'neodb', item, episodeSelection=selection)
            self.assertEqual(code, 200)
            self.assertEqual(show['tags'], ['历史'])
            episode, = show['episodes']
            self.assertEqual((episode['audioUrl'], pages), ('https://example.com/one.mp3', [6]))
            self.assertNotIn('episodeCount', show)

    def test_neodb_keeps_the_selection_when_an_episode_moves_to_another_page(self):
        url = 'https://neodb.social/podcast/Program'
        show = {'uuid': 'Program', 'url': '/podcast/Program', 'title': 'NeoDB podcast'}
        episode = {'uuid': 'Chosen', 'parent_uuid': 'Program', 'title': 'Chosen episode', 'media_url': 'https://example.com/chosen.mp3'}

        def transport(provider, path, params=None, *, origin):
            if path == '/api/podcast/Program':
                return show
            if path == '/api/podcast/Program/episode/':
                self.assertEqual(params, {'page': 1})
                return {'data': [{'uuid': 'New', 'title': 'New episode'}], 'pages': 2}
            self.assertEqual(path, '/api/podcast/episode/Chosen')
            return episode

        selection = {'id': 'Chosen', 'page': 1, 'catalog': 'neodb'}
        with mock.patch.object(work_catalog, '_request', side_effect=transport):
            episode['parent_uuid'] = 'Other'
            self.assertEqual(self.collect('podcast', 'neodb', {'url': url}, episodeSelection=selection)[0], 404)
            episode['parent_uuid'] = 'Program'
            code, saved = self.collect('podcast', 'neodb', {'url': url}, episodeSelection=selection)
            self.assertEqual((code, [row['id'] for row in saved['episodes']]), (200, ['Chosen']))

    def test_unified_collection_recognizes_an_existing_audiobook(self):
        def worker(value, action):
            self.assertEqual(action, 'ximalaya')
            operation = json.loads(value)
            if operation['operation'] == 'search':
                return {'rows': [{'id': 25, 'title': '<em>Sample</em>', 'tracks': 99, 'category_title': '有声图书',
                                  'tags': '科幻,中国科幻,刘慈欣,游戏,三体,史强,末日,畅销书'}]}
            if operation['operation'] == 'episodes':
                self.assertEqual(operation['id'], '25')
                return {'rows': [{'trackId': 31, 'trackName': 'Part one'}, {'trackId': 32, 'trackName': 'Later'}]}
            self.assertEqual(operation, {'operation': 'playback', 'id': '31'})
            return {'url': 'https://cdn.example.com/part-one.m4a'}

        with mock.patch.object(musicdl_catalog, '_run_musicdl', side_effect=worker):
            code, result = self.search('audiobook', 'ximalaya', 'Sample')
            self.assertEqual(code, 200)
            original, = result['results']
            code, show = self.collect('audiobook', 'ximalaya', original)
            self.assertEqual(code, 200)
            identity = 'audiobook:ximalaya:25:31'
            self.assertEqual(show['id'], identity)
            self.assertNotIn('episodeCount', show)
            self.assertEqual(show['tags'], ['科幻', '中国科幻', '末日'])
            self.assertNotIn('sourceTags', show)
            self.assertEqual([episode['id'] for episode in show['episodes']], ['31'])

            code, result = self.call_get(self.catalog + '/search', {'source': ['ximalaya'], 'query': ['Sample']})
            self.assertEqual(code, 200)
            item, = result['results']
            self.assertEqual(item['title'], 'Sample')
            self.assertEqual(self.call_post(self.catalog + '/shows', body={'source': 'ximalaya', 'item': item, 'episodeSelection': {'id':'31','page':1,'catalog':'ximalaya'}})[0], 409)
            self.assertEqual(self.call_get(self.catalog + '/shows'), (200, {'shows': [show]}))
            self.assertEqual(self.call_get(self.playback, {'id': ['audiobook:ximalaya:25'], 'episode': ['31']})[0], 404)
            self.assertEqual(self.call_get(self.playback, {'id': [identity], 'episode': ['32']})[0], 404)
            self.assertEqual(self.call_get(self.playback, {'id': [identity], 'episode': ['31']}),
                             (200, {'url': 'https://cdn.example.com/part-one.m4a'}))
            code, page = self.call_get('/api/library/radio/episodes', {'id': [identity], 'page': ['2']})
            self.assertEqual(code, 404)
            self.assertEqual(self.call_post(self.catalog + '/shows/refresh', body={'id': identity})[0], 404)
            self.assertEqual(self.call_post(self.catalog + '/shows/update', body={'id': identity, 'tags': ['Original']})[0], 200)
            tag_api = '/api/cms/tag_catalog'
            tag_scope = {'module': ['radio']}
            code, catalog = self.call_get(tag_api, tag_scope)
            self.assertEqual(code, 200)
            code, saved = self.call_post(tag_api, tag_scope, {
                'categories': [{'name': 'Topics', 'tags': ['Updated']}],
                'changes': [{'oldName': 'Original', 'newName': 'Updated'}],
            })
            self.assertEqual(code, 200, saved)
            self.assertEqual(self.call_get(self.catalog + '/shows')[1]['shows'][0]['tags'], ['Updated'])

    def test_program_auto_tags_respect_global_preference_and_missing_types(self):
        item = {'id': 'podcast:ximalaya:42', 'title': '节目', 'url': 'https://www.ximalaya.com/album/42',
                'sourceGenres': ['热点'], 'sourceTags': ['访谈', '播客', '2024', '主播']}
        with mock.patch.object(musicdl_catalog, '_run_musicdl', return_value={'rows': [{'trackId': 1, 'trackName': '单集'}]}):
            self.assertEqual(self.call_post('/api/admin/site-settings', body={'autoTags': False})[0], 200)
            code, show = self.collect('podcast', 'ximalaya', item, episodeSelection={'id':'1','page':1,'catalog':'ximalaya'})
            self.assertEqual((code, show['tags']), (200, []))

            self.assertEqual(self.call_post('/api/admin/site-settings', body={'autoTags': True})[0], 200)
            item = {**item, 'id': 'podcast:ximalaya:43', 'url': 'https://www.ximalaya.com/album/43'}
            code, show = self.collect('podcast', 'ximalaya', item, episodeSelection={'id':'1','page':1,'catalog':'ximalaya'})
            self.assertEqual((code, show['tags']), (200, ['热点', '访谈']))
            item = {**item, 'id': 'podcast:ximalaya:44', 'url': 'https://www.ximalaya.com/album/44',
                    'sourceGenres': None, 'sourceTags': [None, 123, '作者名字', '2024']}
            code, show = self.collect('podcast', 'ximalaya', item, episodeSelection={'id':'1','page':1,'catalog':'ximalaya'})
            self.assertEqual((code, show['tags']), (200, []))

    def test_ximalaya_podcast_collects_the_selected_page_episode(self):
        item = {'id': 'podcast:ximalaya:42', 'title': '节目', 'url': 'https://www.ximalaya.com/album/42'}

        def worker(value, action):
            self.assertEqual(action, 'ximalaya')
            params = json.loads(value)
            self.assertEqual(params['operation'], 'episodes')
            self.assertEqual(params['id'], '42')
            if params.get('page', 1) == 1:
                return {'rows': [{'trackId': 101, 'trackName': 'First'}], 'hasMore': True}
            return {'rows': [{'trackId': 201, 'trackName': 'Second page'}, {'trackId': 202, 'trackName': 'Selected'}], 'hasMore': False}

        with mock.patch.object(musicdl_catalog, '_run_musicdl', side_effect=worker):
            query = {'source': ['ximalaya'], 'url': [item['url']], 'page': ['1']}
            code, options = self.call_get(self.catalog + '/episodes', query)
            self.assertEqual((code, options['hasMore']), (200, True))
            query['page'] = ['2']
            code, options = self.call_get(self.catalog + '/episodes', query)
            self.assertEqual((code, options['hasMore']), (200, False))
            selection = {'id': '202', 'page': 2, 'catalog': options['catalog']}
            self.assertEqual(self.collect('podcast', 'ximalaya', item, episodeSelection={**selection, 'id': '999'})[0], 404)
            self.assertEqual(self.call_get(self.catalog + '/shows'), (200, {'shows': []}))
            self.assertEqual(self.collect('podcast','ximalaya',item)[0],400)
            code, first = self.collect('podcast', 'ximalaya', item, episodeSelection={**selection,'id':'101','page':1})
            self.assertEqual((code, first['id']), (200, f"{item['id']}:101"))
            self.assertEqual(self.collect('podcast', 'ximalaya', item, episodeSelection={**selection, 'id': '101', 'page': 1})[0], 409)
            code, show = self.collect('podcast', 'ximalaya', item, episodeSelection=selection)
            self.assertEqual((code, show['id']), (200, f"{item['id']}:202"))
            self.assertEqual([episode['id'] for episode in show['episodes']], ['202'])
            self.assertNotIn('episodeCount', show)
            self.assertEqual(self.collect('podcast', 'ximalaya', item, episodeSelection=selection)[0], 409)
            code, second = self.collect('podcast', 'ximalaya', item, episodeSelection={**selection, 'id': '201'})
            self.assertEqual((code, second['id']), (200, f"{item['id']}:201"))
            self.assertEqual(self.call_get(self.catalog + '/shows')[1]['shows'], [second, show, first])

    def test_audiobook_without_an_episode_cannot_be_saved(self):
        item = {'title': '节目', 'url': 'https://www.ximalaya.com/album/42'}
        with mock.patch.object(radio_catalog, '_ximalaya', return_value={'rows': []}):
            self.assertEqual(self.collect('audiobook', 'ximalaya', item)[0], 404)
            self.assertEqual(self.call_get(self.catalog + '/shows'), (200, {'shows': []}))
