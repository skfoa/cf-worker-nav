/**
 * src/routes/pages.tsx - 页面路由 (SSR)
 */
import { Hono } from 'hono'
import type { Context } from 'hono'
import type { HonoEnv } from '../types'
import { Layout } from '../components/Layout'
import { Navbar } from '../components/Navbar'
import { SearchBox } from '../components/SearchBox'
import { LinkGrid } from '../components/LinkGrid'
import { Dock } from '../components/Dock'
import { Modal } from '../components/Modal'
import { ASSET_VERSIONS } from '../generated/assets'
import { safeJsonStringify } from '../utils/helpers'

const pages = new Hono<HonoEnv>()

// [GET] robots.txt
pages.get('/robots.txt', (c) => {
  return c.text(
    `# 🔒 Disallow all crawlers to prevent SEO indexing
User-agent: *
Disallow: /

User-agent: Googlebot
Disallow: /

User-agent: Bingbot
Disallow: /

User-agent: Baiduspider
Disallow: /

User-agent: YandexBot
Disallow: /
`,
    200,
    {
      'Content-Type': 'text/plain',
      'Cache-Control': 'public, max-age=86400',
      'X-Robots-Tag': 'noindex, nofollow',
    }
  )
})

// [GET] PWA Manifest (边缘缓存 1 小时)
pages.get('/manifest.json', async (c) => {
  const url = new URL(c.req.url)
  const cache = caches.default
  const cacheKey = new Request(`${url.origin}/manifest.json`, { method: 'GET' })

  try {
    const cached = await cache.match(cacheKey)
    if (cached) {
      const headers = new Headers(cached.headers)
      headers.set('X-Cache', 'HIT')
      return new Response(cached.body, { status: cached.status, headers })
    }
  } catch { /* cache fallback */ }

  const dao = c.get('dao')
  let title = c.env.TITLE || 'Nav'
  try {
    const config = await dao.getConfigs()
    if (config.title) title = config.title
  } catch { /* fallback */ }

  const payload = JSON.stringify({
    name: title,
    short_name: title.length > 12 ? 'Nav' : title,
    start_url: '/',
    display: 'standalone',
    background_color: '#1a1a1a',
    theme_color: '#1a1a1a',
    icons: [
      { src: '/icon-192.png', sizes: '192x192', type: 'image/png' },
      { src: '/favicon.svg', sizes: 'any', type: 'image/svg+xml' },
    ],
  })

  const response = new Response(payload, {
    status: 200,
    headers: {
      'Content-Type': 'application/json; charset=UTF-8',
      'Cache-Control': 'public, max-age=3600, s-maxage=3600',
      'X-Cache': 'MISS',
    },
  })

  try {
    c.executionCtx.waitUntil(
      cache.put(
        cacheKey,
        new Response(payload, {
          status: 200,
          headers: {
            'Content-Type': 'application/json; charset=UTF-8',
            'Cache-Control': 'public, max-age=3600, s-maxage=3600',
          },
        })
      )
    )
  } catch { /* cache fallback */ }

  return response
})

// [GET] 首页及管理员入口
const renderApp = async (c: Context<HonoEnv>) => {
  const isUser = c.get('isUser')
  const isRoot = c.get('isRoot')
  const url = new URL(c.req.url)
  const isHome = url.pathname === '/'
  const showLogin = url.pathname === '/admin' || url.search.includes('admin')
  const canCacheGuestHome = !isUser && isHome && !showLogin

  // 边缘缓存：仅对未登录访客的首页 (/) 启用 caches.default 缓存 (5分钟)
  const cache = caches.default
  const cacheKey = new Request(`${url.origin}/`, { method: 'GET' })

  if (canCacheGuestHome) {
    try {
      const cached = await cache.match(cacheKey)
      if (cached) {
        const headers = new Headers(cached.headers)
        headers.set('X-Cache', 'HIT')
        return new Response(cached.body, { status: cached.status, headers })
      }
    } catch { /* cache fallback */ }
  }

  const dao = c.get('dao')
  try {
    // getAllData() 内部已调用 getConfigs()，直接解构复用，避免重复 D1 查询
    const { nav: ssrData, config } = await dao.getAllData(isUser)
    const title = config.title || c.env.TITLE || 'My Nav'
    const bgImage = config.bg_image || c.env.BG_IMAGE || ''

    // 构建安全的客户端状态
    const clientState = safeJsonStringify({
      data: ssrData,
      config: { title, bg_image: bgImage },
      isRoot,
      isAdmin: isUser,
    })

    // 记录后台访问日志（仅 /admin 且已认证）
    if (url.pathname === '/admin' && isUser) {
      const clientIP = c.get('clientIP')
      const region = (c.req.raw as any)?.cf?.country || 'Local'
      c.executionCtx.waitUntil(
        dao.addLog({ ip: clientIP, region, level: 'INFO', action: 'admin_access', details: 'Admin panel accessed' })
      )
    }

    const headers: Record<string, string> = {
      'Content-Type': 'text/html; charset=UTF-8',
      'Vary': 'Cookie, Accept-Encoding',
    }

    if (canCacheGuestHome) {
      headers['Cache-Control'] = 'public, max-age=0, s-maxage=300, stale-while-revalidate=60'
      headers['X-Cache'] = 'MISS'
    } else {
      headers['Cache-Control'] = 'private, no-cache, no-store, must-revalidate'
    }

    const response = await c.html(
      <Layout title={title} bgImage={bgImage}>
        <Navbar categories={ssrData} />
        <SearchBox />
        <LinkGrid categories={ssrData} isAdmin={isUser} />
        <Modal />
        <Dock isAdmin={isUser} showLogin={showLogin} />
        {/* 客户端状态注入 */}
        <script dangerouslySetInnerHTML={{ __html: `window.__NAV_STATE__=${clientState};` }} />
        {/* 客户端逻辑 */}
        <script src={`/client.min.js?v=${ASSET_VERSIONS.js}`} />
      </Layout>,
      200,
      headers
    )

    if (canCacheGuestHome) {
      try {
        c.executionCtx.waitUntil(cache.put(cacheKey, response.clone()))
      } catch { /* cache fallback */ }
    }

    return response
  } catch (e: unknown) {
    const msg = e instanceof Error ? e.message : 'Unknown error'
    return c.html(
      <html>
        <body style="background:#111;color:#fff;font-family:sans-serif;padding:2rem;">
          <h1>🚧 System Error</h1>
          <p>{msg}</p>
        </body>
      </html>,
      500
    )
  }
}

pages.get('/', renderApp)
pages.get('/admin', renderApp)

export { pages }
