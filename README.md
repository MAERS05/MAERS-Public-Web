# MAERS Public Web

MAERS Public Web 是一个空白的个人收藏馆，支持照片、音乐、视频、电台、游戏、书单、影视和网站。观看端用于浏览、筛选和收藏，管理后台用于编辑资料、设置访问权限、同步云端内容和备份。

首次启动时，八个栏目的资料、分类、标签和收藏均为空。媒体默认存放在本机。请在管理后台设置自己的主密码并保存恢复码。需要云端同步时，在后台配置自己的 Worker 和对象存储。

## 本机启动

Windows 上准备 Python 3.10+ 和 Node.js 22.12+，然后双击项目根目录的 [Maersy.exe](Maersy.exe)。默认浏览器会先显示站点图标和名称。启动器在后台按需安装依赖并启动 Python 和 Vite，服务就绪后同一标签页自动进入管理后台。关闭最后一个本机 MAERS 页面后，前端稍候退出，后端会处理完当前操作再退出。

| 地址 | 用途 |
| --- | --- |
| [观看端](http://127.0.0.1:5174/#album) | 默认进入照片，也可通过后台导航中的「打开观看端」访问 |
| [管理后台](http://127.0.0.1:5174/admin.html) | 首次使用时设置管理主密码，之后通过验证进入 |
| `127.0.0.1:8001` | 本机管理 API，默认由 Vite 代理 |

浏览器提供安装选项时，可以把观看端安装为 PWA。打开已安装的应用会进入「照片」。[开发、安装与发布说明](frontend/README.md)

## 目录与数据

| 路径 | 用途 |
| --- | --- |
| [frontend/](frontend/) | React、TypeScript、Vite 和 shadcn/ui。观看端和后台各有入口，共用主题和基础组件 |
| [_studio/](_studio/) | Python 管理 API、媒体与加密服务、同步 Worker、查询服务、维护工具和回归测试 |
| [data/](data/) | 内容索引（含影视、游戏和书单的内联 Markdown 正文）、逻辑类别、标签分类、排序和站点设置。图库 SQLite 是可重建的索引缓存 |
| `photos/`、`audios/`、`videos/` | 本机照片与自建音视频资源。照片包含原图、后台 WebP 缩略图和观看端 AVIF 预览 |
| `_studio/.local/` | 本机凭据、密钥环、事务、待同步任务、备份和运行缓存 |
| [wrangler.jsonc](wrangler.jsonc) | Cloudflare Workers 的站点构建产物和路由配置 |

类别可以指定内容密码组。加密资源在观看端解锁后显示，本机后台按原位置管理资料。公开和加密的媒体可按类型同步到 B2 或 R2，内联在数据索引 JSON 中的 Markdown 正文随索引构建进站点。

### 代码入口与数据流

| 部分 | 阅读入口 | 职责 |
| --- | --- | --- |
| 观看端 | [App.tsx](frontend/src/App.tsx) · [viewer](frontend/src/viewer/) | 切换栏目，读取发布索引，合并当前会话解锁的资料和浏览器收藏 |
| 管理后台 | [admin-entry.tsx](frontend/src/admin/admin-entry.tsx) · [collection-backend.ts](frontend/src/admin/collection-backend.ts) | 验证入口后加载管理界面。电脑后台调用本机 API，线上后台把编辑提交为草稿 |
| 本机 API | [server.py](_studio/server.py) · [routes.py](_studio/routes.py) · [http_routes](_studio/http_routes/) · [services](_studio/services/) | 校验请求并分发给各模块。服务负责读写资料索引、生成媒体、同步对象和恢复备份 |
| 文件事务 | [storage.py](_studio/services/storage.py) · [storage_journal.py](_studio/services/storage_journal.py) | 串行执行读改写，记录文件旧值和远端补偿，在提交前失败时恢复 |
| 站点构建 | [vite.config.ts](frontend/vite.config.ts) · [tooling](frontend/tooling/) | 使用图库及资料适配器生成页面、公开索引、加密资料和站点 Worker |
| 云端同步 | [cloud-relay.ts](frontend/src/admin/cloud-relay.ts) · [同步 Worker](_studio/worker/) · [catalog_server.py](_studio/catalog_server.py) | Worker 保存待合并草稿和临时媒体。本机合并时核对保存基线和回执。可选 Python 服务提供部分外部来源查询 |
| 启动与回归 | [tools](_studio/tools/) · [tests](_studio/tests/) | 编译和运行桌面启动器，执行媒体维护工具及隔离测试 |

电台按单集收录。线上与本机的外部条目都用 `类型:来源:频道ID:单集ID` 作为资源 ID。频道名称写在 `title`，单集名称写在 `episodes[0].title`。自建录音沿用同一个上传编号关联录音、封面和资料。类别成员顺序、资源排序和站主收藏都引用资源 ID。

### 当前数据约定

- 图片统一存储在共享图库中，逻辑类别及成员关系保存在 `data/resource-categories.json`，共享照片标签使用 `data/tags/photos-album-tag-categories.json`。
- 影视、游戏、书单正文写入索引的 `content` 字段，站主收藏写入 `data/resource-favorites.json`。
- 存储桶在 `_studio/tools/media_config.json` 中逐个配置，发布地址以 `_studio/tools/publish_config.json` 为准。
- 主密钥环完整保存在本机，与公开解锁索引配对。加密类别引用已接入主密钥的内容密码组。
- 云端编辑使用带唯一回执的资料草稿。本机在同一事务内核对资料基线、合并写入并保存回执。

## 维护文档

- [前端 README](frontend/README.md) 说明手动开发、管理操作、存储配置与 Cloudflare 发布。
- [界面设计](frontend/DESIGN.md) 记录现行主题、页面布局和共用交互。
- [启动器编译脚本](_studio/tools/build_maersy.ps1) 用于重新生成 Maersy.exe。

本机照片自动打标签和标签分析工具会优先使用已编译的 Rust 扩展，未安装时使用 NumPy。Windows 上安装 Rust 稳定版和 MSVC 编译工具后，在仓库根目录运行 `python -B _studio/tools/build_photo_metrics.py`，再重启本机后台。快速回归会比较两种实现的标签和统计值。

在仓库根目录运行检查。

```powershell
python -B _studio/tests/run_tests.py --fast
python -B _studio/tests/run_tests.py
npm --prefix frontend run lint
npm --prefix frontend run build
```

快速回归检查本机资料索引和照片标签算法。全量测试还覆盖管理 API、加密、备份恢复、资源类别与云端同步。前端构建产物位于 `frontend/dist/`。

## 许可证与使用声明

项目自有代码采用 GPL-3.0-only，完整条款见 [LICENSE](LICENSE)。第三方组件沿用各自的许可证。

仅供学习、交流和功能测试。第三方资料及链接所指内容的相关权利归各自权利人所有，使用相关内容时请遵守来源平台的条款。平台音源的播放能力取决于来源、曲目和账号权限。
