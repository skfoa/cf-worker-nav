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
import { assertSafePublicUrl, fetchUrlMetadata, fetchWithSafeRedirects, isPrivateOrReservedHostname, raceWithAbort, UnsafeUrlError } from '../utils/ssrf'
import { buildLetterAvatarSvg, ICON_DOMAIN_REGEX } from '../shared/icon'
import { getFallbackParentDomain, isGoogleDefaultGlobe, sniffImageContentType } from '../utils/icon'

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

// [POST] 点击上报 (仅限 Root 管理员，校验来源)
api.post('/visit', requireAuth, requireRoot, async (c) => {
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

// [GET] 图标代理 (分层降级：自定义 URL → DuckDuckGo → Google Favicon → HTML解析 → 静态路径竞速 → 安全父域名 → 首字母生成)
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
  const selfHostLower = reqUrl.hostname.toLowerCase()
  const cache = caches.default
  const ua = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36'

  // 解析相对 URL
  function toAbsolute(raw: string, baseUrl: string): string {
    try {
      const resolved = new URL(raw, baseUrl)
      return resolved.protocol === 'http:' || resolved.protocol === 'https:' ? resolved.toString() : ''
    } catch {
      return ''
    }
  }

  // 安全抓取并校验图片 Magic Bytes（限 512KB，可选过滤 Google 默认地球图）
  async function tryFetchImage(
    url: string,
    opts: { timeoutMs?: number; minBytes?: number; rejectGoogleGlobe?: boolean } = {}
  ): Promise<{ body: ArrayBuffer; ct: string } | null> {
    if (!url) return null
    const { timeoutMs = 4000, minBytes = 101, rejectGoogleGlobe = false } = opts
    try {
      const { response: res, signal, release } = await fetchWithSafeRedirects(url, {
        selfHostname: reqUrl.hostname,
        headers: { 'User-Agent': ua },
        timeoutMs,
        maxRedirects: 3,
      })
      try {
        if (!res.ok) {
          res.body?.cancel().catch(() => {})
          return null
        }
        const cl = res.headers.get('Content-Length')
        if (cl && parseInt(cl, 10) > 512 * 1024) {
          res.body?.cancel().catch(() => {})
          return null
        }
        const body = await raceWithAbort(res.arrayBuffer(), signal)
        if (body.byteLength < minBytes || body.byteLength > 512 * 1024) return null
        const magicCt = sniffImageContentType(body)
        if (!magicCt) return null
        if (rejectGoogleGlobe && (await isGoogleDefaultGlobe(body))) return null
        const rawCt = (res.headers.get('Content-Type') || '').trim()
        const ct = rawCt.toLowerCase().startsWith('image/') ? rawCt : magicCt
        return { body, ct }
      } catch {
        res.body?.cancel().catch(() => {})
        return null
      } finally {
        release()
      }
    } catch {
      return null
    }
  }

  // DuckDuckGo → Google Favicon（使用 domain_url=https:// 避免 HTTPS 站点被降级成 http:// 导致 404）
  async function tryFetchDdgAndGoogle(targetHost: string): Promise<{ body: ArrayBuffer; ct: string } | null> {
    const ddg = await tryFetchImage(`https://icons.duckduckgo.com/ip3/${targetHost}.ico`, {
      timeoutMs: 4000,
      minBytes: 101,
    })
    if (ddg) return ddg
    return tryFetchImage(
      `https://www.google.com/s2/favicons?domain_url=${encodeURIComponent(`https://${targetHost}`)}&sz=64`,
      { timeoutMs: 4000, minBytes: 101, rejectGoogleGlobe: true }
    )
  }

  // 按域名分层探测图标：DDG/Google → HTML <head> + manifest → 常见静态路径 → 安全父域名 DDG/Google
  async function probeDomainIcon(targetDomain: string): Promise<{ body: ArrayBuffer; ct: string } | null> {
    // ═══ 第一层 / 第二层：DuckDuckGo → Google Favicon ═══
    const aggResult = await tryFetchDdgAndGoogle(targetDomain)
    if (aggResult) return aggResult

    // ═══ 第三层：解析 HTML <head> + manifest ═══
    try {
      const { response: htmlRes, finalUrl: htmlFinalUrl, signal: htmlSignal, release: releaseHtml } = await fetchWithSafeRedirects(`https://${targetDomain}/`, {
        selfHostname: reqUrl.hostname,
        headers: { 'User-Agent': ua, 'Accept': 'text/html' },
        timeoutMs: 5000,
        maxRedirects: 3,
      })
      let html = ''
      let canParseHtml = false
      try {
        if (htmlRes.ok && (htmlRes.headers.get('Content-Type') || '').includes('text/html')) {
          canParseHtml = true
          // 流式读取前 32KB
          const reader = htmlRes.body?.getReader()
          if (reader) {
            try {
              const dec = new TextDecoder()
              let bytes = 0
              while (bytes < 32768) {
                const { done, value } = await raceWithAbort(reader.read(), htmlSignal)
                if (done) break
                html += dec.decode(value, { stream: true })
                bytes += value.byteLength
                if (html.includes('</head>') || html.includes('</HEAD>')) break
              }
            } finally {
              reader.cancel().catch(() => {})
            }
          }
        } else {
          htmlRes.body?.cancel().catch(() => {})
        }
      } finally {
        releaseHtml()
      }

      if (canParseHtml) {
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
            iconUrls.slice(0, 3).map((u) => tryFetchImage(toAbsolute(u, htmlFinalUrl), { timeoutMs: 4000, minBytes: 101 }))
          )
          for (const r of iconResults) {
            if (r.status === 'fulfilled' && r.value) return r.value
          }
        }

        // manifest.json 图标
        const mm = html.match(/<link\s[^>]*?(?:rel\s*=\s*["']manifest["'][^>]*?href\s*=\s*["']([^"']+)["']|href\s*=\s*["']([^"']+)["'][^>]*?rel\s*=\s*["']manifest["'])[^>]*>/i)
        const manifestHref = mm?.[1] || mm?.[2]
        const manifestUrl = manifestHref ? toAbsolute(manifestHref, htmlFinalUrl) : ''
        if (manifestUrl) {
          try {
            const { response: mRes, finalUrl: manifestFinalUrl, signal: mSignal, release: releaseManifest } = await fetchWithSafeRedirects(manifestUrl, {
              selfHostname: reqUrl.hostname,
              headers: { 'User-Agent': ua },
              timeoutMs: 3000,
              maxRedirects: 3,
            })
            let mj: { icons?: Array<{ src: string; sizes?: string; type?: string }> } | null = null
            try {
              if (mRes.ok) {
                mj = await raceWithAbort(mRes.json(), mSignal) as { icons?: Array<{ src: string; sizes?: string; type?: string }> }
              } else {
                mRes.body?.cancel().catch(() => {})
              }
            } catch {
              mRes.body?.cancel().catch(() => {})
            } finally {
              releaseManifest()
            }
            if (mj?.icons?.length) {
              const sorted = [...mj.icons].sort((a, b) =>
                parseInt(b.sizes?.split('x')[0] || '0') - parseInt(a.sizes?.split('x')[0] || '0')
              )
              const mResults = await Promise.allSettled(
                sorted.slice(0, 2).map((i) => tryFetchImage(toAbsolute(i.src, manifestFinalUrl), { timeoutMs: 3000, minBytes: 101 }))
              )
              for (const r of mResults) {
                if (r.status === 'fulfilled' && r.value) return r.value
              }
            }
          } catch { /* manifest 解析失败 */ }
        }
      }
    } catch { /* HTML 解析失败 */ }

    // ═══ 第四层：常见静态路径并发竞速 ═══
    const paths = ['/favicon.ico', '/favicon.svg', '/favicon.png', '/apple-touch-icon.png']
    const pathResults = await Promise.allSettled(
      paths.map((p) => tryFetchImage(`https://${targetDomain}${p}`, { timeoutMs: 4000, minBytes: 101 }))
    )
    for (const r of pathResults) {
      if (r.status === 'fulfilled' && r.value) return r.value
    }

    // ═══ 第五层：安全父域名回退（仅查 DDG + Google，避免爬父站 HTML） ═══
    const parent = getFallbackParentDomain(targetDomain)
    if (parent && !isPrivateOrReservedHostname(parent) && parent !== selfHostLower) {
      const parentResult = await tryFetchDdgAndGoogle(parent)
      if (parentResult) return parentResult
    }

    return null
  }

  // ═══ 模式一：直接代理指定 URL（失败时若附带合法 domain 则回退域名探测） ═══
  if (directUrl) {
    try {
      assertSafePublicUrl(directUrl, reqUrl.hostname)
    } catch {
      return c.text('Invalid URL', 400)
    }

    const cacheKey = new Request(`https://icon-cache.internal/icon-url/${encodeURIComponent(directUrl)}`, { method: 'GET' })
    const validFallbackDomain = (() => {
      if (!domain) return ''
      const lower = domain.toLowerCase()
      return ICON_DOMAIN_REGEX.test(domain) && !isPrivateOrReservedHostname(lower) && lower !== selfHostLower
        ? lower
        : ''
    })()

    // 检查缓存
    const cached = await cache.match(cacheKey)
    if (cached) {
      const h = new Headers(cached.headers)
      h.set('X-Cache', 'HIT')
      return new Response(cached.body, { status: cached.status, headers: h })
    }

    const directHit = await tryFetchImage(directUrl, { timeoutMs: 5000, minBytes: 1 })
    if (directHit) {
      const cacheControl = 'public, max-age=86400, s-maxage=604800'
      const response = new Response(directHit.body, {
        headers: {
          'Content-Type': directHit.ct,
          'Cache-Control': cacheControl,
          'X-Cache': 'MISS',
          'X-Icon-Source': 'direct-fetched',
        },
      })
      c.executionCtx.waitUntil(
        cache.put(cacheKey, new Response(directHit.body, {
          headers: {
            'Content-Type': directHit.ct,
            'Cache-Control': cacheControl,
            'X-Icon-Source': 'direct-fetched',
          },
        }))
      )
      return response
    }

    // 自定义 URL 抓取失败时，若有合法书签域名则回退域名探测（24h TTL 保留原 URL 恢复机会）
    if (validFallbackDomain) {
      const domainCacheKey = new Request(`https://icon-cache.internal/icon/${validFallbackDomain}`, { method: 'GET' })
      let fallbackHit: { body: ArrayBuffer; ct: string } | null = null
      const cachedDomain = await cache.match(domainCacheKey)
      const cachedDomainSource = cachedDomain?.headers.get('X-Icon-Source')
      if (cachedDomain && cachedDomainSource === 'fetched') {
        const cachedBody = await cachedDomain.arrayBuffer()
        const cachedCt = cachedDomain.headers.get('Content-Type') || 'image/png'
        if (cachedBody.byteLength > 0) {
          fallbackHit = { body: cachedBody, ct: cachedCt }
        }
      } else if (cachedDomain && cachedDomainSource === 'generated') {
        cachedDomain.body?.cancel().catch(() => {})
      } else {
        cachedDomain?.body?.cancel().catch(() => {})
        fallbackHit = await probeDomainIcon(validFallbackDomain)
        if (fallbackHit) {
          c.executionCtx.waitUntil(
            cache.put(domainCacheKey, new Response(fallbackHit.body, {
              headers: {
                'Content-Type': fallbackHit.ct,
                'Cache-Control': 'public, max-age=86400, s-maxage=604800',
                'X-Icon-Source': 'fetched',
              },
            }))
          )
        }
      }

      if (fallbackHit) {
        const fallbackCc = 'public, max-age=86400, s-maxage=86400'
        const response = new Response(fallbackHit.body, {
          headers: {
            'Content-Type': fallbackHit.ct,
            'Cache-Control': fallbackCc,
            'X-Cache': 'MISS',
            'X-Icon-Source': 'fallback-domain',
          },
        })
        c.executionCtx.waitUntil(
          cache.put(cacheKey, new Response(fallbackHit.body, {
            headers: {
              'Content-Type': fallbackHit.ct,
              'Cache-Control': fallbackCc,
              'X-Icon-Source': 'fallback-domain',
            },
          }))
        )
        return response
      }
    }

    // ── 模式一抓取失败优雅降级：生成首字母 SVG 并缓存 24 小时，彻底避免 502 错误和重复死链重试 ──
    const targetDomain = (() => {
      try { return new URL(directUrl).hostname } catch { return 'icon' }
    })()
    const fallbackSvg = buildLetterAvatarSvg(validFallbackDomain || targetDomain)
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
        headers: {
          'Content-Type': 'image/svg+xml',
          'Cache-Control': 'public, max-age=86400, s-maxage=86400',
          'X-Icon-Source': 'generated-fallback',
        },
      }))
    )
    return fallbackResponse
  }

  // ═══ 模式二：按域名自动探测图标 ═══
  if (!domain) return c.text('Missing domain or url parameter', 400)
  const domainLower = domain.toLowerCase()
  if (!ICON_DOMAIN_REGEX.test(domain) || isPrivateOrReservedHostname(domainLower) || domainLower === selfHostLower) {
    return c.text('Invalid domain format', 400)
  }

  const cacheKey = new Request(`https://icon-cache.internal/icon/${domainLower}`, { method: 'GET' })

  try {
    // 0. 边缘缓存命中
    const cached = await cache.match(cacheKey)
    if (cached) {
      const h = new Headers(cached.headers)
      h.set('X-Cache', 'HIT')
      return new Response(cached.body, { status: cached.status, headers: h })
    }

    const hit = await probeDomainIcon(domainLower)
    let iconBody: ArrayBuffer
    let contentType: string
    let isGenerated = false

    if (hit) {
      iconBody = hit.body
      contentType = hit.ct
    } else {
      const svg = buildLetterAvatarSvg(domainLower)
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
    const svg = buildLetterAvatarSvg(domainLower || 'icon')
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
  try {
    const meta = await fetchUrlMetadata(url, selfHostname)
    return c.json({ success: true, ...meta })
  } catch (e: unknown) {
    if (e instanceof UnsafeUrlError) {
      return c.json({ error: e.message, success: false }, 400)
    }
    throw e
  }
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
