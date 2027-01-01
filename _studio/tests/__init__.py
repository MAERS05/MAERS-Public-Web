"""当前后台、资料索引和 Worker 的回归测试。"""

import importlib
from collections import namedtuple

Suite = namedtuple('Suite', 'module cls readonly')

SUITES = (
    Suite('test_03_data_integrity', 'Test03_DataAndStorageIntegrity', True),
    Suite('test_06_album_photos_sandbox', 'Test06_AlbumAndPhotosSandbox', False),
    Suite('test_07_space_music_janitor_sandbox', 'Test07_SpaceMusicPortalAndJanitorSandbox', False),
    Suite('test_08_sync_runtime', 'Test08_SyncRuntime', False),
    Suite('test_10_http_security', 'Test10_HttpSecurity', False),
    Suite('test_11_storage_architecture', 'Test11_StorageArchitecture', False),
    Suite('test_13_data_safety', 'Test13_DataSafety', False),
    Suite('test_13_private_admin', 'Test13_PrivateAdmin', False),
    Suite('test_14_relay_bus', 'Test14_RelayBusRuntime', False),
    Suite('test_14_relay_bus', 'Test14_RelayBackendEntrances', False),
    Suite('test_17_tmdb', 'Test17_Tmdb', False),
    Suite('test_17_tmdb', 'Test17_TmdbWorker', False),
    Suite('test_18_work_catalog', 'Test18_WorkCatalog', False),
    Suite('test_19_audiovisual', 'Test19_Audiovisual', False),
    Suite('test_20_resource_categories', 'Test20_ResourceCategories', False),
    Suite('test_21_cloud_sync', 'Test21_CloudResources', False),
    Suite('test_21_cloud_sync', 'Test21_CloudWorker', False),
    Suite('test_21_radio_catalog', 'Test21_RadioCatalog', False),
    Suite('test_22_photo_metrics', 'Test22_PhotoMetrics', True),
    Suite('test_23_git_media_sync', 'Test23_GitMediaSync', True),
)


def load_suite_classes(readonly_only=False):
    """按注册顺序导入并返回测试类列表"""
    classes = []
    for suite in SUITES:
        if readonly_only and not suite.readonly:
            continue
        module = importlib.import_module(f'{__name__}.{suite.module}')
        classes.append(getattr(module, suite.cls))
    return classes
