import fs from 'node:fs'
import vm from 'node:vm'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { escapeHtml, sanitizeCssUrl } from '../../src/client/dom'
import { applyImageFallback, buildLetterAvatarDataUrl, getClientIconSrc, initImageErrorFallback, LETTER_ICON_TOKEN } from '../../src/client/icons'

const origWindow = (globalThis as Record<string, unknown>).window
const origDocument = (globalThis as Record<string, unknown>).document
const origHTMLImageElement = (globalThis as Record<string, unknown>).HTMLImageElement
const origLocalStorage = (globalThis as Record<string, unknown>).localStorage
const origEvent = (globalThis as Record<string, unknown>).Event
const origFetch = globalThis.fetch
const origNavigatorDesc = Object.getOwnPropertyDescriptor(globalThis, 'navigator')

afterEach(() => {
  ;(globalThis as Record<string, unknown>).window = origWindow
  ;(globalThis as Record<string, unknown>).document = origDocument
  ;(globalThis as Record<string, unknown>).HTMLImageElement = origHTMLImageElement
  ;(globalThis as Record<string, unknown>).localStorage = origLocalStorage
  ;(globalThis as Record<string, unknown>).Event = origEvent
  globalThis.fetch = origFetch
  if (origNavigatorDesc) {
    Object.defineProperty(globalThis, 'navigator', origNavigatorDesc)
  }
})

