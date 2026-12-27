/**
 * src/client/visit.ts - 点击上报（30 分钟同书签去重冷却）
 */
import type { CategoryWithItems } from './types'
import { navState, runtime } from './state'

const VISIT_COOLDOWN_MS = 30 * 60 * 1000
const VISIT_STORAGE_KEY = 'nav_visit_ts'
const memoryVisitMap: Record<number, number> = {}

export function shouldRecordVisit(linkId: number): boolean {
  const now = Date.now()
  try {
    const raw = localStorage.getItem(VISIT_STORAGE_KEY)
    const records: Record<string, number> = raw ? (JSON.parse(raw) as Record<string, number>) : {}
    if (records[linkId] && now - records[linkId] < VISIT_COOLDOWN_MS) {
      return false
    }
    for (const k in records) {
      if (now - records[k] >= VISIT_COOLDOWN_MS) delete records[k]
    }
    records[linkId] = now
    localStorage.setItem(VISIT_STORAGE_KEY, JSON.stringify(records))
    return true
  } catch {
    if (memoryVisitMap[linkId] && now - memoryVisitMap[linkId] < VISIT_COOLDOWN_MS) {
      return false
    }
    memoryVisitMap[linkId] = now
    return true
  }
}

export function clearVisitCooldown(linkId: number): void {
  delete memoryVisitMap[linkId]
  try {
    const raw = localStorage.getItem(VISIT_STORAGE_KEY)
    if (!raw) return
    const records = JSON.parse(raw) as Record<string, number>
    delete records[linkId]
    localStorage.setItem(VISIT_STORAGE_KEY, JSON.stringify(records))
  } catch {
    /* ignore */
  }
}

function adjustLocalLinkVisits(categories: CategoryWithItems[], linkId: number, delta: number): void {
  for (const cat of categories) {
    for (const item of cat.items) {
      if (item.id === linkId) {
        item.visits = Math.max(0, (item.visits || 0) + delta)
      }
    }
    if (cat.children) {
      adjustLocalLinkVisits(cat.children, linkId, delta)
    }
  }
}

export function bindVisitTracking(): void {
  document.addEventListener('click', (e) => {
    if (!runtime.isAdmin || runtime.sortMode || runtime.batchMode || e.defaultPrevented) return
    const target = e.target as Element | null
    if (!target || target.closest('.link-card-actions, .edit-link-btn, .delete-link-btn')) return
    const card = target.closest<HTMLElement>('.link-card')
    if (card?.dataset.linkId) {
      const id = parseInt(card.dataset.linkId, 10)
      if (!Number.isNaN(id) && shouldRecordVisit(id)) {
        const dataSnapshot = navState.data
        adjustLocalLinkVisits(dataSnapshot, id, 1)
        fetch('/api/visit', {
          method: 'POST',
          credentials: 'include',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ id }),
        })
          .then((res) => {
            if (!res.ok && navState.data === dataSnapshot) {
              adjustLocalLinkVisits(dataSnapshot, id, -1)
            }
          })
          .catch(() => {
            if (navState.data === dataSnapshot) {
              adjustLocalLinkVisits(dataSnapshot, id, -1)
            }
          })
      }
    }
  })
}
