/**
 * scripts/build-pages.mjs
 * 生成 Cloudflare Pages Advanced Mode 部署产物（默认输出到 dist/pages）：
 *   - 复制 public/ 下静态资源及 _headers
 *   - 将 src/index.tsx 打包为 _worker.js（ES Module Worker 格式）
 *   - 生成 _routes.json，排除静态资源以直接走 Pages 边缘返回（不计入 Functions 额度）
 */
import fs from 'node:fs'
import path from 'node:path'
import esbuild from 'esbuild'

const SKIP_FILES = new Set(['.DS_Store', 'Thumbs.db', '.assetsignore', '_worker.js', '_routes.json'])
const CONTROL_FILES = new Set(['_headers', '_redirects'])
const MAX_ROUTES_RULES = 100
const MAX_RULE_LENGTH = 100

function collectAndCopy(srcDir, destDir, relPrefix, excludes) {
  for (const entry of fs.readdirSync(srcDir, { withFileTypes: true })) {
    if (SKIP_FILES.has(entry.name)) continue
    const srcPath = path.join(srcDir, entry.name)
    const destPath = path.join(destDir, entry.name)
    const relPosix = relPrefix ? `${relPrefix}/${entry.name}` : entry.name

    if (entry.isDirectory()) {
      fs.mkdirSync(destPath, { recursive: true })
      collectAndCopy(srcPath, destPath, relPosix, excludes)
    } else if (entry.isFile()) {
      fs.copyFileSync(srcPath, destPath)
      if (!CONTROL_FILES.has(relPosix)) {
        excludes.push(`/${relPosix}`)
      }
    }
  }
}

async function main() {
  const publicDir = path.resolve('public')
  const outDir = path.resolve(process.argv[2] || 'dist/pages')

  for (const requiredFile of ['output.css', 'client.min.js']) {
    const fullPath = path.join(publicDir, requiredFile)
    if (!fs.existsSync(fullPath)) {
      throw new Error(`Missing public/${requiredFile}. Please run "npm run build:css && npm run build:js" first.`)
    }
  }

  fs.rmSync(outDir, { recursive: true, force: true })
  fs.mkdirSync(outDir, { recursive: true })

  const excludes = []
  collectAndCopy(publicDir, outDir, '', excludes)
  excludes.sort()

  const workerOut = path.join(outDir, '_worker.js')
  await esbuild.build({
    entryPoints: [path.resolve('src/index.tsx')],
    bundle: true,
    minify: true,
    format: 'esm',
    platform: 'browser',
    target: 'es2022',
    jsx: 'automatic',
    jsxImportSource: 'hono/jsx',
    outfile: workerOut,
  })

  const include = ['/*']
  const totalRules = include.length + excludes.length
  if (include.length < 1 || totalRules > MAX_ROUTES_RULES) {
    throw new Error(`Invalid _routes.json rule count: ${totalRules} (must be 1..${MAX_ROUTES_RULES})`)
  }
  for (const rule of [...include, ...excludes]) {
    if (!rule.startsWith('/') || rule.length > MAX_RULE_LENGTH) {
      throw new Error(`Invalid _routes.json rule: "${rule}"`)
    }
  }

  const routesPath = path.join(outDir, '_routes.json')
  fs.writeFileSync(routesPath, JSON.stringify({ version: 1, include, exclude: excludes }, null, 2) + '\n', 'utf8')

  const workerKb = (fs.statSync(workerOut).size / 1024).toFixed(1)
  const relOut = path.relative(process.cwd(), outDir) || outDir
  console.log(`Built Pages output at ${relOut}: _worker.js (${workerKb}kb), ${excludes.length} excluded static assets`)
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : err)
  process.exit(1)
})
