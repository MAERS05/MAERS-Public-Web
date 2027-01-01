"""Serve the existing catalogue queries to the sync Worker over a private key."""

import argparse
import hmac
import json
import os
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import parse_qs, urlsplit

from routes import ROUTES
from services.work_catalog import PROVIDERS


GET_PATHS = {
    '/api/tmdb/status', '/api/tmdb/search', '/api/tmdb/details',
    '/api/catalog/musicdl/search', '/api/catalog/spotify/search',
    '/api/catalog/radio/search', '/api/catalog/radio/episodes', '/api/catalog/bilibili/details',
} | {f'/api/catalog/{provider}/{action}' for provider in PROVIDERS for action in ('search', 'details')}
POST_PATHS = {'/api/catalog/ytdlp/lookup', '/api/catalog/musicdl/auto-tags', '/api/space/fetch_meta'}
JSON_LIMIT = 8192


class CatalogHandler(BaseHTTPRequestHandler):
    def do_GET(self):
        self.lookup(GET_PATHS)

    def do_POST(self):
        self.lookup(POST_PATHS)

    def lookup(self, allowed):
        provided = self.headers.get('Authorization', '').encode()
        if not hmac.compare_digest(provided, self.server.lookup_authorization):
            return self.answer(401, {'error': '查询服务凭据不正确'})

        try:
            url = urlsplit(self.path)
            if url.scheme or url.netloc or url.fragment or url.path not in allowed:
                return self.answer(404, {'error': '不支持此查询接口'})
            if len(url.query) > 4096:
                return self.answer(400, {'error': '查询参数过长'})

            body = None
            if self.command == 'POST':
                length = int(self.headers.get('Content-Length', '0'))
                if not 0 < length <= JSON_LIMIT:
                    return self.answer(413, {'error': '查询请求过大或为空'})
                body = json.loads(self.rfile.read(length))
            route = ROUTES[self.command][url.path]
            if route.validate:
                route.validate(body)
            status, result = route.handler(parse_qs(url.query, keep_blank_values=True, max_num_fields=16), body, None)
        except ValueError as error:
            return self.answer(400, {'error': str(error)})
        except Exception as error:
            self.log_error('Catalogue request failed (%s)', type(error).__name__)
            return self.answer(502, {'error': '查询服务暂时无法读取来源资料'})
        self.answer(status, result)

    def answer(self, status, result):
        data = json.dumps(result, ensure_ascii=False).encode('utf-8')
        self.send_response(status)
        self.send_header('Content-Type', 'application/json; charset=utf-8')
        self.send_header('Cache-Control', 'no-store')
        self.send_header('Content-Length', str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def log_request(self, code='-', size='-'):
        self.log_message('%s → %s', self.command, code)


def main():
    parser = argparse.ArgumentParser(description='MAERS catalogue lookup service')
    parser.add_argument('--host', default='127.0.0.1')
    parser.add_argument('--port', type=int, default=8080)
    args = parser.parse_args()
    key = os.environ.get('MAERS_LOOKUP_KEY', '').strip()
    if not key:
        parser.error('Configure MAERS_LOOKUP_KEY before starting the catalogue service')
    with ThreadingHTTPServer((args.host, args.port), CatalogHandler) as server:
        server.lookup_authorization = ('Bearer ' + key).encode()
        server.serve_forever()


if __name__ == '__main__':
    main()
