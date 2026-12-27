/**
 * src/client/render.ts - 导航栏、卡片网格、Dock、主题与背景渲染
 */
import type { DockActions, Link } from './types'
import { $, $$, escapeHtml, sanitizeCssUrl } from './dom'
import { getClientIconSrc, LAZY_PLACEHOLDER, loadVisibleLazyImages } from './icons'
import { navState, runtime } from './state'

let subDropdownBound = false

export function buildCategoryOptionsHtml(selectedId?: number): string {
  const cats = navState.data.filter((c) => c.id !== -1)
  let html = ''
  cats.forEach((c) => {
    html +=
      '<option value="' +
      c.id +
      '"' +
      (c.id === selectedId ? ' selected' : '') +
      '>' +
      escapeHtml(c.title) +
      '</option>'
    c.children?.forEach((ch) => {
      html +=
        '<option value="' +
        ch.id +
        '"' +
        (ch.id === selectedId ? ' selected' : '') +
        '>└ ' +
        escapeHtml(ch.title) +
        '</option>'
    })
  })
  return html
}

export function bindSubDropdownHover(scroll: HTMLElement | null, container: HTMLElement | null): void {
  if (!scroll || !container || subDropdownBound) return
  subDropdownBound = true

  const canHover =
    typeof window.matchMedia === 'function'
      ? window.matchMedia('(hover: hover) and (pointer: fine)').matches
      : !('ontouchstart' in window)
  const hasTouch = 'ontouchstart' in window || navigator.maxTouchPoints > 0
  let lastPointerType = ''
  let hideTimer: ReturnType<typeof setTimeout> | undefined
  let activeDropdownIdx = -1

  function showDropdown(tabIdx: number): void {
    clearTimeout(hideTimer)
    activeDropdownIdx = tabIdx
    container!.querySelectorAll<HTMLElement>('.sub-dropdown').forEach((dd) => {
      const show = dd.dataset.parentIdx === String(tabIdx)
      dd.classList.toggle('sub-dropdown-visible', show)
      if (show) {
        const tab = scroll!.querySelectorAll<HTMLElement>('.nav-tab')[tabIdx]
        if (tab) {
          const tabRect = tab.getBoundingClientRect()
          const contRect = container!.getBoundingClientRect()
          const ddWidth = dd.offsetWidth
          const tabCenter = tabRect.left + tabRect.width / 2 - contRect.left
          const minLeft = ddWidth / 2 + 8
          const maxLeft = contRect.width - ddWidth / 2 - 8
          dd.style.left = Math.max(minLeft, Math.min(maxLeft, tabCenter)) + 'px'
        }
      }
    })
  }

  function hideAll(): void {
    hideTimer = setTimeout(() => {
      activeDropdownIdx = -1
      container!.querySelectorAll('.sub-dropdown').forEach((dd) => {
        dd.classList.remove('sub-dropdown-visible')
      })
    }, 150)
  }

  function hideAllImmediate(): void {
    clearTimeout(hideTimer)
    activeDropdownIdx = -1
    container!.querySelectorAll('.sub-dropdown').forEach((dd) => {
      dd.classList.remove('sub-dropdown-visible')
    })
  }

  if (canHover) {
    scroll.addEventListener(
      'mouseenter',
      (e) => {
        const tab = (e.target as Element | null)?.closest<HTMLElement>('.nav-tab')
        if (tab && tab.dataset.hasChildren) {
          showDropdown(parseInt(tab.dataset.idx || '', 10))
        } else if (tab) {
          hideAllImmediate()
        }
      },
      true
    )
    scroll.addEventListener('mouseleave', hideAll)
    container.addEventListener('mouseenter', () => {
      clearTimeout(hideTimer)
    })
    container.addEventListener('mouseleave', hideAll)
  }

  if (!canHover || hasTouch) {
    scroll.addEventListener('pointerdown', (e) => {
      lastPointerType = (e as PointerEvent).pointerType || ''
    })
    scroll.addEventListener('click', (e) => {
      if (canHover && lastPointerType !== 'touch' && lastPointerType !== 'pen') return
      const tab = (e.target as Element | null)?.closest<HTMLElement>('.nav-tab')
      if (tab && tab.dataset.hasChildren) {
        const idx = parseInt(tab.dataset.idx || '', 10)
        if (activeDropdownIdx === idx) {
          hideAllImmediate()
        } else {
          showDropdown(idx)
        }
      } else {
        hideAllImmediate()
      }
    })
    document.addEventListener('click', (e) => {
      const target = e.target as Element | null
      if (!target?.closest('#nav-scroll') && !target?.closest('#sub-dropdown-container')) {
        hideAllImmediate()
      }
    })
  }
}

