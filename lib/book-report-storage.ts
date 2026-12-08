/**
 * 북 리포트(BOOK REPORT) 보관함 데이터 타입 및 IndexedDB 저장소 유틸리티
 * 고해상도 캡쳐 이미지를 용량 걱정 없이 브라우저에 저장합니다.
 */

export interface BookReportItem {
  id: string
  title: string
  reportDate: string // YYYY-MM-DD
  imageDataUrl: string
  completed: boolean
  createdAt: string
}

const DB_NAME = 'dals-kids-book-reports-db'
const STORE_NAME = 'reports'
const DB_VERSION = 1
const FALLBACK_STORAGE_KEY = 'dals-book-reports-fallback'

function openReportDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    if (typeof window === 'undefined' || !('indexedDB' in window)) {
      reject(new Error('IndexedDB not supported'))
      return
    }
    const req = window.indexedDB.open(DB_NAME, DB_VERSION)
    req.onupgradeneeded = () => {
      const db = req.result
      if (!db.objectStoreNames.contains(STORE_NAME)) {
        db.createObjectStore(STORE_NAME, { keyPath: 'id' })
      }
    }
    req.onsuccess = () => resolve(req.result)
    req.onerror = () => reject(req.error || new Error('Failed to open IndexedDB'))
  })
}

function sortReports(items: BookReportItem[]): BookReportItem[] {
  return [...items].sort((a, b) => {
    const dateDiff = b.reportDate.localeCompare(a.reportDate)
    if (dateDiff !== 0) return dateDiff
    return b.createdAt.localeCompare(a.createdAt)
  })
}

export async function loadBookReports(): Promise<BookReportItem[]> {
  try {
    const db = await openReportDb()
    return await new Promise((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, 'readonly')
      const store = tx.objectStore(STORE_NAME)
      const req = store.getAll()
      req.onsuccess = () => {
        const result = Array.isArray(req.result) ? (req.result as BookReportItem[]) : []
        resolve(sortReports(result))
      }
      req.onerror = () => reject(req.error)
    })
  } catch {
    if (typeof window === 'undefined') return []
    try {
      const raw = localStorage.getItem(FALLBACK_STORAGE_KEY)
      if (!raw) return []
      const parsed = JSON.parse(raw)
      return Array.isArray(parsed) ? sortReports(parsed) : []
    } catch {
      return []
    }
  }
}

export async function saveBookReport(item: BookReportItem): Promise<void> {
  try {
    const db = await openReportDb()
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, 'readwrite')
      tx.objectStore(STORE_NAME).put(item)
      tx.oncomplete = () => resolve()
      tx.onerror = () => reject(tx.error)
    })
  } catch {
    if (typeof window === 'undefined') return
    const current = await loadBookReports()
    const next = sortReports([item, ...current.filter(r => r.id !== item.id)])
    localStorage.setItem(FALLBACK_STORAGE_KEY, JSON.stringify(next))
  }
}

export async function deleteBookReport(id: string): Promise<void> {
  try {
    const db = await openReportDb()
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, 'readwrite')
      tx.objectStore(STORE_NAME).delete(id)
      tx.oncomplete = () => resolve()
      tx.onerror = () => reject(tx.error)
    })
  } catch {
    if (typeof window === 'undefined') return
    const current = await loadBookReports()
    const next = current.filter(r => r.id !== id)
    localStorage.setItem(FALLBACK_STORAGE_KEY, JSON.stringify(next))
  }
}

/** 오늘 날짜 YYYY-MM-DD */
export function getTodayDateString(): string {
  const now = new Date()
  const y = now.getFullYear()
  const m = String(now.getMonth() + 1).padStart(2, '0')
  const d = String(now.getDate()).padStart(2, '0')
  return `${y}-${m}-${d}`
}

/** YYYY-MM-DD -> 2026년 12월 7일 (월) 형태로 보기 좋게 포맷 */
export function formatBookReportDate(dateStr: string): string {
  if (!dateStr) return ''
  const parts = dateStr.split('-').map(Number)
  if (parts.length !== 3 || parts.some(isNaN)) return dateStr
  const [y, m, d] = parts
  const dt = new Date(y, m - 1, d)
  const weekdays = ['일', '월', '화', '수', '목', '금', '토']
  const dayLabel = weekdays[dt.getDay()] || ''
  return `${y}.${String(m).padStart(2, '0')}.${String(d).padStart(2, '0')} (${dayLabel})`
}
