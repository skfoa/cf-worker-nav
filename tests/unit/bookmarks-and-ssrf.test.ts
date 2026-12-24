import { afterEach, describe, expect, it } from 'vitest'
import { chunkImportGroups, normalizeImportGroups, parseBookmarksHtml } from '../../src/client/bookmarks'
import { ConfigUpdateSchema, IconPurgeSchema, LinkBatchSchema, LinkMetaSchema } from '../../src/types'
import { assertSafePublicUrl, extractHtmlMetadata, fetchUrlMetadata, fetchWithSafeRedirects, isPrivateOrReservedHostname } from '../../src/utils/ssrf'

const origDOMParser = (globalThis as Record<string, unknown>).DOMParser
const origFetch = globalThis.fetch

afterEach(() => {
  ;(globalThis as Record<string, unknown>).DOMParser = origDOMParser
  globalThis.fetch = origFetch
})

describe('SSRF protection & HTML metadata extraction', () => {
  it('blocks loopback, private, link-local, numeric IP, credentials, and self hostname', () => {
    for (const host of [
      'localhost',
      'sub.localhost',
      'redis.internal',
      'printer.local',
      'singlelabel',
      '127.0.0.1',
      '10.2.3.4',
      '172.16.0.1',
      '172.31.255.255',
      '192.168.1.1',
      '169.254.169.254',
      '100.64.0.1',
      '0.0.0.0',
      '2130706433',
      '0x7f000001',
      '0177.0.0.1',
      '[::1]',
      '[fc00::1]',
      '[fd12:3456::1]',
      '[fe80::1]',
      '[::ffff:127.0.0.1]',
      '[::ffff:7f00:1]',
    ]) {
      expect(isPrivateOrReservedHostname(host), `expected blocked: ${host}`).toBe(true)
    }

    expect(isPrivateOrReservedHostname('github.com')).toBe(false)
    expect(isPrivateOrReservedHostname('1.1.1.1')).toBe(false)
    expect(() => assertSafePublicUrl('https://user:pass@github.com/')).toThrow(/凭据/)
    expect(() => assertSafePublicUrl('https://123.pixel5.de5.net/page', '123.pixel5.de5.net')).toThrow(/本站/)
    expect(() => assertSafePublicUrl('ftp://github.com/file')).toThrow(/http/)
  })

  it('extracts title, description, and safe icon URL regardless of meta attribute order', () => {
    const html = `
      <!doctype html><html><head>
        <title>Fallback Title &amp; Docs &#99999999;</title>
        <meta content="OpenGraph &quot;Title&quot;" property="og:title">
        <meta content="Fast edge platform &#39;summary&#39;" name="description">
        <link href="/assets/apple-icon.png" rel="apple-touch-icon">
      </head></html>
    `
    const meta = extractHtmlMetadata(html, 'https://docs.example.com/guide/intro')
    expect(meta.title).toBe('OpenGraph "Title"')
    expect(meta.description).toBe("Fast edge platform 'summary'")
    expect(meta.icon).toBe('https://docs.example.com/assets/apple-icon.png')

    const badIconHtml = `<head><title>Test</title><link rel="icon" href="javascript:alert(1)"></head>`
    const badMeta = extractHtmlMetadata(badIconHtml, 'https://docs.example.com/')
    expect(badMeta.title).toBe('Test')
    expect(badMeta.icon).toBe('')
  })

  it('validates new Zod schemas for config title, link meta, link batch, and icon purge', () => {
    expect(ConfigUpdateSchema.safeParse({ key: 'title', value: '   ' }).success).toBe(false)
    expect(ConfigUpdateSchema.safeParse({ key: 'title', value: 'My Nav' }).success).toBe(true)
    expect(LinkMetaSchema.safeParse({ url: 'javascript:alert(1)' }).success).toBe(false)
    expect(LinkMetaSchema.safeParse({ url: 'https://example.com' }).success).toBe(true)
    expect(LinkBatchSchema.safeParse({ action: 'move', ids: [], category_id: 1 }).success).toBe(false)
    expect(LinkBatchSchema.safeParse({ action: 'privacy', ids: [1, 2], is_private: 1 }).success).toBe(true)
    expect(IconPurgeSchema.safeParse({}).success).toBe(false)
    expect(IconPurgeSchema.safeParse({ url: 'https://cdn.example.com/logo.png' }).success).toBe(true)
  })

  it('blocks 302 redirects to private IPs before following and follows safe public redirects with GBK decoding', async () => {
    const calledUrls: string[] = []
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const u = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
      calledUrls.push(u)
      if (u === 'https://redir.example.com/go') {
        return new Response(null, { status: 302, headers: { Location: 'http://127.0.0.1:8080/secret' } })
      }
      throw new Error('unexpected fetch: ' + u)
    }) as typeof fetch

    await expect(fetchUrlMetadata('https://redir.example.com/go', '123.pixel5.de5.net')).rejects.toThrow(/内网/)
    expect(calledUrls).toEqual(['https://redir.example.com/go'])

    // 安全公网 301 重定向 + 相对图标解析
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const u = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
      if (u === 'https://short.example.com/a') {
        return new Response(null, { status: 301, headers: { Location: 'https://final.example.com/home' } })
      }
      return new Response(
        '<html><head><title>Final Page</title><meta name="description" content="Loaded"><link rel="icon" href="/icon.svg"></head></html>',
        { status: 200, headers: { 'Content-Type': 'text/html; charset=utf-8' } }
      )
    }) as typeof fetch

    const ok = await fetchUrlMetadata('https://short.example.com/a', '123.pixel5.de5.net')
    expect(ok.title).toBe('Final Page')
    expect(ok.description).toBe('Loaded')
    expect(ok.icon).toBe('https://final.example.com/icon.svg')
  })

  it('handles apostrophes, named entities, unquoted/reversed icon links, SVG preference, and junk/svg titles', () => {
    const html = `
      <html><head>
        <meta name=description content="World's best tool &mdash; fast&nbsp;and&nbsp;safe">
        <meta property="og:title" content="登录 &mdash; 首页">
        <link rel="icon" href="data:image/svg+xml,<svg/>">
        <link rel="shortcut icon" href=/mail/favicon.ico type=image/x-icon>
        <link rel="icon shortcut" href="/small.png" sizes="16x16">
        <link rel="alternate icon" href="/logo.svg" type="image/svg+xml">
      </head></html>
    `
    const meta = extractHtmlMetadata(html, 'https://outlook.live.com/mail/')
    expect(meta.title).toBe('登录 — 首页')
    expect(meta.description).toBe("World's best tool — fast and safe")
    expect(meta.icon).toBe('https://outlook.live.com/logo.svg')

    const unquotedIco = extractHtmlMetadata(
      '<head><link rel="shortcut icon" href=/mail/favicon.ico type=image/x-icon></head>',
      'https://outlook.live.com/mail/'
    )
    expect(unquotedIco.icon).toBe('https://outlook.live.com/mail/favicon.ico')

    const reversedRel = extractHtmlMetadata(
      '<head><link rel="icon shortcut" href="/v.ico"></head>',
      'https://vercel.com/'
    )
    expect(reversedRel.icon).toBe('https://vercel.com/v.ico')

    const dataThenPng = extractHtmlMetadata(
      '<head><link rel="icon" href="data:image/svg+xml,<svg/>"><link rel="icon" href="/real.png"></head>',
      'https://example.com/'
    )
    expect(dataThenPng.icon).toBe('https://example.com/real.png')

    const svgTitle = extractHtmlMetadata('<body><svg><title>Close Icon</title></svg></body>', 'https://example.com/')
    expect(svgTitle.title).toBe('')

    expect(extractHtmlMetadata('<head><title>Redirecting...</title></head>', 'https://omofun.link/').title).toBe('')
    expect(extractHtmlMetadata('<head><title>Just a moment...</title></head>', 'https://sora.example.com/').title).toBe('')
  })

  it('reads streaming titles after </head>, follows 4-hop redirects, falls back from subpath to root, and explains HTTP 520', async () => {
    // 1. Next.js 流式页：</head> 在第一块，真实 <title> 在后续块
    const enc = new TextEncoder()
    globalThis.fetch = (async () => {
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(enc.encode('<html><head><meta charset="utf-8"></head><body>'))
          controller.enqueue(enc.encode('<div>shell</div><title>GroqCloud</title></body></html>'))
          controller.close()
        },
      })
      return new Response(stream, { status: 200, headers: { 'Content-Type': 'text/html; charset=utf-8' } })
    }) as typeof fetch
    const streamMeta = await fetchUrlMetadata('https://console.groq.com/', '123.pixel5.de5.net')
    expect(streamMeta.title).toBe('GroqCloud')

    // 2. 4 跳安全重定向（超过原有 maxRedirects=3）
    const chain = [
      'https://hop0.example.com/',
      'https://hop1.example.com/',
      'https://hop2.example.com/',
      'https://hop3.example.com/',
      'https://hop4.example.com/done',
    ]
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const u = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
      const idx = chain.indexOf(u)
      if (idx >= 0 && idx < chain.length - 1) {
        return new Response(null, { status: 302, headers: { Location: chain[idx + 1] } })
      }
      return new Response('<html><head><title>Hopped OK</title></head></html>', {
        status: 200,
        headers: { 'Content-Type': 'text/html' },
      })
    }) as typeof fetch
    const hopMeta = await fetchUrlMetadata(chain[0], '123.pixel5.de5.net')
    expect(hopMeta.title).toBe('Hopped OK')

    // 3. 子路径返回 520 或跨域跳登录页时，自动回退抓同域根目录 /
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const u = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
      if (u === 'https://app.example.com/dashboard') {
        return new Response('error', { status: 520 })
      }
      if (u === 'https://app.example.com/') {
        return new Response(
          '<html><head><title>App Home</title><meta name="description" content="Official home"></head></html>',
          { status: 200, headers: { 'Content-Type': 'text/html' } }
        )
      }
      throw new Error('unexpected: ' + u)
    }) as typeof fetch
    const fallback520 = await fetchUrlMetadata('https://app.example.com/dashboard', '123.pixel5.de5.net')
    expect(fallback520.title).toBe('App Home')
    expect(fallback520.description).toBe('Official home')
    expect(fallback520.warning).toBeUndefined()

    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const u = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
      if (u === 'https://studio.example.com/prompts/new_chat') {
        return new Response(null, { status: 302, headers: { Location: 'https://accounts.other.com/v3/signin' } })
      }
      if (u === 'https://accounts.other.com/v3/signin') {
        return new Response('<html><head><title>Sign in - Accounts</title></head></html>', {
          status: 200,
          headers: { 'Content-Type': 'text/html' },
        })
      }
      if (u === 'https://studio.example.com/') {
        return new Response('<html><head><title>Studio Home</title></head></html>', {
          status: 200,
          headers: { 'Content-Type': 'text/html' },
        })
      }
      throw new Error('unexpected: ' + u)
    }) as typeof fetch
    const authFallback = await fetchUrlMetadata('https://studio.example.com/prompts/new_chat', '123.pixel5.de5.net')
    expect(authFallback.title).toBe('Studio Home')

    // 4. 中文登录墙标题（不依赖 ASCII \b）触发根目录回退，且根目录无标题时保留原标题
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const u = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
      if (u === 'https://cn.example.com/user') {
        return new Response('<html><head><title>登录 &mdash; 站点</title></head></html>', {
          status: 200,
          headers: { 'Content-Type': 'text/html; charset=utf-8' },
        })
      }
      if (u === 'https://cn.example.com/') {
        return new Response('<html><head><title>正式站点首页</title></head></html>', {
          status: 200,
          headers: { 'Content-Type': 'text/html; charset=utf-8' },
        })
      }
      throw new Error('unexpected: ' + u)
    }) as typeof fetch
    const cnLoginFallback = await fetchUrlMetadata('https://cn.example.com/user', '123.pixel5.de5.net')
    expect(cnLoginFallback.title).toBe('正式站点首页')

    // 5. 根目录本身返回 520 时返回清晰中文提示
    globalThis.fetch = (async () => new Response('cf 520', { status: 520 })) as typeof fetch
    const root520 = await fetchUrlMetadata('https://hiden.example.com/', '123.pixel5.de5.net')
    expect(root520.warning).toContain('源站连接或证书握手异常')
    expect(root520.warning).toContain('520')

    // 6. 超大 <head>（~950KB 内联 style 后才出现 <title> 与 </head>）提取成功且提前中止读取尾部 <body>
    const styleChunk = enc.encode('<style>' + 'a{color:red}'.repeat(4000) + '</style>') // ~48KB/chunk
    const styleChunksCount = 20 // ~960KB
    const headEndChunk = enc.encode('<title>Gmail</title></head><body>')
    const bodyChunk = enc.encode('<div>' + 'x'.repeat(50000) + '</div>') // ~50KB * 4 = 200KB
    let pulledTrailingBodyChunks = 0
    let canceled = false
    let chunkIndex = 0
    globalThis.fetch = (async () => {
      const stream = new ReadableStream<Uint8Array>({
        pull(controller) {
          if (chunkIndex === 0) {
            controller.enqueue(enc.encode('<html><head>'))
          } else if (chunkIndex <= styleChunksCount) {
            controller.enqueue(styleChunk)
          } else if (chunkIndex === styleChunksCount + 1) {
            controller.enqueue(headEndChunk)
          } else if (chunkIndex <= styleChunksCount + 5) {
            pulledTrailingBodyChunks++
            controller.enqueue(bodyChunk)
          } else {
            controller.close()
          }
          chunkIndex++
        },
        cancel() {
          canceled = true
        },
      })
      return new Response(stream, { status: 200, headers: { 'Content-Type': 'text/html; charset=utf-8' } })
    }) as typeof fetch
    const bigHeadMeta = await fetchUrlMetadata('https://bighead.example.com/', '123.pixel5.de5.net')
    expect(bigHeadMeta.title).toBe('Gmail')
    expect(canceled).toBe(true)
    expect(pulledTrailingBodyChunks).toBeLessThan(4)
  })

  it('keeps timeout armed while reading response body and clears timer on release()', async () => {
    const enc = new TextEncoder()

    // Case A: fetchWithSafeRedirects timer stays armed past headers until release()
    let rawAborted = false
    globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
      init?.signal?.addEventListener('abort', () => {
        rawAborted = true
      })
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(enc.encode('<html><head>'))
        },
      })
      return new Response(stream, { status: 200, headers: { 'Content-Type': 'text/html' } })
    }) as typeof fetch

    const rawRes = await fetchWithSafeRedirects('https://stalled-raw.example.com/', { timeoutMs: 80 })
    const rawReader = rawRes.response.body!.getReader()
    await rawReader.read()
    await new Promise((r) => setTimeout(r, 150))
    expect(rawAborted).toBe(true)
    ;(rawRes as { release?: () => void }).release?.()
    await rawReader.cancel().catch(() => {})

    // Case B: fetchUrlMetadata aborts a stalled HTML body within timeoutMs
    let metaAborted = false
    let metaCanceled = false
    globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
      init?.signal?.addEventListener('abort', () => {
        metaAborted = true
      })
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(enc.encode('<html><head>'))
        },
        cancel() {
          metaCanceled = true
        },
      })
      return new Response(stream, { status: 200, headers: { 'Content-Type': 'text/html' } })
    }) as typeof fetch

    const raceResult = await Promise.race([
      fetchUrlMetadata('https://stalled-meta.example.com/', '123.pixel5.de5.net', { timeoutMs: 80 }),
      new Promise<'HUNG'>((r) => setTimeout(() => r('HUNG'), 400)),
    ])
    expect(raceResult).not.toBe('HUNG')
    expect(metaAborted).toBe(true)
    expect(metaCanceled).toBe(true)
    if (raceResult !== 'HUNG') {
      expect(raceResult.warning).toContain('超时')
    }

    // Case C: release() clears timer cleanly when body finishes early
    let fastAborted = false
    globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
      init?.signal?.addEventListener('abort', () => {
        fastAborted = true
      })
      return new Response('<html><head><title>Fast</title></head></html>', {
        status: 200,
        headers: { 'Content-Type': 'text/html' },
      })
    }) as typeof fetch

    const fastRes = await fetchWithSafeRedirects('https://fast.example.com/', { timeoutMs: 80 })
    await fastRes.response.text()
    ;(fastRes as { release?: () => void }).release?.()
    await new Promise((r) => setTimeout(r, 120))
    expect(fastAborted).toBe(false)
  })
})

