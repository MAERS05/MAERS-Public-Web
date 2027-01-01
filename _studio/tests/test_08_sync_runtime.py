# -*- coding: utf-8 -*-
"""同步运行时回归：草稿请求、Worker 路由、上传登记、合并确认和密码组媒体鉴权。"""

from .node_runtime import MOCK_KV, NodeTestCase


class Test08_SyncRuntime(NodeTestCase):
    """独立验证同步入口与 Worker 协议，全部网络请求使用内存夹具。"""


    def test_worker_routes_preserve_auth_and_hide_storage_failures(self):
        """路由拆分保留预检、同步密码和草稿接口；公开与私密存储错误都不泄漏内部信息。"""
        body = """
        const {default:worker}=await import('./_studio/worker/cloudflare-worker-sync.js');
        const logs=[],original=console.error;
        console.error=(...args)=>logs.push(args);
        const call=(path,env={},options={})=>worker.fetch(new Request('https://relay.example'+path,options),env,{});
        const auth={'x-sync-key':'test','Origin':'https://site.example'};
        try {
            const preflight=await call('/api/pull',{}, {method:'OPTIONS',headers:{Origin:'https://site.example'}});
            assert.equal(preflight.status,204);
            assert.equal(preflight.headers.get('Access-Control-Allow-Origin'),'https://site.example');
            assert.equal((await call('/api/ping')).status,500);
            assert.equal((await call('/api/pull',{SECRET_KEY:'test'})).status,401);
            assert.equal((await call('/missing',{SECRET_KEY:'test'},{headers:auth})).status,404);
            assert.equal((await call('/api/pull',{SECRET_KEY:'test'},{headers:auth})).status,500);
            const stored=new Map();
            const kv={get:async key=>stored.has(key)?JSON.parse(stored.get(key)):null,
                put:async(key,data)=>stored.set(key,data),delete:async key=>stored.delete(key)};
            const pushed=await call('/api/drafts/push',{SECRET_KEY:'test',MAERS_SYNC_KV:kv},{method:'POST',headers:auth,
                body:JSON.stringify({module:'studio-cloud',action:'save',data:{id:'new'},requestId:crypto.randomUUID(),timestamp:1})});
            assert.equal(pushed.status,200);assert.equal(stored.size,1);
            const ack=await call('/api/ack',{SECRET_KEY:'test',MAERS_SYNC_KV:kv},{method:'POST',headers:auth,
                body:JSON.stringify({keys:[...stored.keys()]})});
            assert.deepEqual(await ack.json(),{success:true,deleted:1});assert.equal(stored.size,0);
            const fail=async()=>{throw new Error('internal-secret-and-private-path');};
            const response=await call('/api/pull',{SECRET_KEY:'test',MAERS_SYNC_KV:{list:fail}},{headers:auth});
            assert.equal(response.status,500);assert.doesNotMatch(await response.text(),/internal-secret/);
            assert.equal(response.headers.get('Access-Control-Allow-Origin'),'https://site.example');
            globalThis.fetch = fail;
            const media=await call('/private/photos/images/x/a.png?t=secret&g=g_'+ 'a'.repeat(32),{MEDIA_S3:JSON.stringify({provider:'r2',endpoint_url:'https://'+'a'.repeat(32)+'.r2.cloudflarestorage.com',bucket_name:'private-photos',access_key_id:'fixture-id',secret_access_key:'fixture-secret'})});
            assert.equal(media.status,500);assert.equal(media.headers.get('Cache-Control'),'no-store');
            assert.doesNotMatch(await media.text(),/internal-secret/);
            assert.doesNotMatch(JSON.stringify(logs),/internal-secret|t=secret/);
        } finally {console.error=original;}
        """
        self.run_node_esm(body)


    def test_worker_draft_size_follows_kv_value_limit(self):
        """私密草稿可以超过旧阈值，超过 KV 字节上限时返回可操作的提示。"""
        body = """
        const { default: worker } = await import('./_studio/worker/cloudflare-worker-sync.js');
        let writes = 0;
        const env = { SECRET_KEY: 'test', MAERS_SYNC_KV: { get: async () => null, put: async () => { writes++; } } };
        const send = (module, action, data) => worker.fetch(new Request('https://relay.example/api/drafts/push', {
            method: 'POST', headers: { 'x-sync-key': 'test' },
            body: JSON.stringify({ module, action, data, timestamp: 1, requestId: crypto.randomUUID() })
        }), env);
        assert.equal((await send('studio-cloud', 'save', { content: 'ok' })).status, 200);
        const tooLarge = await send('studio-cloud', 'save', { content: '中'.repeat(9 * 1024 * 1024) });
        assert.equal(tooLarge.status, 413);
        assert.match((await tooLarge.json()).error, /25 MiB/);
        assert.equal(writes, 1);
        """
        self.run_node_esm(body)


    def test_22_worker_upload_uuids_survive_same_second_and_random_number(self):
        """固定时钟并发上传同名及混合格式图片，校验公开键唯一与私密上传隔离。"""
        from base64 import b64encode
        from io import BytesIO
        from PIL import Image

        with BytesIO() as buffer, Image.new('RGB', (32, 24), 'blue') as image:
            image.save(buffer, 'JPEG')
            jpeg = b64encode(buffer.getvalue()).decode('ascii')
        body = """
        const { File } = await import('node:buffer');
        globalThis.File = File;
        const { default: worker } = await import('./_studio/worker/cloudflare-worker-sync.js');
        const NativeDate = Date;
        globalThis.Date = class extends NativeDate {
            constructor(...args) { super(...(args.length ? args : [1793188800000])); }
            static now() { return 1793188800000; }
        };
        Math.random = () => 0;
        const kv = memoryKV();
        const env = { SECRET_KEY: 'test', MAERS_SYNC_KV:kv };
        const jpeg = Buffer.from('""" + jpeg + """', 'base64');
        const upload = async (index, category = 'travel', contents) => {
            const extension = index % 2 ? 'jpg' : 'png';
            const type = extension === 'jpg' ? 'image/jpeg' : 'image/png';
            const signature = extension === 'jpg' ? jpeg
                : Uint8Array.of(137, 80, 78, 71, 13, 10, 26, 10);
            const file = new File(contents ?? [signature, `image-${index}`], `same.${extension}`, { type });
            const form = new FormData();
            form.set('file', file);
            form.set('category', category);
            const response = await worker.fetch(new Request('https://worker.example/api/drafts/upload', {
                method: 'POST', headers: { 'x-sync-key': 'test' }, body: form }), env, {});
            if (category !== 'travel' || contents) return response;
            assert.equal(response.status, 200);
            const result = await response.json();
            assert.match(result.name, new RegExp(`^[0-9]{8}_[0-9]{6}_[a-f0-9]{32}\\\\.${extension}$`));
            const preview = await worker.fetch(new Request(result.path),env,{});
            assert.equal(preview.headers.get('content-type'), type);
            assert.deepEqual(new Uint8Array(await preview.arrayBuffer()), new Uint8Array(await file.arrayBuffer()));
            return result;
        };
        const results = await Promise.all(Array.from({ length: 40 }, (_, index) => upload(index)));
        assert.equal(new Set(results.map(result => result.relPath)).size, 40);
        assert.equal(new Set(results.map(result => result.name.split('.')[0])).size, 40);
        assert.equal(kv.entries.size, 40);
        for (const result of results) {
            assert.equal(new URL(result.path).pathname, `/api/drafts/preview/${result.relPath}`);
        }
        assert.equal((await upload(41, 'private')).status, 400);
        assert.equal((await upload(42, 'travel', ['<svg/>'])).status, 415);
        const truncated = await upload(43, 'travel', [jpeg.subarray(0, -12)]);
        assert.equal(truncated.status, 400);
        assert.equal((await truncated.json()).code, 'draft_image_decode_failed');
        const thumbnail = Uint8Array.of(0xff, 0xe1, 0, 6, 0xff, 0xd8, 0xff, 0xd9);
        const embedded = await upload(45, 'travel', [jpeg.subarray(0, 2), thumbnail, jpeg.subarray(2, -2)]);
        assert.equal(embedded.status, 400);
        assert.equal(kv.entries.size, 40);
        """
        self.run_node_esm(body, preamble=(MOCK_KV,))


    def test_worker_named_group_token_revocation_is_immediate(self):
        body = """
        const {default:worker}=await import('./_studio/worker/cloudflare-worker-sync.js');
        const hash=async text=>Buffer.from(await crypto.subtle.digest('SHA-256',new TextEncoder().encode(text))).toString('hex');
        const group='g_'+'a'.repeat(32), key='photos/images/album/a.png';
        const env={SECRET_KEY:'test',MEDIA_S3:JSON.stringify({provider:'r2',endpoint_url:'https://'+'a'.repeat(32)+'.r2.cloudflarestorage.com',bucket_name:'photos',access_key_id:'fixture-key',secret_access_key:'fixture-secret'})};
        let token='old',allowed=true;
        globalThis.fetch=async url=>{
            if(url.endsWith('/_maers/private-tokens/'+group+'.json'))return Response.json({hash:await hash(token)});
            if(url.includes('/_maers/media-groups/'))return allowed?Response.json({key,groups:[group]}):new Response(null,{status:404});
            return new Response('image');
        };
        const read=t=>worker.fetch(new Request('https://relay.example/private/'+key+'?g='+group+'&t='+t),env);
        assert.equal((await read('old')).status,200);
        token='new';
        assert.equal((await read('old')).status,403);
        assert.equal((await read('new')).status,200);
        allowed=false;
        assert.equal((await read('new')).status,403);
        assert.equal((await worker.fetch(new Request('https://relay.example/private/'+key+'?t=new'),env)).status,400);
        """
        self.run_node_esm(body)


    def test_worker_copy_is_a_complete_module_and_routes_match_publication(self):
        body = """
        const {execFileSync}=await import('node:child_process');
        const {readFileSync}=await import('node:fs');
        const {createRequire}=await import('node:module');
        const bundled=execFileSync(process.execPath,['frontend/tooling/bundle-sync-worker.mjs'],{encoding:'utf8'});
        const {default:worker}=await import('data:text/javascript;base64,'+Buffer.from(bundled).toString('base64'));
        const ping=await worker.fetch(new Request('https://relay.example/api/ping',{headers:{'x-sync-key':'test'}}),
            {SECRET_KEY:'test',MAERS_SYNC_KV:{}});
        assert.equal((await ping.json()).kv_ready,true);
        const {parse}=createRequire(new URL('./frontend/package.json',import.meta.url))('json5');
        const config=parse(readFileSync('wrangler.jsonc','utf8'));
        const {default:viteConfig}=await import('./frontend/vite.config.ts');
        const pages=viteConfig.plugins.find(plugin=>plugin?.name==='maers-viewer-worker');
        let routes;
        await pages.generateBundle.call({emitFile(file){if(file.fileName==='_routes.json')routes=JSON.parse(file.source);}});
        assert.deepEqual(routes,{version:1,include:config.assets.run_worker_first,exclude:[]});
        """
        self.run_node_esm(body,node_args=('--experimental-strip-types',))

    def test_anonymous_images_use_the_public_s3_target_and_preserve_private_auth(self):
        body = r"""
        const {default:worker} = await import('./_studio/worker/cloudflare-worker-sync.js');
        const {default:viewer} = await import('./frontend/tooling/viewer-worker.mjs');
        const publicTarget = {provider:'r2',endpoint_url:'https://'+'a'.repeat(32)+'.eu.r2.cloudflarestorage.com',
            bucket_name:'public-images',access_key_id:'public-key',secret_access_key:'public-secret'};
        const privateTarget = {provider:'b2',endpoint_url:'https://s3.us-west-004.backblazeb2.com',
            bucket_name:'private-images',access_key_id:'private-key',secret_access_key:'private-secret'};
        const hash = async text => Buffer.from(await crypto.subtle.digest('SHA-256',new TextEncoder().encode(text))).toString('hex');
        const group = 'g_'+'a'.repeat(32);
        const env = {SECRET_KEY:'admin',PUBLIC_MEDIA_READS:'true',MEDIA_PUBLIC_BASE:'https://images.example',
            MEDIA_S3:JSON.stringify({...privateTarget,id:'private-bucket',paths:{public:'public/',private:''},
                routes:{default:{public:'public-bucket',private:'private-bucket'}}}),
            MEDIA_BUCKET_GROUPS:JSON.stringify({'public-bucket':{bucket:publicTarget}})};
        const requests = [];
        const path = '/photos/images/旅行/照片 (1).png';
        globalThis.fetch = async (url, options) => {
            requests.push({url, method:options.method, auth:options.headers.get('Authorization')});
            if (url.endsWith('/_maers/private-tokens/'+group+'.json')) return Response.json({hash:await hash('visitor-token')});
            if (url.includes('/_maers/media-groups/')) return Response.json({key:path.slice(1),groups:[group]});
            if (url.includes('/_maers/photo-buckets/') || url.endsWith('/missing.png')) return new Response(null,{status:404});
            const isPublic = url.startsWith(publicTarget.endpoint_url);
            return new Response(options.method === 'HEAD' ? null : isPublic ? 'public bytes' : 'private bytes', {
                headers:{'Content-Type':isPublic ? 'text/html' : 'image/png','Cache-Control':'public, max-age=3600'}
            });
        };
        const get = (path, options) => worker.fetch(new Request('https://relay.example'+path,options),env,{});
        const response = await get(path);
        assert.equal(response.status,200);
        assert.equal(response.headers.get('content-type'),'image/png');
        assert.equal(response.headers.get('access-control-allow-origin'),'*');
        assert.equal(response.headers.get('cache-control'),'no-store');
        assert.equal(response.headers.get('x-content-type-options'),'nosniff');
        assert.equal(await response.text(),'public bytes');
        assert.equal(requests.at(-1).url, publicTarget.endpoint_url+'/public-images/photos/images/%E6%97%85%E8%A1%8C/%E7%85%A7%E7%89%87%20%281%29.png');
        assert.match(requests.at(-1).auth,/Credential=public-key\/\d{8}\/auto\/s3\/aws4_request/);
        const head = await get('/photos/thumbnails/travel/t.webp',{method:'HEAD'});
        assert.equal(head.status,200);
        assert.equal(await head.text(),'');
        assert.equal(requests.at(-1).method,'HEAD');
        assert.equal((await get('/photos/previews/travel/missing.png')).status,404);

        const before = requests.length;
        for (const key of ['/photos/images/travel/%2Fhidden.png','/photos/images/_cloud_private/a.png',
            '/photos/images/travel/a.svg','/photos/images/travel/a.json','/photos/images/travel/%FF.png']) {
            assert.equal((await get(key)).status,404);
        }
        assert.equal((await get('/markdown/games/note.md')).status,401);
        assert.equal((await get(path,{method:'POST'})).status,401);
        assert.equal(requests.length,before);
        assert.equal((await get('/private'+path+'?g='+group+'&t=wrong')).status,403);
        const privateImage = await get('/private'+path+'?g='+group+'&t=visitor-token');
        assert.equal(privateImage.status,200);
        assert.equal(await privateImage.text(),'private bytes');
        assert.ok(requests.slice(before).every(call=>call.url.startsWith(privateTarget.endpoint_url+'/private-images/')));
        assert.match(requests.at(-1).auth,/Credential=private-key\/\d{8}\/us-west-004\/s3\/aws4_request/);

        const site = {...env, ASSETS:{async fetch(){return new Response('static page');}}};
        const getSite = (options, settings = site) => viewer.fetch(new Request('https://viewer.example'+path,options),settings);
        assert.equal(await (await getSite()).text(),'public bytes');
        const siteHead = await getSite({method:'HEAD'});
        assert.equal(siteHead.headers.get('content-type'),'image/png');
        assert.equal(await siteHead.text(),'');
        assert.ok(requests.at(-1).url.startsWith(publicTarget.endpoint_url+'/public-images/'));
        const siteCount = requests.length;
        assert.equal(await (await getSite(undefined,{...site,PUBLIC_MEDIA_READS:'false'})).text(),'static page');
        assert.equal(requests.length,siteCount);

        const count = requests.length;
        env.PUBLIC_MEDIA_READS = 'false';
        assert.equal((await get(path)).status,401);
        env.PUBLIC_MEDIA_READS = 'true';
        env.MEDIA_S3 = JSON.stringify({...publicTarget,endpoint_url:publicTarget.endpoint_url.replace('.eu.','.')});
        assert.equal((await get(path)).status,500);
        delete env.MEDIA_S3;
        assert.equal((await get(path)).status,500);
        assert.equal(requests.length,count);

        delete env.MEDIA_BUCKET_GROUPS;
        env.MEDIA_S3 = JSON.stringify({...privateTarget,bucket_name:'public-images',access_key_id:'b2-key',secret_access_key:'b2-secret'});
        assert.equal((await get(path)).status,200);
        assert.ok(requests.at(-1).url.startsWith(privateTarget.endpoint_url+'/public-images/'));
        assert.match(requests.at(-1).auth,/Credential=b2-key\//);
        """
        self.run_node_esm(body, node_args=('--experimental-strip-types',))

    def test_b2_failures_keep_status_without_leaking_storage_details(self):
        """B2 拒绝读取时保留请求方法与状态码，不能当作缺图或泄漏错误正文。"""
        body = """
        const {default:worker} = await import('./_studio/worker/cloudflare-worker-sync.js');
        const logs=[],calls=[],original=console.error;
        console.error=(...args)=>logs.push(args);
        const env={SECRET_KEY:'admin',MEDIA_S3:JSON.stringify({provider:'b2',endpoint_url:'https://s3.us-west-004.backblazeb2.com',
            bucket_name:'private-photos',access_key_id:'sensitive-key-id',secret_access_key:'sensitive-key-secret'}),
            PUBLIC_MEDIA_READS:'true'};
        let cancelled=false,pulls=0,status=403;
        globalThis.fetch=async(url,options)=>{
            calls.push(options.method);
            if(options.method==='HEAD')return new Response(null,{status});
            return new Response(new ReadableStream({pull(controller){
                pulls++;
                controller.enqueue(new TextEncoder().encode(pulls===1
                    ? '<Error><Code>AccessDenied</Code><Message>sensitive-key-secret/private/path</Message>'
                    : 'x'.repeat(1024)));
            },cancel(){cancelled=true;}}),{status:403});
        };
        const call=(path,options={})=>worker.fetch(new Request('https://relay.example'+path,
            {headers:{'x-sync-key':'admin'},...options}),env,{});
        const head=()=>call('/photos/images/travel/a.png',{method:'HEAD'});
        try {
            const ping=await call('/private/photos/images/album/a.png?g=g_'+ 'a'.repeat(32)+'&t=token');
            assert.equal(ping.status,500);
            assert.equal(cancelled,true);assert.ok(pulls<=7,'错误正文只读取有限长度并关闭流');
            assert.deepEqual(logs.at(-1)[1].upstream,{provider:'b2',method:'GET',status:403,code:'AccessDenied'});
            assert.doesNotMatch(await ping.text(),/AccessDenied|sensitive|private[/]path/);
            calls.length=0;
            assert.equal((await head()).status,500);
            assert.deepEqual(calls,['HEAD'],'403 不是对象不存在');
            assert.deepEqual(logs.at(-1)[1].upstream,{provider:'b2',method:'HEAD',status:403,code:undefined});
            assert.doesNotMatch(JSON.stringify(logs),/sensitive|private[/]path/);
            status=404;calls.length=0;
            assert.equal((await head()).status,404);
            assert.deepEqual(calls,['HEAD']);
        } finally {console.error=original;}
        """
        self.run_node_esm(body)


    def test_worker_routes_selected_buckets_with_stable_paths_and_private_permissions(self):
        body = r"""
        const {File}=await import('node:buffer');
        globalThis.File=File;
        const {default:worker}=await import('./_studio/worker/cloudflare-worker-sync.js');
        const hash=async text=>Buffer.from(await crypto.subtle.digest('SHA-256',new TextEncoder().encode(text))).toString('hex');
        const group='g_'+'a'.repeat(32),token='a'.repeat(64),account='b'.repeat(32);
        const target=(bucket_name,provider='r2')=>({provider,bucket_name,access_key_id:'id',secret_access_key:'secret',
            endpoint_url:provider==='r2'? `https://${account}.r2.cloudflarestorage.com`:'https://s3.us-west-004.backblazeb2.com'});
        const kv=memoryKV(),env={SECRET_KEY:'admin',PUBLIC_MEDIA_READS:'true',MAERS_SYNC_KV:kv,
            MEDIA_S3:JSON.stringify({...target('main-private'),id:'main-private',paths:{public:'public/',private:''},
                routes:{default:{public:'main-public',private:'main-private'}}}),
            MEDIA_BUCKET_GROUPS:JSON.stringify({'main-public':{bucket:target('main-public')},
                'next-public':{bucket:target('next-public','b2')},'next-private':{bucket:target('next-private'),paths:{public:'public/',private:''}}}),
            MEDIA_PHOTO_BUCKETS:JSON.stringify({public:'next-public',private:'next-private'})};
        const objects=new Map(),png=Uint8Array.of(137,80,78,71,13,10,26,10);
        objects.set('main-public/photos/images/album/existing.png',png);
        objects.set('main-private/_maers/private-tokens/'+group+'.json',JSON.stringify({hash:await hash(token)}));
        globalThis.fetch=async(url,options)=>{
            const key=decodeURIComponent(new URL(url).pathname.slice(1));
            assert.notEqual(options.method,'PUT');
            return objects.has(key)? new Response(options.method==='HEAD'?null:objects.get(key)):new Response(null,{status:404});
        };
        const send=(path,options)=>worker.fetch(new Request('https://relay.example'+path,options),env);
        const headers={'x-sync-key':'admin'};
        const upload=async privateImage=>{
            const body=new FormData();
            body.set('file',new File([png],'same-name.png'));body.set('category','album');
            const response=await send('/api/drafts/upload'+(privateImage?'?g='+group:''),{method:'POST',
                headers:{...headers,...(privateImage?{'x-private-media-token':token}:{})},body});
            assert.equal(response.status,200);
            return response.json();
        };
        const photo=await upload(false),secret=await upload(true);
        const read=await send('/api/drafts/media?path='+encodeURIComponent(photo.relPath),{headers});
        assert.equal(read.headers.get('X-Maers-Bucket'),'next-public');
        const privateRead=await send('/api/drafts/media?path='+encodeURIComponent(secret.relPath)+'&g='+group,
            {headers:{...headers,'x-private-media-token':token}});
        assert.equal(privateRead.headers.get('X-Maers-Bucket'),'next-private');
        assert.equal((await send('/'+photo.relPath)).status,404);
        assert.equal((await send('/photos/images/album/existing.png')).status,200);
        assert.equal((await (await send('/api/pull?cursor=',{headers})).json()).media.length,2);
        const cover='photos/images/album/cover.png',protectedKey='photos/images/album/secret.png';
        objects.set('main-private/_maers/photo-buckets/'+await hash(cover)+'.json',JSON.stringify({bucketId:'next-public',target:'shared:b2:next-public'}));
        objects.set('main-private/_maers/photo-buckets/'+await hash(protectedKey)+'.json',JSON.stringify({bucketId:'next-private',target:`private-root:r2:${account}/next-private`}));
        objects.set('next-public/'+cover,'public cover');objects.set('next-private/'+protectedKey,'private photo');
        objects.set('main-private/_maers/media-groups/'+await hash(protectedKey)+'.json',JSON.stringify({key:protectedKey,groups:[group]}));
        assert.equal(await (await send('/'+cover)).text(),'public cover');
        assert.equal((await send('/'+protectedKey)).status,404);
        assert.equal(await (await send('/private/'+protectedKey+'?g='+group+'&t='+token)).text(),'private photo');
        assert.equal((await send('/private/'+protectedKey+'?g=g_'+'b'.repeat(32)+'&t='+token)).status,500);
        """
        self.run_node_esm(body,preamble=(MOCK_KV,))

    def test_b2_media_signature_and_password_group_boundary(self):
        import datetime
        import json
        from unittest import mock
        from botocore.auth import S3SigV4Auth
        from botocore.awsrequest import AWSRequest
        from botocore.config import Config
        from botocore.credentials import Credentials
        body = r"""
        const NativeDate=Date;
        globalThis.Date=class extends NativeDate{constructor(...args){super(...(args.length?args:['2026-11-07T00:00:00Z']));}};
        const {default:worker}=await import('./_studio/worker/cloudflare-worker-sync.js');
        const calls=[],token='group-token',group='g_'+'a'.repeat(32),png=Uint8Array.of(137,80,78,71,13,10,26,10);
        const hash=async text=>Buffer.from(await crypto.subtle.digest('SHA-256',new TextEncoder().encode(text))).toString('hex');
        const key='photos/images/album/照片 (1).png',missing='photos/images/album/missing.png';
        const env={SECRET_KEY:'admin',MEDIA_S3:JSON.stringify({provider:'b2',endpoint_url:'https://s3.us-west-004.backblazeb2.com',
            bucket_name:'private-photos',access_key_id:'test-id',secret_access_key:'test-secret'})};
        globalThis.fetch=async(url,options)=>{
            calls.push({url,method:options.method,authorization:options.headers.get('Authorization')});
            if(url.endsWith('/_maers/private-tokens/'+group+'.json'))return Response.json({hash:await hash(token)});
            if(url.endsWith('/_maers/media-groups/'+await hash(key)+'.json'))return Response.json({key,groups:[group]});
            if(url.endsWith('/_maers/media-groups/'+await hash(missing)+'.json'))return Response.json({key:missing,groups:[group]});
            if(url.endsWith('/missing.png'))return new Response(null,{status:404});
            return new Response(options.method==='HEAD'?null:png,{headers:{'Content-Type':'image/png','ETag':'"image-etag"'}});
        };
        const media=(path,t=token,method='GET')=>worker.fetch(new Request('https://relay.example/private/'+path+'?g='+group+'&t='+t,{method}),env);
        assert.equal((await media(key,'wrong')).status,403);assert.equal(calls.length,1);
        const response=await media(key);assert.equal(response.status,200);assert.equal(response.headers.get('Cache-Control'),'no-store');
        assert.deepEqual(new Uint8Array(await response.arrayBuffer()),png);
        const head=await media(key,token,'HEAD');assert.equal(head.status,200);
        assert.equal(await head.text(),'');assert.equal((await media(missing)).status,404);
        const previous=calls.length;
        env.MEDIA_BUCKET_GROUPS=JSON.stringify({duplicate:{bucket:JSON.parse(env.MEDIA_S3)}});
        assert.equal((await media(key)).status,500);assert.equal(calls.length,previous);
        console.log(JSON.stringify(calls));
        """
        calls=json.loads(self.run_node_esm(body))
        for call in calls:
            request=AWSRequest(method=call['method'],url=call['url'],headers={'x-amz-content-sha256':'UNSIGNED-PAYLOAD'})
            request.context['client_config']=Config(s3={'payload_signing_enabled':False})
            with mock.patch('botocore.auth.get_current_datetime',return_value=datetime.datetime(2026,11,7)):
                S3SigV4Auth(Credentials('test-id','test-secret'),'s3','us-west-004').add_auth(request)
            self.assertEqual(call['authorization'],request.headers['Authorization'])
