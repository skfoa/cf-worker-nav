/**
 * src/routes/api.ts - RESTful API 路由
 */
import { Hono } from 'hono'
import { zValidator } from '@hono/zod-validator'
import { setCookie, deleteCookie } from 'hono/cookie'
import type { HonoEnv } from '../types'
import {
  LinkCreateSchema, LinkUpdateSchema,
  CategoryCreateSchema, CategoryUpdateSchema,
  ReorderSchema, ConfigUpdateSchema,
  IdSchema, VisitSchema, TokenCreateSchema,
  LinkMetaSchema, LinkBatchSchema, IconPurgeSchema,
} from '../types'
import { requireAuth, requireRoot, getCookieSecret } from '../middleware/auth'
import { signSession } from '../utils/session'
import { safeCompare } from '../utils/security'
import { assertSafePublicUrl, fetchUrlMetadata, fetchWithSafeRedirects, isPrivateOrReservedHostname } from '../utils/ssrf'
import { ICON_DOMAIN_REGEX } from '../shared/icon'

const api = new Hono<HonoEnv>()

// ==========================================
// 公开接口
// ==========================================

// [GET] 健康检查
api.get('/health', async (c) => {
  const dao = c.get('dao')
  return c.json({ status: 'ok', ...(await dao.getStats()) })
})

// [GET] 公共配置 (边缘缓存 5 分钟)
api.get('/config', async (c) => {
  const dao = c.get('dao')
  const url = new URL(c.req.url)
  const cacheKey = new Request(`${url.origin}/api/config`, { method: 'GET' })
  const cache = caches.default

  try {
    const cachedResponse = await cache.match(cacheKey)
    if (cachedResponse) {
      const headers = new Headers(cachedResponse.headers)
      headers.set('X-Cache', 'HIT')
      return new Response(cachedResponse.body, { status: cachedResponse.status, headers })
    }

    const conf = await dao.getConfigs()
    const configData = {
      title: conf.title || c.env.TITLE || 'My Nav',
      bg_image: conf.bg_image || c.env.BG_IMAGE || '',
    }

    const response = c.json(configData, 200, {
      'Cache-Control': 'public, max-age=300, s-maxage=300',
      'X-Cache': 'MISS',
    })

    const responseToCache = new Response(JSON.stringify(configData), {
      headers: {
        'Content-Type': 'application/json',
        'Cache-Control': 'public, max-age=300, s-maxage=300',
      },
    })
    c.executionCtx.waitUntil(cache.put(cacheKey, responseToCache))

    return response
  } catch {
    const conf = await dao.getConfigs()
    return c.json({
      title: conf.title || c.env.TITLE || 'My Nav',
      bg_image: conf.bg_image || c.env.BG_IMAGE || '',
    }, 200, { 'Cache-Control': 'public, max-age=300, s-maxage=300' })
  }
})

// [POST] 点击上报 (无需鉴权，校验来源)
api.post('/visit', async (c) => {
  try {
    const referer = c.req.header('Referer') || ''
    const origin = c.req.header('Origin') || ''
    const url = new URL(c.req.url)
    const allowedOrigin = c.env.ALLOWED_ORIGIN || url.origin
    let refererOrigin = ''
    try { if (referer) refererOrigin = new URL(referer).origin } catch { /* invalid referer */ }
    const isValid = refererOrigin === allowedOrigin || refererOrigin === url.origin ||
      origin === allowedOrigin || origin === url.origin
    if (!isValid) return c.json({ status: 'ok' })

    const rawBody = await c.req.json().catch(() => null)
    const parsed = VisitSchema.safeParse(rawBody)
    if (parsed.success) {
      const dao = c.get('dao')
      await dao.incrementVisit(parsed.data.id)
    }
    return c.json({ status: 'ok' })
  } catch {
    return c.json({ status: 'ok' })
  }
})