export function renderNav(): void {
  const scroll = $('#nav-scroll')
  if (!scroll) return
  scroll.className = 'flex gap-7 px-6 overflow-x-auto scrollbar-hide max-w-full'
  scroll.innerHTML = navState.data
    .map((cat, i) => {
      const active = i === runtime.currentCatIdx
      const hasChildren = Boolean(cat.children && cat.children.length > 0)
      return (
        '<button type="button" class="nav-tab whitespace-nowrap text-base font-medium transition-all duration-200 border-b-2 pb-1.5 px-1 ' +
        (active
          ? 'text-primary border-primary opacity-100'
          : 'text-base-content/60 border-transparent opacity-70 hover:opacity-100 hover:text-base-content') +
        '" data-cat-id="' +
        cat.id +
        '" data-idx="' +
        i +
        '"' +
        (hasChildren ? ' data-has-children="1"' : '') +
        '>' +
        escapeHtml(cat.title) +
        '</button>'
      )
    })
    .join('')

  const dropdownContainer = $('#sub-dropdown-container')
  if (!dropdownContainer) return
  dropdownContainer.innerHTML = ''
  navState.data.forEach((cat, i) => {
    if (!cat.children || cat.children.length === 0) return
    const dd = document.createElement('div')
    dd.className = 'sub-dropdown'
    dd.dataset.parentIdx = String(i)
    dd.innerHTML = cat.children
      .map(
        (ch) =>
          '<button type="button" class="sub-dropdown-item' +
          (runtime.currentSubId === ch.id ? ' sub-dropdown-active' : '') +
          '" data-sub-id="' +
          ch.id +
          '">' +
          escapeHtml(ch.title) +
          '</button>'
      )
      .join('')
    dropdownContainer.appendChild(dd)
  })

  bindSubDropdownHover(scroll, dropdownContainer)
}

export function linkCardHtml(link: Link, isLazy = false): string {
  const { iconSrc, originalIcon, isInline } = getClientIconSrc(link)
  const shouldLazy = isLazy && !isInline
  const adminBtns = runtime.isAdmin
    ? '<div class="link-card-actions absolute top-1.5 right-1.5 opacity-0 group-hover:opacity-100 transition-opacity flex gap-0.5">' +
      '<button type="button" class="btn btn-ghost btn-xs btn-circle edit-link-btn text-xs" data-link-id="' +
      link.id +
      '">✏️</button>' +
      '<button type="button" class="btn btn-ghost btn-xs btn-circle delete-link-btn text-xs" data-link-id="' +
      link.id +
      '">🗑️</button></div>'
    : ''
  const desc = link.description ? escapeHtml(link.description) : ''
  const tooltipCls = desc ? ' tooltip tooltip-top' : ''
  const tooltipAttr = desc ? ' data-tip="' + desc + '"' : ''
  const imgAttrs = shouldLazy
    ? 'src="' + LAZY_PLACEHOLDER + '" data-src="' + escapeHtml(iconSrc) + '" loading="lazy"'
    : 'src="' + escapeHtml(iconSrc) + '"' + (isInline ? '' : ' loading="lazy"')
  const originalAttr = originalIcon ? ' data-original-icon="' + escapeHtml(originalIcon) + '"' : ''

  return (
    '<a href="' +
    escapeHtml(link.url) +
    '" target="_blank" rel="noopener noreferrer" ' +
    'class="link-card glass-card rounded-3xl p-4 flex flex-col items-center justify-center gap-3 group cursor-pointer no-underline relative aspect-square' +
    tooltipCls +
    '" ' +
    tooltipAttr +
    'data-link-id="' +
    link.id +
    '" data-cat-id="' +
    link.category_id +
    '" data-title="' +
    escapeHtml(link.title) +
    '" data-url="' +
    escapeHtml(link.url) +
    '">' +
    adminBtns +
    '<div class="w-14 h-14 flex items-center justify-center flex-shrink-0">' +
    '<img ' +
    imgAttrs +
    ' alt="" class="w-10 h-10 object-contain"' +
    originalAttr +
    '></div>' +
    '<div class="text-xs font-medium text-center text-base-content/80 truncate w-full leading-tight">' +
    (link.is_private ? '🔒 ' : '') +
    escapeHtml(link.title) +
    '</div>' +
    '</a>'
  )
}

