"""TMDB 本机凭据：优先读取图形界面配置，Windows 用户密钥加密后保存。"""
from .api_token_settings import ApiTokenSettings

TOKEN_ENV = 'TMDB_READ_ACCESS_TOKEN'
_settings = ApiTokenSettings('tmdb', 'TMDB', 'API Read Access Token', TOKEN_ENV)
validate_token = _settings.validate
token = _settings.token
status = _settings.status
save = _settings.save
