/**
 * src/utils/session.ts
 * Web Crypto API 基于 HMAC-SHA256 的无状态 Session 签名/验签
 */

import { safeCompare } from './security'

const DEFAULT_SESSION_TTL_MS = 7 * 24 * 60 * 60 * 1000

async function signRaw(body: string, secret: string): Promise<string> {
  const enc = new TextEncoder()
  const key = await crypto.subtle.importKey(
    'raw',
    enc.encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign']
  )
  const signatureBuffer = await crypto.subtle.sign('HMAC', key, enc.encode(body))
  const signatureArray = Array.from(new Uint8Array(signatureBuffer))
  const signatureBase64 = btoa(String.fromCharCode(...signatureArray))
  return `${body}.${signatureBase64}`
}

// 签发带过期时间的 Token（格式：<payload>:<expMs>.<hmacBase64>）
export async function signSession(
  payload: string,
  secret: string,
  ttlMs = DEFAULT_SESSION_TTL_MS
): Promise<string> {
  const exp = Date.now() + ttlMs
  return signRaw(`${payload}:${exp}`, secret)
}

// 验证 Token 签名与服务端过期时间
export async function verifySession(token: string, secret: string): Promise<string | null> {
  if (!token) return null

  const parts = token.split('.')
  if (parts.length !== 2) return null

  const [body] = parts
  const expectedToken = await signRaw(body, secret)

  if (!(await safeCompare(token, expectedToken))) {
    return null
  }

  const lastColon = body.lastIndexOf(':')
  if (lastColon <= 0) return null

  const exp = Number(body.slice(lastColon + 1))
  if (!Number.isFinite(exp) || Date.now() >= exp) {
    return null
  }

  return body.slice(0, lastColon)
}
