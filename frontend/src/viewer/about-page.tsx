/** 观看端的站点说明页和用于展示的基本信息。 */

import { DotNavigation } from '@/components/dot-navigation'
import { ProxyImage } from '@/components/proxy-image'
import { PageSubtitle } from './library-ui'
import { ViewerHeader } from './viewer-header'

export function AboutPage() {
  return <div className="gallery-shell flex flex-col">
    <DotNavigation />
    <ViewerHeader section="about" />
    <main className="gallery-main grow">
      <section className="gallery-intro">
        <div>
          <h1>关于我</h1>
          <PageSubtitle section="about" />
        </div>
      </section>
      <section className="tmdb-attribution" aria-labelledby="tmdb-credits-title">
        <h2 id="tmdb-credits-title">资料来源与致谢</h2>
        <a href="https://www.themoviedb.org/" target="_blank" rel="noopener noreferrer">
          <ProxyImage src="https://www.themoviedb.org/assets/2/v4/logos/v2/blue_short-8e7b30f73a4020692ccca9c88bafe5dcb6f8a62a4c6bc55cd9ba82bb2cd95f6c.svg" alt="TMDB" width="100" height="13" loading="lazy" />
        </a>
        <p lang="en">This product uses the TMDB API but is not endorsed or certified by TMDB.</p>
        <p>照片地点数据来自高德地图和 <a href="https://www.openstreetmap.org/copyright" target="_blank" rel="noopener noreferrer">© OpenStreetMap 贡献者</a>。</p>
      </section>
    </main>
    <footer className="gallery-main" aria-label="使用声明">
      <p className="pt-6 text-xs leading-relaxed text-muted-foreground">
        仅供学习、交流和功能测试。第三方资料及链接所指内容的相关权利归各自权利人所有。
      </p>
    </footer>
  </div>
}
