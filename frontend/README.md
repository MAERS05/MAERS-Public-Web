# MAERS 前端与发布

前端使用 Vite、React、TypeScript、Tailwind CSS 和 shadcn/ui（Base UI / Nova）。观看端和管理后台各有入口，共用主题和基础组件。界面规范见 [DESIGN.md](DESIGN.md)，项目入口与数据目录见 [根目录 README](../README.md)。

## 本地开发

Windows 日常管理可直接打开仓库根目录的 [Maersy.exe](../Maersy.exe)。手动开发前端时，从仓库根目录运行以下命令。

```powershell
npm --prefix frontend ci
npm --prefix frontend run dev
```

观看端地址为 [127.0.0.1:5174](http://127.0.0.1:5174/#album)，[管理后台](http://127.0.0.1:5174/admin.html) 使用同一端口。Vite 将管理请求代理给本机 Python 服务。端口被其它项目占用时，开发服务会报告冲突。

手动联调管理 API 时，可以在另一个终端启动 Python 服务。

```powershell
python -m pip install -r _studio/requirements.txt
$env:MAERS_FRONTEND_ORIGINS = 'http://127.0.0.1:5174,http://localhost:5174'
python -B _studio/server.py
```

Vite 的默认后端地址是 `http://127.0.0.1:8001`。如在其他位置运行后台，可在启动 Vite 前设置 `MAERS_BACKEND_URL`。从非默认地址预览或联调时，将实际前端来源加入后端的 `MAERS_FRONTEND_ORIGINS`。可用 `MAERS_DATA_ROOT` 指定要读取的项目根目录，目录中应有 `data/`、`photos/` 及所需的媒体文件。

共享组件放在 [src/components/ui/](src/components/ui/)，主题和布局按职责放在 [src/styles/](src/styles/)，由 [src/index.css](src/index.css) 统一加载。新增 shadcn/ui 组件时，在 `frontend/` 下运行对应的 `npx shadcn@latest add` 命令。

## 页面、PWA 与数据

| 栏目 | 观看端路由 | 主要数据 |
| --- | --- | --- |
| 照片 | `#album` | `data/resource-categories.json`、`data/photos-data.json` |
| 音乐 | `#music` | `data/musicdl-tracks.json` |
| 视频 | `#video` | `data/music-data.json` |
| 电台 | `#radio` | `data/radio.json` |
| 游戏 | `#games` | `data/games-tree.json`（含内联 Markdown 正文） |
| 书单 | `#literature` | `data/literature-tree.json`（含内联 Markdown 正文） |
| 影视 | `#videos` | `data/videos-tree.json`（含内联 Markdown 正文） |
| 网站 | `#space` | `data/space-tree.json` |

[观看端](index.html) 通过 [App.tsx](src/App.tsx) 组合栏目，[后台](admin.html) 通过 [admin-entry.tsx](src/admin/admin-entry.tsx) 验证访问后加载管理界面。Vite 和静态站点都通过 HTTP 地址提供页面，线上后台和 PWA 使用 HTTPS。

[相册数据适配](tooling/gallery-source.ts) 提供 `gallery/index.json` 和图片资源。[收藏数据适配](tooling/library-source.ts) 提供 `library/` 下的栏目数据。两者读取 `resource-categories.json`、排序、标签及站点设置，生成观看端所需字段。照片详情优先使用 AVIF 预览，后台本地缩略图使用 WebP。照片按条目提供的地址按需查看原图。本机观看端的收藏记录保存在 `data/resource-favorites.json`，发布时作为线上收藏的初始状态。访客可以收藏或取消收藏，个人选择保存在当前浏览器。

观看端可使用浏览器提供的安装入口。应用名称读取站点设置，正常启动进入 `/#album`。[PWA 清单](tooling/viewer-pwa.ts) 引用 [应用图标](public/pwa/)。[Service Worker](public/category-media-sw.js) 处理加密媒体请求，并在首页网络请求失败时提供重新连接界面。

## 本机管理

从 Maersy.exe 或本机后台地址进入。首次设置管理主密码后保存恢复码。启用「本机免密管理」后，从 Maersy.exe 打开可使用当前 Windows 用户身份验证。「锁定后台」返回验证入口，服务仍在本机运行。启动器日志在 `_studio/.local/admin-*.log`。

| 入口 | 当前用途 |
| --- | --- |
| 收藏管理 | 八个模块的类别、资源、标签、排序及封面管理。支持在类别编辑中配置文本、资源与加密 |
| 站点设置 | 修改文本形式的站点名、栏目副标题和「所有」「全部」「我的收藏」的文案。留空时不显示对应文字 |
| 加密设置 | 管理内容密码组、本机免密、主密码、主密钥及恢复码 |
| 连接配置 | 配置来源凭据并分别验证信息是否已保存、实际 API 是否可访问 |
| 云端同步 | 连接同步 Worker，合并草稿，配置对象存储和发布地址 |
| 清理与备份 | 检查可清理资源和回收区，创建、校验或恢复本机及云端备份 |

类别访问设置位于「编辑类别 → 加密」。把类别设为密码组后，观看端在解锁前隐藏该类别和关联资源。同一资源也属于公开类别时，公开列表、搜索和收藏会移除该资源，本机仍可编辑原有归属。内容密码组用于观看端解锁，主密码用于管理和解锁其发布配置中有权限的内容。

标签管理始终打开整个栏目的全局标签管理，与当前选中的资源类别无关；在任意类别中新建分类、排序、编辑、删除或整理标签，都会同步到该栏目的所有类别。资料上的标签按标签管理的分类与标签顺序自动排列，资料编辑中不再单独手动拖动排序。

相册可批量上传并重试失败图片。类别标题旁的自动打标签开关用于新上传的照片及新收录的影视、游戏和书籍。照片计算明暗、色温和主色，主色前两名的占比差不到 5 个百分点时保留两个。

开启自动打标签后，本机上传或合并云端新照片时，后台会用原图 EXIF 中的 GPS 坐标生成一个可编辑的地点标签。国内优先使用高德，在「连接配置 → 照片」保存 Web 服务 Key 或设置后端环境变量 `AMAP_WEB_SERVICE_KEY`。海外地点或未配置高德时使用 Nominatim。默认[公共服务](https://operations.osmfoundation.org/policies/nominatim/)仅适合少量公开照片，后台串行限速并在本机缓存结果。加密相册跳过公共 Nominatim。批量导入或处理私密地点时，可将 `MAERS_NOMINATIM_URL` 设为自托管实例根地址，设为空字符串可关闭 Nominatim。

在线查询没有结果时，后台查询本机的 `_studio/.local/photo-gazetteer.sqlite3`。这份表使用 [GeoNames](https://www.geonames.org/) 的全球城镇和中国地名数据，经筛选建立索引，遵循 [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/) 许可。在 `_studio` 目录执行 `python -B -m services.photo_gazetteer` 可联网生成或更新，查表本身可以离线。没有 GPS 或找不到附近地名时跳过地点标签。

影视、游戏、书籍正文由 Markdown 编辑器内联保存到对应 JSON 索引的 `content` 字段，封面可上传、使用网络链接或选取来源封面。主动保存空正文时，观看端显示空内容。

本机备份涵盖索引与内联正文、相关本机媒体和恢复所需状态。云端备份保存已配置桶中的媒体对象及对应记录。恢复前可在后台校验备份。密钥环和待执行事务属于 `_studio/.local/` 的持久状态。

## 发布观看端

在仓库根目录准备前端依赖并构建。

```powershell
npm --prefix frontend ci
npm --prefix frontend run build
```

`frontend/dist/` 包含观看端与后台入口、PWA 清单、`gallery/`、`library/` 和站点 Worker。公开内容使用发布索引；密码组保护的内容使用加密资料与媒体。构建读取本机数据，后端凭据和 SQLite 数据库留在本机。

- **Cloudflare Pages** 从仓库根目录构建，构建命令使用 `npm --prefix frontend ci && npm --prefix frontend run build`，输出目录为 `frontend/dist`。项目会生成高级模式所需的 `_worker.js` 和 `_routes.json`，运行时启用 `nodejs_compat`。 [Pages 构建配置](https://developers.cloudflare.com/pages/configuration/build-configuration/) · [高级模式](https://developers.cloudflare.com/pages/functions/advanced-mode/)
- **Cloudflare Workers** 使用根目录的 [wrangler.jsonc](../wrangler.jsonc)，从仓库根目录运行 `npx wrangler deploy`。配置将 `frontend/dist` 作为静态资源目录，绑定为 `ASSETS`。 [Workers 静态资源配置](https://developers.cloudflare.com/workers/static-assets/binding/) · [部署说明](https://developers.cloudflare.com/workers/static-assets/get-started/)

### 外链图片同域代理

观看端和后台的远程封面、网站图标、Markdown 外链图片会先按原地址加载，只有加载失败后才请求站点自身的 `/img?url=...`，由站点 Worker 代为拉取。代理仅接受 HTTPS 图片，拒绝本机和内网地址，限制 10 MiB、3 次重定向和 10 秒超时，响应缓存 24 小时。

图片需要由站点 Worker 所在网络访问，因此请保持 `_worker.js` 与前端一起构建发布。本地开发时由 Vite 提供相同路径的中间件。国内被拦截的地址通常要等浏览器请求超时并触发加载失败后才会切换到代理，因此首次显示可能较慢。

### 对象存储与发布地址

在本机后台打开「云端同步 → 存储配置」，为公开与加密的图片、音频、视频配置 B2 或 R2。媒体分组可以共用桶。歌曲和电台中的自建文件使用音频分组，自建视频使用视频分组。

设置地址后，可同步到云端存储并提交相应的数据索引（含内联 Markdown 正文）和发布地址，再构建部署。图片和自建音视频原件可保留在本机与对象存储。正文随数据索引构建进站点资料。加密类别的明文源文件随受控的源码和备份保存。

在仓库根目录运行 `git config core.hooksPath .githooks` 启用本机检查。提交前检查工作区和暂存区，推送前检查工作区和每个待推送版本。媒体队列有待办、相册加密状态与同步清单不一致或自建音视频尚未发布时，Git 会中止操作。完成存储同步后，重新暂存更新的资料索引和同步清单。

发布地址由后台保存到 `_studio/tools/publish_config.json`。桶连接配置保留在本机 `_studio/tools/media_config.json`。

| 发布设置 | 用途 |
| --- | --- |
| `MEDIA_PUBLIC_BASE` | 公开图片地址。构建时可使用环境变量 `MAERS_MEDIA_PUBLIC_BASE` 覆盖 |
| `MEDIA_AUDIO_PUBLIC_BASE`、`MEDIA_VIDEO_PUBLIC_BASE` | 公开音频、视频的自定义根地址。可留空以使用同步保存的默认发布地址 |
| `MEDIA_PRIVATE_BASE` | 加密资源访问地址。填写能读取加密图片、音频和视频的同步 Worker HTTPS 根地址 |

公开 B2 资源可使用桶地址，也可以由 Worker 转发。需要 Worker 访问媒体时，使用存储配置面板提供的 Worker 代码和绑定。将 `MEDIA_S3` 和 `MEDIA_BUCKET_GROUPS` 配置为运行时 Secret，将 `MEDIA_PHOTO_BUCKETS` 和 `PUBLIC_MEDIA_READS` 配置为文本变量。每个存储桶单独登记，在写入位置中选择用途。

## 线上后台与草稿同步

在观看端长按站名，选择「进入后台」，也可访问 `admin.html`。线上入口依据发布的校验数据验证主密码，然后加载管理界面。修改本机主密码后，需要重新发布站点以更新线上校验数据。线上站点配置 `MUSIC_AUTH_SECRET` 后可保留 Worker 签发的入口会话。

1. 在线上后台的「云端同步」填写同步 Worker 地址和同步密钥并连接。
2. 八个模块均可在云端新建或编辑类别、修改文本与封面、增减资源、调整排序和管理标签。照片可直接上传到所选相册；自建音乐、视频、电台也可在云端上传（媒体直接保存到 Worker KV，单个文件上限 25 MiB，封面 10 MiB；超过上限则无法上传，请压缩或使用电脑本地后台）。草稿保存在 Worker，重新连接后可继续编辑，在「待合并草稿」查看；合并时会从 Worker 取回媒体文件。单张图片草稿上限 25 MiB，草稿保留 30 天。
3. 在电脑上用 Maersy.exe 启动本机后台，连接同一个 Worker。刷新并合并草稿。合并成功的内容进入本机资料，存在冲突的草稿留待核对。
4. 需要发布时，再同步媒体到对象存储，提交资料索引（含正文），重新构建部署。

使用已有 Worker 时，填写它的 HTTPS 地址和 `SECRET_KEY`。自行部署时，从「存储配置 → Worker 配置」复制打包后的完整 Worker 代码。源码位于 [同步 Worker 目录](../_studio/worker/)，也可在仓库根目录执行 `node frontend/tooling/bundle-sync-worker.mjs` 输出完整代码。将草稿 KV 绑定为 `MAERS_SYNC_KV`，并在负责草稿的 Worker 上设置 `SECRET_KEY`。同一个站点 Worker 也可处理草稿路由，此时将绑定配置在该站点的实际部署环境。 [KV 绑定](https://developers.cloudflare.com/kv/get-started/#bind-a-kv-namespace-to-a-worker) · [Worker Secret](https://developers.cloudflare.com/workers/configuration/secrets/)

### 查询收录

影视、游戏、书单、音乐、视频、电台和网站的管理页提供按来源查询的入口。已有作品可关联来源并选用其封面，正文和自定义封面可以单独编辑。线上查询从当前连接的同步 Worker 发起，可用结果范围由来源和连接配置决定。

| 同步 Worker 配置 | 对应功能 |
| --- | --- |
| `TMDB_READ_ACCESS_TOKEN` | TMDB 搜索、详情和封面 |
| `WEREAD_API_KEY` | 微信读书搜索和详情 |
| `PIPEWORX_API_KEY` | IGDB 的账号查询额度，可选 |
| `SPOTIFY_CLIENT_ID`、`SPOTIFY_CLIENT_SECRET` | Spotify 单曲搜索。默认市场为香港，可用 `SPOTIFY_MARKET` 修改 |
| `YOUTUBE_API_KEY` | YouTube Data API 资料查询，可选 |
| `MAERS_LOOKUP_URL`、`MAERS_LOOKUP_KEY` | 转接可选的 Python 查询服务 |

在 Windows 本机使用 MusicDL 查询时，从仓库根目录安装独立环境。

```powershell
python.exe -m venv _studio/.local/musicdl-venv
& '_studio/.local/musicdl-venv/Scripts/python.exe' -m pip install -r _studio/requirements-musicdl.txt
```

如需在线上使用 Python 查询来源，可在可通过 HTTPS 访问的主机上运行 [catalog_server.py](../_studio/catalog_server.py)。在服务端设置 `MAERS_LOOKUP_KEY`，让 HTTPS 网关转发至下述本机端口。在同步 Worker 中填写查询服务的 HTTPS 根地址和相同密钥。

```bash
python3 -m venv .venv
.venv/bin/python -m pip install -r _studio/requirements.txt
python3 -m venv _studio/.local/musicdl-venv
_studio/.local/musicdl-venv/bin/python -m pip install -r _studio/requirements-musicdl.txt
.venv/bin/python -B _studio/catalog_server.py --host 127.0.0.1 --port 8080
```

## 观看端音乐账号与播放

- 观看端「音乐 → 音乐账号」支持网易云音乐 App、手机 QQ 和微信扫码。站点 Worker 使用至少 32 字符的 `MUSIC_AUTH_SECRET` 处理账号会话，本机 Vite 读取根目录 `.dev.vars` 中的同名设置。线上将该值配置为运行时 Secret。 [Workers 密钥](https://developers.cloudflare.com/workers/configuration/secrets/) · [Pages 绑定](https://developers.cloudflare.com/pages/functions/bindings/)
- 本机和线上后台的播客收录都可选集。线上同步 Worker 优先读取 NeoDB 节目单，节目单为空时可通过已连接的 Python 查询服务读取频道 RSS。
- 喜马拉雅节目由站点 Worker 的 `/api/library/radio/playback` 解析已收录单集的播放地址。来源要求登录、会员或购买而未授权时会返回具体提示。NeoDB、iTunes 和自建节目直接使用发布索引中的音频地址。
- 管理后台也可在「连接配置 → 音乐」实测并保存网易云音乐或 QQ 音乐的 Cookie。是否能获取音源和实际音质取决于来源返回与账号权限。音质菜单提供标准、高、无损，直接切换时采用返回档位与所选档位一致的音源。
- Apple Music 和 Spotify 可使用来源平台的播放器。启用站内 SDK 播放时，按项目源地址配置 `VITE_APPLE_MUSIC_DEVELOPER_TOKEN` 或 `VITE_SPOTIFY_PLAYBACK_CLIENT_ID`，并在平台配置授权。Spotify 的回调地址取观看端根地址。平台播放器按来源组成播放队列。签名私钥和客户端密钥保留在服务端或开发者环境。 [MusicKit](https://developer.apple.com/musickit/) · [Spotify Web Playback SDK](https://developer.spotify.com/documentation/web-playback-sdk)

## 检查与维护

从仓库根目录执行前端构建、Lint 和后端回归。

```powershell
npm --prefix frontend run lint
npm --prefix frontend run build
python -B _studio/tests/run_tests.py --fast
python -B _studio/tests/run_tests.py
```

可用 `npm --prefix frontend run preview` 检查本地构建结果。开发环境更新公开资料时，Vite 会通知观看端重新读取。已发布内容由下次构建和部署更新。

项目级 shadcn 技能位于 `.agents/skills/shadcn/`，MCP 配置位于 `.codex/config.toml`。使用新的项目副本时，先安装前端依赖，再检查配置里的 CLI 路径对应当前目录。
