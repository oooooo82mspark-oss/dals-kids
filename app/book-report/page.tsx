'use client'

import { useState, useEffect, useCallback, useRef } from 'react'
import Link from 'next/link'
import {
  ArrowLeft,
  Upload,
  Calendar,
  Trash2,
  Check,
  ZoomIn,
  ZoomOut,
  RotateCw,
  X,
  BookOpen,
  Pencil,
  Maximize2,
  Sparkles,
} from 'lucide-react'
import { loadImageElement, isSpreadImage } from '@/lib/grid-worksheet-ocr'
import { extractGeminiText } from '@/lib/gemini-vocab'
import {
  type BookReportItem,
  loadBookReports,
  saveBookReport,
  deleteBookReport,
  getTodayDateString,
  formatBookReportDate,
} from '@/lib/book-report-storage'

type CropRegion = 'right' | 'left' | 'full'

function renderCroppedReportDataUrl(
  img: HTMLImageElement,
  region: CropRegion,
  splitPercent: number,
  rotationDeg: number
): string {
  const natW = img.naturalWidth || img.width
  const natH = img.naturalHeight || img.height

  // 1. 먼저 회전 적용된 임시 캔버스 생성
  const isPerp = rotationDeg % 180 !== 0
  const rotW = isPerp ? natH : natW
  const rotH = isPerp ? natW : natH

  const rotCanvas = document.createElement('canvas')
  rotCanvas.width = rotW
  rotCanvas.height = rotH
  const rCtx = rotCanvas.getContext('2d')
  if (!rCtx) throw new Error('Canvas context unavailable')

  rCtx.save()
  rCtx.translate(rotW / 2, rotH / 2)
  rCtx.rotate((rotationDeg * Math.PI) / 180)
  rCtx.drawImage(img, -natW / 2, -natH / 2, natW, natH)
  rCtx.restore()

  // 2. 영역 크롭 (오른쪽 BOOK REPORT / 왼쪽 / 전체)
  const splitX = Math.round((rotW * splitPercent) / 100)
  let sx = 0
  let sw = rotW
  if (region === 'right') {
    sx = splitX
    sw = Math.max(50, rotW - splitX)
  } else if (region === 'left') {
    sx = 0
    sw = Math.max(50, splitX + Math.round(rotW * 0.04))
  }

  // 공책 받아쓰기 시 글씨가 선명하도록 최대 1500px 고해상도 유지
  const maxDim = 1500
  const scale = Math.min(1.5, maxDim / Math.max(sw, rotH))
  const outW = Math.round(sw * scale)
  const outH = Math.round(rotH * scale)

  const outCanvas = document.createElement('canvas')
  outCanvas.width = outW
  outCanvas.height = outH
  const oCtx = outCanvas.getContext('2d')
  if (!oCtx) throw new Error('Output canvas context unavailable')

  oCtx.imageSmoothingEnabled = true
  oCtx.imageSmoothingQuality = 'high'
  oCtx.drawImage(rotCanvas, sx, 0, sw, rotH, 0, 0, outW, outH)

  return outCanvas.toDataURL('image/jpeg', 0.88)
}

/** Gemini API 키가 등록되어 있으면 크롭된 BOOK REPORT 이미지에서 책 제목과 날짜 자동 추출 */
async function detectBookReportMetadata(dataUrl: string): Promise<{ title?: string; date?: string } | null> {
  if (typeof window === 'undefined') return null
  const apiKey = (localStorage.getItem('dals-gemini-key') || '').trim()
  if (!apiKey) return null

  const keyTag = apiKey.slice(-8)
  const model = localStorage.getItem(`dals-gemini-model-${keyTag}`) || 'gemini-2.5-flash'
  const base64 = dataUrl.split(',')[1]
  if (!base64) return null

  const currentYear = new Date().getFullYear()
  const prompt = `Look at this student BOOK REPORT worksheet photo.
Extract:
1. "title": The book title written as the answer to "What is the title of the book?" (extract ONLY the book title, e.g. "Henry and Mudge Take the Big Test", NOT "The title of the book is...").
2. "date": The handwritten Date at the top right converted to YYYY-MM-DD format (if year is omitted like "12/7", use ${currentYear}; return empty string "" if unreadable or missing).
Return JSON only: {"title": "...", "date": "YYYY-MM-DD"}`

  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), 8000)

  try {
    const genConfig: Record<string, any> = {
      temperature: 0.1,
      responseMimeType: 'application/json',
    }
    if (model.includes('2.5-flash')) {
      genConfig.thinkingConfig = { thinkingBudget: 0 }
    }
    const res = await fetch(
      `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${apiKey}`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        signal: controller.signal,
        body: JSON.stringify({
          contents: [
            {
              parts: [
                { text: prompt },
                { inline_data: { mime_type: 'image/jpeg', data: base64 } },
              ],
            },
          ],
          generationConfig: genConfig,
        }),
      }
    )
    if (!res.ok) return null
    const json = await res.json()
    const rawText = extractGeminiText(json)
    const parsed = JSON.parse(rawText.replace(/```(?:json)?/gi, '').replace(/```/g, '').trim())
    return {
      title: typeof parsed?.title === 'string' ? parsed.title.trim() : undefined,
      date:
        typeof parsed?.date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(parsed.date.trim())
          ? parsed.date.trim()
          : undefined,
    }
  } catch {
    return null
  } finally {
    clearTimeout(timer)
  }
}