describe('Client DOM & Icon fallback', () => {
  it('escapes HTML and sanitizes CSS background URLs', () => {
    ;(globalThis as Record<string, unknown>).window = { location: { origin: 'https://nav.test' } }
    expect(escapeHtml(`<a "'&>`)).toBe('&lt;a &quot;&#039;&amp;&gt;')
    expect(sanitizeCssUrl("https://a.com/x(1)'y z.jpg")).toBe('https://a.com/x%281%29%27y%20z.jpg')
    expect(sanitizeCssUrl('javascript:alert(1)')).toBe('')
    expect(sanitizeCssUrl('not-a-url')).toBe('')
    expect(sanitizeCssUrl('/relative/bg.png')).toBe('')
  })

  it('builds safe letter avatar SVG and respects data-original-icon before SVG fallback', () => {
    const svgUrl = buildLetterAvatarDataUrl('<Bad&Title>')
    const decoded = decodeURIComponent(svgUrl.replace('data:image/svg+xml,', ''))
    expect(decoded).toContain('>&lt;</text></svg>')

    const attrs = new Map<string, string>([['data-original-icon', 'https://direct.example.com/icon.png']])
    const img = {
      src: '/api/icon?url=x',
      dataset: {} as Record<string, string>,
      getAttribute: (k: string) => attrs.get(k) ?? null,
      removeAttribute: (k: string) => {
        attrs.delete(k)
      },
      closest: () => ({ getAttribute: () => '<Bad&Title>' }),
    } as unknown as HTMLImageElement

    applyImageFallback(img)
    expect(img.src).toBe('https://direct.example.com/icon.png')

    applyImageFallback(img)
    expect(img.src.startsWith('data:image/svg+xml,')).toBe(true)
    expect(decodeURIComponent(img.src)).toContain('>&lt;</text></svg>')
  })

  it('resolves letter-icon marker and non-domain hosts directly to inline SVG without /api/icon', () => {
    const letterRes = getClientIconSrc({ title: '自建服务', url: 'https://app.demo.example', icon: LETTER_ICON_TOKEN })
    expect(letterRes.isInline).toBe(true)
    expect(letterRes.iconSrc.startsWith('data:image/svg+xml,')).toBe(true)
    expect(decodeURIComponent(letterRes.iconSrc)).toContain('>自</text></svg>')

    const upperRes = getClientIconSrc({ title: 'Panel', url: 'https://panel.demo.example', icon: ' LETTER ' })
    expect(upperRes.isInline).toBe(true)
    expect(decodeURIComponent(upperRes.iconSrc)).toContain('>P</text></svg>')

    const ipRes = getClientIconSrc({ title: 'Router', url: 'http://192.168.1.1:8080' })
    expect(ipRes.isInline).toBe(true)
    expect(ipRes.iconSrc.startsWith('data:image/svg+xml,')).toBe(true)

    const localRes = getClientIconSrc({ title: 'Dev', url: 'http://localhost:3000' })
    expect(localRes.isInline).toBe(true)

    const normalRes = getClientIconSrc({ title: 'GitHub', url: 'https://github.com' })
    expect(normalRes.isInline).toBe(false)
    expect(normalRes.iconSrc).toBe('/api/icon?domain=github.com')

    const customWithDomain = getClientIconSrc({
      title: 'YesCaptcha',
      url: 'https://yescaptcha.com',
      icon: 'https://yescaptcha.com/old.png',
    })
    expect(customWithDomain.isInline).toBe(false)
    expect(customWithDomain.originalIcon).toBe('https://yescaptcha.com/old.png')
    expect(customWithDomain.iconSrc).toBe(
      '/api/icon?url=https%3A%2F%2Fyescaptcha.com%2Fold.png&domain=yescaptcha.com'
    )

    const customOnIp = getClientIconSrc({
      title: 'NAS',
      url: 'http://192.168.1.2',
      icon: 'https://cdn.example.com/nas.png',
    })
    expect(customOnIp.isInline).toBe(false)
    expect(customOnIp.originalIcon).toBe('https://cdn.example.com/nas.png')
    expect(customOnIp.iconSrc).toBe('/api/icon?url=https%3A%2F%2Fcdn.example.com%2Fnas.png')

    // 标题以代理对 Emoji 开头时不得因 charAt(0) 拆断高位代理导致 encodeURIComponent 抛 URIError
    const emojiRes = getClientIconSrc({ title: '🚀 面板', url: 'https://app.demo.example', icon: LETTER_ICON_TOKEN })
    expect(emojiRes.isInline).toBe(true)
    expect(decodeURIComponent(emojiRes.iconSrc)).toContain('>🚀</text></svg>')

    // 确认静态 favicon 文件格式正确：favicon.ico 为真实二进制 ICO，icon-192.png 为真实 PNG，favicon.svg 为矢量 SVG
    const ico = fs.readFileSync('public/favicon.ico')
    expect(ico.subarray(0, 4).toString('hex')).toBe('00000100')
    const png = fs.readFileSync('public/icon-192.png')
    expect(png.subarray(0, 8).toString('hex')).toBe('89504e470d0a1a0a')
    const svg = fs.readFileSync('public/favicon.svg', 'utf8')
    expect(svg.trimStart().startsWith('<svg')).toBe(true)
  })

  it('repairs early-failed SSR images during initImageErrorFallback without touching lazy placeholders', () => {
    class MockImage {
      src = ''
      complete = true
      naturalWidth = 0
      dataset: Record<string, string> = {}
      private attrs = new Map<string, string>()
      private cardTitle: string
      constructor(title: string, lazy = false) {
        this.cardTitle = title
        if (lazy) this.attrs.set('data-src', '/api/icon?domain=lazy.com')
      }
      getAttribute(k: string) {
        return this.attrs.get(k) ?? null
      }
      removeAttribute(k: string) {
        this.attrs.delete(k)
      }
      closest() {
        return { getAttribute: () => this.cardTitle }
      }
    }

    const failedSsrImg = new MockImage('GitHub', false)
    const lazyImg = new MockImage('LazySite', true)
    let captureListener: ((e: { target: unknown }) => void) | null = null

    ;(globalThis as Record<string, unknown>).HTMLImageElement = MockImage
    ;(globalThis as Record<string, unknown>).document = {
      addEventListener: (_type: string, fn: (e: { target: unknown }) => void, useCapture?: boolean) => {
        if (useCapture) captureListener = fn
      },
      querySelectorAll: (sel: string) => (sel === '.link-card img:not([data-src])' ? [failedSsrImg] : [failedSsrImg, lazyImg]),
    }

    initImageErrorFallback()
    expect(failedSsrImg.src.startsWith('data:image/svg+xml,')).toBe(true)
    expect(decodeURIComponent(failedSsrImg.src)).toContain('>G</text>')
    expect(lazyImg.src).toBe('')
    expect(captureListener).not.toBeNull()
  })

  it('executes compiled public/client.min.js cleanly in a minimal DOM sandbox', () => {
    const bundle = fs.readFileSync('public/client.min.js', 'utf8')
    const mkEl = () => ({
      innerHTML: '',
      className: '',
      textContent: '',
      style: {},
      dataset: {},
      value: '',
      open: false,
      querySelector: () => null,
      querySelectorAll: () => [],
      appendChild() {},
      remove() {},
      addEventListener() {},
      close() {},
      classList: { toggle() {}, add() {}, remove() {} },
    })
    const existingDock = { ...mkEl(), remove: vi.fn() }
    const sandbox = {
      console,
      URL,
      encodeURIComponent,
      decodeURIComponent,
      JSON,
      Date,
      Math,
      Number,
      String,
      Array,
      parseInt,
      isNaN,
      setTimeout,
      clearTimeout,
      Event: class {},
      navigator: { maxTouchPoints: 0 },
      localStorage: { getItem: () => null, setItem() {} },
      document: {
        documentElement: { setAttribute() {}, getAttribute: () => 'dark' },
        body: { insertBefore() {}, appendChild() {}, firstChild: null, classList: { remove() {}, add() {} } },
        querySelector: (sel: string) => (sel === '.floating-dock' ? existingDock : mkEl()),
        querySelectorAll: () => [],
        getElementById: () => null,
        createElement: () => mkEl(),
        head: { appendChild() {} },
        addEventListener() {},
      },
      window: {
        location: { origin: 'https://nav.test', pathname: '/', search: '', reload() {} },
        __NAV_STATE__: { data: [], config: { title: 'Nav', bg_image: '' }, isRoot: false, isAdmin: false },
      },
      fetch: async () => new Response('{}'),
    }
    expect(() => vm.runInNewContext(bundle, sandbox, { filename: 'public/client.min.js' })).not.toThrow()
    expect(existingDock.remove).not.toHaveBeenCalled()
  })

  it('sets raw title on textContent in showLinkActionModal without double-escaping', async () => {
    const modalTitle = { textContent: '', style: {} as Record<string, string> }
    const modalBody = { innerHTML: '' }
    const modalBox = { style: {} as Record<string, string> }
    const appModal = { open: false, showModal() { this.open = true }, close() { this.open = false } }

    ;(globalThis as Record<string, unknown>).window = {
      location: { origin: 'https://nav.test', pathname: '/admin', search: '' },
      __NAV_STATE__: { data: [], config: {}, isRoot: true, isAdmin: true },
    }
    ;(globalThis as Record<string, unknown>).document = {
      querySelector: (sel: string) => {
        if (sel === '#app-modal') return appModal
        if (sel === '#app-modal .modal-box') return modalBox
        if (sel === '#modal-title') return modalTitle
        if (sel === '#modal-body') return modalBody
        return null
      },
      querySelectorAll: () => [],
    }

    const { showLinkActionModal } = await import('../../src/client/modals')
    showLinkActionModal({
      id: 1,
      category_id: 1,
      title: 'Q&A <Dev>',
      url: 'https://example.com',
      description: '',
      icon: '',
      sort_order: 0,
      is_private: 0,
      visits: 0,
      created_at: 1,
      updated_at: 1,
    })
    expect(modalTitle.textContent).toBe('Q&A <Dev>')
  })

  it('ignores contextmenu edit on virtual category id === -1 while opening edit modal for real categories', async () => {
    const listeners: Record<string, Array<(e: unknown) => void>> = {}
    const modalTitle = { textContent: '', style: {} as Record<string, string> }
    const modalBody = { innerHTML: '' }
    const modalBox = { style: {} as Record<string, string> }
    const appModal = { open: false, showModal() { this.open = true }, close() { this.open = false } }

    ;(globalThis as Record<string, unknown>).window = {
      location: { origin: 'https://nav.test', pathname: '/admin', search: '' },
      __NAV_STATE__: { data: [], config: {}, isRoot: true, isAdmin: true },
    }
    ;(globalThis as Record<string, unknown>).localStorage = { getItem: () => null, setItem() {} }
    ;(globalThis as Record<string, unknown>).document = {
      activeElement: null,
      addEventListener: (type: string, fn: (e: unknown) => void) => {
        ;(listeners[type] ||= []).push(fn)
      },
      querySelector: (sel: string) => {
        if (sel === '#app-modal') return appModal
        if (sel === '#app-modal .modal-box') return modalBox
        if (sel === '#modal-title') return modalTitle
        if (sel === '#modal-body') return modalBody
        return null
      },
      querySelectorAll: () => [],
    }

    const { navState, runtime } = await import('../../src/client/state')
    const { initEvents } = await import('../../src/client/events')
    navState.data = [
      { id: -1, title: '🔥 常用推荐', sort_order: -1, is_private: 0, created_at: 1, updated_at: 1, items: [] },
      { id: 1, title: '开发', sort_order: 0, is_private: 0, created_at: 1, updated_at: 1, items: [] },
    ]
    runtime.isAdmin = true

    initEvents()

    const virtualTab = { dataset: { idx: '0' }, closest: (s: string) => (s === '.nav-tab' ? virtualTab : null) }
    ;(listeners.contextmenu || []).forEach((fn) => fn({ target: virtualTab, preventDefault() {} }))
    expect(appModal.open).toBe(false)

    const realTab = { dataset: { idx: '1' }, closest: (s: string) => (s === '.nav-tab' ? realTab : null) }
    ;(listeners.contextmenu || []).forEach((fn) => fn({ target: realTab, preventDefault() {} }))
    expect(appModal.open).toBe(true)
    expect(modalTitle.textContent).toBe('编辑分类')
  })

  it('runs local search synchronously on Enter within 200ms debounce and opens fresh match instead of stale card', async () => {
    const docListeners: Record<string, Array<(e: unknown) => void>> = {}
    const inputListeners: Record<string, Array<(this: unknown, e: unknown) => void>> = {}
    let staleClicked = false
    let freshCardClicked = false
    const staleCard = { href: 'https://stale.example.com', click() { staleClicked = true } }
    const freshCard = { href: 'https://github.com', click() { freshCardClicked = true } }

    let gridHtml = '<a class="link-card" href="https://stale.example.com"></a>'
    const searchGrid = {
      get innerHTML() {
        return gridHtml
      },
      set innerHTML(val: string) {
        gridHtml = val
      },
      querySelector: (sel: string) => {
        if (!sel.includes('.link-card')) return null
        return gridHtml.includes('https://github.com') ? freshCard : staleCard
      },
    }
    const searchResults = { classList: { add() {}, remove() {}, toggle() {} } }
    const searchEmpty = { classList: { add() {}, remove() {}, toggle() {} } }
    const searchClear = { classList: { add() {}, remove() {}, toggle() {} }, addEventListener() {} }
    const searchInput = {
      tagName: 'INPUT',
      value: '',
      placeholder: '',
      dataset: {} as Record<string, string>,
      addEventListener: (type: string, fn: (this: unknown, e: unknown) => void) => {
        ;(inputListeners[type] ||= []).push(fn)
      },
      dispatchEvent(ev: { type: string }) {
        ;(inputListeners[ev.type] || []).forEach((fn) => fn.call(searchInput, ev))
      },
      focus() {},
      select() {},
      blur() {},
    }

    const tabListeners: Record<string, Array<(this: unknown, e: unknown) => void>> = {}
    const localTab = {
      dataset: { engine: 'local', url: '' },
      className: '',
      addEventListener: (type: string, fn: (this: unknown, e: unknown) => void) => {
        ;(tabListeners[type] ||= []).push(fn)
      },
    }

    ;(globalThis as Record<string, unknown>).Event = class {
      type: string
      constructor(type: string) {
        this.type = type
      }
    }
    ;(globalThis as Record<string, unknown>).localStorage = {
      getItem: (k: string) => (k === 'nav_engine' ? 'local' : null),
      setItem() {},
    }
    ;(globalThis as Record<string, unknown>).window = {
      location: { origin: 'https://nav.test', pathname: '/', search: '' },
      __NAV_STATE__: { data: [], config: {}, isRoot: false, isAdmin: false },
      open() {},
    }
    ;(globalThis as Record<string, unknown>).document = {
      activeElement: searchInput,
      addEventListener: (type: string, fn: (e: unknown) => void) => {
        ;(docListeners[type] ||= []).push(fn)
      },
      querySelector: (sel: string) => {
        if (sel === '#search-input') return searchInput
        if (sel === '#search-results') return searchResults
        if (sel === '#search-results-grid') return searchGrid
        if (sel === '#search-results-grid .link-card') {
          return gridHtml.includes('https://github.com') ? freshCard : staleCard
        }
        if (sel === '#search-empty') return searchEmpty
        if (sel === '#search-clear') return searchClear
        return null
      },
      querySelectorAll: (sel: string) => {
        if (sel === '.search-engine-tab') return [localTab]
        return []
      },
    }

    const { navState, runtime } = await import('../../src/client/state')
    const { initEvents, initSearchEngines } = await import('../../src/client/events')
    navState.data = [
      {
        id: 1,
        title: '开发',
        sort_order: 0,
        is_private: 0,
        created_at: 1,
        updated_at: 1,
        items: [
          {
            id: 10,
            category_id: 1,
            title: 'GitHub',
            url: 'https://github.com',
            description: 'code',
            icon: '',
            sort_order: 0,
            is_private: 0,
            visits: 0,
            created_at: 1,
            updated_at: 1,
          },
        ],
      },
    ]
    runtime.isAdmin = false
    runtime.batchMode = false

    initSearchEngines()
    ;(tabListeners.click || []).forEach((fn) => fn.call(localTab, {}))
    initEvents()

    searchInput.value = 'github'
    searchInput.dispatchEvent(new Event('input'))

    let stopped = false
    const keyEv = {
      key: 'Enter',
      preventDefault() {},
      stopPropagation() {
        stopped = true
      },
    }
    ;(inputListeners.keydown || []).forEach((fn) => fn.call(searchInput, keyEv))
    if (!stopped) {
      ;(docListeners.keydown || []).forEach((fn) => fn(keyEv))
    }

    expect(staleClicked).toBe(false)
    expect(searchGrid.innerHTML).toContain('https://github.com')
    expect(freshCardClicked).toBe(true)
  })

  it('loads lazy images only for the visible .sub-grid during renderGrid', async () => {
    const makeImg = (dataSrc: string) => {
      const attrs = new Map<string, string>([['data-src', dataSrc]])
      return {
        src: 'data:placeholder',
        attrs,
        getAttribute: (k: string) => attrs.get(k) ?? null,
        removeAttribute: (k: string) => {
          attrs.delete(k)
        },
      }
    }

    const parentImg = makeImg('/api/icon?domain=parent.example.com')
    const hiddenChildImg = makeImg('/api/icon?domain=child.example.com')
    const visibleSubGrid = {
      querySelectorAll: (sel: string) => (sel === 'img[data-src]' ? [parentImg] : []),
    }
    const activeSection = {
      querySelector: (sel: string) => (sel === '.sub-grid:not(.hidden)' ? visibleSubGrid : null),
      querySelectorAll: (sel: string) => (sel === 'img[data-src]' ? [parentImg, hiddenChildImg] : []),
    }
    const linkSections = {
      innerHTML: '',
      querySelector: (sel: string) => (sel === '.cat-section:not(.hidden)' ? activeSection : null),
    }

    ;(globalThis as Record<string, unknown>).window = {
      location: { origin: 'https://nav.test', pathname: '/', search: '' },
      __NAV_STATE__: { data: [], config: {}, isRoot: false, isAdmin: false },
    }
    ;(globalThis as Record<string, unknown>).document = {
      querySelector: (sel: string) => (sel === '#link-sections' ? linkSections : null),
      querySelectorAll: () => [],
    }

    const { navState, runtime } = await import('../../src/client/state')
    const { renderGrid } = await import('../../src/client/render')
    navState.data = [
      {
        id: 1,
        title: 'Parent',
        sort_order: 0,
        is_private: 0,
        created_at: 1,
        updated_at: 1,
        items: [
          {
            id: 1,
            category_id: 1,
            title: 'ParentLink',
            url: 'https://parent.example.com',
            description: '',
            icon: '',
            sort_order: 0,
            is_private: 0,
            visits: 0,
            created_at: 1,
            updated_at: 1,
          },
        ],
        children: [
          {
            id: 2,
            parent_id: 1,
            title: 'Child',
            sort_order: 1,
            is_private: 0,
            created_at: 1,
            updated_at: 1,
            items: [
              {
                id: 2,
                category_id: 2,
                title: 'ChildLink',
                url: 'https://child.example.com',
                description: '',
                icon: '',
                sort_order: 0,
                is_private: 0,
                visits: 0,
                created_at: 1,
                updated_at: 1,
              },
            ],
          },
        ],
      },
    ]
    runtime.currentCatIdx = 0
    runtime.currentSubId = null

    renderGrid()
    expect(parentImg.src).toBe('/api/icon?domain=parent.example.com')
    expect(parentImg.attrs.has('data-src')).toBe(false)
    expect(hiddenChildImg.src).toBe('data:placeholder')
    expect(hiddenChildImg.attrs.get('data-src')).toBe('/api/icon?domain=child.example.com')
  })

  it('preserves selected target category in batch bar when toggling card selection', async () => {
    let batchBarEl: { id: string; className: string; innerHTML: string; remove(): void } | null = null
    const selectedCountEl = { textContent: '0' }
    let targetCatValue = '1'
    const targetCatEl = {
      get value() {
        return targetCatValue
      },
      set value(v: string) {
        targetCatValue = v
      },
    }

    ;(globalThis as Record<string, unknown>).window = {
      location: { origin: 'https://nav.test', pathname: '/admin', search: '' },
      __NAV_STATE__: { data: [], config: {}, isRoot: true, isAdmin: true },
    }
    ;(globalThis as Record<string, unknown>).document = {
      body: {
        appendChild(el: { id: string; className: string; innerHTML: string; remove(): void }) {
          batchBarEl = el
          if (el.innerHTML.includes('batch-target-cat')) {
            targetCatValue = '1'
          }
          const match = el.innerHTML.match(/batch-selected-count[^>]*>(\d+)</)
          if (match) selectedCountEl.textContent = match[1]
        },
      },
      createElement: () => ({
        id: '',
        className: '',
        innerHTML: '',
        textContent: '',
        style: {},
        remove() {
          if (this === batchBarEl) batchBarEl = null
        },
        appendChild() {},
        addEventListener() {},
      }),
      querySelector: (sel: string) => {
        if (sel === '#batch-action-bar') return batchBarEl
        if (sel === '#batch-selected-count') return selectedCountEl
        if (sel === '#batch-target-cat') return targetCatEl
        if (sel === '#toast-container') return { appendChild() {} }
        return null
      },
      querySelectorAll: () => [],
    }

    const { navState, runtime } = await import('../../src/client/state')
    const { toggleBatchMode, toggleCardSelection } = await import('../../src/client/batch')
    navState.data = [
      {
        id: 1,
        title: 'Cat1',
        sort_order: 0,
        is_private: 0,
        created_at: 1,
        updated_at: 1,
        items: [
          {
            id: 10,
            category_id: 1,
            title: 'A',
            url: 'https://a.example.com',
            description: '',
            icon: '',
            sort_order: 0,
            is_private: 0,
            visits: 0,
            created_at: 1,
            updated_at: 1,
          },
        ],
      },
      { id: 2, title: 'Cat2', sort_order: 1, is_private: 0, created_at: 1, updated_at: 1, items: [] },
    ]
    runtime.isAdmin = true
    runtime.batchMode = false
    runtime.selectedLinkIds.clear()

    toggleBatchMode()
    targetCatValue = '2'
    toggleCardSelection(10)

    expect(targetCatValue).toBe('2')
    expect(selectedCountEl.textContent).toBe('1')
  })

  it('refuses to enter sort mode when SortableJS is not loaded yet', async () => {
    const toasts: string[] = []
    ;(globalThis as Record<string, unknown>).window = {
      location: { origin: 'https://nav.test', pathname: '/admin', search: '' },
      __NAV_STATE__: { data: [], config: {}, isRoot: true, isAdmin: true },
      Sortable: undefined,
    }
    ;(globalThis as Record<string, unknown>).document = {
      head: { appendChild() {} },
      getElementById: () => null,
      createElement: () => ({ id: '', src: '', className: '', textContent: '' }),
      querySelector: (sel: string) =>
        sel === '#toast-container' ? { appendChild: (el: { textContent: string }) => toasts.push(el.textContent) } : null,
      querySelectorAll: () => [],
    }

    const { navState, runtime } = await import('../../src/client/state')
    const { toggleSortMode } = await import('../../src/client/sort')
    navState.data = [{ id: 1, title: 'Cat', sort_order: 0, is_private: 0, created_at: 1, updated_at: 1, items: [] }]
    runtime.sortMode = false

    toggleSortMode()
    expect(runtime.sortMode).toBe(false)
    expect(toasts[toasts.length - 1] || '').toContain('加载中')
  })

  it('binds mouse hover dropdown on touchscreen laptops (hover: hover & pointer: fine with maxTouchPoints > 0)', async () => {
    vi.resetModules()
    const scrollEvents: string[] = []
    const scroll = {
      addEventListener: (type: string) => {
        scrollEvents.push(type)
      },
      querySelectorAll: () => [],
    }
    const container = {
      addEventListener() {},
      querySelectorAll: () => [],
    }

    ;(globalThis as Record<string, unknown>).window = {
      location: { origin: 'https://nav.test', pathname: '/', search: '' },
      ontouchstart: null,
      matchMedia: () => ({ matches: true }),
      __NAV_STATE__: { data: [], config: {}, isRoot: false, isAdmin: false },
    }
    Object.defineProperty(globalThis, 'navigator', {
      value: { maxTouchPoints: 5 },
      configurable: true,
    })
    ;(globalThis as Record<string, unknown>).document = {
      addEventListener() {},
      querySelector: () => null,
      querySelectorAll: () => [],
    }

    const { bindSubDropdownHover } = await import('../../src/client/render')
    bindSubDropdownHover(scroll as unknown as HTMLElement, container as unknown as HTMLElement)
    expect(scrollEvents).toContain('mouseenter')
  })

  it('reloads matching card icon immediately with cache-busting query after #btn-purge-icon succeeds', async () => {
    const purgeHandlers: Array<(this: unknown) => Promise<void>> = []
    const purgeBtn = {
      disabled: false,
      textContent: '🔄 刷新图标缓存',
      dataset: { domain: 'example.com', iconUrl: '' },
      addEventListener: (_type: string, fn: (this: unknown) => Promise<void>) => {
        purgeHandlers.push(fn)
      },
    }
    const img = {
      src: 'https://nav.test/api/icon?domain=example.com',
      dataset: { fallbackApplied: '1' } as Record<string, string>,
      getAttribute: () => '/api/icon?domain=example.com',
      removeAttribute() {},
    }
    const fallbackImg = {
      src: 'data:image/svg+xml,%3Csvg%20xmlns%3D%22http%3A%2F%2Fwww.w3.org%2F2000%2Fsvg%22%3E%3C%2Fsvg%3E',
      dataset: { fallbackApplied: '1' } as Record<string, string>,
      getAttribute: () => 'data:image/svg+xml,%3Csvg%20xmlns%3D%22http%3A%2F%2Fwww.w3.org%2F2000%2Fsvg%22%3E%3C%2Fsvg%3E',
      removeAttribute() {},
    }
    const modalTitle = { textContent: '', style: {} as Record<string, string> }
    const modalBody = { innerHTML: '' }
    const modalBox = { style: {} as Record<string, string> }
    const appModal = { open: false, showModal() { this.open = true }, close() { this.open = false } }

    globalThis.fetch = vi.fn(async () => new Response(JSON.stringify({ success: true }), { status: 200 })) as typeof fetch
    ;(globalThis as Record<string, unknown>).window = {
      location: { origin: 'https://nav.test', pathname: '/admin', search: '' },
      __NAV_STATE__: { data: [], config: {}, isRoot: true, isAdmin: true },
    }
    ;(globalThis as Record<string, unknown>).document = {
      createElement: () => ({ className: '', textContent: '', remove() {} }),
      querySelector: (sel: string) => {
        if (sel === '#app-modal') return appModal
        if (sel === '#app-modal .modal-box') return modalBox
        if (sel === '#modal-title') return modalTitle
        if (sel === '#modal-body') return modalBody
        if (sel === '#btn-purge-icon') return purgeBtn
        if (sel === '#toast-container') return { appendChild() {} }
        return null
      },
      querySelectorAll: (sel: string) => (sel === '.link-card[data-link-id="1"] img' ? [img, fallbackImg] : []),
    }

    const { showEditLinkModal } = await import('../../src/client/modals')
    showEditLinkModal({
      id: 1,
      category_id: 1,
      title: 'Example',
      url: 'https://example.com',
      description: '',
      icon: '',
      sort_order: 0,
      is_private: 0,
      visits: 0,
      created_at: 1,
      updated_at: 1,
    })

    await purgeHandlers[0]?.call(purgeBtn)
    expect(img.src).toMatch(/^\/api\/icon\?domain=example\.com&t=\d+$/)
    expect(img.dataset.fallbackApplied).toBeUndefined()
    expect(fallbackImg.src).toMatch(/^\/api\/icon\?domain=example\.com&t=\d+$/)
    expect(fallbackImg.dataset.fallbackApplied).toBeUndefined()
  })

  it('keeps renderNav attributes aligned with Navbar.tsx and disables link form submit button while submitting', async () => {
    const navScroll = { innerHTML: '', className: '', addEventListener() {}, querySelectorAll: () => [] }
    const subContainer = { innerHTML: '', appendChild() {}, addEventListener() {}, querySelectorAll: () => [] }

    const origInput = (globalThis as Record<string, unknown>).HTMLInputElement
    const origSelect = (globalThis as Record<string, unknown>).HTMLSelectElement
    const origTextArea = (globalThis as Record<string, unknown>).HTMLTextAreaElement
    class MockInput {
      value = '1'
      checked = false
      disabled = false
      placeholder = ''
      addEventListener() {}
    }
    ;(globalThis as Record<string, unknown>).HTMLInputElement = MockInput
    ;(globalThis as Record<string, unknown>).HTMLSelectElement = class {}
    ;(globalThis as Record<string, unknown>).HTMLTextAreaElement = class {}

    const submitHandlers: Array<(e: unknown) => Promise<void>> = []
    const submitBtn = { disabled: false, textContent: '添加链接' }
    const linkForm = {
      elements: {
        namedItem: () => new MockInput(),
      },
      addEventListener: (type: string, fn: (e: unknown) => Promise<void>) => {
        if (type === 'submit') submitHandlers.push(fn)
      },
      querySelector: (sel: string) => (sel === 'button[type="submit"]' ? submitBtn : null),
    }

    let resolvePost!: (res: Response) => void
    const pendingPost = new Promise<Response>((resolve) => {
      resolvePost = resolve
    })
    const fetchMock = vi.fn((url: RequestInfo | URL) => {
      if (String(url) === '/api/link') return pendingPost
      return Promise.resolve(new Response(JSON.stringify({ nav: [], config: {} }), { status: 200 }))
    })
    globalThis.fetch = fetchMock as typeof fetch

    const modalTitle = { textContent: '', style: {} as Record<string, string> }
    const modalBody = { innerHTML: '' }
    const modalBox = { style: {} as Record<string, string> }
    const appModal = { open: false, showModal() { this.open = true }, close() { this.open = false } }

    ;(globalThis as Record<string, unknown>).window = {
      location: { origin: 'https://nav.test', pathname: '/admin', search: '' },
      __NAV_STATE__: { data: [], config: {}, isRoot: true, isAdmin: true },
    }
    ;(globalThis as Record<string, unknown>).document = {
      createElement: () => ({ className: '', innerHTML: '', textContent: '', dataset: {}, remove() {} }),
      querySelector: (sel: string) => {
        if (sel === '#nav-scroll') return navScroll
        if (sel === '#sub-dropdown-container') return subContainer
        if (sel === '#app-modal') return appModal
        if (sel === '#app-modal .modal-box') return modalBox
        if (sel === '#modal-title') return modalTitle
        if (sel === '#modal-body') return modalBody
        if (sel === '#link-form') return linkForm
        if (sel === '#toast-container') return { appendChild() {} }
        return null
      },
      querySelectorAll: () => [],
    }

    try {
      const { navState, runtime } = await import('../../src/client/state')
      const { renderNav } = await import('../../src/client/render')
      const { showAddLinkModal } = await import('../../src/client/modals')

      navState.data = [
        { id: 7, title: 'Tools', sort_order: 0, is_private: 0, created_at: 1, updated_at: 1, items: [] },
        { id: 8, title: 'Docs', sort_order: 1, is_private: 0, created_at: 1, updated_at: 1, items: [] },
      ]
      runtime.currentCatIdx = 0
      renderNav()
      expect(navScroll.innerHTML).toContain('data-cat-id="7"')
      expect(navScroll.innerHTML).toContain('data-cat-id="8"')
      expect(navScroll.innerHTML).toContain('hover:text-base-content')

      showAddLinkModal()
      const p1 = submitHandlers[0]?.({ preventDefault() {}, currentTarget: linkForm })
      expect(submitBtn.disabled).toBe(true)
      const p2 = submitHandlers[0]?.({ preventDefault() {}, currentTarget: linkForm })
      const linkCalls = fetchMock.mock.calls.filter((c) => String(c[0]) === '/api/link')
      expect(linkCalls).toHaveLength(1)

      resolvePost(new Response(JSON.stringify({ success: true }), { status: 200 }))
      await Promise.all([p1, p2])
      expect(submitBtn.disabled).toBe(false)
    } finally {
      ;(globalThis as Record<string, unknown>).HTMLInputElement = origInput
      ;(globalThis as Record<string, unknown>).HTMLSelectElement = origSelect
      ;(globalThis as Record<string, unknown>).HTMLTextAreaElement = origTextArea
    }
  })
})

