"""私密媒体会话 Cookie：类别预览等本机后台入口的访问校验。"""
import secrets


def session_cookie_matches(header, name, expected):
    from http.cookies import CookieError, SimpleCookie
    cookie = SimpleCookie()
    try:
        cookie.load(header or '')
        value = cookie.get(name)
        return bool(expected and value and secrets.compare_digest(value.value, expected))
    except (CookieError, ValueError, TypeError):
        return False


class PrivateMedia:
    def __init__(self, state):
        self.state = state

    def cookie_header(self):
        return f'maers_private={self.state.media_cookie or ""}; HttpOnly; SameSite=Strict; Path=/api/private/media/'

    def authorized(self, header):
        return bool(self.state.keys and session_cookie_matches(header, 'maers_private', self.state.media_cookie))
