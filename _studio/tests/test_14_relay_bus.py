# -*- coding: utf-8 -*-
"""中继总线回归：动作注册表、回放、冲突检测、保存反馈真实性，以及后端回执入口。"""

import os

from .node_runtime import NodeTestCase
from .sandbox import SandboxTestCase, photos
import routes
from services import resource_order, storage

class Test14_RelayBusRuntime(NodeTestCase):
    """同步 Worker 的读取分页。"""

    def test_worker_pull_returns_current_typed_pages(self):
        body = """
        const { default: worker } = await import('./_studio/worker/cloudflare-worker-sync.js');
        const ids = [crypto.randomUUID(), crypto.randomUUID()];
        const names = ids.map(id => 'sync_request_' + id);
        const key = name => ({name, metadata:{bytes:64}});
        const pages = [{keys:[key(names[0])],list_complete:false,cursor:'c1'}, {keys:[key(names[1])],list_complete:true}];
        const seen = [];
        const kv = {list: async ({cursor}) => { seen.push(cursor); return pages[cursor ? 1 : 0]; },
            get: async name => ({module:'studio-cloud',action:'save',data:{id:name},timestamp:1,requestId:name.slice(13)})};
        const send = cursor => worker.fetch(new Request('https://relay.example/api/pull?cursor='+cursor,
            {headers:{'x-sync-key':'test'}}), {SECRET_KEY:'test', MAERS_SYNC_KV:kv});
        const first = await (await send('')).json();
        assert.equal(first.cursor,'c1'); assert.deepEqual(first.items.map(item=>item.key),names.slice(0,1));
        const second = await (await send(first.cursor)).json();
        assert.equal(second.cursor,undefined); assert.deepEqual(second.items.map(item=>item.key),names.slice(1));
        assert.deepEqual(seen,[undefined,'c1']);
        """
        self.run_node_esm(body)