describe('Client interaction & state regression guards', () => {
  const mkLink = (id: number, overrides: Record<string, unknown> = {}) => ({
    id,
    category_id: 1,
    title: `Link${id}`,
    url: `https://link-${id}.example.com`,
    description: '',
    icon: '',
    sort_order: 0,
    is_private: 0,
    visits: 0,
    created_at: 1,
    updated_at: 1,
    ...overrides,
  })
  const mkCat = (id: number, title: string, items: ReturnType<typeof mkLink>[] = [], extra: Record<string, unknown> = {}) => ({
    id,
    title,
    sort_order: 0,
    is_private: 0,
    created_at: 1,
    updated_at: 1,
    items,
    ...extra,
  })
  const mkClassList = (initial: string[] = []) => {
    const set = new Set(initial)
    return {
      add: (...cls: string[]) => cls.forEach((c) => set.add(c)),
      remove: (...cls: string[]) => cls.forEach((c) => set.delete(c)),
      toggle: (c: string, force?: boolean) => {
        const on = force === undefined ? !set.has(c) : force
        if (on) set.add(c)
        else set.delete(c)
        return on
      },
      contains: (c: string) => set.has(c),
    }
  }
  const mkCard = (id: number) => {
    const card = {
      dataset: { linkId: String(id) },
      closest: (sel: string) =>
        sel.split(',').some((s) => s.trim() === '.link-card' || s.trim() === '.link-card[data-link-id]') ? card : null,
    }
    return card
  }
  const mkEventBus = () => {
    const capture: Record<string, Array<{ fn: (e: unknown) => void; opts?: unknown }>> = {}
    const bubble: Record<string, Array<{ fn: (e: unknown) => void; opts?: unknown }>> = {}
    return {
      capture,
      bubble,
      addEventListener: (type: string, fn: (e: unknown) => void, opts?: unknown) => {
        const isCap = opts === true || Boolean((opts as { capture?: boolean } | undefined)?.capture)
        ;(isCap ? capture : bubble)[type] ||= []
        ;(isCap ? capture : bubble)[type].push({ fn, opts })
      },
      dispatch: (type: string, target: unknown) => {
        const ev = {
          target,
          defaultPrevented: false,
          stopped: false,
          preventDefault() {
            this.defaultPrevented = true
          },
          stopPropagation() {
            this.stopped = true
          },
        }
        for (const entry of capture[type] || []) {
          entry.fn(ev)
          if (ev.stopped) return ev
        }
        for (const entry of bubble[type] || []) entry.fn(ev)
        return ev
      },
    }
  }
  const mkStorage = (init: Record<string, string> = {}) => {
    const map = new Map(Object.entries(init))
    return {
      getItem: (k: string) => map.get(k) ?? null,
      setItem: (k: string, v: string) => void map.set(k, String(v)),
    }
  }
  const mkSpecDialog = () => ({
    open: false,
    showModal() {
      if (this.open) throw Object.assign(new Error('already open'), { name: 'InvalidStateError' })
      this.open = true
    },
    close() {
      this.open = false
    },
  })
  const setupGlobals = (doc: Record<string, unknown>, storage: Record<string, string> = {}) => {
    ;(globalThis as Record<string, unknown>).localStorage = mkStorage(storage)
    ;(globalThis as Record<string, unknown>).window = {
      location: { origin: 'https://nav.test', pathname: '/admin', search: '' },
      __NAV_STATE__: { data: [], config: {}, isRoot: true, isAdmin: true },
    }
    ;(globalThis as Record<string, unknown>).document = doc
  }

  it('uses passive touchstart, preserves modal clicks, and suppresses trailing long-press clicks even after >= 900ms', async () => {
    vi.resetModules()
    const origNow = Date.now
    const origST = globalThis.setTimeout
    const origCT = globalThis.clearTimeout
    let now = 10000
    Date.now = () => now
    const timers = new Map<number, { fn: () => void; ms: number }>()
    let tid = 1
    globalThis.setTimeout = ((fn: () => void, ms?: number) => {
      const id = tid++
      timers.set(id, { fn, ms: ms ?? 0 })
      return id as unknown as ReturnType<typeof setTimeout>
    }) as typeof setTimeout
    globalThis.clearTimeout = ((id?: ReturnType<typeof setTimeout>) => {
      if (id !== undefined) timers.delete(id as unknown as number)
    }) as typeof clearTimeout

    const visitBodies: string[] = []
    globalThis.fetch = vi.fn(async (url: RequestInfo | URL, opts?: RequestInit) => {
      if (String(url) === '/api/visit') visitBodies.push(String(opts?.body || ''))
      return new Response(JSON.stringify({ status: 'ok' }), { status: 200 })
    }) as typeof fetch
    const bus = mkEventBus()
    setupGlobals({ activeElement: null, addEventListener: bus.addEventListener, querySelector: () => null, querySelectorAll: () => [] })

    const fireLongPress = () => {
      const entry = Array.from(timers.entries()).find(([, t]) => t.ms === 500)
      if (!entry) throw new Error('expected 500ms long-press timer')
      timers.delete(entry[0])
      entry[1].fn()
    }

    try {
      const { navState, runtime } = await import('../../src/client/state')
      const { initEvents } = await import('../../src/client/events')
      const { bindVisitTracking, clearVisitCooldown } = await import('../../src/client/visit')
      navState.data = [mkCat(1, 'Cat', [mkLink(10), mkLink(11)])]
      runtime.isAdmin = true
      runtime.batchMode = false
      runtime.sortMode = false

      initEvents()
      bindVisitTracking()
      expect(bus.bubble.touchstart?.[0]?.opts).toEqual({ passive: true })

      const cardA = mkCard(10)
      const cardB = mkCard(11)

      // Hold >= 900ms with micro touchmove + modal button click before lifting finger
      now = 10000
      bus.dispatch('touchstart', cardA)
      now = 10500
      fireLongPress()
      expect(bus.dispatch('click', { id: 'act-edit', closest: () => null }).stopped).toBe(false)
      now = 10700
      bus.dispatch('touchmove', cardA)
      now = 10950
      bus.dispatch('touchend', cardA)
      now = 11000
      const held = bus.dispatch('click', cardA)
      expect(held.defaultPrevented).toBe(true)
      expect(held.stopped).toBe(true)
      expect(visitBodies).toHaveLength(0)

      // Clicking a different card right after long-press is not swallowed
      now = 15000
      bus.dispatch('touchstart', cardA)
      now = 15500
      fireLongPress()
      now = 15600
      bus.dispatch('touchend', cardA)
      now = 15700
      expect(bus.dispatch('click', cardB).defaultPrevented).toBe(false)
      expect(visitBodies).toEqual([JSON.stringify({ id: 11 })])

      // Short tap (< 500ms) records visit
      visitBodies.length = 0
      clearVisitCooldown(10)
      now = 20000
      bus.dispatch('touchstart', cardA)
      now = 20120
      bus.dispatch('touchend', cardA)
      now = 20140
      bus.dispatch('click', cardA)
      expect(visitBodies).toEqual([JSON.stringify({ id: 10 })])

      // touchcancel suppresses trailing click, then expires after 600ms
      visitBodies.length = 0
      clearVisitCooldown(10)
      now = 30000
      bus.dispatch('touchstart', cardA)
      now = 30500
      fireLongPress()
      now = 30800
      bus.dispatch('touchcancel', cardA)
      now = 30850
      expect(bus.dispatch('click', cardA).defaultPrevented).toBe(true)
      expect(visitBodies).toHaveLength(0)
      now = 31500
      expect(bus.dispatch('click', cardA).defaultPrevented).toBe(false)
      expect(visitBodies).toEqual([JSON.stringify({ id: 10 })])
    } finally {
      Date.now = origNow
      globalThis.setTimeout = origST
      globalThis.clearTimeout = origCT
    }
  })

  it('guards .link-card-actions container and blocks card navigation in sort mode while keeping edit working', async () => {
    vi.resetModules()
    const visitBodies: string[] = []
    globalThis.fetch = vi.fn(async (url: RequestInfo | URL, opts?: RequestInit) => {
      if (String(url) === '/api/visit') visitBodies.push(String(opts?.body || ''))
      return new Response(JSON.stringify({ status: 'ok' }), { status: 200 })
    }) as typeof fetch

    const appModal = mkSpecDialog()
    const modalTitle = { textContent: '', style: {} as Record<string, string> }
    const bus = mkEventBus()
    setupGlobals({
      activeElement: null,
      addEventListener: bus.addEventListener,
      querySelector: (sel: string) => {
        if (sel === '#app-modal') return appModal
        if (sel === '#app-modal .modal-box') return { style: {} }
        if (sel === '#modal-title') return modalTitle
        if (sel === '#modal-body') return { innerHTML: '' }
        return null
      },
      querySelectorAll: () => [],
    })

    const { LinkCard } = await import('../../src/components/LinkCard')
    const { linkCardHtml } = await import('../../src/client/render')
    const { navState, runtime } = await import('../../src/client/state')
    const { initEvents } = await import('../../src/client/events')
    const { bindVisitTracking } = await import('../../src/client/visit')

    const link = mkLink(42, { title: 'Example', url: 'https://example.com' })
    navState.data = [mkCat(1, 'Cat', [link])]
    runtime.isAdmin = true
    runtime.batchMode = false
    runtime.sortMode = false

    expect(String(LinkCard({ link, isAdmin: true }))).toContain('link-card-actions')
    expect(linkCardHtml(link)).toContain('link-card-actions')

    initEvents()
    bindVisitTracking()

    const card = mkCard(42)
    const actionsWrapper = {
      closest: (sel: string) => {
        const parts = sel.split(',').map((s) => s.trim())
        if (parts.includes('.link-card-actions')) return actionsWrapper
        return parts.includes('.link-card') ? card : null
      },
    }
    const editBtn = {
      dataset: { linkId: '42' },
      closest: (sel: string) => {
        const parts = sel.split(',').map((s) => s.trim())
        if (parts.includes('.edit-link-btn')) return editBtn
        return parts.includes('.link-card') || parts.includes('.link-card[data-link-id]') ? card : null
      },
    }

    expect(bus.dispatch('click', actionsWrapper).defaultPrevented).toBe(true)
    expect(visitBodies).toHaveLength(0)
    expect(bus.dispatch('click', card).defaultPrevented).toBe(false)
    expect(visitBodies).toEqual([JSON.stringify({ id: 42 })])

    runtime.sortMode = true
    expect(bus.dispatch('click', card).defaultPrevented).toBe(true)
    expect(bus.dispatch('click', editBtn).defaultPrevented).toBe(true)
    expect(appModal.open).toBe(true)
    expect(modalTitle.textContent).toBe('编辑链接')
    runtime.sortMode = false
    expect(bus.dispatch('click', card).defaultPrevented).toBe(false)
  })

  it('syncs in-memory navState visits optimistically across virtual/nested categories and safely rolls back on failure', async () => {
    vi.resetModules()
    const bus = mkEventBus()
    let fetchImpl: () => Promise<Response> = async () => new Response(JSON.stringify({ status: 'ok' }), { status: 200 })
    const fetchMock = vi.fn(() => fetchImpl())
    globalThis.fetch = fetchMock as typeof fetch
    setupGlobals({ addEventListener: bus.addEventListener, querySelector: () => null, querySelectorAll: () => [] })
    const flush = async () => {
      await Promise.resolve()
      await Promise.resolve()
      await new Promise((r) => setTimeout(r, 0))
    }

    const { navState, runtime } = await import('../../src/client/state')
    const { bindVisitTracking, clearVisitCooldown } = await import('../../src/client/visit')

    const link10 = mkLink(10)
    const copy10 = { ...link10 }
    const link20 = mkLink(20, { category_id: 2, visits: 2 })
    navState.data = [
      mkCat(-1, '🔥 常用推荐', [copy10], { sort_order: -999, is_private: 1 }),
      mkCat(1, 'Parent', [link10], { children: [mkCat(2, 'Child', [link20], { parent_id: 1 })] }),
    ]
    runtime.isAdmin = false
    runtime.batchMode = false
    runtime.sortMode = false
    bindVisitTracking()

    bus.dispatch('click', mkCard(10))
    expect(fetchMock).not.toHaveBeenCalled()
    expect(link10.visits).toBe(0)
    expect(copy10.visits).toBe(0)
    expect(localStorage.getItem('nav_visit_ts')).toBeNull()

    runtime.isAdmin = true
    bus.dispatch('click', mkCard(10))
    expect(fetchMock).toHaveBeenCalledWith(
      '/api/visit',
      expect.objectContaining({
        method: 'POST',
        credentials: 'include',
        body: JSON.stringify({ id: 10 }),
      })
    )
    expect(link10.visits).toBe(1)
    expect(copy10.visits).toBe(1)
    await flush()
    expect(link10.visits).toBe(1)
    expect(copy10.visits).toBe(1)

    fetchImpl = async () => new Response('err', { status: 500 })
    bus.dispatch('click', mkCard(20))
    expect(link20.visits).toBe(3)
    await flush()
    expect(link20.visits).toBe(2)

    clearVisitCooldown(20)
    let rejectDeferred!: (err: Error) => void
    fetchImpl = () => new Promise<Response>((_, rej) => (rejectDeferred = rej))
    bus.dispatch('click', mkCard(20))
    expect(link20.visits).toBe(3)
    const fresh20 = { ...link20, visits: 9 }
    navState.data = [mkCat(1, 'Fresh', [fresh20])]
    rejectDeferred(new Error('network down'))
    await flush()
    expect(fresh20.visits).toBe(9)
  })

  it('guards showModal on already-open dialogs across action->edit, category edit, logs pagination, and sysAlert', async () => {
    vi.resetModules()
    const appModal = mkSpecDialog()
    const sysModal = mkSpecDialog()
    const modalTitle = { textContent: '', style: {} as Record<string, string> }
    const toasts: string[] = []
    const actEdit: Array<() => void> = []
    const catEdit: Array<(this: unknown) => void> = []
    const logsAll: Array<() => void> = []
    const logsBrief: Array<() => void> = []
    const editFormEvents: string[] = []
    const editCatEvents: string[] = []
    const catEditBtn = { dataset: { catId: '1' }, addEventListener: (_t: string, fn: (this: unknown) => void) => catEdit.push(fn) }

    globalThis.fetch = vi.fn(async () => new Response(JSON.stringify({ logs: [], total: 0 }), { status: 200 })) as typeof fetch
    setupGlobals({
      createElement: () => ({ className: '', textContent: '', remove() {} }),
      querySelector: (sel: string) => {
        if (sel === '#app-modal') return appModal
        if (sel === '#app-modal .modal-box') return { style: {} }
        if (sel === '#modal-title') return modalTitle
        if (sel === '#modal-body') return { innerHTML: '' }
        if (sel === '#sys-modal') return sysModal
        if (sel === '#sys-modal-title' || sel === '#sys-modal-body') return { textContent: '' }
        if (sel === '#sys-modal-cancel') return { classList: mkClassList() }
        if (sel === '#sys-modal-confirm') {
          return { textContent: '', parentNode: { replaceChild: (n: unknown) => n }, cloneNode: () => ({ textContent: '', addEventListener() {} }) }
        }
        if (sel === '#act-edit') return { addEventListener: (_t: string, fn: () => void) => actEdit.push(fn) }
        if (sel === '#edit-form') return { elements: { namedItem: () => null }, querySelector: () => null, addEventListener: (t: string) => editFormEvents.push(t) }
        if (sel === '#edit-cat-form') return { elements: { namedItem: () => null }, addEventListener: (t: string) => editCatEvents.push(t) }
        if (sel === '#btn-logs-all') return { addEventListener: (_t: string, fn: () => void) => logsAll.push(fn) }
        if (sel === '#btn-logs-brief') return { addEventListener: (_t: string, fn: () => void) => logsBrief.push(fn) }
        if (sel === '#toast-container') return { appendChild: (el: { textContent: string }) => toasts.push(el.textContent) }
        return null
      },
      querySelectorAll: (sel: string) => (sel === '.cat-edit-btn' ? [catEditBtn] : []),
    })

    const { navState } = await import('../../src/client/state')
    const { showAddCatModal, showLinkActionModal, showLogsModal } = await import('../../src/client/modals')
    const { sysAlert } = await import('../../src/client/dom')
    navState.data = [mkCat(1, 'Tools')]

    showLinkActionModal(mkLink(10))
    expect(() => actEdit[0]?.()).not.toThrow()
    expect(modalTitle.textContent).toBe('编辑链接')
    expect(editFormEvents).toContain('submit')

    appModal.close()
    showAddCatModal()
    expect(() => catEdit[0]?.call(catEditBtn)).not.toThrow()
    expect(modalTitle.textContent).toBe('编辑分类')
    expect(editCatEvents).toContain('submit')

    appModal.close()
    await showLogsModal(1, 5)
    logsAll[0]?.()
    await Promise.resolve()
    await new Promise((r) => setTimeout(r, 0))
    expect(toasts.some((t) => t.includes('获取日志失败'))).toBe(false)
    expect(logsBrief.length).toBeGreaterThan(0)

    sysAlert('first')
    expect(() => sysAlert('second')).not.toThrow()
  })

  it('preserves active category by ID in reloadData when hot tab appears or categories are reordered/removed', async () => {
    vi.resetModules()
    let nextNav: unknown[] = []
    globalThis.fetch = vi.fn(async () => new Response(JSON.stringify({ nav: nextNav, config: {} }), { status: 200 })) as typeof fetch
    setupGlobals({ querySelector: () => null, querySelectorAll: () => [] })

    const { navState, runtime } = await import('../../src/client/state')
    const { reloadData } = await import('../../src/client/refresh')

    const home = mkCat(1, 'Home')
    const container = mkCat(2, 'Container', [], { children: [mkCat(21, 'Sub', [], { parent_id: 2 })] })
    const ai = mkCat(3, 'AI')
    const hot = mkCat(-1, '🔥 常用推荐', [], { sort_order: -999, is_private: 1 })

    navState.data = [home, container, ai]
    runtime.currentCatIdx = 1
    runtime.currentSubId = 21

    nextNav = [hot, home, container, ai]
    await reloadData()
    expect(runtime.currentCatIdx).toBe(2)
    expect(navState.data[runtime.currentCatIdx]?.id).toBe(2)
    expect(runtime.currentSubId).toBe(21)

    nextNav = [ai, home]
    await reloadData()
    expect(runtime.currentCatIdx).toBe(0)
    expect(runtime.currentSubId).toBeNull()
  })

  it('keeps local search synced on same-parent subcategory clicks and reloadData()', async () => {
    vi.resetModules()
    const bus = mkEventBus()
    const catSec0 = { dataset: { catId: '1' }, classList: mkClassList(['hidden']), querySelectorAll: () => [], querySelector: () => null }
    const subBtn = {
      dataset: { subId: '10' },
      classList: mkClassList(),
      closest: (s: string) => {
        const parts = s.split(',').map((p) => p.trim())
        if (parts.includes('.sub-dropdown-item')) return subBtn
        return parts.includes('.sub-dropdown') ? { dataset: { parentIdx: '0' } } : null
      },
    }
    const searchResults = { classList: mkClassList([]) }
    const searchGrid = { innerHTML: '' }
    const searchInput = { value: 'abc', placeholder: '', addEventListener() {} }
    let sectionsHtml = ''
    const linkSections = {
      get innerHTML() {
        return sectionsHtml
      },
      set innerHTML(val: string) {
        sectionsHtml = val
        if (val.includes('id="search-results" class="hidden"')) {
          searchResults.classList.add('hidden')
          searchGrid.innerHTML = ''
        }
      },
      querySelector: () => null,
    }
    let nextNav: unknown[] = []
    globalThis.fetch = vi.fn(async () => new Response(JSON.stringify({ nav: nextNav, config: {} }), { status: 200 })) as typeof fetch
    setupGlobals(
      {
        activeElement: null,
        addEventListener: bus.addEventListener,
        querySelector: (sel: string) => {
          if (sel === '#search-input') return searchInput
          if (sel === '#search-results') return searchResults
          if (sel === '#search-results-grid') return searchGrid
          if (sel === '#search-empty') return { classList: mkClassList(['hidden']) }
          if (sel === '#search-clear') return { classList: mkClassList([]), addEventListener() {} }
          if (sel === '#link-sections') return linkSections
          return null
        },
        querySelectorAll: (sel: string) => {
          if (sel === '.cat-section') return [catSec0]
          if (sel === '.sub-dropdown-item') return [subBtn]
          if (sel === '.search-engine-tab') return [{ dataset: { engine: 'local', url: '' }, className: '', addEventListener() {} }]
          return []
        },
      },
      { nav_engine: 'local' }
    )

    const { navState, runtime } = await import('../../src/client/state')
    const { initEvents, initSearchEngines } = await import('../../src/client/events')
    const { reloadData } = await import('../../src/client/refresh')

    navState.data = [
      mkCat(1, 'Parent', [mkLink(100, { title: 'Alpha Old', url: 'https://alpha.example.com' })], {
        children: [mkCat(10, 'Sub10', [], { parent_id: 1 })],
      }),
    ]
    runtime.currentCatIdx = 0
    runtime.currentSubId = 10
    runtime.batchMode = false
    runtime.sortMode = false

    initSearchEngines()
    initEvents()

    bus.dispatch('click', subBtn)
    expect(searchResults.classList.contains('hidden')).toBe(true)
    expect(catSec0.classList.contains('hidden')).toBe(false)
    expect(searchInput.value).toBe('')
    expect(runtime.currentSubId).toBe(10)

    searchInput.value = 'alpha'
    searchResults.classList.remove('hidden')
    nextNav = [mkCat(1, 'Parent', [mkLink(100, { title: 'Alpha Updated', url: 'https://alpha.example.com' })], { children: [mkCat(10, 'Sub10', [], { parent_id: 1 })] })]
    await reloadData()
    expect(searchInput.value).toBe('alpha')
    expect(searchResults.classList.contains('hidden')).toBe(false)
    expect(searchGrid.innerHTML).toContain('Alpha Updated')

    searchInput.value = ''
    await reloadData()
    expect(searchResults.classList.contains('hidden')).toBe(true)
  })
})

