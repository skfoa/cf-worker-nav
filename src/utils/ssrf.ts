/**
 * src/utils/ssrf.ts - 外链安全校验、防重定向绕过抓取与 HTML 元数据提取
 */

function parseIpv4Literal(host: string): number[] | null {
  const clean = host.replace(/^\[|\]$/g, '')
  // 拦截单整数 / 十六进制 / 八进制形式的 IPv4 绕过（如 2130706433、0x7f000001、0177.0.0.1）
  if (/^\d+$/.test(clean) || /^0x[0-9a-f]+$/i.test(clean)) {
    return [0, 0, 0, 0]
  }
  const parts = clean.split('.')
  if (parts.length !== 4 || !parts.every((p) => /^\d+$/.test(p))) return null
  if (parts.some((p) => p.length > 1 && p.startsWith('0'))) {
    // 八进制表示法直接按危险 IP 处理
    return [0, 0, 0, 0]
  }
  const nums = parts.map((p) => Number(p))
  if (nums.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return null
  return nums
}

function isPrivateIpv4Octets(octets: number[]): boolean {
  const [a, b] = octets
  if (a === 0 || a === 10 || a === 127) return true
  if (a === 100 && b >= 64 && b <= 127) return true // CGNAT 100.64.0.0/10
  if (a === 169 && b === 254) return true // Link-local / 云元数据 169.254.0.0/16
  if (a === 172 && b >= 16 && b <= 31) return true
  if (a === 192 && b === 168) return true
  if (a === 192 && b === 0) return true
  if (a >= 224) return true // 多播及保留地址
  return false
}

export function isPrivateOrReservedHostname(rawHostname: string): boolean {
  const host = rawHostname.trim().toLowerCase().replace(/\.$/, '')
  if (!host) return true

  if (
    host === 'localhost' ||
    host.endsWith('.localhost') ||
    host.endsWith('.local') ||
    host.endsWith('.internal') ||
    host.endsWith('.arpa')
  ) {
    return true
  }

  // IPv6 字面量检查
  if (host.startsWith('[') && host.endsWith(']')) {
    const inner = host.slice(1, -1)
    if (inner === '::' || inner === '::1') return true
    if (inner.startsWith('fc') || inner.startsWith('fd')) return true // ULA fc00::/7
    if (/^fe[89ab]/.test(inner)) return true // Link-local fe80::/10
    if (inner.includes('::ffff:') || inner.startsWith('::ffff')) {
      const mapped = inner.replace(/^.*::ffff:/i, '')
      const v4 = parseIpv4Literal(mapped)
      if (v4) return isPrivateIpv4Octets(v4)
      // 十六进制 IPv4 映射形态如 ::ffff:7f00:1 直接拒绝内网常见段或无法确认段
      return true
    }
    return false
  }

  const ipv4 = parseIpv4Literal(host)
  if (ipv4) {
    return isPrivateIpv4Octets(ipv4)
  }

  // 无点号的单标签主机名（内网服务别名如 redis / metadata）一律阻止
  if (!host.includes('.')) {
    return true
  }

  return false
}

export class UnsafeUrlError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'UnsafeUrlError'
  }
}

export function assertSafePublicUrl(rawUrl: string, selfHostname?: string): URL {
  let parsed: URL
  try {
    parsed = new URL(rawUrl)
  } catch {
    throw new UnsafeUrlError('URL 格式不正确')
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new UnsafeUrlError('仅支持 http/https 协议')
  }
  if (parsed.username || parsed.password) {
    throw new UnsafeUrlError('URL 不允许携带认证凭据')
  }
  if (isPrivateOrReservedHostname(parsed.hostname)) {
    throw new UnsafeUrlError('不允许访问内网或保留地址')
  }
  if (selfHostname && parsed.hostname.toLowerCase() === selfHostname.toLowerCase()) {
    throw new UnsafeUrlError('不允许抓取本站自身地址')
  }
  return parsed
}

