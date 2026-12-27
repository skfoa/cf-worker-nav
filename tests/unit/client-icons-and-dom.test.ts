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

  it('uses passive touchstart and does not swallow modal button clicks after mobile long-press', async () => {
    const listeners: Record<string, Array<{ fn: (e: unknown) => void; opts?: unknown }>> = {}
    ;(globalThis as Record<string, unknown>).window = {
      location: { origin: 'https://nav.test', pathname: '/admin', search: '' },
      __NAV_STATE__: { data: [], config: {}, isRoot: true, isAdmin: true },
    }
    ;(globalThis as Record<string, unknown>).localStorage = { getItem: () => null, setItem() {} }
    ;(globalThis as Record<string, unknown>).document = {
      activeElement: null,
      addEventListener: (type: string, fn: (e: unknown) => void, opts?: unknown) => {
        ;(listeners[type] ||= []).push({ fn, opts })
      },
      querySelector: () => null,
      querySelectorAll: () => [],
    }

    const { navState, runtime } = await import('../../src/client/state')
    const { initEvents } = await import('../../src/client/events')
    navState.data = [
      {
        id: 1,
        title: 'Cat',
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
    ]
    runtime.isAdmin = true
    runtime.batchMode = false
    runtime.sortMode = false

    initEvents()

    const touchstartEntry = listeners.touchstart?.[0]
    expect(touchstartEntry?.opts).toEqual({ passive: true })

    const origST = globalThis.setTimeout
    let lpCb: (() => void) | null = null
    globalThis.setTimeout = ((fn: () => void, ms?: number) => {
      if (ms === 500) lpCb = fn
      return 1 as unknown as ReturnType<typeof setTimeout>
    }) as typeof setTimeout
    const fakeCard = { dataset: { linkId: '10' }, closest: (s: string) => (s === '.link-card' ? fakeCard : null) }
    try {
      touchstartEntry?.fn({ target: fakeCard, preventDefault() {} })
      if (lpCb) (lpCb as () => void)()
    } finally {
      globalThis.setTimeout = origST
    }

    const captureClick = listeners.click?.find((entry) => entry.opts === true || (entry.opts as { capture?: boolean })?.capture)
    let modalBtnStopped = false
    captureClick?.fn({
      target: { id: 'act-edit', closest: () => null },
      preventDefault() {},
      stopPropagation() {
        modalBtnStopped = true
      },
    })
    expect(modalBtnStopped).toBe(false)

    // 紧接着长按卡片自身的合成 click 应被拦截
    let cardClickStopped = false
    captureClick?.fn({
      target: fakeCard,
      preventDefault() {},
      stopPropagation() {
        cardClickStopped = true
      },
    })
    expect(cardClickStopped).toBe(true)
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

  it('suppresses trailing click on long-pressed card even after holding >= 900ms without swallowing other cards or short taps', async () => {
    vi.resetModules()
    const origNow = Date.now
    const origSetTimeout = globalThis.setTimeout
    const origClearTimeout = globalThis.clearTimeout

    let now = 10000
    Date.now = () => now
    const timers = new Map<number, { fn: () => void; ms: number }>()
    let nextTimerId = 1
    globalThis.setTimeout = ((fn: () => void, ms?: number) => {
      const id = nextTimerId++
      timers.set(id, { fn, ms: ms ?? 0 })
      return id as unknown as ReturnType<typeof setTimeout>
    }) as typeof setTimeout
    globalThis.clearTimeout = ((id?: ReturnType<typeof setTimeout>) => {
      if (id !== undefined) timers.delete(id as unknown as number)
    }) as typeof clearTimeout

    const captureListeners: Record<string, Array<(e: unknown) => void>> = {}
    const bubbleListeners: Record<string, Array<(e: unknown) => void>> = {}
    const visitCalls: Array<{ url: string; body: string }> = []
    const storage = new Map<string, string>()

    globalThis.fetch = vi.fn(async (url: RequestInfo | URL, opts?: RequestInit) => {
      if (String(url) === '/api/visit') {
        visitCalls.push({ url: String(url), body: String(opts?.body || '') })
      }
      return new Response(JSON.stringify({ status: 'ok' }), { status: 200 })
    }) as typeof fetch
    ;(globalThis as Record<string, unknown>).localStorage = {
      getItem: (k: string) => storage.get(k) ?? null,
      setItem: (k: string, v: string) => {
        storage.set(k, String(v))
      },
    }
    ;(globalThis as Record<string, unknown>).window = {
      location: { origin: 'https://nav.test', pathname: '/admin', search: '' },
      __NAV_STATE__: { data: [], config: {}, isRoot: true, isAdmin: true },
    }
    ;(globalThis as Record<string, unknown>).document = {
      activeElement: null,
      addEventListener: (type: string, fn: (e: unknown) => void, opts?: unknown) => {
        const isCapture = opts === true || Boolean((opts as { capture?: boolean } | undefined)?.capture)
        const bag = isCapture ? captureListeners : bubbleListeners
        ;(bag[type] ||= []).push(fn)
      },
      querySelector: () => null,
      querySelectorAll: () => [],
    }

    const dispatch = (type: string, ev: { target: unknown }) => {
      const event = {
        ...ev,
        defaultPrevented: false,
        stopped: false,
        preventDefault() {
          this.defaultPrevented = true
        },
        stopPropagation() {
          this.stopped = true
        },
      }
      for (const fn of captureListeners[type] || []) {
        fn(event)
        if (event.stopped) return event
      }
      for (const fn of bubbleListeners[type] || []) {
        fn(event)
      }
      return event
    }

    const makeCard = (id: number) => {
      const card = {
        dataset: { linkId: String(id) },
        closest: (sel: string) => (sel.split(',').some((s) => s.trim() === '.link-card') ? card : null),
      }
      return card
    }

    try {
      const { navState, runtime } = await import('../../src/client/state')
      const { initEvents } = await import('../../src/client/events')
      const { bindVisitTracking, clearVisitCooldown } = await import('../../src/client/visit')

      navState.data = [
        {
          id: 1,
          title: 'Cat',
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
            {
              id: 11,
              category_id: 1,
              title: 'B',
              url: 'https://b.example.com',
              description: '',
              icon: '',
              sort_order: 1,
              is_private: 0,
              visits: 0,
              created_at: 1,
              updated_at: 1,
            },
          ],
        },
      ]
      runtime.isAdmin = true
      runtime.batchMode = false
      runtime.sortMode = false

      initEvents()
      bindVisitTracking()

      const cardA = makeCard(10)
      const cardB = makeCard(11)

      const firePendingLongPress = () => {
        const entry = Array.from(timers.entries()).find(([, t]) => t.ms === 500)
        if (!entry) throw new Error('expected 500ms long-press timer')
        timers.delete(entry[0])
        entry[1].fn()
      }

      // Bug case A: hold >= 900ms (500ms timer fires, slight touchmove, lift at 950ms, synthetic click at 1000ms)
      now = 10000
      dispatch('touchstart', { target: cardA })
      now = 10500
      firePendingLongPress()
      now = 10700
      dispatch('touchmove', { target: cardA })
      now = 10950
      dispatch('touchend', { target: cardA })
      now = 11000
      const heldClick = dispatch('click', { target: cardA })
      expect(heldClick.defaultPrevented).toBe(true)
      expect(heldClick.stopped).toBe(true)
      expect(visitCalls).toHaveLength(0)

      // Control 1: clicking a different card immediately after long-pressing cardA is not swallowed
      now = 15000
      dispatch('touchstart', { target: cardA })
      now = 15500
      firePendingLongPress()
      now = 15600
      dispatch('touchend', { target: cardA })
      now = 15700
      const otherClick = dispatch('click', { target: cardB })
      expect(otherClick.defaultPrevented).toBe(false)
      expect(visitCalls).toHaveLength(1)
      expect(visitCalls[0]?.body).toBe(JSON.stringify({ id: 11 }))

      // Control 2: short tap (< 500ms) on cardA still records visit
      visitCalls.length = 0
      clearVisitCooldown(10)
      now = 20000
      dispatch('touchstart', { target: cardA })
      now = 20120
      dispatch('touchend', { target: cardA })
      now = 20140
      dispatch('click', { target: cardA })
      expect(visitCalls).toHaveLength(1)
      expect(visitCalls[0]?.body).toBe(JSON.stringify({ id: 10 }))

      // Control 3: touchcancel after long-press suppresses trailing synthetic click, then expires after 600ms
      visitCalls.length = 0
      clearVisitCooldown(10)
      now = 30000
      dispatch('touchstart', { target: cardA })
      now = 30500
      firePendingLongPress()
      now = 30800
      dispatch('touchcancel', { target: cardA })
      now = 30850
      const canceledTrailingClick = dispatch('click', { target: cardA })
      expect(canceledTrailingClick.defaultPrevented).toBe(true)
      expect(visitCalls).toHaveLength(0)

      now = 31500
      const freshClick = dispatch('click', { target: cardA })
      expect(freshClick.defaultPrevented).toBe(false)
      expect(visitCalls).toHaveLength(1)
      expect(visitCalls[0]?.body).toBe(JSON.stringify({ id: 10 }))
    } finally {
      Date.now = origNow
      globalThis.setTimeout = origSetTimeout
      globalThis.clearTimeout = origClearTimeout
    }
  })

  it('guards .link-card-actions container in both SSR/CSR markup and click/visit handlers', async () => {
    vi.resetModules()
    const captureListeners: Record<string, Array<(e: unknown) => void>> = {}
    const bubbleListeners: Record<string, Array<(e: unknown) => void>> = {}
    const visitCalls: Array<{ url: string; body: string }> = []
    const storage = new Map<string, string>()

    globalThis.fetch = vi.fn(async (url: RequestInfo | URL, opts?: RequestInit) => {
      if (String(url) === '/api/visit') {
        visitCalls.push({ url: String(url), body: String(opts?.body || '') })
      }
      return new Response(JSON.stringify({ status: 'ok' }), { status: 200 })
    }) as typeof fetch
    ;(globalThis as Record<string, unknown>).localStorage = {
      getItem: (k: string) => storage.get(k) ?? null,
      setItem: (k: string, v: string) => {
        storage.set(k, String(v))
      },
    }
    ;(globalThis as Record<string, unknown>).window = {
      location: { origin: 'https://nav.test', pathname: '/admin', search: '' },
      __NAV_STATE__: { data: [], config: {}, isRoot: true, isAdmin: true },
    }
    ;(globalThis as Record<string, unknown>).document = {
      activeElement: null,
      addEventListener: (type: string, fn: (e: unknown) => void, opts?: unknown) => {
        const isCapture = opts === true || Boolean((opts as { capture?: boolean } | undefined)?.capture)
        const bag = isCapture ? captureListeners : bubbleListeners
        ;(bag[type] ||= []).push(fn)
      },
      querySelector: () => null,
      querySelectorAll: () => [],
    }

    const dispatch = (type: string, ev: { target: unknown }) => {
      const event = {
        ...ev,
        defaultPrevented: false,
        stopped: false,
        preventDefault() {
          this.defaultPrevented = true
        },
        stopPropagation() {
          this.stopped = true
        },
      }
      for (const fn of captureListeners[type] || []) {
        fn(event)
        if (event.stopped) return event
      }
      for (const fn of bubbleListeners[type] || []) {
        fn(event)
      }
      return event
    }

    const { LinkCard } = await import('../../src/components/LinkCard')
    const { linkCardHtml } = await import('../../src/client/render')
    const { runtime } = await import('../../src/client/state')
    const { initEvents } = await import('../../src/client/events')
    const { bindVisitTracking } = await import('../../src/client/visit')

    runtime.isAdmin = true
    runtime.batchMode = false
    runtime.sortMode = false

    const sampleLink = {
      id: 42,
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
    }

    expect(String(LinkCard({ link: sampleLink, isAdmin: true }))).toContain('link-card-actions')
    expect(linkCardHtml(sampleLink)).toContain('link-card-actions')

    initEvents()
    bindVisitTracking()

    const card = {
      dataset: { linkId: '42' },
      closest: (sel: string) => (sel.split(',').some((s) => s.trim() === '.link-card') ? card : null),
    }
    const actionsWrapper = {
      dataset: {},
      closest: (sel: string) => {
        const parts = sel.split(',').map((s) => s.trim())
        if (parts.includes('.link-card-actions')) return actionsWrapper
        if (parts.includes('.link-card')) return card
        return null
      },
    }

    const wrapperClick = dispatch('click', { target: actionsWrapper })
    expect(wrapperClick.defaultPrevented).toBe(true)
    expect(visitCalls).toHaveLength(0)

    const cardClick = dispatch('click', { target: card })
    expect(cardClick.defaultPrevented).toBe(false)
    expect(visitCalls).toHaveLength(1)
    expect(visitCalls[0]?.body).toBe(JSON.stringify({ id: 42 }))
  })

  it('syncs in-memory navState visits optimistically across virtual/nested categories and safely rolls back on failure', async () => {
    vi.resetModules()
    const bubbleListeners: Record<string, Array<(e: unknown) => void>> = {}
    const storage = new Map<string, string>()

    let fetchHandler: (url: RequestInfo | URL, opts?: RequestInit) => Promise<Response> = async () =>
      new Response(JSON.stringify({ status: 'ok' }), { status: 200 })
    globalThis.fetch = vi.fn((url: RequestInfo | URL, opts?: RequestInit) => fetchHandler(url, opts)) as typeof fetch
    ;(globalThis as Record<string, unknown>).localStorage = {
      getItem: (k: string) => storage.get(k) ?? null,
      setItem: (k: string, v: string) => {
        storage.set(k, String(v))
      },
    }
    ;(globalThis as Record<string, unknown>).window = {
      location: { origin: 'https://nav.test', pathname: '/admin', search: '' },
      __NAV_STATE__: { data: [], config: {}, isRoot: true, isAdmin: true },
    }
    ;(globalThis as Record<string, unknown>).document = {
      addEventListener: (type: string, fn: (e: unknown) => void) => {
        ;(bubbleListeners[type] ||= []).push(fn)
      },
      querySelector: () => null,
      querySelectorAll: () => [],
    }

    const dispatchClick = (card: unknown) => {
      const event = {
        target: card,
        defaultPrevented: false,
        preventDefault() {
          this.defaultPrevented = true
        },
        stopPropagation() {},
      }
      for (const fn of bubbleListeners.click || []) fn(event)
    }
    const makeCard = (id: number) => {
      const card = {
        dataset: { linkId: String(id) },
        closest: (sel: string) => (sel.split(',').some((s) => s.trim() === '.link-card') ? card : null),
      }
      return card
    }
    const flushMicrotasks = async () => {
      await Promise.resolve()
      await Promise.resolve()
      await new Promise((r) => setTimeout(r, 0))
    }

    const { navState, runtime } = await import('../../src/client/state')
    const { bindVisitTracking, clearVisitCooldown } = await import('../../src/client/visit')

    const link10 = {
      id: 10,
      category_id: 1,
      title: 'Ten',
      url: 'https://ten.example.com',
      description: '',
      icon: '',
      sort_order: 0,
      is_private: 0,
      visits: 0,
      created_at: 1,
      updated_at: 1,
    }
    const copyOfLink10 = { ...link10 }
    const link20 = {
      id: 20,
      category_id: 2,
      title: 'Twenty',
      url: 'https://twenty.example.com',
      description: '',
      icon: '',
      sort_order: 0,
      is_private: 0,
      visits: 2,
      created_at: 1,
      updated_at: 1,
    }

    navState.data = [
      { id: -1, title: '🔥 常用推荐', sort_order: -999, is_private: 1, created_at: 0, updated_at: 0, items: [copyOfLink10] },
      {
        id: 1,
        title: 'Parent',
        sort_order: 0,
        is_private: 0,
        created_at: 1,
        updated_at: 1,
        items: [link10],
        children: [{ id: 2, parent_id: 1, title: 'Child', sort_order: 1, is_private: 0, created_at: 1, updated_at: 1, items: [link20] }],
      },
    ]
    runtime.isAdmin = true
    runtime.batchMode = false
    runtime.sortMode = false
    bindVisitTracking()

    // 1. 200 OK updates both normal and virtual category copies synchronously
    dispatchClick(makeCard(10))
    expect(link10.visits).toBe(1)
    expect(copyOfLink10.visits).toBe(1)
    await flushMicrotasks()
    expect(link10.visits).toBe(1)
    expect(copyOfLink10.visits).toBe(1)

    // 2. Non-OK response increments optimistically then rolls back
    fetchHandler = async () => new Response('err', { status: 500 })
    dispatchClick(makeCard(20))
    expect(link20.visits).toBe(3)
    await flushMicrotasks()
    expect(link20.visits).toBe(2)

    // 3. Deferred rejection after navState.data replacement does not corrupt fresh data
    clearVisitCooldown(20)
    let rejectDeferred!: (err: Error) => void
    fetchHandler = () =>
      new Promise<Response>((_, reject) => {
        rejectDeferred = reject
      })
    dispatchClick(makeCard(20))
    expect(link20.visits).toBe(3)

    const freshLink20 = { ...link20, visits: 9 }
    navState.data = [
      { id: 1, title: 'Fresh', sort_order: 0, is_private: 0, created_at: 1, updated_at: 1, items: [freshLink20] },
    ]
    rejectDeferred(new Error('network down'))
    await flushMicrotasks()
    expect(freshLink20.visits).toBe(9)
  })
})