export default function BookReportPage() {
  const [reports, setReports] = useState<BookReportItem[]>([])
  const [isLoaded, setIsLoaded] = useState(false)
  const [filterMode, setFilterMode] = useState<'all' | 'pending' | 'completed'>('all')
  const [isDragOver, setIsDragOver] = useState(false)

  // 업로드 미리보기 & 크롭 모달 상태
  const [pendingImg, setPendingImg] = useState<HTMLImageElement | null>(null)
  const [cropRegion, setCropRegion] = useState<CropRegion>('right')
  const [splitPercent, setSplitPercent] = useState(48)
  const [rotationDeg, setRotationDeg] = useState(0)
  const [previewDataUrl, setPreviewDataUrl] = useState('')
  const [draftTitle, setDraftTitle] = useState('')
  const [draftDate, setDraftDate] = useState(getTodayDateString())
  const [isDetectingMeta, setIsDetectingMeta] = useState(false)
  const [isSaving, setIsSaving] = useState(false)

  // 크게 보기(공책 받아적기) 뷰어 모달 상태
  const [viewingReport, setViewingReport] = useState<BookReportItem | null>(null)
  const [zoomLevel, setZoomLevel] = useState(1)
  const [isEditingViewing, setIsEditingViewing] = useState(false)
  const [editTitle, setEditTitle] = useState('')
  const [editDate, setEditDate] = useState('')

  const fileInputRef = useRef<HTMLInputElement>(null)

  const refreshReports = useCallback(async () => {
    const items = await loadBookReports()
    setReports(items)
    setIsLoaded(true)
  }, [])

  useEffect(() => {
    refreshReports()
  }, [refreshReports])

  // 크롭/회전 파라미터 변경 시 미리보기 이미지 실시간 재생성
  useEffect(() => {
    if (!pendingImg) return
    try {
      const url = renderCroppedReportDataUrl(pendingImg, cropRegion, splitPercent, rotationDeg)
      setPreviewDataUrl(url)
    } catch (err) {
      console.error('Crop preview failed:', err)
    }
  }, [pendingImg, cropRegion, splitPercent, rotationDeg])

  const handleSelectedFile = useCallback(async (file: File) => {
    const ext = file.name.split('.').pop()?.toLowerCase()
    if (!['jpg', 'jpeg', 'png', 'webp'].includes(ext || '')) {
      alert('JPG, PNG 등 사진 파일을 올려주세요!')
      return
    }

    try {
      const img = await loadImageElement(file)
      const natW = img.naturalWidth || img.width
      const natH = img.naturalHeight || img.height
      const spread = isSpreadImage(natW, natH)

      const initialRegion: CropRegion = spread ? 'right' : 'full'
      const initialSplit = 48
      const initialUrl = renderCroppedReportDataUrl(img, initialRegion, initialSplit, 0)

      setPendingImg(img)
      setCropRegion(initialRegion)
      setSplitPercent(initialSplit)
      setRotationDeg(0)
      setPreviewDataUrl(initialUrl)
      setDraftDate(getTodayDateString())
      setDraftTitle('')

      // API 키가 있으면 백그라운드에서 책 제목과 작성 날짜 자동 채움
      setIsDetectingMeta(true)
      detectBookReportMetadata(initialUrl)
        .then(meta => {
          if (meta?.title) setDraftTitle(prev => prev || meta.title || '')
          if (meta?.date) setDraftDate(meta.date)
        })
        .finally(() => setIsDetectingMeta(false))
    } catch (err) {
      console.error('Failed to load report image:', err)
      alert('사진을 불러오는데 실패했어요 😢')
    }
  }, [])

  const handleSaveNewReport = async () => {
    if (!previewDataUrl) return
    setIsSaving(true)
    try {
      const newItem: BookReportItem = {
        id: crypto.randomUUID(),
        title: draftTitle.trim() || '영어 북 리포트',
        reportDate: draftDate || getTodayDateString(),
        imageDataUrl: previewDataUrl,
        completed: false,
        createdAt: new Date().toISOString(),
      }
      await saveBookReport(newItem)
      await refreshReports()
      setPendingImg(null)
      setPreviewDataUrl('')
    } finally {
      setIsSaving(false)
    }
  }

  const handleToggleCompleted = async (item: BookReportItem) => {
    const updated: BookReportItem = { ...item, completed: !item.completed }
    await saveBookReport(updated)
    setReports(prev => prev.map(r => (r.id === item.id ? updated : r)))
    if (viewingReport?.id === item.id) {
      setViewingReport(updated)
    }
  }

  const handleDelete = async (id: string) => {
    if (!confirm('이 북 리포트를 삭제할까요?')) return
    await deleteBookReport(id)
    setReports(prev => prev.filter(r => r.id !== id))
    if (viewingReport?.id === id) {
      setViewingReport(null)
    }
  }

  const handleSaveViewingEdit = async () => {
    if (!viewingReport) return
    const updated: BookReportItem = {
      ...viewingReport,
      title: editTitle.trim() || '영어 북 리포트',
      reportDate: editDate || viewingReport.reportDate,
    }
    await saveBookReport(updated)
    await refreshReports()
    setViewingReport(updated)
    setIsEditingViewing(false)
  }

  const filteredReports = reports.filter(r => {
    if (filterMode === 'pending') return !r.completed
    if (filterMode === 'completed') return r.completed
    return true
  })

  const pendingCount = reports.filter(r => !r.completed).length
  const completedCount = reports.filter(r => r.completed).length

  return (
    <main className="vocab-app">
      {/* 배경 데코 */}
      <div className="vocab-bg-deco" aria-hidden="true">
        <div className="vocab-bg-blob blob-1" />
        <div className="vocab-bg-blob blob-2" />
        <div className="vocab-bg-blob blob-3" />
      </div>

      {/* 헤더 */}
      <header className="vocab-header">
        <div className="vocab-header-inner flex items-center justify-between gap-2">
          <div className="flex items-center gap-3">
            <Link href="/" className="vocab-back-link">
              <ArrowLeft size={18} />
            </Link>
            <div className="vocab-logo">
              <span className="vocab-logo-emoji">📝</span>
              <div>
                <h1 className="vocab-logo-title">달스키즈 북 리포트</h1>
                <p className="vocab-logo-sub">BOOK REPORT 페이지만 쏙! 공책 받아쓰기 보관함</p>
              </div>
            </div>
          </div>

          <div className="flex items-center gap-1.5">
            <Link
              href="/vocab"
              className="rounded-full border border-pink-200 bg-white/80 px-3 py-1.5 text-xs font-bold text-pink-700 hover:bg-pink-50 transition-all"
            >
              🐣 영단어장
            </Link>
            <span className="rounded-full bg-pink-500 px-3 py-1.5 text-xs font-extrabold text-white shadow-xs">
              📝 북 리포트
            </span>
          </div>
        </div>
      </header>

      <div className="vocab-content">
        {/* 사진 업로드 / BOOK REPORT 자동 캡쳐 영역 */}
        <div
          className={`vocab-dropzone mb-6 ${isDragOver ? 'active' : ''}`}
          onDragOver={e => {
            e.preventDefault()
            setIsDragOver(true)
          }}
          onDragLeave={() => setIsDragOver(false)}
          onDrop={e => {
            e.preventDefault()
            setIsDragOver(false)
            const f = e.dataTransfer.files[0]
            if (f) handleSelectedFile(f)
          }}
          onClick={() => fileInputRef.current?.click()}
        >
          <div className="vocab-dropzone-content">
            <div className={`vocab-upload-icon ${isDragOver ? 'bounce' : ''}`}>
              <Upload size={32} />
            </div>
            <p className="vocab-dropzone-title">
              {isDragOver
                ? '여기에 놓아주세요! 📝'
                : '학원 북 리포트 사진을 올려주세요!'}
            </p>
            <p className="vocab-format-hint">
              ✂️ 2페이지 펼침 사진을 올리면 <strong>오른쪽 [BOOK REPORT] 페이지만 자동으로 잘라서</strong> 등록해 드려요
            </p>
          </div>
          <input
            ref={fileInputRef}
            type="file"
            accept="image/*"
            onChange={e => {
              const f = e.target.files?.[0]
              if (f) handleSelectedFile(f)
              e.target.value = ''
            }}
            className="hidden"
          />
        </div>

        {/* 필터 탭 */}
        <div className="flex items-center justify-between gap-2 mb-4 flex-wrap">
          <h2 className="text-sm font-extrabold text-gray-800 flex items-center gap-1.5">
            <BookOpen size={16} className="text-pink-500" />
            <span>저장된 북 리포트 ({reports.length})</span>
          </h2>

          <div className="flex gap-1.5">
            <button
              type="button"
              onClick={() => setFilterMode('all')}
              className={`rounded-full px-3 py-1 text-xs font-bold transition-all ${
                filterMode === 'all'
                  ? 'bg-pink-500 text-white shadow-2xs'
                  : 'bg-white text-gray-600 border border-pink-100 hover:bg-pink-50'
              }`}
            >
              전체 ({reports.length})
            </button>
            <button
              type="button"
              onClick={() => setFilterMode('pending')}
              className={`rounded-full px-3 py-1 text-xs font-bold transition-all ${
                filterMode === 'pending'
                  ? 'bg-amber-500 text-white shadow-2xs'
                  : 'bg-white text-gray-600 border border-amber-100 hover:bg-amber-50'
              }`}
            >
              ✏️ 받아쓰기 전 ({pendingCount})
            </button>
            <button
              type="button"
              onClick={() => setFilterMode('completed')}
              className={`rounded-full px-3 py-1 text-xs font-bold transition-all ${
                filterMode === 'completed'
                  ? 'bg-emerald-500 text-white shadow-2xs'
                  : 'bg-white text-gray-600 border border-emerald-100 hover:bg-emerald-50'
              }`}
            >
              ✅ 완료 ({completedCount})
            </button>
          </div>
        </div>

        {/* 북 리포트 목록 */}
        {!isLoaded ? (
          <div className="rounded-3xl bg-white/80 p-10 text-center text-xs font-bold text-gray-400">
            불러오는 중...
          </div>
        ) : filteredReports.length === 0 ? (
          <div className="rounded-3xl border-2 border-dashed border-pink-200 bg-white/70 p-10 text-center">
            <div className="text-3xl mb-2">📒</div>
            <p className="text-sm font-extrabold text-gray-700">
              {reports.length === 0
                ? '아직 등록된 북 리포트가 없어요'
                : '해당 조건의 북 리포트가 없어요'}
            </p>
            <p className="text-xs text-gray-500 mt-1">
              위 영역을 눌러 학원에서 쓴 북 리포트 사진을 올리면 오른쪽 [BOOK REPORT] 페이지만 깔끔하게 저장됩니다!
            </p>
          </div>
        ) : (
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
            {filteredReports.map(item => (
              <div
                key={item.id}
                className="group rounded-3xl border border-pink-100 bg-white/95 p-3 shadow-sm hover:shadow-md transition-all flex flex-col"
              >
                {/* 날짜 & 완료 배지 */}
                <div className="flex items-center justify-between gap-2 mb-2">
                  <span className="inline-flex items-center gap-1 rounded-full bg-pink-50 border border-pink-200 px-2.5 py-1 text-[11px] font-extrabold text-pink-700">
                    <Calendar size={12} />
                    {formatBookReportDate(item.reportDate)}
                  </span>

                  <button
                    type="button"
                    onClick={() => handleToggleCompleted(item)}
                    className={`inline-flex items-center gap-1 rounded-full px-2.5 py-1 text-[11px] font-bold transition-all ${
                      item.completed
                        ? 'bg-emerald-100 text-emerald-700 hover:bg-emerald-200'
                        : 'bg-amber-100 text-amber-800 hover:bg-amber-200'
                    }`}
                  >
                    <Check size={12} />
                    {item.completed ? '공책 작성 완료' : '받아쓰기 전'}
                  </button>
                </div>

                {/* 썸네일 (클릭 시 크게 보기) */}
                <div
                  onClick={() => {
                    setViewingReport(item)
                    setZoomLevel(1)
                    setIsEditingViewing(false)
                  }}
                  className="relative cursor-pointer overflow-hidden rounded-2xl border border-gray-100 bg-gray-50 aspect-[3/4] mb-2.5"
                >
                  <img
                    src={item.imageDataUrl}
                    alt={item.title}
                    className="h-full w-full object-cover object-top transition-transform duration-200 group-hover:scale-102"
                  />
                  <div className="absolute bottom-2 right-2 rounded-full bg-black/65 px-2.5 py-1 text-[11px] font-bold text-white flex items-center gap-1 backdrop-blur-xs">
                    <Maximize2 size={11} /> 크게 보고 받아적기
                  </div>
                </div>

                {/* 제목 & 삭제 */}
                <div className="flex items-center justify-between gap-2 mt-auto pt-1">
                  <h3
                    onClick={() => {
                      setViewingReport(item)
                      setZoomLevel(1)
                      setIsEditingViewing(false)
                    }}
                    className="cursor-pointer text-sm font-extrabold text-gray-800 truncate flex-1 hover:text-pink-600"
                    title={item.title}
                  >
                    {item.title}
                  </h3>
                  <button
                    type="button"
                    onClick={() => handleDelete(item.id)}
                    className="p-1.5 rounded-lg text-gray-400 hover:text-red-500 hover:bg-red-50 transition-colors"
                    title="삭제"
                  >
                    <Trash2 size={14} />
                  </button>
                </div>
              </div>
            ))}
          </div>
        )}
      </div>

      {/* ============================================================
          업로드 미리보기 & [BOOK REPORT] 영역 크롭 모달
         ============================================================ */}
      {pendingImg && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-3 sm:p-4 backdrop-blur-xs">
          <div className="w-full max-w-2xl rounded-3xl bg-white p-5 shadow-2xl max-h-[92vh] flex flex-col animate-fade-in">
            <div className="flex items-center justify-between border-b border-gray-100 pb-3 mb-3">
              <div>
                <h3 className="text-base font-extrabold text-gray-900 flex items-center gap-2">
                  <span>✂️</span> BOOK REPORT 페이지 캡쳐 확인
                </h3>
                <p className="text-xs text-gray-500 mt-0.5">
                  공책에 받아적을 때 보기 편하도록 북 리포트 부분만 잘라냈어요. 영역·날짜·제목을 확인 후 저장하세요!
                </p>
              </div>
              <button
                type="button"
                onClick={() => {
                  setPendingImg(null)
                  setPreviewDataUrl('')
                }}
                className="text-gray-400 hover:text-gray-600"
              >
                <X size={20} />
              </button>
            </div>

            {/* 영역 선택 및 회전 컨트롤 */}
            <div className="flex flex-wrap items-center gap-2 mb-3">
              <button
                type="button"
                onClick={() => setCropRegion('right')}
                className={`rounded-xl px-3 py-1.5 text-xs font-bold transition-all ${
                  cropRegion === 'right'
                    ? 'bg-pink-500 text-white shadow-2xs'
                    : 'bg-gray-100 text-gray-700 hover:bg-gray-200'
                }`}
              >
                오른쪽 (BOOK REPORT)
              </button>
              <button
                type="button"
                onClick={() => setCropRegion('left')}
                className={`rounded-xl px-3 py-1.5 text-xs font-bold transition-all ${
                  cropRegion === 'left'
                    ? 'bg-pink-500 text-white shadow-2xs'
                    : 'bg-gray-100 text-gray-700 hover:bg-gray-200'
                }`}
              >
                왼쪽 페이지
              </button>
              <button
                type="button"
                onClick={() => setCropRegion('full')}
                className={`rounded-xl px-3 py-1.5 text-xs font-bold transition-all ${
                  cropRegion === 'full'
                    ? 'bg-pink-500 text-white shadow-2xs'
                    : 'bg-gray-100 text-gray-700 hover:bg-gray-200'
                }`}
              >
                전체 페이지
              </button>
              <button
                type="button"
                onClick={() => setRotationDeg(prev => (prev + 90) % 360)}
                className="ml-auto inline-flex items-center gap-1 rounded-xl border border-gray-200 bg-white px-3 py-1.5 text-xs font-bold text-gray-700 hover:bg-gray-50"
              >
                <RotateCw size={13} /> 90° 회전
              </button>
            </div>

            {/* 중앙선 미세 위치 조절 (오른쪽/왼쪽 크롭 시) */}
            {cropRegion !== 'full' && (
              <div className="mb-3 flex items-center gap-3 rounded-xl bg-pink-50/70 px-3 py-2 text-xs">
                <span className="font-bold text-pink-800 whitespace-nowrap">
                  자르는 선 위치 ({splitPercent}%):
                </span>
                <input
                  type="range"
                  min={38}
                  max={58}
                  value={splitPercent}
                  onChange={e => setSplitPercent(Number(e.target.value))}
                  className="flex-1 accent-pink-500"
                />
              </div>
            )}

            {/* 크롭된 이미지 미리보기 */}
            <div className="flex-1 overflow-y-auto rounded-2xl border border-gray-200 bg-gray-100 p-2 mb-3 flex justify-center items-start min-h-[220px]">
              {previewDataUrl && (
                <img
                  src={previewDataUrl}
                  alt="BOOK REPORT 미리보기"
                  className="max-w-full rounded-xl shadow-xs"
                />
              )}
            </div>

            {/* 날짜 & 책 제목 입력 */}
            <div className="grid grid-cols-1 sm:grid-cols-3 gap-2.5 mb-4">
              <div>
                <label className="block text-[11px] font-bold text-gray-700 mb-1">
                  📅 날짜
                </label>
                <input
                  type="date"
                  value={draftDate}
                  onChange={e => setDraftDate(e.target.value)}
                  className="w-full rounded-xl border border-gray-200 px-3 py-2 text-xs font-bold focus:border-pink-500 focus:outline-none"
                />
              </div>
              <div className="sm:col-span-2">
                <label className="block text-[11px] font-bold text-gray-700 mb-1 flex items-center gap-1.5">
                  <span>📖 책 제목 (또는 메모)</span>
                  {isDetectingMeta && (
                    <span className="inline-flex items-center gap-1 text-[10px] font-bold text-pink-500">
                      <Sparkles size={10} /> 날짜·제목 자동 읽는 중...
                    </span>
                  )}
                </label>
                <input
                  type="text"
                  value={draftTitle}
                  onChange={e => setDraftTitle(e.target.value)}
                  placeholder="예: Henry and Mudge Take the Big Test"
                  className="w-full rounded-xl border border-gray-200 px-3 py-2 text-xs font-bold focus:border-pink-500 focus:outline-none"
                />
              </div>
            </div>

            <div className="flex gap-2">
              <button
                type="button"
                onClick={() => {
                  setPendingImg(null)
                  setPreviewDataUrl('')
                }}
                className="rounded-xl border border-gray-200 px-4 py-2.5 text-xs font-bold text-gray-600 hover:bg-gray-50"
              >
                취소
              </button>
              <button
                type="button"
                disabled={isSaving || !previewDataUrl}
                onClick={handleSaveNewReport}
                className="flex-1 rounded-xl bg-gradient-to-r from-pink-500 to-purple-500 py-2.5 text-xs font-extrabold text-white shadow-md hover:opacity-95 disabled:opacity-50"
              >
                {isSaving ? '저장 중...' : '✅ 북 리포트 보관함에 등록하기'}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* ============================================================
          아이가 공책에 받아적을 때 쓰는 전체 크게 보기 모달
         ============================================================ */}
      {viewingReport && (
        <div className="fixed inset-0 z-50 flex flex-col bg-gray-900/95">
          {/* 상단 컨트롤 바 */}
          <div className="flex flex-wrap items-center justify-between gap-2 bg-white px-4 py-3 shadow-md">
            <div className="flex items-center gap-2 min-w-0">
              <span className="inline-flex items-center gap-1 rounded-full bg-pink-100 px-2.5 py-1 text-xs font-extrabold text-pink-700 shrink-0">
                <Calendar size={13} />
                {formatBookReportDate(viewingReport.reportDate)}
              </span>

              {isEditingViewing ? (
                <div className="flex flex-wrap items-center gap-1.5">
                  <input
                    type="date"
                    value={editDate}
                    onChange={e => setEditDate(e.target.value)}
                    className="rounded-lg border border-gray-300 px-2 py-1 text-xs font-bold"
                  />
                  <input
                    type="text"
                    value={editTitle}
                    onChange={e => setEditTitle(e.target.value)}
                    className="rounded-lg border border-gray-300 px-2 py-1 text-xs font-bold w-44 sm:w-64"
                    placeholder="책 제목"
                  />
                  <button
                    type="button"
                    onClick={handleSaveViewingEdit}
                    className="rounded-lg bg-pink-500 px-2.5 py-1 text-xs font-bold text-white"
                  >
                    저장
                  </button>
                  <button
                    type="button"
                    onClick={() => setIsEditingViewing(false)}
                    className="rounded-lg bg-gray-100 px-2 py-1 text-xs font-bold text-gray-600"
                  >
                    취소
                  </button>
                </div>
              ) : (
                <div className="flex items-center gap-1.5 min-w-0">
                  <h3 className="text-sm sm:text-base font-extrabold text-gray-900 truncate">
                    {viewingReport.title}
                  </h3>
                  <button
                    type="button"
                    onClick={() => {
                      setEditTitle(viewingReport.title)
                      setEditDate(viewingReport.reportDate)
                      setIsEditingViewing(true)
                    }}
                    className="p-1 rounded-md text-gray-400 hover:text-pink-600 hover:bg-pink-50 shrink-0"
                    title="날짜/제목 수정"
                  >
                    <Pencil size={14} />
                  </button>
                </div>
              )}
            </div>

            <div className="flex items-center gap-1.5">
              {/* 확대/축소 버튼 */}
              <div className="flex items-center rounded-xl border border-gray-200 bg-gray-50 p-0.5">
                <button
                  type="button"
                  onClick={() => setZoomLevel(z => Math.max(0.75, Number((z - 0.25).toFixed(2))))}
                  className="p-1.5 text-gray-600 hover:text-gray-900"
                  title="축소"
                >
                  <ZoomOut size={16} />
                </button>
                <span className="px-1.5 text-xs font-extrabold text-gray-700 min-w-[44px] text-center">
                  {Math.round(zoomLevel * 100)}%
                </span>
                <button
                  type="button"
                  onClick={() => setZoomLevel(z => Math.min(2.5, Number((z + 0.25).toFixed(2))))}
                  className="p-1.5 text-gray-600 hover:text-gray-900"
                  title="확대"
                >
                  <ZoomIn size={16} />
                </button>
              </div>

              {/* 공책 작성 완료 토글 */}
              <button
                type="button"
                onClick={() => handleToggleCompleted(viewingReport)}
                className={`inline-flex items-center gap-1 rounded-xl px-3 py-1.5 text-xs font-extrabold transition-all ${
                  viewingReport.completed
                    ? 'bg-emerald-500 text-white'
                    : 'bg-amber-100 text-amber-900 hover:bg-amber-200'
                }`}
              >
                <Check size={14} />
                <span>{viewingReport.completed ? '공책 작성 완료됨' : '공책 작성 완료 체크'}</span>
              </button>

              <button
                type="button"
                onClick={() => setViewingReport(null)}
                className="rounded-xl bg-gray-100 p-2 text-gray-600 hover:bg-gray-200"
                title="닫기"
              >
                <X size={18} />
              </button>
            </div>
          </div>

          {/* 스크롤/확대 가능한 이미지 영역 */}
          <div className="flex-1 overflow-auto p-4 flex justify-center items-start">
            <img
              src={viewingReport.imageDataUrl}
              alt={viewingReport.title}
              style={{
                width: `${Math.round(zoomLevel * 100)}%`,
                maxWidth: zoomLevel <= 1 ? '820px' : 'none',
              }}
              className="rounded-2xl bg-white shadow-2xl transition-all duration-150"
            />
          </div>
        </div>
      )}
    </main>
  )
}
