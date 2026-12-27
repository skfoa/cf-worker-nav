/**
 * src/client/refresh.ts - 数据热重载与重绘协调
 */
import type { DataResponse } from './types'
import { api } from './api'
import { renderAll } from './render'
import { disableSort, enableSort } from './sort'
import { navState, runtime } from './state'

let afterReloadHook: (() => void) | null = null
let searchRefreshHook: (() => void) | null = null

export function setAfterReloadHook(onAfterReload?: () => void): void {
  afterReloadHook = onAfterReload ?? null
}

export function setSearchRefreshHook(onSearchRefresh?: () => void): void {
  searchRefreshHook = onSearchRefresh ?? null
}

export async function reloadData(): Promise<void> {
  try {
    const fullData = await api<DataResponse>('/api/data')
    const prevCatId = navState.data[runtime.currentCatIdx]?.id
    navState.data = fullData.nav
    if (fullData.config) {
      navState.config = fullData.config
    }
    if (prevCatId !== undefined) {
      const matchedIdx = navState.data.findIndex((cat) => cat.id === prevCatId)
      runtime.currentCatIdx = matchedIdx !== -1 ? matchedIdx : 0
    } else if (runtime.currentCatIdx >= navState.data.length) {
      runtime.currentCatIdx = 0
    }
    if (runtime.currentSubId != null) {
      const curCat = navState.data[runtime.currentCatIdx]
      const hasSub = Boolean(curCat?.children?.some((ch) => ch.id === runtime.currentSubId))
      if (!hasSub) runtime.currentSubId = null
    }
    renderAll()
    searchRefreshHook?.()
    if (runtime.sortMode) {
      disableSort()
      enableSort()
    }
    afterReloadHook?.()
  } catch {
    /* silent: api() handles auth reload */
  }
}

