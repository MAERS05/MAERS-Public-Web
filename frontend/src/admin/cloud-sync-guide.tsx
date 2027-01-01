/** 从零部署同步 Worker、配置 B2 或 R2 和填写访问地址的示例指南。 */

import { ArrowUpRightIcon, DownloadIcon } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { buttonVariants } from '@/components/ui/button-variants'
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle, DialogTrigger } from '@/components/ui/dialog'

const guideLink = buttonVariants({ variant: 'outline', size: 'sm' })
const guideSteps = 'list-disc space-y-1.5 ps-4 text-muted-foreground'

export function CloudSyncGuide() {
  return <aside className="admin-settings-guide" data-provider="cloudflare">
    <h2>获取云端同步配置方式</h2>
    <p>配置同步 Worker，把线上草稿合并到本机。</p>
    <Dialog>
      <DialogTrigger render={<Button type="button" variant="outline" size="touch" />}>打开指南</DialogTrigger>
      <DialogContent className="max-h-[85dvh] grid-rows-[auto_minmax(0,1fr)] sm:max-w-xl">
        <DialogHeader className="pr-8">
          <DialogTitle>云端同步指南</DialogTitle>
          <DialogDescription>指南中的 Worker 名称、桶名和地址均为示例。</DialogDescription>
        </DialogHeader>
        <ol className="min-h-0 list-decimal space-y-4 overflow-y-auto overscroll-contain ps-6 pe-2 leading-relaxed marker:font-medium">
          <li className="space-y-1.5">
            <h3 className="font-medium">创建同步 Worker</h3>
            <ul className={guideSteps}>
              <li>登录 Cloudflare 并选择账户，在左侧打开「构建 → 计算 → Workers 和 Pages」。</li>
              <li>点击「创建应用程序」，选择「从 Hello World 开始」，再点「开始使用」。输入 Worker 名称，例如 <code>maers-sync-demo</code>，然后点击「部署」。</li>
              <li>部署后进入 Worker 详情，点击「编辑代码」。打开下面下载的 <code>cloudflare-worker-sync.js</code>，用文件里的完整代码替换编辑器中的 Hello World 模板，再点击「部署」。</li>
            </ul>
            <div className="flex flex-wrap gap-2">
              <a className={guideLink} href="https://dash.cloudflare.com/?to=/:account/workers-and-pages" target="_blank" rel="noopener noreferrer">
                打开 Workers 和 Pages<ArrowUpRightIcon data-icon="inline-end" />
              </a>
              <a className={guideLink} href={import.meta.env.BASE_URL + 'cloudflare-worker-sync.js'} download>
                下载同步 Worker 源码<DownloadIcon data-icon="inline-end" />
              </a>
            </div>
          </li>
          <li className="space-y-1.5">
            <h3 className="font-medium">创建并绑定草稿 KV</h3>
            <ul className={guideSteps}>
              <li>在 Cloudflare 左侧打开「构建 → 存储和数据库 → Workers KV」，点击「创建实例」。输入命名空间名称，例如 <code>maers-sync-drafts-demo</code>，再点「创建」。</li>
              <li>回到「Workers 和 Pages」，打开刚部署的 Worker。进入「绑定」，点击「添加绑定」，选择「KV 命名空间」。</li>
              <li>在「变量名称」填入 <code>MAERS_SYNC_KV</code>，在下拉框选中刚创建的命名空间，再点「添加绑定」部署。</li>
            </ul>
            <div className="flex flex-wrap gap-2">
              <a className={guideLink} href="https://dash.cloudflare.com/?to=/:account/workers/kv/namespaces" target="_blank" rel="noopener noreferrer">
                打开 Workers KV<ArrowUpRightIcon data-icon="inline-end" />
              </a>
              <a className={guideLink} href="https://developers.cloudflare.com/kv/get-started/#3-bind-your-worker-to-your-kv-namespace" target="_blank" rel="noopener noreferrer">
                查看 KV 绑定步骤<ArrowUpRightIcon data-icon="inline-end" />
              </a>
            </div>
          </li>
          <li className="space-y-1.5">
            <h3 className="font-medium">设置同步密钥</h3>
            <ul className={guideSteps}>
              <li>在同一个 Worker 中打开「设置 → 变量和机密」，点击「添加」，类型选择「密钥（Secret）」。</li>
              <li>在「变量名称」填入 <code>SECRET_KEY</code>，在「值」填入自己生成的随机密钥，然后点击「部署」。保存这份密钥，线上和本机连接时都要填写。</li>
            </ul>
            <a className={guideLink} href="https://developers.cloudflare.com/workers/configuration/secrets/#adding-secrets-to-your-project" target="_blank" rel="noopener noreferrer">
              查看密钥设置步骤<ArrowUpRightIcon data-icon="inline-end" />
            </a>
          </li>
          <li className="space-y-1.5">
            <h3 className="font-medium">连接线上后台</h3>
            <ul className={guideSteps}>
              <li>打开同步 Worker 的「设置 → 域和路由」，复制 <code>workers.dev</code> 的 HTTPS 根地址，例如 <code className="wrap-anywhere">https://maers-sync-demo.example.workers.dev</code>。</li>
              <li>在已发布的观看端长按站名，点「进入后台」。登录后打开「云端同步」，分别填写「同步 Worker 地址」和「同步密钥」，再点「连接云端同步」。</li>
              <li>出现「已连接」后，可到任一模块收录资料，再在「待合并草稿」中查看。</li>
            </ul>
            <a className={guideLink} href="https://developers.cloudflare.com/workers/configuration/routing/workers-dev/#configure-workersdev" target="_blank" rel="noopener noreferrer">
              查看 Worker 地址设置<ArrowUpRightIcon data-icon="inline-end" />
            </a>
          </li>
          <li className="space-y-1.5">
            <h3 className="font-medium">合并草稿到本机</h3>
            <ul className={guideSteps}>
              <li>在电脑上运行 <code>Maersy.exe</code> 打开本机后台。进入「云端同步」，填写与线上相同的地址和密钥，再点「连接云端同步」。</li>
              <li>点击「刷新云端草稿」，核对「待合并草稿」里的内容，再点「合并云端内容」。完成后可在本机对应模块查看资料。</li>
            </ul>
          </li>
          <li className="space-y-1.5">
            <h3 className="font-medium">创建云端存储桶</h3>
            <p className="text-muted-foreground">图片和自建音视频通过 B2 或 R2 对象存储发布。选择其中一个服务商即可，也可以同时使用两个服务商。第一次配置可以用一个私有桶保存所有媒体，由同步 Worker 提供访问。</p>
            <h4 className="font-medium">Backblaze B2</h4>
            <ul className={guideSteps}>
              <li>注册并登录 Backblaze，启用 B2 Cloud Storage。在左侧打开「B2 Cloud Storage → Buckets」，点击「Create a Bucket」。</li>
              <li>填写自定义桶名，例如 <code>maers-b2-demo-media</code>，访问权限选「Private」，关闭 Object Lock，点击「Create a Bucket」。记录桶名和桶详情里的 Endpoint（例如 <code className="wrap-anywhere">https://s3.us-west-004.backblazeb2.com</code>）。</li>
              <li>打开左侧「Application Keys」，点击「Add a New Application Key」。填写密钥名称，允许访问的桶选择刚创建的桶，权限选「Read and Write」，文件名前缀留空。</li>
              <li>点击「Create New Key」，保存生成的 <code>keyID</code> 和 <code>applicationKey</code>。它们分别对应本机存储配置中的 Access Key ID 和 Secret Access Key。</li>
            </ul>
            <div className="flex flex-wrap gap-2">
              <a className={guideLink} href="https://secure.backblaze.com/b2_buckets.htm" target="_blank" rel="noopener noreferrer">打开 B2 存储桶<ArrowUpRightIcon data-icon="inline-end" /></a>
              <a className={guideLink} href="https://secure.backblaze.com/app_keys.htm" target="_blank" rel="noopener noreferrer">打开 B2 应用密钥<ArrowUpRightIcon data-icon="inline-end" /></a>
              <a className={guideLink} href="https://www.backblaze.com/docs/cloud-storage-create-and-manage-buckets" target="_blank" rel="noopener noreferrer">查看 B2 建桶说明<ArrowUpRightIcon data-icon="inline-end" /></a>
            </div>
            <h4 className="pt-2 font-medium">Cloudflare R2</h4>
            <ul className={guideSteps}>
              <li>登录 Cloudflare，在左侧打开「构建 → 存储和数据库 → R2 对象存储」，进入概述。首次使用时先开通 R2。</li>
              <li>点击「创建存储桶」，填写桶名，例如 <code>maers-r2-demo-media</code>，选择位置及存储类型（标准），点击「创建存储桶」。桶保持默认私有访问。</li>
              <li>回到 R2 概述，在账户详情的「API 令牌」旁点击「管理」，选择「创建账户 API 令牌」。填写令牌名称，权限选择「对象读取和写入（Object Read &amp; Write）」，指定可访问刚创建的桶。</li>
              <li>创建后保存 Access Key ID、Secret Access Key 和对应的 S3 端点。普通 R2 桶的端点格式为 <code className="wrap-anywhere">https://&lt;账户ID&gt;.r2.cloudflarestorage.com</code>，使用页面提供的完整地址。</li>
            </ul>
            <div className="flex flex-wrap gap-2">
              <a className={guideLink} href="https://dash.cloudflare.com/?to=/:account/r2/overview" target="_blank" rel="noopener noreferrer">打开 R2 对象存储<ArrowUpRightIcon data-icon="inline-end" /></a>
              <a className={guideLink} href="https://developers.cloudflare.com/r2/api/tokens/" target="_blank" rel="noopener noreferrer">查看 R2 密钥设置<ArrowUpRightIcon data-icon="inline-end" /></a>
            </div>
          </li>
          <li className="space-y-1.5">
            <h3 className="font-medium">配置本机存储桶和写入位置</h3>
            <ul className={guideSteps}>
              <li>在本机后台打开「云端同步 → 存储配置 → 存储桶」，服务商选择 Backblaze B2 或 Cloudflare R2。</li>
              <li>「桶名」填实际创建的桶名，「S3 端点」填服务商提供的 HTTPS S3 地址，「Access Key ID」和「Secret Access Key」填上一步对应的密钥。S3 端点只填主机地址，桶名有单独的输入框。</li>
              <li>点击「测试连接」，出现存储桶验证通过后点击「保存配置」。接入其他桶时，在「管理存储桶」下拉框选择「新增存储桶」，重复以上操作。</li>
              <li>切换到「写入位置」，分别为公开图片、加密图片、公开音频、加密音频、公开视频、加密视频选择桶，再点「保存配置」。这些位置可以共用同一个私有桶。</li>
            </ul>
          </li>
          <li className="space-y-1.5">
            <h3 className="font-medium">配置 Worker 的媒体读取权限</h3>
            <p className="text-muted-foreground">本机保存存储桶和写入位置后，打开「云端同步 → 存储配置 → Worker 配置」。从「配置项」逐个选择，点击「复制」。</p>
            <ul className={guideSteps}>
              <li><code className="font-medium text-foreground">同步 Worker 完整代码</code>：在 Cloudflare 打开同步 Worker 的「编辑代码」，粘贴完整源码并部署，可用于首次安装和更新。</li>
              <li><code className="font-medium text-foreground">MEDIA_S3</code>（Secret）：默认存储桶的 S3 连接信息及已有媒体的访问路由，包含桶名、服务商、端点和密钥。</li>
              <li><code className="font-medium text-foreground">MEDIA_BUCKET_GROUPS</code>（Secret）：新增存储桶的连接信息及桶组代号。没有额外桶时复制得到的值为 <code>{'{}'}</code>。</li>
              <li><code className="font-medium text-foreground">MEDIA_PHOTO_BUCKETS</code>（文本变量）：公开和加密照片各自的写入桶代号，用于 Worker 匹配照片位置。</li>
              <li><code className="font-medium text-foreground">PUBLIC_MEDIA_READS</code>（文本变量）：值为 <code>true</code>，启用 Worker 的公开图片读取入口。</li>
            </ul>
            <p className="text-muted-foreground">除源码外，其余配置全部进入同一个 Worker 的「设置 → 变量和机密 → 添加」。按上面括号选择类型（Secret 或文本），变量名与配置项完全一致，值粘贴本机复制的完整内容。逐项保存并部署。以后更换密钥、新增桶或修改照片写入位置后，重新复制并更新相应变量。</p>
            <div className="flex flex-wrap gap-2">
              <a className={guideLink} href="https://dash.cloudflare.com/?to=/:account/workers-and-pages" target="_blank" rel="noopener noreferrer">打开 Worker 配置<ArrowUpRightIcon data-icon="inline-end" /></a>
              <a className={guideLink} href="https://developers.cloudflare.com/workers/configuration/secrets/#adding-secrets-to-your-project" target="_blank" rel="noopener noreferrer">查看变量和密钥设置<ArrowUpRightIcon data-icon="inline-end" /></a>
            </div>
          </li>
          <li className="space-y-1.5">
            <h3 className="font-medium">配置资源访问地址</h3>
            <p className="text-muted-foreground">在本机打开「云端同步 → 存储配置 → 访问地址」。最简单的方式是使用已配置媒体读取权限的同步 Worker，B2 和 R2 均适用。例如 Worker 地址为 <code className="wrap-anywhere">https://maers-sync-demo.example.workers.dev</code>，四项均可填写这个 HTTPS 根地址。</p>
            <ul className={guideSteps}>
              <li>「公开图片发布代理地址（可选）」用于原图、预览和缩略图，Worker 需要启用 <code>PUBLIC_MEDIA_READS</code>。</li>
              <li>「公开音频发布代理地址（可选）」用于自建音乐和电台的公开音频。</li>
              <li>「公开视频发布代理地址（可选）」用于自建公开视频。</li>
              <li>「加密资源访问地址」填写同步 Worker 的 HTTPS 根地址，Worker 根据访问权限提供加密图片、音频和视频。项目会自动拼接资源路径和访问令牌。</li>
            </ul>
            <h4 className="font-medium">公开媒体也可以直连存储桶</h4>
            <ul className={guideSteps}>
              <li>B2：为公开媒体单独创建一个 Public 桶。对应的公开访问地址可填 S3 端点加桶名，例如 <code className="wrap-anywhere">https://s3.us-west-004.backblazeb2.com/maers-b2-demo-public</code>。</li>
              <li>R2：打开专用于公开媒体的桶，进入「设置 → 自定义域」，点击「添加」，填入自己托管在 Cloudflare 的域名，例如 <code>media.example.com</code>，按提示连接域名。生效后将 <code>https://media.example.com</code> 填入对应公开地址。测试时也可以在「公共开发 URL」中启用并使用显示的 <code>r2.dev</code> 地址。</li>
              <li>每个公开地址应能读取对应媒体写入位置的文件。若使用不同的桶，可以分别填写不同地址。存有加密资源或权限记录的桶保持私有。</li>
            </ul>
            <h4 className="font-medium">给同步 Worker 绑定自己的域名（可选）</h4>
            <p className="text-muted-foreground">在 Cloudflare 打开同步 Worker 的「设置 → 域和路由 → 添加 → 自定义域」，输入已在账户中托管的子域名，例如 <code>sync.example.com</code>，确认添加。生效后可将 <code>https://sync.example.com</code> 作为同步地址和对应媒体访问地址。</p>
            <div className="flex flex-wrap gap-2">
              <a className={guideLink} href="https://developers.cloudflare.com/r2/buckets/public-buckets/#connect-a-bucket-to-a-custom-domain" target="_blank" rel="noopener noreferrer">查看 R2 公开地址设置<ArrowUpRightIcon data-icon="inline-end" /></a>
              <a className={guideLink} href="https://developers.cloudflare.com/workers/configuration/routing/custom-domains/#set-up-a-custom-domain-in-the-dashboard" target="_blank" rel="noopener noreferrer">查看 Worker 自定义域设置<ArrowUpRightIcon data-icon="inline-end" /></a>
            </div>
            <p className="text-muted-foreground">三个可选的公开地址也可留空，由项目使用默认发布地址。填写完成后点击「测试连接」和「保存配置」。首次同步前可能暂无样本可测，完成文件同步后再测一次。</p>
          </li>
          <li className="space-y-1.5">
            <h3 className="font-medium">同步文件并发布到观看端</h3>
            <ul className={guideSteps}>
              <li>返回本机「云端同步」，点击「同步到云端存储」，等待同步完成。公开和加密媒体会写入各自配置的桶。</li>
              <li>再次打开「存储配置 → 访问地址」，点击「测试连接」，检查公开图片、音频、视频以及加密资源能否访问。</li>
              <li>提交本机更新后的资料索引和发布地址配置，再重新构建并发布观看端。</li>
            </ul>
          </li>
        </ol>
      </DialogContent>
    </Dialog>
  </aside>
}