export function raceWithAbort<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) {
    return Promise.reject(new Error('请求超时'))
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(new Error('请求超时'))
    signal.addEventListener('abort', onAbort, { once: true })
    promise.then(
      (val) => {
        signal.removeEventListener('abort', onAbort)
        resolve(val)
      },
      (err) => {
        signal.removeEventListener('abort', onAbort)
        reject(err)
      }
    )
  })
}

export async function fetchWithSafeRedirects(
  rawUrl: string,
  opts: { selfHostname?: string; headers?: Record<string, string>; timeoutMs?: number; maxRedirects?: number } = {}
): Promise<{ response: Response; finalUrl: string; signal: AbortSignal; release: () => void }> {
  const { selfHostname, headers = {}, timeoutMs = 5000, maxRedirects = 3 } = opts
  let currentUrl = assertSafePublicUrl(rawUrl, selfHostname).toString()

  const ac = new AbortController()
  const timer = setTimeout(() => ac.abort(), timeoutMs)
  try {
    for (let hop = 0; hop <= maxRedirects; hop++) {
      const res = await fetch(currentUrl, {
        headers,
        redirect: 'manual',
        signal: ac.signal,
      })

      if (res.status >= 300 && res.status < 400) {
        const location = res.headers.get('Location')
        res.body?.cancel().catch(() => {})
        if (!location) {
          throw new Error('目标返回无效重定向')
        }
        const nextUrl = new URL(location, currentUrl).toString()
        currentUrl = assertSafePublicUrl(nextUrl, selfHostname).toString()
        continue
      }

      return { response: res, finalUrl: currentUrl, signal: ac.signal, release: () => clearTimeout(timer) }
    }
    throw new Error('重定向次数过多')
  } catch (err) {
    clearTimeout(timer)
    throw err
  }
}

function safeFromCodePoint(cp: number): string {
  return Number.isInteger(cp) && cp >= 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : ''
}

const NAMED_HTML_ENTITIES: Record<string, string> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: ' ',
  mdash: '—',
  ndash: '–',
  middot: '·',
  hellip: '…',
  bull: '•',
  copy: '©',
  reg: '®',
  trade: '™',
  lsquo: '‘',
  rsquo: '’',
  ldquo: '“',
  rdquo: '”',
  laquo: '«',
  raquo: '»',
  times: '×',
  divide: '÷',
  plusmn: '±',
  deg: '°',
  euro: '€',
  pound: '£',
  yen: '¥',
  sect: '§',
  para: '¶',
  larr: '←',
  rarr: '→',
  uarr: '↑',
  darr: '↓',
}

function decodeHtmlEntities(str: string): string {
  return str
    .replace(/&(?:#x([0-9a-f]+)|#(\d+)|([a-z]+));/gi, (match, hex, dec, name) => {
      if (hex) return safeFromCodePoint(parseInt(hex, 16))
      if (dec) return safeFromCodePoint(parseInt(dec, 10))
      const mapped = NAMED_HTML_ENTITIES[String(name).toLowerCase()]
      return mapped !== undefined ? mapped : match
    })
    .replace(/\s+/g, ' ')
    .trim()
}

