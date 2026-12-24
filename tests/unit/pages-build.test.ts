import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { Miniflare } from 'miniflare'
import { afterAll, describe, expect, it } from 'vitest'
import { applyInitSchema } from '../helpers/worker'

const ORIGIN = 'https://nav.pages.test'
const tempOutDir = path.join(os.tmpdir(), `cf-worker-nav-pages-test-${process.pid}-${Date.now()}`)

afterAll(() => {
  fs.rmSync(tempOutDir, { recursive: true, force: true })
})

describe('Cloudflare Pages build output', () => {
  it('bundles _worker.js, generates valid _routes.json, copies static assets cleanly, and serves SSR/API in workerd', async () => {
    const scriptPath = path.resolve('scripts/build-pages.mjs')
    execFileSync(process.execPath, [scriptPath, tempOutDir], { stdio: 'pipe' })

    const expectedFiles = [
      '_worker.js',
      '_routes.json',
      '_headers',
      'output.css',
      'client.min.js',
      'favicon.ico',
      'favicon.svg',
      'icon-192.png',
    ]
    for (const file of expectedFiles) {
      expect(fs.existsSync(path.join(tempOutDir, file)), `missing ${file}`).toBe(true)
    }

    // 确认不会污染 Workers 使用的 public/ 目录
    expect(fs.existsSync(path.resolve('public/_worker.js'))).toBe(false)
    expect(fs.existsSync(path.resolve('public/_routes.json'))).toBe(false)

    // 校验 _routes.json 符合 Cloudflare Pages 规范与限制
    const routes = JSON.parse(fs.readFileSync(path.join(tempOutDir, '_routes.json'), 'utf8')) as {
      version: number
      include: string[]
      exclude: string[]
    }
    expect(routes.version).toBe(1)
    expect(routes.include).toEqual(['/*'])
    expect(routes.exclude).toEqual(
      expect.arrayContaining(['/output.css', '/client.min.js', '/favicon.ico', '/favicon.svg', '/icon-192.png'])
    )
    expect(routes.exclude).not.toContain('/_headers')
    expect(routes.exclude).not.toContain('/_worker.js')
    expect(routes.exclude).not.toContain('/_routes.json')

    const allRules = [...routes.include, ...routes.exclude]
    expect(allRules.length).toBeLessThanOrEqual(100)
    for (const rule of allRules) {
      expect(rule.startsWith('/')).toBe(true)
      expect(rule.length).toBeLessThanOrEqual(100)
    }

    // 直接在 Miniflare (workerd + D1) 中运行生成的 _worker.js
    const workerCode = fs.readFileSync(path.join(tempOutDir, '_worker.js'), 'utf8')
    const mf = new Miniflare({
      modules: [{ type: 'ESModule', path: '_worker.js', contents: workerCode }],
      compatibilityDate: '2024-12-01',
      d1Databases: { DB: 'test-pages-db' },
      bindings: {
        PASSWORD: 'test-root-password',
        TOKEN_SALT: 'test-salt-value',
        COOKIE_SECRET: 'test-cookie-secret',
      },
    })

    try {
      const db = await mf.getD1Database('DB')
      await applyInitSchema(db)

      const homeRes = await mf.dispatchFetch(`${ORIGIN}/`)
      const homeHtml = await homeRes.text()
      expect(homeRes.status).toBe(200)
      expect(homeRes.headers.get('X-Cache')).toBe('MISS')
      expect(homeHtml).toContain('floating-dock')
      expect(homeHtml).not.toContain('id="btn-login"')

      const adminRes = await mf.dispatchFetch(`${ORIGIN}/admin`)
      const adminHtml = await adminRes.text()
      expect(adminRes.status).toBe(200)
      expect(adminHtml).toContain('id="btn-login"')

      const robotsRes = await mf.dispatchFetch(`${ORIGIN}/robots.txt`)
      expect(robotsRes.status).toBe(200)
      expect(await robotsRes.text()).toContain('Disallow: /')

      const unauthDataRes = await mf.dispatchFetch(`${ORIGIN}/api/data`)
      expect(unauthDataRes.status).toBe(404)

      const bareIconRes = await mf.dispatchFetch(`${ORIGIN}/api/icon?domain=example.com`)
      expect(bareIconRes.status).toBe(403)
    } finally {
      await mf.dispose()
    }
  })
})