class Test14_RelayBackendEntrances(SandboxTestCase):
    """后端资料草稿回执、冲突校验和重放语义。"""

    def test_worker_read_failures_are_retryable_and_invalid_drafts_still_return_400(self):
        import io
        from unittest import mock
        from urllib.error import HTTPError, URLError
        from services import relay_media

        query = {'_relay_source': ['https://relay.example'], '_relay_key': ['sync_request_retry']}
        draft = {'scope': 'photos', 'id': '', 'operation': 'upload', 'payload': {
            'photoId': '12345678-1234-4234-8234-123456789abc', 'name': '测试.png',
            'path': 'photos/images/album/room.png'}}

        def merge(body=draft):
            return routes.dispatch_post('/api/relay/cloud-resource', query, body, relay_secret='test')

        with mock.patch.object(relay_media, 'build_opener') as opener:
            for failure, status in (
                (URLError('offline'), 503),
                (HTTPError('https://relay.example', 503, 'unavailable', {}, io.BytesIO(b'')), 503),
                (HTTPError('https://relay.example', 403, 'forbidden', {}, io.BytesIO(b'error code: 1010')), 403),
            ):
                opener.return_value.open.side_effect = failure
                code, result = merge()
                self.assertEqual((code, result['code']), (status, 'relay_media_unavailable'))
                self.assertTrue(result['error'])
        with mock.patch.object(relay_media, 'read', return_value=relay_media.DraftImage(b'image', 'missing', None)):
            self.assertEqual(merge()[0], 503)
        self.assertEqual(merge({**draft, 'payload': {**draft['payload'], 'path': 'invalid'}})[0], 400)
        self.assertFalse(os.path.exists(self.data_path('.relay-receipts.json')))
        self.assertEqual(self.gallery_json(), {})

    def test_truncated_jpeg_keeps_draft_unacknowledged_and_allows_fresh_upload(self):
        from io import BytesIO
        from unittest import mock
        from uuid import uuid4
        from PIL import Image
        from services import media_jobs, relay_media

        with BytesIO() as output, Image.new('RGB', (48, 32), 'blue') as image:
            image.save(output, 'JPEG')
            original = output.getvalue()

        def merge(content):
            identity = str(uuid4())
            path = f'photos/images/album/{identity}.jpg'
            draft = {'scope': 'photos', 'id': '', 'operation': 'upload',
                     'payload': {'photoId': identity, 'name': 'photo.jpg', 'path': path}}
            query = {'_relay_source': ['https://relay.example'], '_relay_key': ['sync_request_' + identity]}
            with mock.patch.object(relay_media, 'read', return_value=relay_media.DraftImage(content, 'default', None)):
                return routes.dispatch_post('/api/relay/cloud-resource', query, draft, relay_secret='test')

        code, result = merge(original[:-12])
        self.assertEqual((code, result['code']), (400, 'draft_image_decode_failed'))
        self.assertIn('JPEG 数据被截断', result['error'])
        self.assertFalse(os.path.exists(self.data_path('.relay-receipts.json')))
        self.assertEqual(self.gallery_json(), {})
        self.assertEqual(media_jobs.pending(), [])
        self.assertEqual(merge(original)[0], 200)
        self.assertEqual(len(self.gallery_json()['album']), 1)
        self.assertEqual(len(media_jobs.pending()), 3)

    def test_kv_image_reader_sets_client_headers_and_identifies_gateway_block(self):
        import io
        from unittest import mock
        from urllib.error import HTTPError
        from services import relay_media
        image = b'original-image'
        response = mock.MagicMock()
        response.__enter__.return_value = response
        response.headers = {'X-Maers-Image-Size': str(len(image)), 'X-Maers-Bucket': 'default'}
        response.read.return_value = image
        opener = mock.Mock()
        opener.open.return_value = response
        path = 'photos/images/travel/a.png'
        with mock.patch.object(relay_media, 'build_opener', return_value=opener):
            with relay_media.bind('https://relay.example', 'sync-password') as received:
                self.assertEqual(relay_media.read(path).data, image)
                self.assertEqual(received, [path])
            request = opener.open.call_args.args[0]
            self.assertEqual(request.get_header('User-agent'), relay_media.USER_AGENT)
            self.assertEqual(request.get_header('X-sync-key'), 'sync-password')
            opener.open.side_effect = HTTPError(request.full_url, 403, 'Forbidden', {}, io.BytesIO(b'error code: 1010'))
            with relay_media.bind('https://relay.example', 'sync-password') as received:
                with self.assertRaisesRegex(ValueError, 'Cloudflare.*1010'):
                    relay_media.read(path)
                self.assertEqual(received, [])

    def test_typed_order_receipt_is_idempotent(self):
        from services import storage
        image = self.upload_png('album', 'a.png', 'red')
        other = self.upload_png('album', 'b.png', 'blue')
        base = [other['id'], image['id']]
        order = list(reversed(base))
        query = {'_relay_source': ['https://relay.example'], '_relay_key': ['sync_request_order'],
                 '_operation': ['1' * 32]}
        draft = {'scope': 'photos', 'operation': 'order', 'id': '', 'payload': {'previous': base, 'order': order}}
        merge = lambda q, d: routes.dispatch_post('/api/relay/cloud-resource', q, d, relay_secret='sync-password')
        first = merge(query, draft)
        self.assertEqual(first[0], 200, first)
        self.assertEqual(resource_order.read_orders()['photos'], order)
        self.assertEqual(resource_order.save_order({'scope': 'photos', 'previous': order, 'order': base})[0], 200)
        self.assertEqual(merge({**query, '_operation': ['2' * 32]}, draft), first)
        self.assertEqual(resource_order.read_orders()['photos'], base)
        self.assertEqual(merge(query, {**draft, 'payload': {'previous': base, 'order': base}})[0], 409)
        self.assertTrue(os.path.isfile(self.data_path('.relay-receipts.json')))

    def test_relay_metadata_is_required_only_at_typed_merge_endpoint(self):
        query = {'_relay_source': ['https://relay.example'], '_relay_key': ['sync_request_1']}
        self.assertEqual(self.call_post('/api/admin/site-settings', query, {'name': '测试'})[0], 400)
        self.assertEqual(self.call_post('/api/relay/cloud-resource', body={})[0], 400)
        self.assertEqual(routes.dispatch_post('/api/relay/cloud-resource',
            {**query,'_relay_key':['a','b']}, {}, relay_secret='sync-password')[0], 400)



    def test_conflicting_order_draft_does_not_create_receipt(self):
        image = self.upload_png('album', 'a.png', 'red')
        other = self.upload_png('album', 'b.png', 'blue')
        actual = [other['id'], image['id']]
        query = {'_relay_source': ['https://relay.example'], '_relay_key': ['sync_request_conflict']}
        draft = {'scope': 'photos', 'operation': 'order', 'id': '',
                 'payload': {'previous': ['unknown'], 'order': list(reversed(actual))}}
        merge = lambda body: routes.dispatch_post('/api/relay/cloud-resource', query, body, relay_secret='sync-password')
        self.assertEqual(merge(draft)[0], 409)
        self.assertEqual(resource_order.read_orders()['photos'], actual)
        self.assertFalse(os.path.isfile(self.data_path('.relay-receipts.json')))
        draft['payload']['previous'] = actual
        self.assertEqual(merge(draft)[0], 200)
