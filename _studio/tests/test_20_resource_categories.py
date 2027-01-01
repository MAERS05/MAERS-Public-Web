"""逻辑类别、封面发布和相册改名回归。"""

import base64
import hashlib
import io
import json
from pathlib import Path
from unittest import mock

from PIL import Image

from services import category_covers, category_protection, cms, crypto_keyring, janitor, local_media, photos, private_session, resource_categories, storage
from .helpers import make_test_png_bytes
from .node_runtime import NodeTestCase
from .sandbox import SandboxTestCase


class Test20_ResourceCategories(SandboxTestCase, NodeTestCase):
    endpoint = '/api/catalog/resource-categories'
    tags_endpoint = '/api/catalog/resource-category-tags'

    def save_category(self, scope, identity, items, *, previous=None, title='类别', **fields):
        data = {'title': title, 'items': items}
        return self.call_post(self.endpoint, {'scope': [scope]},
                              {'id': identity, 'previous': previous, 'data': data, **fields})

    def test_owner_favorites_can_be_marked_and_published(self):
        photo = self.upload_png('album', 'favorite.png', 'blue')
        bvid = 'BV1GJ411x7h7'
        storage.write_json(self.data_path('music-data.json'), [{'bvid': bvid, 'title': '视频', 'tags': []}])
        endpoint = '/api/catalog/resource-favorites'
        self.assertEqual(self.call_get(endpoint)[1], {'favorites': {}})
        for scope, identity in (('photos', photo['id']), ('video', bvid)):
            body = {'scope': scope, 'id': identity, 'saved': True}
            self.assertEqual(self.call_post(endpoint, body=body)[0], 200)
            self.assertEqual(self.call_post(endpoint, body=body)[1]['favorites'][scope], [identity])
        self.assertEqual(self.call_post(endpoint, body={'scope': 'video', 'id': 'missing', 'saved': True})[0], 400)
        self.run_node_esm('const fixture = ' + json.dumps({'root': self.temp_root, 'photo': photo['id'], 'video': bvid}) + ';\n' + r"""
            const { gallerySource } = await import('./frontend/tooling/gallery-source.ts');
            const { librarySource } = await import('./frontend/tooling/library-source.ts');
            const assets = new Map();
            const context = { emitFile: ({ fileName, source }) => assets.set(fileName, JSON.parse(source)) };
            gallerySource(fixture.root).generateBundle.call(context);
            librarySource(fixture.root).generateBundle.call(context);
            assert.deepEqual(assets.get('gallery/index.json').favoriteIds, [fixture.photo]);
            assert.deepEqual(assets.get('library/resource-favorites.json'), { video: [fixture.video] });
        """, node_args=('--experimental-strip-types',))
        from services import cloud_categories
        self.assertEqual(cloud_categories.apply({'scope': 'video', 'id': bvid, 'operation': 'favorite', 'payload': {'saved': False}})[0], 200)
        self.assertEqual(self.call_get(endpoint)[1], {'favorites': {'photos': [photo['id']]}})


    def test_viewer_favorite_controls_and_browser_overrides(self):
        self.run_node_esm('const root = ' + json.dumps(self.temp_root) + ';\n' + r"""
            const { join } = await import('node:path');
            const { createServer } = await import('./frontend/node_modules/vite/dist/node/index.js');
            const { createElement } = await import('./frontend/node_modules/react/index.js');
            const { renderToStaticMarkup } = await import('./frontend/node_modules/react-dom/server.js');
            const frontend = join(process.cwd(), 'frontend');
            const vite = await createServer({ root: frontend, configFile: false, cacheDir: join(root, 'vite-cache'),
              resolve: { alias: { '@': join(frontend, 'src') } },
              server: { middlewareMode: true, watch: null, ws: false } });
            try {
              const { LibraryFavoriteStatus } = await vite.ssrLoadModule('/src/viewer/library-ui.tsx');
              const { ViewerFavoritesContext, isLocalFavoriteHost, applyFavoriteOverrides, changeFavoriteOverride } = await vite.ssrLoadModule('/src/lib/viewer-favorites.ts');
              assert.equal(isLocalFavoriteHost('127.0.0.1'), true);
              assert.equal(isLocalFavoriteHost('localhost'), true);
              assert.equal(isLocalFavoriteHost('www.example.com'), false);
              const props = { scope: 'music', id: 'netease:123', saved: true };
              const online = renderToStaticMarkup(createElement(LibraryFavoriteStatus, props));
              assert.match(online, /<button\b/);
              assert.doesNotMatch(online, /\sdisabled(?:=|\s|>)/);
              assert.match(online, /aria-label="取消收藏"/);
              assert.match(online, /fill="currentColor"/);
              const local = renderToStaticMarkup(createElement(ViewerFavoritesContext.Provider,
                { value: { favorites: {}, overrides: {}, refresh() {}, save() {} } },
                createElement(LibraryFavoriteStatus, props)));
              assert.match(local, /<button\b/);
              assert.match(local, /aria-pressed="true"/);
              assert.match(local, /aria-label="取消收藏"/);
              assert.doesNotMatch(local, /\sdisabled(?:=|\s|>)/);
              let choices = changeFavoriteOverride({}, { scope: 'music', id: 'owner', saved: false });
              choices = changeFavoriteOverride(choices, { scope: 'music', id: 'visitor', saved: true });
              assert.deepEqual([...applyFavoriteOverrides(['owner', 'retained'], choices.music)], ['retained', 'visitor']);
              const restored = JSON.parse(JSON.stringify(choices));
              assert.deepEqual([...applyFavoriteOverrides(['owner', 'new-owner'], restored.music)], ['new-owner', 'visitor']);
              assert.deepEqual([...applyFavoriteOverrides(['BV123'], { BV123: false })], []);
            } finally { await vite.close(); }
        """, node_args=('--experimental-strip-types',))

    def test_gallery_and_library_share_one_dev_refresh(self):
        self.run_node_esm('const root = ' + json.dumps(self.temp_root) + ';\n' + r"""
            const { EventEmitter } = await import('node:events');
            const { join } = await import('node:path');
            const { gallerySource } = await import('./frontend/tooling/gallery-source.ts');
            const { librarySource } = await import('./frontend/tooling/library-source.ts');
            const watcher = new EventEmitter();
            watcher.add = () => {};
            const messages = [];
            const server = {watcher, middlewares:{use(){}}, ws:{send:(message) => messages.push(message.event)}};
            gallerySource(root).configureServer(server);
            librarySource(root).configureServer(server);
            watcher.emit('change', join(root, 'data/crypto-keyring.json'));
            await Promise.resolve();
            assert.deepEqual(messages, ['maers:public-data-changed']);
            watcher.emit('change', join(root, 'data/photos-data.json'));
            await Promise.resolve();
            assert.equal(messages.length, 2);
            watcher.emit('change', join(root, 'data/resource-favorites.json'));
            await Promise.resolve();
            assert.deepEqual(messages, ['maers:public-data-changed', 'maers:public-data-changed', 'maers:resource-favorites-changed']);
        """, node_args=('--experimental-strip-types',))

    def test_dev_site_settings_load_without_building_collection_indexes(self):
        self.run_node_esm('const root = ' + json.dumps(self.temp_root) + ';\n' + r"""
            const { EventEmitter } = await import('node:events');
            const { unlinkSync, writeFileSync } = await import('node:fs');
            const { join } = await import('node:path');
            const { librarySource } = await import('./frontend/tooling/library-source.ts');
            // The settings response should work before the library source has been initialized.
            unlinkSync(join(root, 'data', 'music-data.json'));
            const settings = join(root, 'data', 'site-settings.json');
            const watcher = Object.assign(new EventEmitter(), { add() {} });
            const handlers = new Map();
            librarySource(root).configureServer({
              watcher, middlewares: { use: (path, handler) => handlers.set(path, handler) }, ws: { send() {} },
            });
            async function readSettings() {
              const response = { statusCode: 200, setHeader() {}, end(body) { this.body = body } };
              await handlers.get('/library/')({method:'GET',url:'/site-settings.json',headers:{}}, response,
                () => assert.fail('The settings endpoint must handle this request'));
              assert.equal(response.statusCode, 200);
              return JSON.parse(response.body).name;
            }
            writeFileSync(settings, JSON.stringify({name:'Initial Name'}));
            assert.equal(await readSettings(), 'Initial Name');
            writeFileSync(settings, JSON.stringify({name:'Updated Name'}));
            watcher.emit('change', settings);
            assert.equal(await readSettings(), 'Updated Name');
        """, node_args=('--experimental-strip-types',))

    def test_automatic_cover_uses_first_member_with_an_image_in_display_order(self):
        self.run_node_esm(r"""
            const { automaticCategoryCover, categoryResourceCover } = await import('./frontend/src/lib/resource-categories.ts');
            const members = new Set(['second', 'empty', 'first']);
            const resources = [
              { id: 'outside', cover: 'outside.webp' },
              { id: 'empty', cover: null },
              { id: 'first', cover: 'first.webp' },
              { id: 'second', cover: 'second.webp' },
            ];
            assert.equal(automaticCategoryCover(members, resources), 'first.webp');
            assert.equal(automaticCategoryCover(members, resources.toReversed()), 'second.webp');
            assert.equal(automaticCategoryCover(members, resources, ['outside', 'empty', 'second']), 'second.webp');
            assert.equal(automaticCategoryCover(new Set(['empty']), resources), undefined);
            assert.equal(categoryResourceCover({ items: ['first', 'second'], coverItemId: 'second' }, resources), 'second.webp');
            assert.equal(categoryResourceCover({ items: ['first', 'empty'], coverItemId: 'empty' }, resources), 'first.webp');
            """, node_args=('--experimental-strip-types',))

    def test_category_content_is_editable_and_exported_without_formatting(self):
        content = '第一段\n\n# 第二段'
        for scope, identity in (('photos', 'a' * 32), ('music', 'b' * 32)):
            query = {'scope': [scope]}
            code, result = self.save_category(scope, identity, [])
            self.assertEqual(code, 200, result)
            category, = result['categories']
            draft = {'id': identity, 'previous': category, 'data': {'content': content}}
            self.assertEqual(self.call_post(self.endpoint, query, {**draft, 'data': {'content': []}})[0], 400)
            code, result = self.call_post(self.endpoint, query, draft)
            self.assertEqual(code, 200, result)
            self.assertEqual(result['categories'], [{**category, 'content': content}])
        self.run_node_esm('const root = ' + json.dumps(self.temp_root) + ';\n' + r"""
            const { gallerySource } = await import('./frontend/tooling/gallery-source.ts');
            const { librarySource } = await import('./frontend/tooling/library-source.ts');
            const assets = new Map();
            const context = { emitFile: ({ fileName, source }) => assets.set(fileName, JSON.parse(source)) };
            gallerySource(root).generateBundle.call(context);
            librarySource(root).generateBundle.call(context);
            assert.equal(assets.get('gallery/index.json').albums[0].content, '第一段\n\n# 第二段');
            assert.equal(assets.get('library/resource-categories.json').music[0].content, '第一段\n\n# 第二段');
            """, node_args=('--experimental-strip-types',))

    def test_gallery_uses_local_files_in_development_and_cloud_urls_in_build(self):
        photo = self.upload_png('album', 'visible.png', 'blue')
        hidden = self.upload_png('album', 'private.png', 'red')
        local_media.set_private([hidden[field] for field in ('path', 'thumb', 'preview')])
        self.run_node_esm('const root = ' + json.dumps(self.temp_root) + ';\nconst photo = ' + json.dumps(photo) + ';\n' + r"""
            const { existsSync, mkdirSync, writeFileSync } = await import('node:fs');
            const { join } = await import('node:path');
            const { gallerySource } = await import('./frontend/tooling/gallery-source.ts');
            const plugin = gallerySource(root);
            const settings = join(root, '_studio', 'tools', 'publish_config.json');
            mkdirSync(join(root, '_studio', 'tools'), { recursive: true });
            const handlers = new Map();
            plugin.configureServer({
              middlewares: { use: (prefix, handle) => handlers.set(prefix, handle) },
              watcher: { add() {}, on() {} },
            });
            const read = (prefix) => new Promise((resolve, reject) => {
              const response = { setHeader() {}, end: (body) => {
                if (body) resolve(JSON.parse(body)); else reject(new Error(String(response.statusCode)));
              } };
              handlers.get(prefix)({ method: 'GET', url: '/index.json' }, response, reject);
            });
            const build = (dir) => {
              let data;
              plugin.generateBundle.call({ emitFile: ({ fileName, source }) => {
                if (fileName === 'gallery/index.json') data = JSON.parse(source);
              } });
              plugin.writeBundle({ dir });
              return data;
            };
            const admin = '/api/private/media/category-preview/gallery/';
            const viewer = '/gallery/';
            const base = 'https://images.example/';
            writeFileSync(settings, JSON.stringify({ MEDIA_PUBLIC_BASE: base }));
            const development = await read(viewer);
            assert.equal(development.photos.length, 1);
            for (const field of ['original', 'thumb', 'src']) assert.match(development.photos[0][field], /^gallery\/media\//);
            const cloudDir = join(root, 'cloud-build');
            const cloud = build(cloudDir);
            assert.equal(cloud.photos.length, 1);
            assert.equal(cloud.photos[0].original, base + photo.path);
            assert.equal(cloud.photos[0].thumb, base + photo.thumb);
            assert.equal(cloud.photos[0].src, base + photo.preview);
            assert.match((await read(admin)).photos[0].src, /^gallery\/media\//);
            assert(!existsSync(join(cloudDir, (await read(admin)).photos[0].src)));
            const direct = 'https://s3.us-west-004.backblazeb2.com/photo-bucket/';
            writeFileSync(settings, JSON.stringify({ MEDIA_PUBLIC_BASE: '', MEDIA_PUBLIC_PHOTO_DEFAULT_BASE: direct }));
            assert.equal(build(cloudDir).photos[0].src, direct + photo.preview);
            writeFileSync(settings, JSON.stringify({ MEDIA_PUBLIC_BASE: '' }));
            const local = await read(viewer);
            assert.equal(local.photos.length, 1);
            for (const field of ['original', 'thumb', 'src']) assert.match(local.photos[0][field], /^gallery\/media\//);
            const localDir = join(root, 'local-build');
            assert.deepEqual(build(localDir), local);
            assert(existsSync(join(localDir, local.photos[0].src)));
            """, node_args=('--experimental-strip-types',))

    def test_hosted_build_uses_public_images_and_includes_markdown_from_source(self):
        gallery_cover = f"photos-{'a' * 32}-{'b' * 16}.webp"
        film_cover = f"videos-{'c' * 32}-{'b' * 16}.webp"
        poster = 'photos/images/filmcovers/poster.png'
        storage.write_json(self.root_path('_studio', 'tools', 'publish_config.json'), {
            'MEDIA_PUBLIC_BASE': 'https://images.example/media',
        })
        storage.write_json(self.data_path('photos-data.json'), {
            'album': [
                {'id': 'photo', 'name': '雪 #.png', 'path': 'photos/images/album/雪 #.png', 'preview': 'photos/previews/album/雪 #.avif', 'tags': [], 'created_at': 1700000000},
                {'id': 'invalid', 'preview': 'photos/previews/../escape.avif'},
            ],
            'filmcovers': [{'path': poster, 'preview': 'photos/previews/filmcovers/poster.avif', 'width': 60, 'height': 90}],
        })
        storage.write_json(self.data_path('videos-tree.json'), {'root': [
            {'id': 'film', 'title': '影片', 'type': 'note', 'content': '我的正文',
             'coverImage': poster, 'tmdb': {'overview': '来源简介'}},
        ]})
        storage.write_json(self.data_path('resource-categories.json'), {
            'photos': [{'id': 'a' * 32, 'title': '照片', 'items': ['photo'], 'cover': gallery_cover}],
            'videos': [{'id': 'c' * 32, 'title': '影视', 'items': ['film'], 'cover': film_cover}],
        })
        self.run_node_esm('const root = ' + json.dumps(self.temp_root) + ';\n' + r"""
            const { gallerySource } = await import('./frontend/tooling/gallery-source.ts');
            const { librarySource } = await import('./frontend/tooling/library-source.ts');
            const files = new Map();
            const context = { emitFile: ({ fileName, source }) => files.set(fileName, JSON.parse(source)) };
            gallerySource(root).generateBundle.call(context);
            librarySource(root).generateBundle.call(context);
            const gallery = files.get('gallery/index.json');
            assert.deepEqual(gallery.photos.map(photo => photo.id), ['photo']);
            assert.equal(gallery.photos[0].src, 'https://images.example/media/photos/previews/album/%E9%9B%AA%20%23.avif');
            assert.equal(gallery.photos[0].width, 0);
            assert.match(gallery.albums[0].coverPreview, /^https:\/\/images\.example\/media\/photos\/previews\/category-covers\//);
            const [film, extra] = files.get('library/videos.json').films;
            assert.equal(extra, undefined);
            assert.equal(film.poster.src, 'https://images.example/media/photos/previews/filmcovers/poster.avif');
            assert.equal(film.poster.height, 90);
            assert.equal(film.customMarkdown, '来源简介\n\n我的正文');
            assert.equal(film.customMarkdownUrl, undefined);
            assert.match(files.get('library/resource-categories.json').videos[0].coverPreview,
              /^https:\/\/images\.example\/media\/photos\/previews\/category-covers\//);
            """, node_args=('--experimental-strip-types',))

    def test_gallery_publish_dimensions_survive_an_index_save_without_local_images(self):
        self.upload_png('album', 'dimensions.png', 'blue')
        record, = self.gallery_json()['album']
        with Image.open(self.root_path(record['preview'])) as image:
            self.assertEqual((record['width'], record['height']), image.size)
        for key in ('path', 'thumb', 'preview'):
            Path(self.root_path(record[key])).unlink()
        photos.rebuild_cache()
        photos.sync_gallery_js()
        saved, = self.gallery_json()['album']
        for field in ('width', 'height', 'thumbWidth'):
            self.assertEqual(saved[field], record[field])

    def test_protected_publish_reuses_chunks_until_content_or_access_changes(self):
        self.run_node_esm('const root = ' + json.dumps(self.temp_root) + ';\n' + r"""
            const { generateKeyPairSync } = await import('node:crypto');
            const { mkdirSync, readdirSync, readFileSync, statSync, utimesSync, writeFileSync } = await import('node:fs');
            const { join } = await import('node:path');
            const { createProtectedExport } = await import('./frontend/tooling/protected-categories.ts');
            const { publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
            const group = { v: 1, dek_id: 'test-key', pw: { salt: '', iter: 100000, wrap: 'test-wrap' } };
            const wrapped = { dekId: group.dek_id, publicKey: publicKey.export({ type: 'spki', format: 'der' }).toString('base64'), privateKey: 'fixture' };
            writeFileSync(join(root, 'data', 'crypto-keyring.json'), JSON.stringify({ groups: { first: group, second: group } }));
            writeFileSync(join(root, 'data', 'resource-category-keys.json'), JSON.stringify({ first: wrapped, second: wrapped }));
            const source = join(root, 'a.png');
            const other = join(root, 'b.png');
            writeFileSync(source, 'first');
            writeFileSync(other, 'other');
            const files = new Map([['a', { source, size: 5, mime: 'image/png' }], ['b', { source: other, size: 5, mime: 'image/png' }]]);
            const cache = join(root, 'protected-cache');
            const output = join(root, 'dist');
            const freshOutput = join(root, 'fresh-dist');
            const assets = (dir) => join(dir, 'category-protected', 'photos-assets');
            function build(dir, shared = false) {
              mkdirSync(dir, { recursive: true });
              const sealed = createProtectedExport(root, 'photos', files, cache);
              sealed.seal('photos', 'a'.repeat(32), 'first', {}, [{ src: 'a' }, { src: 'b' }]);
              if (shared) sealed.seal('photos', 'b'.repeat(32), 'second', {}, [{ src: 'a' }]);
              sealed.finish();
              sealed.write(dir);
              return readdirSync(assets(dir)).sort();
            }
            const initial = build(output);
            assert.equal(initial.length, 2);
            const obsolete = join(assets(output), '0'.repeat(32));
            mkdirSync(obsolete);
            writeFileSync(join(obsolete, '0.bin'), 'obsolete');
            const times = initial.map((id) => statSync(join(assets(output), id, '0.bin')).mtimeMs);
            assert.deepEqual(build(output), initial);
            assert.deepEqual(initial.map((id) => statSync(join(assets(output), id, '0.bin')).mtimeMs), times);
            assert.deepEqual(build(freshOutput), initial);
            for (const id of initial) {
              assert.deepEqual(readFileSync(join(assets(output), id, '0.bin')), readFileSync(join(assets(freshOutput), id, '0.bin')));
            }
            const originalStat = statSync(source);
            writeFileSync(source, 'edits');
            utimesSync(source, originalStat.atime, originalStat.mtime);
            const changed = build(output);
            assert.equal(changed.length, 2);
            assert.equal(changed.filter((id) => initial.includes(id)).length, 1);
            const accessChanged = build(output, true);
            assert.equal(accessChanged.length, 2);
            assert.equal(accessChanged.filter((id) => changed.includes(id)).length, 1);
            assert.equal(readdirSync(join(cache, 'photos')).length, 2);
            """, node_args=('--experimental-strip-types',))

    def test_protected_category_takes_precedence_over_public_membership(self):
        scope = {'scope': ['music']}
        public_id, locked_id, album_id, group = 'a' * 32, 'b' * 32, 'd' * 32, 'g_' + 'c' * 32
        track = {'id': 'netease:123', 'title': '加密单曲', 'artist': '', 'album': '',
                 'cover': 'https://p1.music.126.net/example=/123.jpg'}
        photo = self.upload_png('album', 'private.png', 'red')
        storage.write_json(self.data_path('musicdl-tracks.json'), [track])
        for favorite_scope, identity in (('music', track['id']), ('photos', photo['id'])):
            self.assertEqual(self.call_post('/api/catalog/resource-favorites', body={
                'scope': favorite_scope, 'id': identity, 'saved': True,
            })[0], 200)
        code, result = self.save_category('music', public_id, [track['id']], title='公开类别')
        self.assertEqual(code, 200, result)

        master = base64.b64encode(b'm' * 32).decode('ascii')
        member = base64.b64encode(b'g' * 32).decode('ascii')
        slot = {'salt': 'YQ==', 'iter': 100000, 'wrap': 'enc:YQ==.Yg=='}
        ring = {'v': 1, 'master_only': True, 'dek_id': private_session.key_identity(master), 'pw': slot, 'rc': slot,
                'groups': {group: {'v': 1, 'name': '测试组', 'dek_id': private_session.key_identity(member),
                                   'pw': slot, 'master_wrap': 'enc:YQ==.Yg=='}}}
        self.assertEqual(crypto_keyring.save(ring)[0], 200)
        storage.write_json(self.root_path('_studio/tools/publish_config.json'), {'MEDIA_PRIVATE_BASE':'https://private.example'})
        request = {'id': locked_id, 'previous': None,
                   'data': {'title': '私藏歌单', 'items': [track['id']], 'group': group}}
        self.assertEqual(self.call_post(self.endpoint, scope, request)[0], 403)
        with private_session.context():
            private_session.start({'keys': {'default': master, group: member}})
            self.addCleanup(private_session.close, {})
            code, result = self.call_post(self.endpoint, scope, request)
            photo_code, photo_result = self.call_post(self.endpoint, {'scope': ['photos']}, {
                'id': album_id, 'previous': None, 'data': {'title': '私藏照片', 'items': [photo['id']], 'group': group},
            })
            content_code, content = self.call_get('/api/crypto/group-content')
        self.assertEqual(code, 200, result)
        self.assertEqual(photo_code, 200, photo_result)
        public, locked = result['categories']
        self.assertEqual(public['items'], locked['items'])
        self.assertEqual(locked['group'], group)
        self.assertEqual(crypto_keyring.group_usage()[group], 2)
        self.assertEqual(content_code, 200, content)
        self.assertEqual({(item['scope'], item['title'], item['items']) for item in content['groups'][group]},
                         {('music', '私藏歌单', 1), ('photos', '私藏照片', 1)})
        self.assertEqual(self.call_get('/api/crypto/group-content')[0], 403)
        self.assertEqual(crypto_keyring.save({**ring, 'groups': {}})[0], 409)
        self.assertFalse(category_protection.permit_library_item('music', track['id'], None))
        from services import cloud_categories
        favorite_draft = {'scope': 'music', 'id': track['id'], 'operation': 'favorite', 'payload': {'saved': True}}
        self.assertEqual(cloud_categories.apply(favorite_draft)[0], 409)
        self.assertEqual(cloud_categories.apply(favorite_draft, group)[0], 200)
        proof = hashlib.sha256(('maers-category-access-v1|' + member).encode()).hexdigest()
        self.assertTrue(category_protection.permit_library_item('music', track['id'], proof))

        row = self.gallery_json()['album'][0]
        fixture = dict(root=self.temp_root, group=group, member=member, proof=proof, albumId=album_id, photo=row)
        self.run_node_esm('const { root, group, member, proof, albumId, photo } = ' + json.dumps(fixture) + ';\n' + r"""
            const { createHash } = await import('node:crypto');
            const { mkdirSync, unlinkSync, writeFileSync } = await import('node:fs');
            const { join } = await import('node:path');
            const { gallerySource } = await import('./frontend/tooling/gallery-source.ts');
            const { librarySource } = await import('./frontend/tooling/library-source.ts');
            const { default: worker } = await import('./_studio/worker/cloudflare-worker-sync.js');
            const { passwordSlot } = await import('./frontend/src/lib/keyring-crypto.ts');
            const { createServer } = await import('./frontend/node_modules/vite/dist/node/index.js');
            const files = new Map();
            const context = { emitFile: ({ fileName, source }) => files.set(fileName, JSON.parse(source)) };
            gallerySource(root).generateBundle.call(context);
            librarySource(root).generateBundle.call(context);
            const [publicCategory, lockedCategory] = files.get('library/resource-categories.json').music;
            assert.deepEqual(publicCategory.items, []);
            assert.deepEqual(lockedCategory.items, []);
            assert.equal(lockedCategory.locked, true);
            assert.equal(lockedCategory.title, '加密类别');
            assert.deepEqual(files.get('library/musicdl-tracks.json').tracks, []);
            assert.deepEqual(files.get('library/resource-favorites.json'), {});
            assert.match(files.get('category-protected/music/' + lockedCategory.id + '.json').ciphertext, /^enc:/);
            const gallery = files.get('gallery/index.json');
            assert.deepEqual(gallery.albums.map(({ title, count }) => [title, count]), [['加密类别', 0]]);
            assert.deepEqual(gallery.photos, []);
            assert.deepEqual(gallery.favoriteIds, []);
            const accessIndex = files.get('gallery/protected.json');
            assert.deepEqual(accessIndex.categories, [{ scope: 'photos', id: albumId, group }, { scope: 'music', id: lockedCategory.id, group }]);

            const password = 'fixture-password';
            accessIndex.groups[group].pw = await passwordSlot(member, password);
            globalThis.isSecureContext = true;
            globalThis.location = new URL('https://viewer.example/');
            Object.defineProperty(globalThis, 'navigator', { value: { serviceWorker: {
              controller: { scriptURL: 'https://viewer.example/category-media-sw.js' },
              addEventListener() {}, register() {},
            } } });
            globalThis.fetch = async (url) => {
              assert(files.has(url.slice(1)), url);
              return Response.json(files.get(url.slice(1)));
            };
            const vite = await createServer({ root: join(process.cwd(), 'frontend'), configFile: false, cacheDir: join(root, 'vite-cache'),
              mode: 'test', server: { middlewareMode: true, watch: null, ws: false } });
            try {
              const { openViewerAccess } = await vite.ssrLoadModule('/src/lib/viewer-access.ts');
              const { mergeViewerCollections } = await vite.ssrLoadModule('/src/lib/viewer-collections.ts');
              const { categoryPlaybackHeaders, protectedAssetUrl } = await vite.ssrLoadModule('/src/lib/protected-category.ts');
              const signal = new AbortController().signal;
              await assert.rejects(openViewerAccess('wrong-password', signal), /密码错误/);
              assert.equal(categoryPlaybackHeaders('music', 'netease:123'), undefined);
              const { albums, categories, passwordGroups } = await openViewerAccess(password, signal);
              assert.deepEqual([...passwordGroups], [[group, '测试组']]);
              const [album] = albums;
              assert.equal(album.albums[0].title, '私藏照片');
              assert.equal(album.photos.length, 1);
              assert.deepEqual(album.favoriteIds, [photo.id]);
              assert.match(protectedAssetUrl(album.photos[0].src), /^\/category-media\//);
              const publicGallery = { ...gallery, photos: [{ id: 'public-photo' }] };
              assert.deepEqual(mergeViewerCollections(publicGallery, [], (data) => data.photos).items.map(({ id }) => id), ['public-photo']);
              const unlockedGallery = mergeViewerCollections(publicGallery, [...albums, album], (data) => data.photos);
              assert.deepEqual(unlockedGallery.items.map(({ id }) => id), ['public-photo', photo.id]);
              assert.match(protectedAssetUrl(unlockedGallery.items[1].src), /^\/category-media\//);
              const { category, data } = categories.get('music/' + lockedCategory.id);
              assert.equal(category.title, '私藏歌单');
              assert.equal(category.coverPreview, 'https://p1.music.126.net/example=/123.jpg');
              assert.equal(data.tracks[0].title, '加密单曲');
              assert.deepEqual(data.favoriteIds, ['netease:123']);
              const library = mergeViewerCollections({ tracks: [{ id: 'netease:456' }] }, [data, data], (value) => value.tracks);
              assert.deepEqual(library.items.map(({ id }) => id), ['netease:456', 'netease:123']);
              assert.deepEqual(categoryPlaybackHeaders('music', 'netease:123'), { 'X-MAERS-Category-Proof': proof });

              const keys = [...new Set([photo.path, photo.preview, photo.thumb])];
              for (const key of keys) unlinkSync(join(root, key));
              mkdirSync(join(root, '_studio/tools'), { recursive: true });
              writeFileSync(join(root, '_studio/tools/publish_config.json'), JSON.stringify({ MEDIA_PUBLIC_BASE: 'https://public.example', MEDIA_PRIVATE_BASE: 'https://private.example' }));
              assert.throws(() => gallerySource(root).generateBundle.call(context), /同步到云端存储/);
              writeFileSync(join(root, 'data/private-gallery-photos.json'), JSON.stringify({
                [photo.id]: { groups: [group] },
              }));
              gallerySource(root).generateBundle.call(context);
              assert.equal(files.get('gallery/protected.json').mediaBase, 'https://private.example');
              writeFileSync(join(root, '_studio/tools/publish_config.json'), JSON.stringify({
                MEDIA_PUBLIC_BASE: 'https://public.example', MEDIA_PRIVATE_BASE: 'https://sync.example',
              }));
              gallerySource(root).generateBundle.call(context);
              const index = files.get('gallery/protected.json');
              index.groups[group].pw = accessIndex.groups[group].pw;
              assert.deepEqual(files.get('gallery/index.json').photos, []);
              const { albums: [remoteAlbum] } = await openViewerAccess(password, signal);
              const digest = (value) => createHash('sha256').update(value).digest('hex');
              const encodedKey = photo.preview.split('/').map(encodeURIComponent).join('/');
              const url = new URL(remoteAlbum.photos[0].src);
              assert.equal(url.origin, 'https://sync.example');
              assert.equal(url.pathname, '/private/' + encodedKey);
              assert.equal(url.searchParams.get('g'), group);
              const token = digest('maers-private-access-v1|' + member);
              assert.equal(url.searchParams.get('t'), token);

              const otherGroup = 'g_' + 'e'.repeat(32);
              const otherToken = digest('another group');
              const reads = [];
              const policies = new Map([
                ['_maers/private-tokens/' + group + '.json', { hash: digest(token) }],
                ['_maers/private-tokens/' + otherGroup + '.json', { hash: digest(otherToken) }],
                ['_maers/media-groups/' + digest(photo.preview) + '.json', { key: photo.preview, groups: [group] }],
              ]);
              const env = { MEDIA_S3: JSON.stringify({provider:'r2',endpoint_url:'https://'+'a'.repeat(32)+'.r2.cloudflarestorage.com',bucket_name:'private-photos',access_key_id:'id',secret_access_key:'secret'}) };
              globalThis.fetch=async input=>{
                const key=decodeURIComponent(new URL(input).pathname.replace('/private-photos/private/',''));
                if(key.startsWith('_maers/'))return policies.has(key)?Response.json(policies.get(key)):new Response(null,{status:404});
                reads.push(key);return new Response('image');
              };
              const read = (query) => worker.fetch(new Request(url.origin + url.pathname + '?' + new URLSearchParams(query)), env);
              assert.equal((await read({ g: group })).status, 403);
              assert.equal((await read({ g: otherGroup, t: otherToken })).status, 403);
              assert.deepEqual(reads, []);
              const image = await worker.fetch(new Request(url), env);
              assert.equal(await image.text(), 'image');
              assert.equal(image.headers.get('Cache-Control'), 'no-store');
              assert.deepEqual(reads, [photo.preview]);
            } finally { await vite.close(); }
            """, node_args=('--experimental-strip-types',))

        with private_session.context():
            code, result = self.call_post(self.endpoint, scope, {'id': locked_id, 'previous': locked, 'data': {'group': None}})
        self.assertEqual(code, 200, result)
        self.assertEqual(result['categories'][0], public)
        self.assertTrue(category_protection.permit_library_item('music', track['id'], None))

    def test_category_photo_sync_follows_configured_buckets_and_retries_cleanup(self):
        from services import media_groups, media_jobs, media_store, operation_status

        self.upload_png('album', 'sync-private.png', 'red')
        photo, = self.gallery_json()['album']
        keys = [photo[field] for field in ('path', 'thumb', 'preview')]
        category_id, group = 'a' * 32, 'g_' + 'b' * 32
        main = base64.b64encode(b'm' * 32).decode()
        member = base64.b64encode(b'g' * 32).decode()
        slot = {'salt': 'YQ==', 'iter': 100000, 'wrap': 'enc:YQ==.Yg=='}
        ring = {'v': 1, 'master_only': True, 'dek_id': private_session.key_identity(main), 'pw': slot, 'rc': slot,
                'groups': {group: {'v': 1, 'name': '相册组', 'dek_id': private_session.key_identity(member),
                                   'pw': slot, 'master_wrap': 'enc:YQ==.Yg=='}}}
        self.assertEqual(crypto_keyring.save(ring)[0], 200)

        store = media_store.MediaStore(self.mock_s3, 'pub-bucket', 'priv-bucket')
        store.bucket_groups = {'archive': {'bucket': {'provider': 'r2',
                                'endpoint_url': 'https://' + 'a' * 32 + '.r2.cloudflarestorage.com',
                                'bucket_name': 'photos-archive'}}}
        store.write_buckets = {'public_photo': 'archive', 'private_photo': 'archive'}
        public = self.mock_s3.buckets['pub-bucket']
        sync = '/api/relay/publish-storage'
        manifest = Path(self.data_path('private-gallery-photos.json'))

        with mock.patch.object(media_store, 'get_store', return_value=store), \
                mock.patch.object(media_store, '_s3_client', return_value=self.mock_s3):
            for key in keys:
                store.write('public', key, Path(self.root_path(key)).read_bytes())
                media_jobs.enqueue('ensure', key, deferred=True, store=store)
            with private_session.context():
                private_session.start({'keys': {'default': main, group: member}})
                code, result = self.call_post(self.endpoint, {'scope': ['photos']}, {
                    'id': category_id, 'previous': None,
                    'data': {'title': '私有相册', 'items': [photo['id']], 'group': group},
                })
            private_session.close({})
            self.assertEqual(code, 200, result)
            self.assertEqual(set(public), set(keys))
            self.assertEqual(media_jobs.retry(keys, for_publish=True)['pending'], 3)
            self.assertFalse(manifest.exists())

            put = self.mock_s3.put_object
            def fail_copy(Bucket, Key, **options):
                if Bucket == 'photos-archive':
                    raise OSError('fixture copy failed')
                return put(Bucket=Bucket, Key=Key, **options)
            with mock.patch.object(self.mock_s3, 'put_object', side_effect=fail_copy):
                self.assertEqual(self.call_post(sync)[1]['images']['pending'], 3)
            self.assertEqual(set(public), set(keys))
            self.assertFalse(manifest.exists())
            self.assertEqual(store.bucket_id(keys[0]), 'default')

            delete = self.mock_s3.delete_object
            stages = []
            def fail_cleanup(Bucket, Key):
                if Bucket == 'pub-bucket':
                    stages.append(operation_status.running_progress(kind=operation_status.STORAGE_SYNC))
                    raise OSError('fixture cleanup failed')
                return delete(Bucket, Key)
            identity = operation_status.start(kind=operation_status.STORAGE_SYNC)
            try:
                with operation_status.bind(identity), mock.patch.object(self.mock_s3, 'delete_object', side_effect=fail_cleanup):
                    self.assertEqual(self.call_post(sync)[1]['images']['pending'], 3)
                self.assertEqual(stages, [{'message': '正在清理照片原存储位置', 'done': 0, 'total': 3}])
            finally:
                operation_status.finish(identity, True)
            archive = self.mock_s3.buckets['photos-archive']
            self.assertEqual(set(archive), {'private/' + key for key in keys})
            entry = json.loads(manifest.read_text(encoding='utf-8'))[photo['id']]
            self.assertEqual(entry['groups'], [group])
            self.assertTrue(entry['cleanup'])
            for key in keys:
                self.assertEqual(store.bucket_id(key), 'archive')
                self.assertEqual(json.loads(store.read_policy(media_groups.policy_key(key)))['groups'], [group])
            self.assertEqual(self.gallery_json()['album'][0]['bucketId'], 'archive')

            with mock.patch.object(self.mock_s3, 'put_object', wraps=put) as transfer:
                self.assertEqual(self.call_post(sync)[1]['images']['completed'], 3)
                transfer.assert_not_called()
            self.assertFalse(public)
            self.assertEqual(self.call_post(sync)[1]['images']['completed'], 0)

            current, = resource_categories.read_categories('photos')['categories']
            code, result = self.call_post(self.endpoint, {'scope': ['photos']}, {
                'id': category_id, 'previous': current, 'data': {'group': None},
            })
            self.assertEqual(code, 200, result)
            self.assertEqual(set(archive), {'private/' + key for key in keys})
            self.assertEqual(self.call_post(sync)[1]['images'], {'state': 'complete', 'completed': 3, 'pending': 0})
            self.assertEqual(set(archive), set(keys))
            self.assertEqual(json.loads(manifest.read_text(encoding='utf-8')), {})
            self.assertFalse(public)

    def test_viewer_password_index_supports_group_master_and_secondary_passwords(self):
        self.run_node_esm('const root = ' + json.dumps(self.temp_root) + ';\n' + r"""
            const { writeFileSync } = await import('node:fs');
            const { join } = await import('node:path');
            const { viewerProtectionIndex } = await import('./frontend/tooling/protected-categories.ts');
            const { newGroupKey, newMaster, refreshContentAccess } = await import('./frontend/src/lib/keyring-crypto.ts');
            const masterPassword = 'master-password';
            const secondaryPassword = 'secondary-password';
            const groupPassword = 'first-group-password';
            const first = 'g_' + 'a'.repeat(32), second = 'g_' + 'b'.repeat(32), unused = 'g_' + 'c'.repeat(32);
            const { ring, raw } = await newMaster(masterPassword);
            ring.groups = {
              [first]: { ...await newGroupKey(first, groupPassword, raw), name: '甲组' },
              [second]: { ...await newGroupKey(second, 'second-group-password', raw), name: '乙组' },
              [unused]: { ...await newGroupKey(unused, 'unused-group-password', raw), name: '空组' },
            };
            ring.content = { ...await newGroupKey('content', secondaryPassword, raw), wraps: {} };
            const configured = await refreshContentAccess(ring, raw);
            writeFileSync(join(root, 'data', 'crypto-keyring.json'), JSON.stringify(configured));
            const categories = {
              music: [
                { id: '1'.repeat(32), title: '甲组类别', items: [], group: first },
                { id: '2'.repeat(32), title: '乙组类别', items: [], group: second },
              ],
            };
            writeFileSync(join(root, 'data', 'resource-categories.json'), JSON.stringify(categories));
            const published = viewerProtectionIndex(join(root, 'data', 'crypto-keyring.json'), categories, 'https://private.example');
            assert.deepEqual(Object.keys(published.groups), [first, second]);
            assert.deepEqual(Object.keys(published.groups[first]), ['v', 'dek_id', 'pw', 'name']);
            assert.deepEqual(published.master.key, { v: 1, dek_id: ring.dek_id, pw: ring.pw });
            assert.deepEqual(published.master.wraps, { [first]: ring.groups[first].master_wrap, [second]: ring.groups[second].master_wrap });
            assert.deepEqual(Object.keys(published.secondary.wraps), [first, second]);
            assert.deepEqual(published.categories, [
              { scope: 'music', id: '1'.repeat(32), group: first },
              { scope: 'music', id: '2'.repeat(32), group: second },
            ]);
            assert.equal('albums' in published, false);
            const asset = JSON.stringify(published);
            for (const secret of [ring.rc.wrap, configured.content.master_wrap]) {
              assert(!asset.includes(secret));
            }
            """, node_args=('--experimental-strip-types',))

    def test_all_module_scopes_store_members_without_moving_resources(self):
        track = {'id': 'netease:123', 'title': '测试单曲', 'artist': '歌手', 'album': '', 'cover': ''}
        bvid = 'BV1GJ411x7h7'
        video = [{'bvid': bvid, 'title': '视频'}]
        fixtures = {
            'music': ('musicdl-tracks.json', [track], track['id']),
            'video': ('music-data.json', video, bvid),
            'space': ('space-tree.json', {'root': [{'id': 'website', 'type': 'link', 'name': '网站',
                                                  'url': 'https://example.org/', 'icon': '', 'content': '', 'tags': []}]}, 'website'),
        }
        for scope in ('videos', 'literature', 'games'):
            fixtures[scope] = (f'{scope}-tree.json', {'root': [{'id': scope, 'type': 'note', 'title': '资料'}]}, scope)

        for index, (scope, (file, source, item)) in enumerate(fixtures.items()):
            with self.subTest(scope=scope):
                path = Path(self.data_path(file))
                storage.write_json(str(path), source)
                initial = path.read_bytes()
                identity = f'{index:032x}'
                query = {'scope': [scope]}
                self.assertEqual(self.call_get(self.endpoint, query), (200, {'categories': []}))
                status, result = self.save_category(scope, identity, [item], title=' 第一个类别 ')
                self.assertEqual(status, 200, result)
                first, = result['categories']
                self.assertEqual(first, {'id': identity, 'title': '第一个类别', 'cover': None, 'items': [item]})
                status, result = self.save_category(scope, 'f' * 32, [item], title='第二个类别')
                self.assertEqual(status, 200, result)
                self.assertEqual([category['items'] for category in result['categories']], [[item], [item]])
                status, result = self.call_post(self.endpoint, query, {'id': identity, 'previous': first, 'data': None})
                self.assertEqual(status, 200, result)
                self.assertEqual([category['title'] for category in result['categories']], ['第二个类别'])
                self.assertEqual(path.read_bytes(), initial)
        self.assertEqual(self.call_get(self.endpoint, {'scope': ['album']})[0], 400)

    def test_category_order_changes_only_the_order_of_existing_categories(self):
        scope = {'scope': ['music']}
        first, second = 'a' * 32, 'b' * 32
        self.assertEqual(self.save_category('music', first, [], title='第一类')[0], 200)
        status, result = self.save_category('music', second, [], title='第二类')
        self.assertEqual(status, 200, result)
        original = result['categories']
        endpoint = self.endpoint + '/order'
        self.assertEqual(self.call_post(endpoint, scope, {'previous': [first, second], 'order': [second]})[0], 409)
        reorder = {'previous': [first, second], 'order': [second, first]}
        self.assertEqual(self.call_post(endpoint, scope, reorder), (200, {'categories': original[::-1]}))
        self.assertEqual(self.call_post(endpoint, scope, reorder), (200, {'categories': original[::-1]}))
        self.assertEqual(self.call_get(self.endpoint, scope), (200, {'categories': original[::-1]}))
        self.assertEqual(self.call_post(endpoint, scope, {'previous': [first, second], 'order': [first, second]})[0], 409)

    def test_category_item_orders_are_independent_and_preserved_when_members_change(self):
        scope = {'scope': ['videos']}
        first, second = 'a' * 32, 'b' * 32
        items = ['one', 'two', 'three']
        source = self.data_path('videos-tree.json')
        storage.write_json(source, {'root': [
            {'type': 'note', 'id': identity, 'title': identity} for identity in [*items, 'another']
        ]})
        self.assertEqual(self.save_category('videos', first, items, title='第一类')[0], 200)
        self.assertEqual(self.save_category('videos', second, items, title='第二类')[0], 200)
        order_endpoint = '/api/catalog/resource-order'
        module_order = {'scope': 'videos', 'previous': [], 'order': [*items, 'another']}
        self.assertEqual(self.call_post(order_endpoint, body=module_order)[0], 200)
        endpoint = '/api/catalog/resource-category-item-order'
        first_scope, second_scope = {**scope, 'id': [first]}, {**scope, 'id': [second]}
        self.assertEqual(self.call_post(endpoint, first_scope, {'previous': [], 'order': ['two', 'one', 'another']})[0], 409)
        reorder = {'previous': [], 'order': ['three', 'one', 'two']}
        code, result = self.call_post(endpoint, first_scope, reorder)
        self.assertEqual(code, 200, result)
        ordered = result['category']
        self.assertEqual(ordered['itemOrder'], reorder['order'])
        self.assertEqual(ordered['items'], items)
        self.assertEqual(self.call_post(endpoint, first_scope, reorder), (200, result))
        self.assertEqual(self.call_post(endpoint, first_scope, {'previous': [], 'order': items})[0], 409)
        self.assertEqual(self.call_post(endpoint, second_scope, {'previous': [], 'order': ['two', 'three', 'one']})[0], 200)
        code, updated = self.save_category('videos', first, ['one', 'three', 'another'], previous=ordered)
        self.assertEqual(code, 200, updated)
        self.assertEqual(updated['categories'][0]['itemOrder'], ['three', 'one'])
        self.assertEqual(updated['categories'][1]['itemOrder'], ['two', 'three', 'one'])
        code, attached = self.call_post('/api/catalog/resource-category-items', first_scope, {'itemId': 'two'})
        self.assertEqual(code, 200, attached)
        self.assertEqual(attached['category']['itemOrder'], ['two', 'three', 'one'])
        self.assertEqual(self.call_get(order_endpoint)[1]['orders']['videos'], module_order['order'])

    def test_new_videos_and_websites_precede_older_resources_in_the_default_view(self):
        old_url = 'https://www.youtube.com/watch?v=QwErTyUiOp1'
        new_url = 'https://www.youtube.com/watch?v=aB_cdEfGh12'
        storage.write_json(self.data_path('music-data.json'), [
            {'title': 'older video', 'url': old_url},
            {'title': 'next video', 'bvid': 'BV1GJ411x7h7'},
        ])
        self.assertEqual(self.call_post('/api/catalog/ytdlp/save', body={
            'url': new_url, 'title': 'new video', 'cover': '', 'duration': 30,
        }), (200, {'saved': True}))

        space_endpoint = '/api/space/bookmarks'
        old_site = {'type': 'link', 'id': 'old', 'name': 'old', 'url': 'https://example.org/', 'icon':'', 'content':'', 'tags':[]}
        first = old_site
        other = {**old_site, 'id': 'other', 'name': 'other'}
        storage.write_json(self.data_path('space-tree.json'), {'root': [first, other]})
        self.assertEqual(self.call_post('/api/catalog/resource-order', body={
            'scope': 'space', 'previous': [], 'order': ['old'],
        })[0], 200)
        revision = self.call_get(space_endpoint)[1]['revision']
        self.assertEqual(self.call_post(space_endpoint, body={
            'id': 'new', 'action': 'create', 'revision': revision,
            'data': {'name': 'new', 'url': 'https://example.net/', 'content': '', 'icon': '', 'tags': []},
        })[0], 200)

        self.run_node_esm('const root = ' + json.dumps(self.temp_root) + ';\n' + r"""
            const { librarySource } = await import('./frontend/tooling/library-source.ts');
            const assets = new Map();
            librarySource(root).generateBundle.call({ emitFile: ({ fileName, source }) => assets.set(fileName, JSON.parse(source)) });
            assert.deepEqual(assets.get('library/music.json').tracks.map(({ title }) => title), ['new video', 'older video', 'next video']);
            assert.deepEqual(assets.get('library/space.json').websites.map(({ id }) => id), ['new', 'old', 'other']);
            """, node_args=('--experimental-strip-types',))

    def test_global_tag_catalog_updates_members_with_shared_classification(self):
        inner=['同名','待删除']; outer=['同名','外部']
        fixtures={
            'music':('musicdl-tracks.json',[{'id':'netease:101','title':'曲','artist':'','album':'','cover':'','tags':inner},
                                          {'id':'netease:102','title':'曲','artist':'','album':'','cover':'','tags':outer}],'netease:101','netease:102'),
            'video':('music-data.json',[{'bvid':'BV1GJ411x7h7','title':'视频','tags':inner},
                                       {'bvid':'BV1xx411c7mD','title':'视频','tags':outer}],'BV1GJ411x7h7','BV1xx411c7mD'),
            'space':('space-tree.json',{'root':[{'id':key,'type':'link','name':key,'url':'https://example.org/',
                                              'tags':tags,'icon':'','content':''} for key,tags in [('in',inner),('out',outer)]]},'in','out'),
            'radio':('radio.json',{'shows':[{'id':f'podcast:ximalaya:{i}:{i+100}','kind':'podcast','source':'ximalaya',
                  'title':'广播','author':'','cover':'','url':f'https://www.ximalaya.com/album/{i}','customMarkdown':'',
                  'episodes':[{'id':str(i+100),'title':'单集','url':'','audioUrl':'','duration':None}],'tags':tags}
                   for i,tags in [(101,inner),(102,outer)]]},'podcast:ximalaya:101:201','podcast:ximalaya:102:202')
        }
        for scope in ('videos','literature','games'):
            fixtures[scope]=(f'{scope}-tree.json',{'root':[{'id':'in','type':'note','title':'成员','tags':inner},
                                                          {'id':'out','type':'note','title':'外部','tags':outer}]},'in','out')
        for scope,(file,data,member,outside) in fixtures.items():
            with self.subTest(scope=scope):
                storage.write_json(self.data_path(file),data)
                module={'music':'musicdl','video':'bilibili'}.get(scope,scope)
                before=[{'name':'模块分类','tags':[*inner,'外部']}]
                cms.save_tag_categories(before,module)
                first,second='a'*32,'b'*32
                self.assertEqual(self.save_category(scope,first,[member])[0],200)
                self.assertEqual(self.save_category(scope,second,[member,outside])[0],200)
                query={'module':[module]}
                draft={'categories':[{'name':'新分组','tags':['新标签','外部']}],
                       'previousCategories':before,'changes':[{'oldName':'同名','newName':'新标签'},{'oldName':'待删除','newName':None}]}
                self.assertEqual(self.call_post('/api/cms/tag_catalog',query,draft)[0],200)
                view=self.call_get(self.tags_endpoint,{'scope':[scope],'id':[first]})[1]
                self.assertEqual(view['tags'],['新标签'])
                shared=self.call_get(self.tags_endpoint,{'scope':[scope],'id':[second]})[1]
                self.assertEqual(set(shared['tags']),{'新标签','外部'})
                self.assertNotIn('tagCategories',self.call_get(self.endpoint,{'scope':[scope]})[1]['categories'][0])

    def test_resource_tags_follow_saved_category_and_tag_order(self):
        self.run_node_esm(r"""
const { orderResourceTags, groupTags } = await import('./frontend/src/lib/tag-categories.ts');
const categories = [
    { name: '明暗', tags: ['亮', '中', '暗'] },
    { name: '色温', tags: ['冷', '暖'] },
    { name: '色彩', tags: ['白', '灰', '黑'] },
];
assert.deepEqual(orderResourceTags(['灰', '中', '暖', '白'], categories), ['中', '暖', '白', '灰']);
assert.deepEqual(orderResourceTags(['新', '中'], categories), ['中', '新']);
assert.deepEqual(orderResourceTags([], categories), []);
const grouped = groupTags(categories, ['中', '暖', '白', '灰', '新'], true);
assert.deepEqual(grouped.map((group) => group.name), ['明暗', '色温', '色彩', '其它']);
assert.deepEqual(grouped.at(-1).tags, ['新']);
""", node_args=('--experimental-strip-types',))

    def test_shared_resource_search_text_uses_the_same_fields_in_both_views(self):
        self.run_node_esm(r"""
const { photoSearchText, musicSearchText, radioSearchText, videoSearchText, websiteSearchText, workSearchText } =
    await import('./frontend/src/lib/resource-search.ts');
const { matchesSearch } = await import('./frontend/src/lib/search.ts');
const { galleryPhotoDate, comparePhotoDates } = await import('./frontend/src/lib/gallery-types.ts');
const dated = ['19000101_000000.jpg', '21000301_000000.jpg', '24000229_123456.jpg', '99991231_235959.jpg']
    .map(name => ({ name, date: galleryPhotoDate(name, 1700000000) }));
const searchDates = query => dated.filter(photo => matchesSearch(photoSearchText(photo), query)).map(photo => photo.date);
assert.deepEqual(searchDates('1900'), ['1900-01-01']);
assert.deepEqual(searchDates('2100-03'), ['2100-03-01']);
assert.deepEqual(searchDates('2100-02-29'), []);
assert.deepEqual(searchDates('2400-02-29'), ['2400-02-29']);
assert.deepEqual(searchDates('9999.12.31'), ['9999-12-31']);
assert.deepEqual(searchDates('99991231'), ['9999-12-31']);
assert.deepEqual(dated.toSorted(comparePhotoDates), [...dated].reverse());
const photo = photoSearchText({
    name: '20240102_海边_0123456789abcdef0123456789abcdef.jpg',
    date: '2024-01-02', tags: ['暖', '中'],
});
assert.match(photo, /20240102_海边\.jpg/);
assert.match(photo, /20240102_海边_0123456789abcdef0123456789abcdef\.jpg/);
assert.match(photo, /2024-01-02/);
assert.match(photo, /暖/);
assert.equal(matchesSearch(photo, '2024-01-02 暖'), true);
assert.equal(matchesSearch(musicSearchText({ title: '晴天', artist: '周杰伦', album: '叶惠美', tags: ['流行'] }), '周杰伦'), true);
const radio = radioSearchText({ title: '频道', episodes: [{ title: '当集名称' }], author: '作者', tags: ['播客'] });
assert.equal(matchesSearch(radio, '当集名称'), true);
assert.equal(matchesSearch(radio, '频道'), true);
assert.equal(matchesSearch(radio, '播客'), true);
const video = videoSearchText({ title: '视频', tags: ['标签'], bvid: 'BV1xx411c7mD' });
assert.equal(matchesSearch(video, 'BV1xx411c7mD'), true);
assert.equal(matchesSearch(video, '标签'), true);
assert.equal(matchesSearch(video, '分类'), false);
assert.equal(matchesSearch(websiteSearchText({ name: '网站', url: 'https://example.com', tags: ['工具'] }), 'example.com'), true);
assert.equal(matchesSearch(websiteSearchText({ name: '网站', url: 'https://example.com', tags: ['工具'] }), '工具'), true);
assert.equal(matchesSearch(workSearchText({ title: '作品', tags: ['剧情'] }), '剧情'), true);
""", node_args=('--experimental-strip-types',))

    def test_logical_photos_inherit_shared_catalog_and_protected_tags_remain_private(self):
        first,other,locked='a'*32,'b'*32,'c'*32
        first_image=self.upload_png('album','first.png','blue')
        second_image=self.upload_png('album','second.png','green')
        photos.update_tags(first_image['id'],['山地','亮'])
        photos.update_tags(second_image['id'],['亮'])
        protected=[{'name':'密码组专属','tags':['私密标签']}]
        storage.write_json(self.data_path('resource-categories.json'),{'photos':[
            {'id':first,'title':'照片','cover':None,'items':[first_image['id']]},
            {'id':other,'title':'另一类别','cover':None,'items':[first_image['id'],second_image['id']]},
            {'id':locked,'title':'加密','cover':None,'items':[],'group':'g_'+'d'*32,'tagCategories':protected}
        ]})
        before=[{'name':'明暗','tags':['亮']},{'name':'地点','tags':['山地','稍后使用']}]
        cms.save_tag_categories(before,'photos')
        query={'module':['photos']}
        endpoint='/api/cms/tag_catalog'
        self.assertEqual(self.call_get(endpoint,query)[1]['categories'],before)
        result={'categories':[{'name':'景区','tags':['山地','稍后使用']},{'name':'明暗','tags':['亮']}]}
        self.assertEqual(self.call_post(endpoint,query,{**result,'previousCategories':before}),(200,result))
        for identity in (first,other):
            self.assertEqual(self.call_get(self.tags_endpoint,{'scope':['photos'],'id':[identity]})[1]['categories'],
                             [{'name':'景区','tags':['山地']},{'name':'明暗','tags':['亮']}])
        self.assertEqual(self.load_json(self.data_path('resource-categories.json'))['photos'][2]['tagCategories'],protected)

    def test_cover_updates_and_static_export_filter_private_and_deleted_members(self):
        source = Path(self.data_path('videos-tree.json'))
        nodes = [{'type': 'note', 'id': identity, 'title': identity, 'tags': [identity]}
                 for identity in ('visible', 'later-private', 'later-deleted')]
        storage.write_json(str(source), {'root': nodes})
        identity = 'a' * 32
        query = {'scope': ['videos']}
        original_image = make_test_png_bytes('red')
        image = base64.b64encode(original_image).decode('ascii')
        status, result = self.save_category('videos', identity, [node['id'] for node in nodes], image=image)
        self.assertEqual(status, 200, result)
        first, = result['categories']
        cover_keys = category_covers.keys(first['cover'])
        cover_files = [Path(self.root_path(key)) for key in cover_keys]
        for image_file, image_format in zip(cover_files, ('PNG', 'AVIF', 'WEBP')):
            with Image.open(image_file) as generated:
                self.assertEqual(generated.format, image_format)
        self.assertEqual(cover_files[0].read_bytes(), original_image)
        with Image.open(io.BytesIO(resource_categories.read_cover(first['cover']))) as cover:
            self.assertEqual(cover.format, 'WEBP')
        with self.assertRaises(ValueError):
            resource_categories.read_cover('../photos-data.json')

        position = {'x': 50, 'y': 77.5}
        adjust = {'id': identity, 'previous': first, 'data': {}, 'coverPosition': position}
        self.assertEqual(self.call_post(self.endpoint, query, {**adjust, 'coverPosition': {'x': 101, 'y': 50}})[0], 400)
        code, result = self.call_post(self.endpoint, query, adjust)
        self.assertEqual(code, 200, result)
        self.assertEqual(result['categories'], [{**first, 'coverPosition': position}])
        first, = result['categories']

        status, result = self.save_category('videos', identity, first['items'], previous=first, title='已改名')
        self.assertEqual(status, 200, result)
        renamed, = result['categories']
        self.assertEqual(renamed['cover'], first['cover'])
        self.assertEqual(self.save_category('videos', identity, [], previous=first)[0], 409)
        self.assertEqual(self.save_category('videos', identity, [], previous=renamed, image='not-an-image')[0], 400)
        self.assertEqual(self.call_get(self.endpoint, query)[1]['categories'], [renamed])
        tag_scope = {**query, 'id': [identity]}
        code, saved_tags = self.call_post('/api/cms/tag_catalog', {'module':['videos']}, {
            'categories': [{'name': '类别分类', 'tags': renamed['items']}],
        })
        self.assertEqual(code, 200, saved_tags)
        code, ordered = self.call_post('/api/catalog/resource-category-item-order', tag_scope, {
            'previous': [], 'order': list(reversed(renamed['items'])),
        })
        self.assertEqual(code, 200, ordered)
        renamed = ordered['category']

        storage.write_json(str(source), {'root': [nodes[0]]})
        self.assertEqual(self.save_category('videos', identity, renamed['items'], previous=renamed)[0], 400)
        code, result = self.call_post(self.endpoint, query, {'id': identity, 'previous': renamed, 'data': {'title': '仅改名称'}})
        self.assertEqual(code, 200, result)
        self.assertEqual(result['categories'][0]['items'], renamed['items'])
        renamed, = result['categories']
        self.run_node_esm('const root = ' + json.dumps(self.temp_root) + ';\n' + r"""
            const { existsSync, readFileSync } = await import('node:fs');
            const { join } = await import('node:path');
            const { librarySource } = await import('./frontend/tooling/library-source.ts');
            const plugin = librarySource(root);
            const files = new Map();
            plugin.generateBundle.call({ emitFile: ({ fileName, source }) => files.set(fileName, JSON.parse(source)) });
            const [category] = files.get('library/resource-categories.json').videos;
            assert.equal(category.title, '仅改名称');
            assert.deepEqual(category.coverPosition, { x: 50, y: 77.5 });
            assert.deepEqual(category.items, ['visible']);
            assert.deepEqual(category.itemOrder, ['visible']);
            assert.deepEqual(files.get('library/videos.json').tagCategories, [{ name: '类别分类', tags: ['visible'] }]);
            assert.match(category.coverPreview, /^library\/media\/.*\.avif$/);
            const out = join(root, 'output');
            plugin.writeBundle({ dir: out });
            const stem = category.cover.replace(/\.[^.]+$/, '');
            const cover = join(out, 'library', 'media', category.cover);
            assert(existsSync(cover));
            assert.deepEqual(readFileSync(cover), readFileSync(join(root, 'photos', 'thumbnails', 'category-covers', stem + '.webp')));
            const preview = stem + '.avif';
            assert.deepEqual(readFileSync(join(out, category.coverPreview)), readFileSync(join(root, 'photos', 'previews', 'category-covers', preview)));
            """, node_args=('--experimental-strip-types',))

        replacement = base64.b64encode(make_test_png_bytes('blue')).decode('ascii')
        status, result = self.save_category('videos', identity, ['visible'], previous=renamed, image=replacement)
        self.assertEqual(status, 200, result)
        updated, = result['categories']
        self.assertNotEqual(updated['cover'], renamed['cover'])
        self.assertNotIn('coverPosition', updated)
        self.assertTrue(all(path.is_file() for path in cover_files))
        pick = {'id': identity, 'previous': updated, 'data': {}, 'coverItemId': 'visible'}
        self.assertEqual(self.call_post(self.endpoint, query, {**pick, 'coverItemId': 'later-private'})[0], 400)
        code, result = self.call_post(self.endpoint, query, pick)
        self.assertEqual(code, 200, result)
        selected, = result['categories']
        self.assertIsNone(selected['cover'])
        self.assertEqual(selected['coverItemId'], 'visible')
        self.assertTrue(all(path.is_file() for path in cover_files))
        code, result = self.call_post(self.endpoint, query, {'id': identity, 'previous': selected, 'data': {'items': []}})
        self.assertEqual(code, 200, result)
        self.assertNotIn('coverItemId', result['categories'][0])
        self.assertEqual(self.call_post(self.endpoint, query, {'id': identity, 'previous': result['categories'][0], 'data': None})[0], 200)
        self.assertEqual(json.loads(source.read_text(encoding='utf-8'))['root'][0], nodes[0])

    def test_stored_custom_covers_can_be_reused_after_reset(self):
        original_id, reused_id = 'a' * 32, 'b' * 32
        image = base64.b64encode(make_test_png_bytes('red')).decode('ascii')
        status, result = self.save_category('games', original_id, [], image=image)
        self.assertEqual(status, 200, result)
        original, = result['categories']
        name = original['cover']
        query = {'scope': ['games']}
        self.assertEqual(self.call_post(self.endpoint, query, {
            'id': original_id, 'previous': original, 'data': {}, 'image': None,
        })[0], 200)
        covers_endpoint = '/api/catalog/resource-category-covers'
        self.assertEqual(self.call_get(covers_endpoint)[1], {'covers': [name]})

        status, result = self.save_category('space', reused_id, [], storedCover=name)
        self.assertEqual(status, 200, result)
        self.assertEqual(result['categories'][0]['cover'], name)
        self.assertEqual(self.call_get(self.endpoint, {'scope': ['space']})[1], result)
        cover_bytes = resource_categories.read_cover(name)

        thumb = Path(self.root_path(category_covers.keys(name)[-1]))
        self.assertEqual(thumb.read_bytes(), cover_bytes)

        local_media.set_private([category_covers.keys(name)[0]])
        self.assertEqual(self.call_get(covers_endpoint)[1], {'covers': []})
        with self.assertRaises(FileNotFoundError):
            resource_categories.read_cover(name)
        self.assertEqual(self.save_category('space', 'c' * 32, [], storedCover=name)[0], 400)

    def test_album_rename_preserves_storage_and_selected_cover(self):
        identity = 'a' * 32
        upload = self.upload_png('album', 'photo.png', 'red')
        code, result = self.save_category('photos', identity, [upload['id']], title='旅行', coverItemId=upload['id'],
                                          coverPosition={'x': 50, 'y': 72})
        self.assertEqual(code, 200, result)
        previous, = result['categories']
        photo = Path(self.root_path(upload['path']))
        photo_bytes = photo.read_bytes()
        query = {'scope': ['photos']}
        rename = {'id': identity, 'previous': previous, 'data': {'title': ' 旅行随记 '}}
        code, result = self.call_post(self.endpoint, query, rename)
        self.assertEqual(code, 200, result)
        self.assertEqual(result['categories'], [{**previous, 'title': '旅行随记'}])
        self.assertEqual(self.call_post(self.endpoint, query, rename)[0], 409)
        self.assertEqual(photo.read_bytes(), photo_bytes)
        self.run_node_esm('const root = ' + json.dumps(self.temp_root) + ';\n' + r"""
            const { gallerySource } = await import('./frontend/tooling/gallery-source.ts');
            const assets = new Map();
            gallerySource(root).generateBundle.call({ emitFile: ({ fileName, source }) => assets.set(fileName, JSON.parse(source)) });
            assert.deepEqual(assets.get('gallery/index.json').albums[0].coverPosition, { x: 50, y: 72 });
            """, node_args=('--experimental-strip-types',))
