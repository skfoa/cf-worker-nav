/**
 * src/client/refresh.ts - 数据热重载与重绘协调
 */
import type { DataResponse } from './types'
import { api } from './api'
import { renderAll } from './render'
import { disableSort, enableSort } from './sort'
import { navState, runtime } from './state'

let afterReloadHook: (() => void) | null = null

export function setAfterReloadHook(onAfterReload?: () => void): void {
  afterReloadHook = onAfterReload ?? null
}

export async function reloadData(): Promise<void> {
  try {
    const fullData = await api<DataResponse>('/api/data')
    navState.data = fullData.nav
    if (fullData.config) {
      navState.config = fullData.config
    }
    if (runtime.currentCatIdx >= navState.data.length) runtime.currentCatIdx = 0
    if (runtime.currentSubId != null) {
      const curCat = navState.data[runtime.currentCatIdx]
      const hasSub = Boolean(curCat?.children?.some((ch) => ch.id === runtime.currentSubId))
      if (!hasSub) runtime.currentSubId = null
    }
    renderAll()
    if (runtime.sortMode) {
      disableSort()
      enableSort()
    }
    afterReloadHook?.()
  } catch {
    /* silent: api() handles auth reload */
  }
}