// 辅助函数：生成美观的彩色渐变首字母 SVG 图标
function generateLetterSvg(seed: string): string {
  const clean = seed.replace(/^https?:\/\//i, '').replace(/^www\./i, '')
  const letter = clean.charAt(0).toUpperCase() || '?'
  const hue = (letter.charCodeAt(0) * 37) % 360
  return `<svg xmlns="http://www.w3.org/2000/svg" width="64" height="64" viewBox="0 0 64 64">
    <defs><linearGradient id="g" x1="0%" y1="0%" x2="100%" y2="100%">
      <stop offset="0%" style="stop-color:hsl(${hue},65%,55%)"/>
      <stop offset="100%" style="stop-color:hsl(${(hue + 30) % 360},55%,45%)"/>
    </linearGradient></defs>
    <rect width="64" height="64" rx="14" fill="url(#g)"/>
    <text x="32" y="32" font-family="system-ui,sans-serif" font-size="30" font-weight="600" fill="white" text-anchor="middle" dominant-baseline="central">${letter}</text>
  </svg>`
}

// [GET] 图标代理 (分层降级：DuckDuckGo → HTML解析 → 静态路径竞速 → 首字母生成)
api.get('/icon', async (c) => {
  const reqUrl = new URL(c.req.url)

  // 防盗链（单域名同源）：仅允许本站同源发起的图标请求，阻止外站嵌入与无来源直刷
  const secFetchSite = (c.req.header('Sec-Fetch-Site') || '').toLowerCase()
  const referer = c.req.header('Referer') || ''
  const origin = c.req.header('Origin') || ''
  let refererOrigin = ''
  try { if (referer) refererOrigin = new URL(referer).origin } catch { /* invalid referer */ }

  if (secFetchSite && secFetchSite !== 'same-origin') {
    return c.text('Forbidden', 403)
  }
  if (referer && refererOrigin !== reqUrl.origin) {
    return c.text('Forbidden', 403)
  }
  if (origin && origin !== reqUrl.origin) {
    return c.text('Forbidden', 403)
  }
  const hasSameOriginSignal =
    secFetchSite === 'same-origin' ||
    refererOrigin === reqUrl.origin ||
    origin === reqUrl.origin
  if (!hasSameOriginSignal) {
    return c.text('Forbidden', 403)
  }

  const directUrl = c.req.query('url')
  const domain = c.req.query('domain')

  // ═══ 模式一：直接代理指定 URL（用户手动填写的自定义图标地址） ═══
  if (directUrl) {
    try {
      assertSafePublicUrl(directUrl, reqUrl.hostname)
    } catch {
      return c.text('Invalid URL', 400)
    }

    const cache = caches.default
    const cacheKey = new Request(`https://icon-cache.internal/icon-url/${encodeURIComponent(directUrl)}`, { method: 'GET' })

    // 检查缓存
    const cached = await cache.match(cacheKey)
    if (cached) {
      const h = new Headers(cached.headers)
      h.set('X-Cache', 'HIT')
      return new Response(cached.body, { status: cached.status, headers: h })
    }

    try {
      const ua = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36'
      const { response: res } = await fetchWithSafeRedirects(directUrl, {
        selfHostname: reqUrl.hostname,
        headers: { 'User-Agent': ua },
        timeoutMs: 5000,
        maxRedirects: 3,
      })

      if (res.ok) {
        const ct = res.headers.get('Content-Type') || ''
        if (ct.includes('image') || ct.includes('icon') || ct.includes('svg') || ct.includes('octet-stream')) {
          const body = await res.arrayBuffer()
          if (body.byteLength > 0 && body.byteLength <= 512 * 1024) {
            const contentType = ct.includes('octet-stream') ? 'image/png' : ct
            const cacheControl = 'public, max-age=86400, s-maxage=604800'
            const response = new Response(body, {
              headers: {
                'Content-Type': contentType,
                'Cache-Control': cacheControl,
                'X-Cache': 'MISS',
                'X-Icon-Source': 'direct-fetched',
              },
            })
            c.executionCtx.waitUntil(
              cache.put(cacheKey, new Response(body, {
                headers: {
                  'Content-Type': contentType,
                  'Cache-Control': cacheControl,
                  'X-Icon-Source': 'direct-fetched',
                },
              }))
            )
            return response
          }
        }
      }
    } catch { /* 抓取失败或超时，自动平滑降级，不抛出 502 */ }

    // ── 模式一抓取失败优雅降级：生成首字母 SVG 并缓存 24 小时，彻底避免 502 错误和重复死链重试 ──
    const targetDomain = (() => {
      try { return new URL(directUrl).hostname } catch { return 'icon' }
    })()
    const fallbackSvg = generateLetterSvg(targetDomain)
    const svgBody = new TextEncoder().encode(fallbackSvg).buffer as ArrayBuffer
    const fallbackResponse = new Response(svgBody, {
      headers: {
        'Content-Type': 'image/svg+xml',
        'Cache-Control': 'public, max-age=86400, s-maxage=86400',
        'X-Cache': 'MISS',
        'X-Icon-Source': 'generated-fallback',
      },
    })
    c.executionCtx.waitUntil(
      cache.put(cacheKey, new Response(svgBody, {
        headers: { 'Content-Type': 'image/svg+xml', 'Cache-Control': 'public, max-age=86400, s-maxage=86400' },
      }))
    )
    return fallbackResponse
  }

  // ═══ 模式二：按域名自动探测图标 ═══
  if (!domain) return c.text('Missing domain or url parameter', 400)
  const domainLower = domain.toLowerCase()
  if (!ICON_DOMAIN_REGEX.test(domain) || isPrivateOrReservedHostname(domainLower) || domainLower === reqUrl.hostname.toLowerCase()) {
    return c.text('Invalid domain format', 400)
  }

  const cacheKey = new Request(`https://icon-cache.internal/icon/${domainLower}`, { method: 'GET' })
  const cache = caches.default

  const ua = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36'

  // 安全读取 body（限 512KB）
  async function safeBody(res: Response): Promise<ArrayBuffer | null> {
    const cl = res.headers.get('Content-Length')
    if (cl && parseInt(cl) > 512 * 1024) return null
    const b = await res.arrayBuffer()
    return b.byteLength > 100 && b.byteLength <= 512 * 1024 ? b : null
  }

  // 解析相对 URL
  function toAbsolute(raw: string, baseUrl: string): string {
    try {
      const resolved = new URL(raw, baseUrl)
      return resolved.protocol === 'http:' || resolved.protocol === 'https:' ? resolved.toString() : ''
    } catch {
      return ''
    }
  }

  // 尝试获取图标的通用逻辑，返回 { body, ct } 或 null
  async function tryFetchIcon(url: string, ms = 4000): Promise<{ body: ArrayBuffer; ct: string } | null> {
    if (!url) return null
    try {
      const { response: res } = await fetchWithSafeRedirects(url, {
        selfHostname: reqUrl.hostname,
        headers: { 'User-Agent': ua },
        timeoutMs: ms,
        maxRedirects: 3,
      })
      if (!res.ok) return null
      const ct = res.headers.get('Content-Type') || ''
      if (!(ct.includes('image') || ct.includes('icon') || ct.includes('svg') || ct.includes('octet-stream'))) return null
      const body = await safeBody(res)
      if (!body) return null
      return { body, ct: ct.includes('octet-stream') ? 'image/png' : ct }
    } catch { return null }
  }

  try {
    // 0. 边缘缓存命中
    const cached = await cache.match(cacheKey)
    if (cached) {
      const h = new Headers(cached.headers)
      h.set('X-Cache', 'HIT')
      return new Response(cached.body, { status: cached.status, headers: h })
    }

    let iconBody: ArrayBuffer | null = null
    let contentType = 'image/png'
    let isGenerated = false

    // ═══ 第一层：DuckDuckGo 图标服务 ═══
    try {
      const { response: res } = await fetchWithSafeRedirects(`https://icons.duckduckgo.com/ip3/${domainLower}.ico`, {
        selfHostname: reqUrl.hostname,
        headers: { 'User-Agent': ua },
        timeoutMs: 5000,
        maxRedirects: 3,
      })
      if (res.ok) {
        const body = await safeBody(res)
        if (body) {
          iconBody = body
          contentType = res.headers.get('Content-Type') || 'image/x-icon'
        }
      }
    } catch { /* DuckDuckGo 不可达，继续降级 */ }

    // ═══ 第二层：解析 HTML <head> + manifest ═══
    if (!iconBody) {
      try {
        const { response: htmlRes, finalUrl: htmlFinalUrl } = await fetchWithSafeRedirects(`https://${domainLower}/`, {
          selfHostname: reqUrl.hostname,
          headers: { 'User-Agent': ua, 'Accept': 'text/html' },
          timeoutMs: 5000,
          maxRedirects: 3,
        })
        if (htmlRes.ok && (htmlRes.headers.get('Content-Type') || '').includes('text/html')) {
          // 流式读取前 32KB
          const reader = htmlRes.body?.getReader()
          let html = ''
          if (reader) {
            const dec = new TextDecoder()
            let bytes = 0
            while (bytes < 32768) {
              const { done, value } = await reader.read()
              if (done) break
              html += dec.decode(value, { stream: true })
              bytes += value.byteLength
              if (html.includes('</head>') || html.includes('</HEAD>')) break
            }
            reader.cancel().catch(() => {})
          }

          // 提取 <link rel="icon/shortcut icon/apple-touch-icon"> 的 href
          const iconUrls: string[] = []
          const re = /<link\s[^>]*?(?:rel\s*=\s*["'](?:icon|shortcut icon|apple-touch-icon(?:-precomposed)?)["'][^>]*?href\s*=\s*["']([^"']+)["']|href\s*=\s*["']([^"']+)["'][^>]*?rel\s*=\s*["'](?:icon|shortcut icon|apple-touch-icon(?:-precomposed)?)["'])[^>]*>/gi
          let m: RegExpExecArray | null
          while ((m = re.exec(html)) !== null) {
            const href = m[1] || m[2]
            if (href && !iconUrls.includes(href)) iconUrls.push(href)
          }

          // 并发获取解析出的图标 URL（最多取前 3 个）
          if (iconUrls.length > 0) {
            const iconResults = await Promise.allSettled(
              iconUrls.slice(0, 3).map(u => tryFetchIcon(toAbsolute(u, htmlFinalUrl), 4000))
            )
            for (const r of iconResults) {
              if (r.status === 'fulfilled' && r.value) {
                iconBody = r.value.body
                contentType = r.value.ct
                break
              }
            }
          }

          // manifest.json 图标
          if (!iconBody) {
            const mm = html.match(/<link\s[^>]*?(?:rel\s*=\s*["']manifest["'][^>]*?href\s*=\s*["']([^"']+)["']|href\s*=\s*["']([^"']+)["'][^>]*?rel\s*=\s*["']manifest["'])[^>]*>/i)
            const manifestHref = mm?.[1] || mm?.[2]
            const manifestUrl = manifestHref ? toAbsolute(manifestHref, htmlFinalUrl) : ''
            if (manifestUrl) {
              try {
                const { response: mRes, finalUrl: manifestFinalUrl } = await fetchWithSafeRedirects(manifestUrl, {
                  selfHostname: reqUrl.hostname,
                  headers: { 'User-Agent': ua },
                  timeoutMs: 3000,
                  maxRedirects: 3,
                })
                if (mRes.ok) {
                  const mj = await mRes.json() as { icons?: Array<{ src: string; sizes?: string; type?: string }> }
                  if (mj.icons?.length) {
                    const sorted = [...mj.icons].sort((a, b) =>
                      parseInt(b.sizes?.split('x')[0] || '0') - parseInt(a.sizes?.split('x')[0] || '0')
                    )
                    // 并发取前 2 个尺寸最大的
                    const mResults = await Promise.allSettled(
                      sorted.slice(0, 2).map(i => tryFetchIcon(toAbsolute(i.src, manifestFinalUrl), 3000))
                    )
                    for (const r of mResults) {
                      if (r.status === 'fulfilled' && r.value) {
                        iconBody = r.value.body
                        contentType = r.value.ct
                        break
                      }
                    }
                  }
                }
              } catch { /* manifest 解析失败 */ }
            }
          }
        }
      } catch { /* HTML 解析失败 */ }
    }

    // ═══ 第三层：常见静态路径并发竞速 ═══
    if (!iconBody) {
      const paths = ['/favicon.ico', '/favicon.svg', '/favicon.png', '/apple-touch-icon.png']
      const pathResults = await Promise.allSettled(
        paths.map(p => tryFetchIcon(`https://${domainLower}${p}`, 4000))
      )
      for (const r of pathResults) {
        if (r.status === 'fulfilled' && r.value) {
          iconBody = r.value.body
          contentType = r.value.ct
          break
        }
      }
    }

    // ═══ 兜底：首字母 SVG ═══
    if (!iconBody) {
      const svg = generateLetterSvg(domainLower)
      iconBody = new TextEncoder().encode(svg).buffer as ArrayBuffer
      contentType = 'image/svg+xml'
      isGenerated = true
    }

    // 返回并缓存（真实图标：浏览器 24h、边缘 7 天，避免手动刷新缓存后被 immutable 锁死；兜底图标：24h）
    const ttl = isGenerated ? 86400 : 604800
    const cacheControl = isGenerated
      ? `public, max-age=${ttl}, s-maxage=${ttl}`
      : `public, max-age=86400, s-maxage=${ttl}`
    const iconSource = isGenerated ? 'generated' : 'fetched'
    const response = new Response(iconBody, {
      headers: {
        'Content-Type': contentType,
        'Cache-Control': cacheControl,
        'X-Cache': 'MISS',
        'X-Icon-Source': iconSource,
      },
    })
    c.executionCtx.waitUntil(
      cache.put(cacheKey, new Response(iconBody, {
        headers: {
          'Content-Type': contentType,
          'Cache-Control': cacheControl,
          'X-Icon-Source': iconSource,
        },
      }))
    )
    return response
  } catch {
    const svg = generateLetterSvg(domainLower || 'icon')
    return new Response(svg, { headers: { 'Content-Type': 'image/svg+xml', 'Cache-Control': 'public, max-age=86400' } })
  }
})

// [POST] 图标缓存清除 (管理员手动刷新坏图标，支持按域名和/或自定义图标 URL)
api.post('/icon/purge', requireAuth, requireRoot, zValidator('json', IconPurgeSchema), async (c) => {
  const { domain, url } = c.req.valid('json')
  const tasks: Promise<boolean>[] = []
  if (domain) {
    const domainKey = new Request(`https://icon-cache.internal/icon/${domain.toLowerCase()}`, { method: 'GET' })
    tasks.push(caches.default.delete(domainKey))
  }
  if (url) {
    const urlKey = new Request(`https://icon-cache.internal/icon-url/${encodeURIComponent(url)}`, { method: 'GET' })
    tasks.push(caches.default.delete(urlKey))
  }
  const results = await Promise.all(tasks)
  return c.json({ success: true, domain, url, cacheCleared: results.some(Boolean) })
})

// ==========================================
// 需要鉴权的接口
// ==========================================

// [GET] 验证身份
api.get('/auth/verify', requireAuth, (c) => {
  return c.json({
    status: 'ok',
    role: c.get('isRoot') ? 'root' : 'user',
    timestamp: Date.now(),
  })
})

// [POST] 登录下发 Cookie
api.post('/auth/login', async (c) => {
  const dao = c.get('dao')
  const clientIP = c.get('clientIP')
  const region = (c.req.raw as any)?.cf?.country || 'Local'
  
  // 手动防刷接管
  const rateCheck = await dao.checkRateLimit(clientIP)
  if (rateCheck.blocked) {
    const remainingMin = Math.ceil(rateCheck.remainingMs / 60000)
    return c.json({ error: `Too many failed attempts. Try again in ${remainingMin} minutes.`, blocked: true, remainingMs: rateCheck.remainingMs }, 429)
  }

  const rawBody = await c.req.json().catch(() => null)
  const password = rawBody && typeof rawBody === 'object' && typeof (rawBody as { password?: unknown }).password === 'string'
    ? (rawBody as { password: string }).password
    : ''
  if (!password || !c.env.PASSWORD) {
    await dao.recordFailedAttempt(clientIP)
    return c.json({ error: 'Unauthorized' }, 401)
  }

  const isRoot = await safeCompare(password, c.env.PASSWORD)
  if (!isRoot) {
    const result = await dao.recordFailedAttempt(clientIP)
    c.executionCtx.waitUntil(
      dao.addLog({ ip: clientIP, region, level: 'WARN', action: 'login_failed', details: `Wrong password. Attempts: ${result.attempts}/5` })
    )
    if (result.locked) {
      c.executionCtx.waitUntil(
        dao.addLog({ ip: clientIP, region, level: 'DANGER', action: 'ip_lockout', details: `Failed 5 times. Locked for 15 mins.` })
      )
    }
    return c.json({ error: 'Unauthorized', attemptsRemaining: 5 - result.attempts }, 401)
  }

  await dao.clearRateLimit(clientIP)
  const cookieSecret = getCookieSecret(c.env)
  const token = await signSession('root', cookieSecret + c.env.PASSWORD)
  
  setCookie(c, 'nav_token', token, {
    httpOnly: true,
    secure: new URL(c.req.url).protocol === 'https:',
    sameSite: 'Lax',
    path: '/',
    maxAge: 7 * 24 * 60 * 60
  })

  c.executionCtx.waitUntil(
    dao.addLog({ ip: clientIP, region, level: 'INFO', action: 'login', details: 'Admin logged in via UI' })
  )

  return c.json({ success: true, role: 'root' })
})

// [POST] 登出销毁 Cookie
api.post('/auth/logout', (c) => {
  deleteCookie(c, 'nav_token', { path: '/' })
  return c.json({ success: true })
})

// [GET] 全量数据 (后台模式)
api.get('/data', requireAuth, async (c) => {
  const dao = c.get('dao')
  return c.json(await dao.getAllData(true))
})

// 辅助函数：清除公开边缘缓存（首页 SSR + 公共配置 + Manifest）
function purgePublicCache(c: any) {
  try {
    const url = new URL(c.req.url)
    const homeKey = new Request(`${url.origin}/`, { method: 'GET' })
    const configKey = new Request(`${url.origin}/api/config`, { method: 'GET' })
    const manifestKey = new Request(`${url.origin}/manifest.json`, { method: 'GET' })
    c.executionCtx.waitUntil(Promise.all([
      caches.default.delete(homeKey),
      caches.default.delete(configKey),
      caches.default.delete(manifestKey),
    ]))
  } catch { /* ignore */ }
}

// ── Category CRUD (仅限 Root) ──

api.post('/category', requireAuth, requireRoot, zValidator('json', CategoryCreateSchema), async (c) => {
  const dao = c.get('dao')
  const data = c.req.valid('json')
  const res = await dao.addCategory(data)
  purgePublicCache(c)
  return c.json(res)
})

api.post('/category/update', requireAuth, requireRoot, zValidator('json', CategoryUpdateSchema), async (c) => {
  const dao = c.get('dao')
  const data = c.req.valid('json')
  const res = await dao.updateCategory(data)
  purgePublicCache(c)
  return c.json(res)
})

api.post('/category/delete', requireAuth, requireRoot, zValidator('json', IdSchema), async (c) => {
  const dao = c.get('dao')
  const { id } = c.req.valid('json')
  const res = await dao.deleteCategory(id)
  purgePublicCache(c)
  return c.json(res)
})

api.post('/category/reorder', requireAuth, requireRoot, zValidator('json', ReorderSchema), async (c) => {
  const dao = c.get('dao')
  const data = c.req.valid('json')
  const res = await dao.batchUpdateCategoriesOrder(data)
  purgePublicCache(c)
  return c.json(res)
})

// ── Link CRUD (仅限 Root) ──

api.post('/link', requireAuth, requireRoot, zValidator('json', LinkCreateSchema), async (c) => {
  const dao = c.get('dao')
  const data = c.req.valid('json')
  const res = await dao.addLink(data)
  purgePublicCache(c)
  return c.json(res)
})

api.post('/link/update', requireAuth, requireRoot, zValidator('json', LinkUpdateSchema), async (c) => {
  const dao = c.get('dao')
  const data = c.req.valid('json')
  const res = await dao.updateLink(data)
  purgePublicCache(c)
  return c.json(res)
})

api.post('/link/delete', requireAuth, requireRoot, zValidator('json', IdSchema), async (c) => {
  const dao = c.get('dao')
  const { id } = c.req.valid('json')
  const res = await dao.deleteLink(id)
  purgePublicCache(c)
  return c.json(res)
})

api.post('/link/reset-visits', requireAuth, requireRoot, zValidator('json', IdSchema), async (c) => {
  const dao = c.get('dao')
  const { id } = c.req.valid('json')
  const res = await dao.resetVisits(id)
  purgePublicCache(c)
  return c.json(res)
})

api.post('/link/reorder', requireAuth, requireRoot, zValidator('json', ReorderSchema), async (c) => {
  const dao = c.get('dao')
  const data = c.req.valid('json')
  const res = await dao.batchUpdateLinksOrder(data)
  purgePublicCache(c)
  return c.json(res)
})

api.post('/link/batch', requireAuth, requireRoot, zValidator('json', LinkBatchSchema), async (c) => {
  const dao = c.get('dao')
  const data = c.req.valid('json')
  const res = await dao.batchLinks(data)
  purgePublicCache(c)
  return c.json({ success: true, ...res })
})

api.post('/link/meta', requireAuth, requireRoot, zValidator('json', LinkMetaSchema), async (c) => {
  const { url } = c.req.valid('json')
  const selfHostname = new URL(c.req.url).hostname
  const meta = await fetchUrlMetadata(url, selfHostname)
  return c.json({ success: true, ...meta })
})

// ==========================================
// Root 专属接口
// ==========================================

api.post('/config', requireAuth, requireRoot, zValidator('json', ConfigUpdateSchema), async (c) => {
  const dao = c.get('dao')
  const { key, value } = c.req.valid('json')
  const normalizedValue = key === 'title' ? value.trim() : value
  await dao.updateConfig(key, normalizedValue)
  purgePublicCache(c)
  return c.json({ status: 'ok', key, value: normalizedValue })
})

api.post('/import', requireAuth, requireRoot, async (c) => {
  const dao = c.get('dao')
  let body: unknown
  try {
    body = await c.req.json()
  } catch {
    return c.json({ error: 'JSON 格式无效', success: false }, 400)
  }
  const isValidRoot =
    Array.isArray(body) ||
    (Boolean(body) && typeof body === 'object' && Array.isArray((body as { data?: unknown }).data))
  if (!isValidRoot) {
    return c.json({ error: '导入格式无效：根节点或 data 字段必须为数组', success: false }, 400)
  }
  const res = await dao.importData(body)
  purgePublicCache(c)
  return c.json(res)
})

api.get('/export', requireAuth, requireRoot, async (c) => {
  const dao = c.get('dao')
  const allData = await dao.getAllData(true)
  const exportData: Array<{
    category: string
    parent_category?: string
    is_private?: number
    items: Array<{
      title: string
      url: string
      description?: string
      icon?: string
      is_private?: number
    }>
  }> = []

  for (const cat of allData.nav) {
    if (cat.id === -1) continue // 跳过虚拟“常用推荐”

    exportData.push({
      category: cat.title,
      is_private: cat.is_private || 0,
      items: (cat.items || []).map(link => ({
        title: link.title,
        url: link.url,
        description: link.description || '',
        icon: link.icon || '',
        is_private: link.is_private || 0,
      })),
    })

    if (cat.children && cat.children.length > 0) {
      for (const child of cat.children) {
        exportData.push({
          category: child.title,
          parent_category: cat.title,
          is_private: child.is_private || 0,
          items: (child.items || []).map(link => ({
            title: link.title,
            url: link.url,
            description: link.description || '',
            icon: link.icon || '',
            is_private: link.is_private || 0,
          })),
        })
      }
    }
  }



  const dateStr = new Date().toISOString().slice(0, 10)
  c.header('Content-Disposition', `attachment; filename="nav-backup-${dateStr}.json"`)
  return c.json({ meta: { version: 1, date: new Date().toISOString() }, data: exportData })
})

api.get('/token/list', requireAuth, requireRoot, async (c) => {
  const dao = c.get('dao')
  return c.json(await dao.listTokens())
})

api.post('/token/create', requireAuth, requireRoot, zValidator('json', TokenCreateSchema), async (c) => {
  const dao = c.get('dao')
  const { name } = c.req.valid('json')
  return c.json(await dao.createToken(name))
})

api.post('/token/delete', requireAuth, requireRoot, zValidator('json', IdSchema), async (c) => {
  const dao = c.get('dao')
  const { id } = c.req.valid('json')
  return c.json(await dao.deleteToken(id))
})

api.get('/logs', requireAuth, requireRoot, async (c) => {
  const dao = c.get('dao')
  const page = Math.max(1, parseInt(c.req.query('page') || '1') || 1)
  const limit = Math.min(100, Math.max(1, parseInt(c.req.query('limit') || '20') || 20))
  return c.json(await dao.getLogs(page, limit))
})

api.post('/logs/clear', requireAuth, requireRoot, async (c) => {
  const dao = c.get('dao')
  const result = await dao.clearLogs()
  return c.json({ success: true, ...result })
})

export { api }