function detectCharset(contentType: string, rawBytes: Uint8Array): string {
  const headerMatch = contentType.match(/charset\s*=\s*["']?([a-zA-Z0-9_-]+)/i)
  if (headerMatch?.[1]) return headerMatch[1].toLowerCase()

  const asciiProbe = new TextDecoder('latin1').decode(rawBytes.subarray(0, 4096))
  const metaMatch =
    asciiProbe.match(/<meta[^>]+charset\s*=\s*["']?\s*([a-zA-Z0-9_-]+)/i) ||
    asciiProbe.match(/<meta[^>]+content\s*=\s*["'][^"']*charset\s*=\s*([a-zA-Z0-9_-]+)/i)
  return metaMatch?.[1]?.toLowerCase() || 'utf-8'
}

function decodeHtmlBytes(bytes: Uint8Array, contentType: string): string {
  const charset = detectCharset(contentType, bytes)
  try {
    return new TextDecoder(charset).decode(bytes)
  } catch {
    return new TextDecoder('utf-8').decode(bytes)
  }
}

function parseTagAttrs(tag: string): Record<string, string> {
  const attrs: Record<string, string> = {}
  const body = tag.replace(/^<[a-zA-Z0-9:-]+/, '').replace(/\/?\s*>$/, '')
  const attrRe = /([a-zA-Z0-9_:-]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g
  let m: RegExpExecArray | null
  while ((m = attrRe.exec(body)) !== null) {
    const key = m[1].toLowerCase()
    const rawVal = m[2] !== undefined ? m[2] : m[3] !== undefined ? m[3] : m[4] !== undefined ? m[4] : ''
    if (!(key in attrs)) {
      attrs[key] = decodeHtmlEntities(rawVal)
    }
  }
  return attrs
}

function isJunkMetaTitle(raw: string): boolean {
  const clean = raw.trim()
  if (!clean) return true
  return /^(?:just a moment\.{0,3}|attention required!?.*|checking your browser.*|please wait\.{0,3}|redirecting\.{0,3}|loading\.{0,3}|access denied|403 forbidden|404 not found|500 internal server error|502 bad gateway|503 service unavailable|504 gateway timeout|server error(?:\s*[-|·—].*)?|security verification(?:\s*[-|·—].*)?|ddos-guard|one more step|请稍候\.{0,3}|正在跳转\.{0,3}|安全验证.*)$/i.test(clean)
}

function scoreIconCandidate(attrs: Record<string, string>, relTokens: string[], resolved: URL): number {
  const type = (attrs.type || '').toLowerCase()
  const pathLower = resolved.pathname.toLowerCase()
  let score = 30
  if (type.includes('svg') || pathLower.endsWith('.svg')) {
    score = 100
  } else if (relTokens.includes('apple-touch-icon') || relTokens.includes('apple-touch-icon-precomposed')) {
    score = 60
  } else if (type.includes('png') || type.includes('webp') || /\.(?:png|webp)$/i.test(pathLower)) {
    score = 50
  }

  const sizes = (attrs.sizes || '').toLowerCase()
  if (sizes.includes('any')) {
    score += 40
  } else {
    let maxW = 0
    const sizeRe = /(\d+)x\d+/gi
    let sm: RegExpExecArray | null
    while ((sm = sizeRe.exec(sizes)) !== null) {
      const w = parseInt(sm[1], 10)
      if (w > maxW) maxW = w
    }
    if (maxW >= 64) score += 35
    else if (maxW >= 32) score += 20
    else if (maxW > 0) score += 5
  }

  if ((attrs.media || '').toLowerCase().includes('dark')) {
    score -= 10
  }
  return score
}

export function extractHtmlMetadata(
  html: string,
  baseUrl: string
): { title: string; description: string; icon: string } {
  const cleaned = html
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/<(script|style|noscript|template|svg)\b[^>]*>[\s\S]*?<\/\1>/gi, '')

  const metaValues = new Map<string, string>()
  const metaTagRe = /<meta\b(?:[^>"']|"[^"]*"|'[^']*')*>/gi
  let mm: RegExpExecArray | null
  while ((mm = metaTagRe.exec(cleaned)) !== null) {
    const attrs = parseTagAttrs(mm[0])
    const key = (attrs.property || attrs.name || '').toLowerCase()
    const content = attrs.content || ''
    if (key && content && !metaValues.has(key)) {
      metaValues.set(key, content)
    }
  }

  const titleTagMatch = cleaned.match(/<title\b[^>]*>([\s\S]*?)<\/title>/i)
  const titleTag = titleTagMatch?.[1] ? decodeHtmlEntities(titleTagMatch[1]) : ''

  const title = (
    [metaValues.get('og:title') || '', titleTag, metaValues.get('twitter:title') || '']
      .find((cand) => cand && !isJunkMetaTitle(cand)) || ''
  ).slice(0, 200)

  const description = (
    [
      metaValues.get('description') || '',
      metaValues.get('og:description') || '',
      metaValues.get('twitter:description') || '',
    ].find((cand) => cand && !isJunkMetaTitle(cand)) || ''
  ).slice(0, 500)

  let bestIcon = ''
  let bestScore = -Infinity
  const linkTagRe = /<link\b(?:[^>"']|"[^"]*"|'[^']*')*>/gi
  let lm: RegExpExecArray | null
  while ((lm = linkTagRe.exec(cleaned)) !== null) {
    const attrs = parseTagAttrs(lm[0])
    const relTokens = (attrs.rel || '').toLowerCase().split(/\s+/).filter(Boolean)
    const isIconRel =
      relTokens.includes('icon') ||
      relTokens.includes('apple-touch-icon') ||
      relTokens.includes('apple-touch-icon-precomposed')
    if (!isIconRel || !attrs.href) continue
    try {
      const resolved = new URL(attrs.href, baseUrl)
      if (resolved.protocol !== 'http:' && resolved.protocol !== 'https:') continue
      const urlStr = resolved.toString()
      if (urlStr.length > 500) continue
      const score = scoreIconCandidate(attrs, relTokens, resolved)
      if (score > bestScore) {
        bestScore = score
        bestIcon = urlStr
      }
    } catch {
      /* ignore invalid icon href */
    }
  }

  return { title, description, icon: bestIcon }
}

function formatHttpMetaWarning(status: number): string {
  if (status === 403 || status === 503) {
    return `目标站点触发了防火墙或访问拦截（HTTP ${status}），无法自动识别，请手动填写`
  }
  if (status >= 520 && status <= 530) {
    return `目标站点源站连接或证书握手异常（HTTP ${status}），无法自动识别，请手动填写`
  }
  if (status >= 500) {
    return `目标站点服务端异常（HTTP ${status}），暂时无法自动识别，请手动填写`
  }
  return `目标站点返回 HTTP ${status}，请手动填写`
}

type SinglePageMetaResult = {
  ok: boolean
  title: string
  description: string
  icon: string
  warning?: string
  redirectedToAuth: boolean
}

function mergeChunks(chunks: Uint8Array[], totalBytes: number): Uint8Array {
  const merged = new Uint8Array(totalBytes)
  let offset = 0
  for (const c of chunks) {
    merged.set(c, offset)
    offset += c.byteLength
  }
  return merged
}

async function fetchSinglePageMeta(
  targetUrl: string,
  selfHostname?: string,
  timeoutMs = 8000
): Promise<SinglePageMetaResult> {
  const targetParsed = new URL(targetUrl)
  try {
    const { response, finalUrl, signal, release } = await fetchWithSafeRedirects(targetUrl, {
      selfHostname,
      headers: {
        'User-Agent':
          'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
        Accept: 'text/html,application/xhtml+xml;q=0.9,*/*;q=0.8',
        'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8',
      },
      timeoutMs,
      maxRedirects: 6,
    })

    let ct = ''
    let merged: Uint8Array
    try {
      if (!response.ok) {
        response.body?.cancel().catch(() => {})
        return {
          ok: false,
          title: '',
          description: '',
          icon: '',
          warning: formatHttpMetaWarning(response.status),
          redirectedToAuth: false,
        }
      }

      ct = response.headers.get('Content-Type') || ''
      if (!ct.includes('text/html') && !ct.includes('application/xhtml+xml')) {
        response.body?.cancel().catch(() => {})
        return {
          ok: false,
          title: '',
          description: '',
          icon: '',
          warning: '目标地址不是 HTML 网页，请手动填写',
          redirectedToAuth: false,
        }
      }

      const reader = response.body?.getReader()
      const chunks: Uint8Array[] = []
      let totalBytes = 0
      const MAX_BYTES = 1536 * 1024
      let seenHeadEnd = false
      let tail = ''
      let titleCheckCount = 0
      let lastMerged: Uint8Array | null = null
      let lastMergedBytes = 0
      const latinDec = new TextDecoder('latin1')

      if (reader) {
        try {
          while (totalBytes < MAX_BYTES) {
            const { done, value } = await raceWithAbort(reader.read(), signal)
            if (done || !value) break
            const slice = totalBytes + value.byteLength > MAX_BYTES ? value.subarray(0, MAX_BYTES - totalBytes) : value
            chunks.push(slice)
            totalBytes += slice.byteLength
            const probe = latinDec.decode(slice)
            const window = tail + probe
            tail = probe.slice(-32)
            const justSawHeadEnd = !seenHeadEnd && /<\/head>/i.test(window)
            if (justSawHeadEnd) {
              seenHeadEnd = true
            }
            const shouldCheckTitle =
              titleCheckCount < 5 &&
              (justSawHeadEnd || (seenHeadEnd && (/<\/title>/i.test(window) || /og:title/i.test(window))))
            if (shouldCheckTitle) {
              titleCheckCount++
              lastMerged = mergeChunks(chunks, totalBytes)
              lastMergedBytes = totalBytes
              const withoutSvg = latinDec.decode(lastMerged).replace(/<svg\b[^>]*>[\s\S]*?<\/svg>/gi, '')
              const hasTitleSignal =
                /<title\b[^>]*>\s*[^<\s][\s\S]*?<\/title>/i.test(withoutSvg) ||
                /property\s*=\s*["']?og:title/i.test(withoutSvg)
              if (hasTitleSignal) break
            }
          }
        } finally {
          reader.cancel().catch(() => {})
        }
      }

      merged = lastMerged && lastMergedBytes === totalBytes ? lastMerged : mergeChunks(chunks, totalBytes)
    } finally {
      release()
    }

    const html = decodeHtmlBytes(merged, ct)
    const meta = extractHtmlMetadata(html, finalUrl)
    const finalParsed = new URL(finalUrl)
    const redirectedToAuth =
      finalParsed.hostname.toLowerCase() !== targetParsed.hostname.toLowerCase() &&
      (/^(?:accounts|login|auth|sso|signin)\./i.test(finalParsed.hostname) ||
        /\/(?:login|signin|sign-in|auth)\b/i.test(finalParsed.pathname))

    if (!meta.title && !meta.description && !meta.icon) {
      return {
        ok: true,
        ...meta,
        warning: '未能从网页提取到元数据，请手动填写',
        redirectedToAuth,
      }
    }
    return { ok: true, ...meta, redirectedToAuth }
  } catch (e: unknown) {
    if (e instanceof UnsafeUrlError) {
      throw e
    }
    return {
      ok: false,
      title: '',
      description: '',
      icon: '',
      warning: '抓取目标网页超时或被拦截，请手动填写',
      redirectedToAuth: false,
    }
  }
}

export async function fetchUrlMetadata(
  rawUrl: string,
  selfHostname?: string,
  opts?: { timeoutMs?: number }
): Promise<{ title: string; description: string; icon: string; warning?: string }> {
  const parsedInput = assertSafePublicUrl(rawUrl, selfHostname)
  const timeoutMs = opts?.timeoutMs ?? 8000
  const primary = await fetchSinglePageMeta(parsedInput.toString(), selfHostname, timeoutMs)

  const isSubpath = parsedInput.pathname !== '/' || parsedInput.search !== ''
  const isLoginWallTitle = /^(?:(?:sign\s*in|log\s*in)\b|登录(?=$|[\s\-|·—–:：]))/i.test(primary.title)
  if (isSubpath && (!primary.ok || !primary.title || primary.redirectedToAuth || isLoginWallTitle)) {
    const rootRes = await fetchSinglePageMeta(parsedInput.origin + '/', selfHostname, timeoutMs)
    const title = primary.redirectedToAuth
      ? rootRes.title
      : isLoginWallTitle
        ? (rootRes.title || primary.title)
        : (primary.title || rootRes.title)
    const description = (!primary.redirectedToAuth && primary.description) || rootRes.description
    const icon = (!primary.redirectedToAuth && primary.icon) || rootRes.icon
    if (title || description || icon) {
      return { title, description, icon }
    }
    return {
      title: '',
      description: '',
      icon: '',
      warning: primary.warning || rootRes.warning || '未能从网页提取到元数据，请手动填写',
    }
  }

  return {
    title: primary.title,
    description: primary.description,
    icon: primary.icon,
    ...(primary.warning ? { warning: primary.warning } : {}),
  }
}
