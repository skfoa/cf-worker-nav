/**
 * src/middleware/auth.ts - 3 级鉴权中间件
 * Root (env.PASSWORD) → User (API Token) → Public
 */
import { createMiddleware } from 'hono/factory'
import { getCookie, setCookie } from 'hono/cookie'
import { safeCompare } from '../utils/security'
import { signSession, verifySession } from '../utils/session'
import { DAO } from '../db/dao'
import type { HonoEnv } from '../types'

export function getCookieSecret(env: import('../types').Env): string {
  return env.COOKIE_SECRET || env.TOKEN_SALT || 'nav_default_cookie_secret_CHANGE_IN_PRODUCTION'
}

/**
 * DAO 初始化中间件 — 在所有路由前执行
 */
export const daoMiddleware = createMiddleware<HonoEnv>(async (c, next) => {
  // GET /api/icon 不需要 DAO（只用 caches.default + fetch），跳过以减少 CPU 时间
  if (c.req.path === '/api/icon' && c.req.method === 'GET') {
    return next()
  }
  if (!c.env.DB) {
    return c.json({ error: 'Database D1 is not bound. Check wrangler.toml', success: false }, 500)
  }
  if (!c.env.PASSWORD) {
    return c.json({ error: 'System unconfigured: PASSWORD is required in env', success: false }, 500)
  }
  if (!c.env.COOKIE_SECRET) {
    console.warn('[Security] ⚠️ COOKIE_SECRET is not configured! Falling back to TOKEN_SALT / default secret.')
  }
  const dao = new DAO(c.env.DB, c.env)
  c.set('dao', dao)
  await next()
})

/**
 * 鉴权中间件 — 提取 Token/Cookie 并验证身份
 * 结果写入 c.set('isRoot') 和 c.set('isUser')
 */
export const authMiddleware = createMiddleware<HonoEnv>(async (c, next) => {
  // GET /api/icon 不需要鉴权（公开接口），跳过 Cookie 解析和 Session 验证
  if (c.req.path === '/api/icon' && c.req.method === 'GET') {
    return next()
  }
  const dao = c.get('dao')
  const authHeader = c.req.header('Authorization')
  const cookieToken = getCookie(c, 'nav_token')
  let isRoot = false
  let isUser = false
  let isCookieAuth = false

  // 获取客户端 IP 和 物理位置
  const clientIP =
    c.req.header('CF-Connecting-IP') ||
    c.req.header('X-Forwarded-For')?.split(',')[0]?.trim() ||
    'unknown'
  const region = (c.req.raw as any)?.cf?.country || 'Local'
  c.set('clientIP', clientIP)

  // 1. Header Authentication (API Token / Legacy Password)
  if (authHeader) {
    // 防止已锁定的 IP 通过 Authorization 请求头绕过登录限流继续爆破或提前解封
    const rateCheck = await dao.checkRateLimit(clientIP)
    if (rateCheck.blocked) {
      c.set('rateLimited', rateCheck)
    } else {
      const token = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : authHeader.trim()
      isRoot = await safeCompare(token, c.env.PASSWORD!)
      isUser = isRoot || await dao.validateToken(token)
    }
  } 
  // 2. Cookie Authentication
  else if (cookieToken) {
    const cookieSecret = getCookieSecret(c.env)
    const payload = await verifySession(cookieToken, cookieSecret + c.env.PASSWORD!)
    if (payload === 'root') {
      isRoot = true
      isUser = true
      isCookieAuth = true
    } else {
      console.warn('[Security] Session verification failed: invalid signature or expired cookie')
      c.executionCtx.waitUntil(
        dao.addLog({
          ip: clientIP,
          region,
          level: 'DANGER',
          action: 'session_verification_failed',
          details: 'A forged or expired cookie was detected.'
        })
      )
    }
  }

  c.set('isRoot', isRoot)
  c.set('isUser', isUser)

  // 3. Sliding Expiration for GET requests authenticated via Cookie (re-sign fresh exp)
  if (isCookieAuth && c.req.method === 'GET') {
    const cookieSecret = getCookieSecret(c.env)
    const freshToken = await signSession('root', cookieSecret + c.env.PASSWORD!)
    setCookie(c, 'nav_token', freshToken, {
      httpOnly: true,
      secure: new URL(c.req.url).protocol === 'https:',
      sameSite: 'Lax',
      path: '/',
      maxAge: 7 * 24 * 60 * 60 // 7 days
    })
  }

  await next()
})

/**
 * 保护路由中间件 — 要求已登录
 */
export const requireAuth = createMiddleware<HonoEnv>(async (c, next) => {
  const isUser = c.get('isUser')
  const dao = c.get('dao')
  const clientIP = c.get('clientIP')

  const rateLimited = c.get('rateLimited')
  if (rateLimited?.blocked) {
    const lockMin = Math.ceil(rateLimited.remainingMs / 60000)
    return c.json({
      error: `Account locked due to too many failed attempts. Try again in ${lockMin} minutes.`,
      blocked: true,
      lockoutMs: rateLimited.remainingMs,
    }, 429)
  }

  if (!isUser) {
    const authHeader = c.req.header('Authorization')
    const token = authHeader
      ? (authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : authHeader.trim())
      : ''

    if (token) {
      const result = await dao.recordFailedAttempt(clientIP)
      if (result.locked) {
        const lockMin = Math.ceil(result.lockoutMs / 60000)
        return c.json({
          error: `Account locked due to too many failed attempts. Try again in ${lockMin} minutes.`,
          blocked: true,
          lockoutMs: result.lockoutMs,
        }, 429)
      }
      return c.json({ error: 'Not Found' }, 404) // Stealth Mode: Fake 404 instead of 401
    }
    return c.text('Not Found', 404) // Stealth Mode: Fake 404 instead of 401
  }

  await next()
})

/**
 * 要求 Root 权限
 */
export const requireRoot = createMiddleware<HonoEnv>(async (c, next) => {
  if (!c.get('isRoot')) {
    return c.text('Not Found', 404) // Stealth Mode: Fake 404 instead of 403
  }
  await next()
})