export function renderGrid(): void {
  const container = $('#link-sections')
  if (!container) return
  container.innerHTML =
    navState.data
      .map((cat, i) => {
        const hidden = i !== runtime.currentCatIdx ? 'hidden' : ''
        const hasChildren = Boolean(cat.children && cat.children.length > 0)
        const isCatActive = i === runtime.currentCatIdx
        const showParent = !runtime.currentSubId || !hasChildren

        let gridsHtml =
          '<div id="grid-' +
          cat.id +
          '" class="sub-grid grid grid-cols-3 sm:grid-cols-4 md:grid-cols-5 lg:grid-cols-6 xl:grid-cols-8 gap-3' +
          (showParent ? '' : ' hidden') +
          '" data-sub-id="' +
          cat.id +
          '">' +
          cat.items.map((link) => linkCardHtml(link, !isCatActive || !showParent)).join('') +
          '</div>'

        if (hasChildren && cat.children) {
          gridsHtml += cat.children
            .map((ch) => {
              const isSubActive = isCatActive && runtime.currentSubId === ch.id
              return (
                '<div id="grid-' +
                ch.id +
                '" class="sub-grid grid grid-cols-3 sm:grid-cols-4 md:grid-cols-5 lg:grid-cols-6 xl:grid-cols-8 gap-3' +
                (isSubActive ? '' : ' hidden') +
                '" data-sub-id="' +
                ch.id +
                '">' +
                ch.items.map((link) => linkCardHtml(link, !isSubActive)).join('') +
                '</div>'
              )
            })
            .join('')
        }

        let emptyMsgs = ''
        if (cat.items.length === 0) {
          emptyMsgs +=
            '<div class="text-center text-base-content/30 py-16 text-sm grid-empty-msg' +
            (showParent ? '' : ' hidden') +
            '" data-sub-id="' +
            cat.id +
            '">暂无链接</div>'
        }
        if (hasChildren && cat.children) {
          emptyMsgs += cat.children
            .map((ch) => {
              if (ch.items.length > 0) return ''
              return (
                '<div id="empty-' +
                ch.id +
                '" class="text-center text-base-content/30 py-16 text-sm grid-empty-msg' +
                (runtime.currentSubId === ch.id ? '' : ' hidden') +
                '" data-sub-id="' +
                ch.id +
                '">暂无链接</div>'
              )
            })
            .join('')
        }

        return (
          '<section class="cat-section ' +
          hidden +
          '" data-cat-id="' +
          cat.id +
          '">' +
          gridsHtml +
          emptyMsgs +
          '</section>'
        )
      })
      .join('') +
    '<section id="search-results" class="hidden"><div id="search-results-grid" class="grid grid-cols-3 sm:grid-cols-4 md:grid-cols-5 lg:grid-cols-6 xl:grid-cols-8 gap-3"></div>' +
    '<div id="search-empty" class="text-center text-base-content/30 py-16 text-sm hidden">未找到匹配的链接</div></section>'

  loadVisibleLazyImages(container.querySelector('.cat-section:not(.hidden)'))
}

export function initDock(actions: DockActions): void {
  $('#btn-login')?.addEventListener('click', actions.onLogin)
  $('#btn-add-link')?.addEventListener('click', actions.onAddLink)
  $('#btn-add-cat')?.addEventListener('click', actions.onAddCat)
  $('#btn-toggle-sort')?.addEventListener('click', actions.onToggleSort)
  $('#btn-batch-mode')?.addEventListener('click', actions.onToggleBatch)
  $('#btn-settings')?.addEventListener('click', actions.onSettings)
  $('#btn-logs')?.addEventListener('click', actions.onLogs)
  $('#btn-logout')?.addEventListener('click', actions.onLogout)
  $('#btn-theme-toggle')?.addEventListener('click', actions.onToggleTheme)

  updateThemeIcons(document.documentElement.getAttribute('data-theme') || 'dark')
}

export function renderAll(): void {
  renderNav()
  renderGrid()
}

export function applyBackground(url: string): void {
  const safeUrl = sanitizeCssUrl(url)
  let bgEl = document.querySelector<HTMLElement>('.bg-image-layer')
  if (safeUrl) {
    if (!bgEl) {
      bgEl = document.createElement('div')
      bgEl.className = 'bg-image-layer fixed inset-0 z-[-2] bg-cover bg-center bg-no-repeat pointer-events-none'
      document.body.insertBefore(bgEl, document.body.firstChild)
    }
    bgEl.style.backgroundImage = "url('" + safeUrl + "')"
    document.body.classList.remove('bg-base-300')
    document.body.classList.add('bg-transparent')
  } else {
    bgEl?.remove()
    document.body.classList.remove('bg-transparent')
    document.body.classList.add('bg-base-300')
  }
}

export function updateThemeIcons(theme: string): void {
  $('#icon-moon')?.classList.toggle('hidden', theme === 'light')
  $('#icon-sun')?.classList.toggle('hidden', theme === 'dark')
}

export function initTheme(): void {
  const saved = localStorage.getItem('nav_theme') || 'dark'
  document.documentElement.setAttribute('data-theme', saved)
  updateThemeIcons(saved)
}

export function toggleTheme(): void {
  const current = document.documentElement.getAttribute('data-theme')
  const next = current === 'dark' ? 'light' : 'dark'
  document.documentElement.setAttribute('data-theme', next)
  localStorage.setItem('nav_theme', next)
  updateThemeIcons(next)
}