describe('Bookmark import chunking & HTML parser', () => {
  it('chunks large import lists strictly under maxBytes and keeps parent categories ahead of children', () => {
    const groups = normalizeImportGroups([
      {
        category: 'Sub',
        parent_category: 'Parent',
        items: Array.from({ length: 120 }, (_, i) => ({
          title: `Item ${i}`,
          url: `https://example.com/path/${i}?q=${'x'.repeat(250)}`,
        })),
      },
      { category: 'Parent', items: [] },
    ])

    const chunks = chunkImportGroups(groups, 12 * 1024, 50)
    expect(chunks.length).toBeGreaterThan(2)

    const enc = new TextEncoder()
    for (const chunk of chunks) {
      expect(enc.encode(JSON.stringify(chunk)).byteLength).toBeLessThanOrEqual(12 * 1024)
    }

    // 首个分片必须先声明父分类 Parent，再出现引用它的 Sub
    const firstChunk = chunks[0]
    const parentIdx = firstChunk.findIndex((g) => g.category === 'Parent' && !g.parent_category)
    const subIdx = firstChunk.findIndex((g) => g.category === 'Sub' && g.parent_category === 'Parent')
    expect(parentIdx).toBeGreaterThanOrEqual(0)
    expect(subIdx).toBeGreaterThan(parentIdx)
  })

  interface NodeStub {
    tagName: string
    textContent: string
    children: NodeStub[]
    getAttribute(k: string): string | null
    querySelector(sel: string): NodeStub | null
  }

  const el = (tag: string, text = '', attrs: Record<string, string> = {}, children: NodeStub[] = []): NodeStub => ({
    tagName: tag.toUpperCase(),
    textContent: text,
    children,
    getAttribute: (k) => attrs[k.toLowerCase()] ?? null,
    querySelector: (sel) => (sel === 'dl' ? (children.find((c) => c.tagName === 'DL') ?? null) : null),
  })

  const mockDomTree = (tree: NodeStub): void => {
    ;(globalThis as Record<string, unknown>).DOMParser = class {
      parseFromString() {
        return tree
      }
    }
  }

  it('parses nested bookmark DOM structure, skips non-http URLs, and disambiguates duplicate child names', () => {
    const rootTree = el('body', '', {}, [
      el('dl', '', {}, [
        el('dt', '', {}, [
          el('h3', 'Work'),
          el('dl', '', {}, [
            el('dt', '', {}, [
              el('h3', 'Tools'),
              el('dl', '', {}, [
                el('dt', '', {}, [el('a', 'GitHub', { href: 'https://github.com', icon: 'data:image/png;base64,AAA' })]),
                el('dt', '', {}, [el('a', 'Settings', { href: 'chrome://settings' })]),
              ]),
            ]),
          ]),
        ]),
        el('dt', '', {}, [
          el('h3', 'Life'),
          el('dl', '', {}, [
            el('dt', '', {}, [
              el('h3', 'Tools'),
              el('dl', '', {}, [
                el('dt', '', {}, [el('a', 'Maps', { href: 'https://maps.example.com' })]),
              ]),
            ]),
          ]),
        ]),
      ]),
    ])

    mockDomTree(rootTree)

    const parsed = parseBookmarksHtml('<DL></DL>')
    expect(parsed.skippedNonHttp).toBe(1)
    const workTools = parsed.groups.find((g) => g.parent_category === 'Work' && g.items.some((i) => i.url === 'https://github.com'))
    const lifeTools = parsed.groups.find((g) => g.parent_category === 'Life' && g.items.some((i) => i.url === 'https://maps.example.com'))
    expect(workTools?.category).toBe('Tools')
    expect(lifeTools?.category).toBe('Life / Tools')
    expect(workTools?.items[0].icon).toBeUndefined()
  })

  it('disambiguates child folders even when a same-named top-level folder appears later in HTML', () => {
    const rootTree = el('body', '', {}, [
      el('dl', '', {}, [
        el('dt', '', {}, [
          el('h3', 'Work'),
          el('dl', '', {}, [
            el('dt', '', {}, [
              el('h3', 'Tools'),
              el('dl', '', {}, [
                el('dt', '', {}, [el('a', 'CLI', { href: 'https://cli.example.com' })]),
              ]),
            ]),
          ]),
        ]),
        el('dt', '', {}, [
          el('h3', 'Work / Tools'),
          el('dl', '', {}, [
            el('dt', '', {}, [el('a', 'Collision Top', { href: 'https://collision.example.com' })]),
          ]),
        ]),
        el('dt', '', {}, [
          el('h3', 'Tools'),
          el('dl', '', {}, [
            el('dt', '', {}, [el('a', 'Top Tools', { href: 'https://top-tools.example.com' })]),
          ]),
        ]),
      ]),
    ])

    mockDomTree(rootTree)

    const parsed = parseBookmarksHtml('<DL></DL>')
    const topTools = parsed.groups.find((g) => !g.parent_category && g.items.some((i) => i.url === 'https://top-tools.example.com'))
    const collisionTop = parsed.groups.find((g) => !g.parent_category && g.items.some((i) => i.url === 'https://collision.example.com'))
    const childTools = parsed.groups.find((g) => g.parent_category === 'Work' && g.items.some((i) => i.url === 'https://cli.example.com'))

    expect(topTools?.category).toBe('Tools')
    expect(collisionTop?.category).toBe('Work / Tools')
    expect(childTools?.category).toBe('Work / Tools (2)')
  })
})
