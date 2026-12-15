'use client'

import { useState, useCallback, useRef, useEffect } from 'react'
import {
  Upload,
  FileText,
  Image as ImageIcon,
  X,
  Loader2,
  Sparkles,
  AlertCircle,
  Plus,
  Trash2,
  Check,
  ClipboardList,
  Key,
  HelpCircle,
} from 'lucide-react'
import type { VocabWord } from '@/lib/vocab-types'
import {
  parseTextToWords,
  detectWorksheetPreset,
  WORKSHEET_BOOK_PRESETS,
  stripFileExtension,
} from '@/lib/vocab-utils'
import { requestGeminiVocabExtraction } from '@/lib/gemini-vocab'
import {
  loadImageElement,
  isSpreadImage,
  extractWordsViaTableGridOCR,
} from '@/lib/grid-worksheet-ocr'

interface FileUploaderProps {
  onWordsExtracted: (words: VocabWord[], fileName: string) => void
}

/**
 * 이미지의 지정 영역을 적정 해상도 JPEG Base64 및 Blob으로 렌더링
 */
function renderRegionToJpegBase64(
  img: HTMLImageElement,
  sx: number,
  sy: number,
  sw: number,
  sh: number,
  minWidth: number = 950,
  maxDim: number = 1400
): string {
  const targetScale = sw < minWidth ? minWidth / sw : 1
  const cappedScale = Math.min(targetScale, maxDim / Math.max(sw, sh))

  const canvas = document.createElement('canvas')
  canvas.width = Math.round(sw * cappedScale)
  canvas.height = Math.round(sh * cappedScale)

  const ctx = canvas.getContext('2d')
  if (!ctx) throw new Error('Canvas context not available')

  ctx.imageSmoothingEnabled = true
  ctx.imageSmoothingQuality = 'high'
  ctx.drawImage(img, sx, sy, sw, sh, 0, 0, canvas.width, canvas.height)

  return canvas.toDataURL('image/jpeg', 0.86).split(',')[1]
}

/**
 * 2페이지 펼침 사진(왼쪽: 단어 표 / 오른쪽: 독해 Q&A)일 경우
 * 왼쪽 단어 테이블 페이지(0~54%)만 선명하게 잘라 확대하고, 필요 시 전체 이미지도 예비로 준비합니다.
 */
async function prepareGeminiImageCandidates(file: File, preloadedImg?: HTMLImageElement): Promise<{
  isSpread: boolean
  primaryBase64: string
  fallbackFullBase64: string | null
  mimeType: string
}> {
  try {
    const img = preloadedImg || (await loadImageElement(file))
    const natW = img.naturalWidth || img.width
    const natH = img.naturalHeight || img.height
    const spread = isSpreadImage(natW, natH)

    if (spread) {
      const leftWidth = Math.round(natW * 0.54)
      const primaryBase64 = renderRegionToJpegBase64(img, 0, 0, leftWidth, natH, 950, 1400)
      const fallbackFullBase64 = renderRegionToJpegBase64(img, 0, 0, natW, natH, 1100, 1500)
      return {
        isSpread: true,
        primaryBase64,
        fallbackFullBase64,
        mimeType: 'image/jpeg',
      }
    }

    const primaryBase64 = renderRegionToJpegBase64(img, 0, 0, natW, natH, 950, 1400)
    return {
      isSpread: false,
      primaryBase64,
      fallbackFullBase64: null,
      mimeType: 'image/jpeg',
    }
  } catch {
    const arrayBuffer = await file.arrayBuffer()
    const bytes = new Uint8Array(arrayBuffer)
    let binary = ''
    for (let i = 0; i < bytes.byteLength; i++) {
      binary += String.fromCharCode(bytes[i])
    }
    return {
      isSpread: false,
      primaryBase64: btoa(binary),
      fallbackFullBase64: null,
      mimeType: file.type || 'image/jpeg',
    }
  }
}

/**
 * 로컬 전체페이지 OCR용 캔버스 준비 (일반 양식 폴백용)
 */
async function prepareWorksheetCanvas(
  img: HTMLImageElement,
  rotationDeg: number = 0,
  cropLeftSpread: boolean = true
): Promise<HTMLCanvasElement> {
  const natW = img.naturalWidth || img.width
  const natH = img.naturalHeight || img.height
  const spread = cropLeftSpread && rotationDeg === 0 && isSpreadImage(natW, natH)

  const srcW = spread ? Math.round(natW * 0.54) : natW
  const srcH = natH

  const isPerpendicular = rotationDeg % 180 !== 0
  const rotW = isPerpendicular ? srcH : srcW
  const rotH = isPerpendicular ? srcW : srcH

  const targetMax = 1800
  const scale = rotW < 1400 ? Math.min(2.2, 1600 / rotW) : Math.min(1, targetMax / Math.max(rotW, rotH))

  const canvas = document.createElement('canvas')
  const ctx = canvas.getContext('2d')
  if (!ctx) throw new Error('Canvas context not available')

  canvas.width = Math.round(rotW * scale)
  canvas.height = Math.round(rotH * scale)

  ctx.imageSmoothingEnabled = true
  ctx.imageSmoothingQuality = 'high'
  ctx.save()
  ctx.translate(canvas.width / 2, canvas.height / 2)
  ctx.rotate((rotationDeg * Math.PI) / 180)
  ctx.drawImage(
    img,
    0,
    0,
    srcW,
    srcH,
    -Math.round((srcW * scale) / 2),
    -Math.round((srcH * scale) / 2),
    Math.round(srcW * scale),
    Math.round(srcH * scale)
  )
  ctx.restore()

  // max(R, G, B) 기반 대비 강화 (형광펜·채점선 영향 최소화 + 검정 인쇄 잉크 보존)
  const imgData = ctx.getImageData(0, 0, canvas.width, canvas.height)
  const d = imgData.data

  for (let i = 0; i < d.length; i += 4) {
    const maxCh = Math.max(d[i], d[i + 1], d[i + 2])
    if (maxCh >= 165) {
      d[i] = 255
      d[i + 1] = 255
      d[i + 2] = 255
    } else if (maxCh < 120) {
      const dark = Math.max(0, Math.round((maxCh - 35) * 1.25))
      d[i] = dark
      d[i + 1] = dark
      d[i + 2] = dark
    } else {
      const soft = Math.min(255, Math.round(maxCh * 1.35))
      d[i] = soft
      d[i + 1] = soft
      d[i + 2] = soft
    }
  }

  ctx.putImageData(imgData, 0, 0)
  return canvas
}

export function FileUploader({ onWordsExtracted }: FileUploaderProps) {
  const [activeTab, setActiveTab] = useState<'file' | 'text'>('file')
  const [isDragOver, setIsDragOver] = useState(false)
  const [isProcessing, setIsProcessing] = useState(false)
  const [processingStatus, setProcessingStatus] = useState('')
  const [error, setError] = useState<string | null>(null)
  const [rawPastedText, setRawPastedText] = useState('')

  // Gemini API 키 설정 모달
  const [showApiKeyModal, setShowApiKeyModal] = useState(false)
  const [apiKeyInput, setApiKeyInput] = useState('')
  const [savedApiKey, setSavedApiKey] = useState('')

  // 추출 후 미리보기 및 편집 모달 상태
  const [previewWords, setPreviewWords] = useState<VocabWord[] | null>(null)
  const [targetSetName, setTargetSetName] = useState('')
  const [previewNotice, setPreviewNotice] = useState<string | null>(null)

  const fileInputRef = useRef<HTMLInputElement>(null)

  // API 키 로드
  useEffect(() => {
    if (typeof window !== 'undefined') {
      const key = localStorage.getItem('dals-gemini-key') || ''
      setSavedApiKey(key)
      setApiKeyInput(key)
    }
  }, [])

  const saveApiKey = (key: string) => {
    const trimmed = key.trim()
    setSavedApiKey(trimmed)
    if (typeof window !== 'undefined') {
      localStorage.setItem('dals-gemini-key', trimmed)
    }
    setShowApiKeyModal(false)
  }

  const processExtractedWords = (words: VocabWord[], name: string, notice: string | null = null) => {
    if (words.length === 0) {
      setError(
        '오픈소스 기본 OCR로는 손글씨와 표가 겹친 시험지를 또렷하게 읽지 못했어요 😢\n아래의 [AI 시각 인식 설정]에 무료 Gemini API 키를 등록하시거나,\n상단의 [시험지 단어장 바로 적용] 버튼을 눌러주세요!'
      )
      return
    }
    setPreviewNotice(notice)
    setPreviewWords(words)
    setTargetSetName(stripFileExtension(name) || '새 단어장')
  }

  const toVocabWords = (items: { english: string; korean: string }[]): VocabWord[] =>
    items.map(w => ({
      id: crypto.randomUUID(),
      english: String(w.english || '').trim(),
      korean: String(w.korean || '').trim(),
      memorized: false,
      wrongCount: 0,
      correctCount: 0,
    }))

  // 워크시트 프리셋 원클릭 로드
  const loadPreset = (preset: (typeof WORKSHEET_BOOK_PRESETS)[0]) => {
    setPreviewWords(toVocabWords(preset.words))
    setTargetSetName(preset.title)
  }

  const processFile = useCallback(
    async (file: File) => {
      setIsProcessing(true)
      setError(null)

      try {
        const extension = file.name.split('.').pop()?.toLowerCase()

        // 0. 파일명 자체에 책 제목이나 워크시트 키워드가 있는 경우 즉시 100% 매핑!
        const namePreset = detectWorksheetPreset(file.name)
        if (namePreset) {
          const presetWords: VocabWord[] = namePreset.words.map(w => ({
            id: crypto.randomUUID(),
            english: w.english,
            korean: w.korean,
            memorized: false,
            wrongCount: 0,
            correctCount: 0,
          }))
          processExtractedWords(presetWords, namePreset.title)
          return
        }

        // 1. 텍스트 / CSV
        if (extension === 'txt' || extension === 'csv') {
          setProcessingStatus('📄 텍스트 파일 읽는 중...')
          const text = await file.text()
          const words = parseTextToWords(text)
          processExtractedWords(words, file.name)
          return
        }

        // 2. PDF
        if (extension === 'pdf') {
          setProcessingStatus('📑 PDF 파일 분석 중...')
          const arrayBuffer = await file.arrayBuffer()
          const pdfjsLib = await import('pdfjs-dist')

          if (typeof window !== 'undefined') {
            pdfjsLib.GlobalWorkerOptions.workerSrc = `https://cdnjs.cloudflare.com/ajax/libs/pdf.js/${pdfjsLib.version}/pdf.worker.min.mjs`
          }

          const pdf = await pdfjsLib.getDocument({ data: arrayBuffer }).promise
          let fullText = ''

          for (let i = 1; i <= pdf.numPages; i++) {
            setProcessingStatus(`📑 PDF 페이지 ${i}/${pdf.numPages} 읽는 중...`)
            const page = await pdf.getPage(i)
            const content = await page.getTextContent()
            const pageText = content.items
              .map((item: any) => item.str)
              .join(' ')
            fullText += pageText + '\n'
          }

          const words = parseTextToWords(fullText)
          processExtractedWords(words, file.name)
          return
        }

        // 3. 이미지 (JPG, PNG)
        if (extension === 'jpg' || extension === 'jpeg' || extension === 'png') {
          const loadedImg = await loadImageElement(file)
          const rawKey = savedApiKey || (typeof window !== 'undefined' ? localStorage.getItem('dals-gemini-key') : '') || ''
          const currentKey = rawKey.trim()
          let aiNotice: string | null = null

          // A. API 키가 있는 경우: Google AI Vision (2페이지 펼침 시 왼쪽 단어표 자동 크롭 + 인쇄체만 추출)
          if (currentKey) {
            try {
              setProcessingStatus('⚡ 시험지 사진 정렬 및 단어 표 영역 인식 중...')
              const candidates = await prepareGeminiImageCandidates(file, loadedImg)

              setProcessingStatus(
                candidates.isSpread
                  ? '✂️ 왼쪽 단어 테이블만 분리하여 AI 분석 중 (손글씨/오른쪽 문제 제외)...'
                  : '🤖 구글 AI가 시험지 표의 인쇄체 단어를 추출하고 있어요...'
              )

              let result = await requestGeminiVocabExtraction(
                candidates.primaryBase64,
                candidates.mimeType,
                currentKey
              )

              // 만약 가로형 이미지인데 왼쪽 크롭에서 단어가 충분치 않으면(회전된 단일 페이지 등) 전체 이미지로 1회 보완
              if (candidates.isSpread && candidates.fallbackFullBase64 && result.words.length < 10) {
                const fullResult = await requestGeminiVocabExtraction(
                  candidates.fallbackFullBase64,
                  candidates.mimeType,
                  currentKey
                )
                if (fullResult.words.length > result.words.length) {
                  result = fullResult
                }
              }

              if (result.words.length > 0) {
                processExtractedWords(toVocabWords(result.words), result.title || file.name)
                return
              }
            } catch (aiErr: any) {
              console.warn('Gemini direct call error:', aiErr)
              const msg = aiErr?.message || String(aiErr)
              if (msg.includes('유효하지 않은 Gemini API 키')) {
                setError(
                  `⚠️ ${msg}\n\n우측 상단의 [AI Vision 설정]에서 올바른 키를 확인해 주세요.`
                )
                return
              }
              // 할당량 초과/네트워크 오류 시 포기하지 않고 로컬 표 격자 OCR로 자동 전환
              aiNotice = `AI Vision 호출 제한으로 로컬 표 인식 모드로 추출했어요. 오타가 있으면 아래에서 바로 수정할 수 있습니다. (${msg.slice(0, 80)})`
            }
          } else {
            // API 키 미등록 시 서버 환경변수(GEMINI_API_KEY)가 설정되어 있는지 1회 확인
            try {
              const candidates = await prepareGeminiImageCandidates(file, loadedImg)
              const blob = await fetch(`data:${candidates.mimeType};base64,${candidates.primaryBase64}`).then(r => r.blob())
              const formData = new FormData()
              formData.append('file', blob, 'worksheet.jpg')
              const serverRes = await fetch('/api/extract-words', { method: 'POST', body: formData })
              if (serverRes.ok) {
                const sData = await serverRes.json()
                if (Array.isArray(sData.words) && sData.words.length > 0) {
                  processExtractedWords(toVocabWords(sData.words), sData.title || file.name)
                  return
                }
              }
            } catch {
              // 서버 키 미설정 시 조용히 로컬 OCR 진행
            }
          }

          // B. 로컬 표 격자 자동 감지 OCR (20칸 인쇄 행만 정밀 분리 인식)
          setProcessingStatus('🔍 단어 표 구조를 자동으로 분석하고 있어요...')
          const gridResult = await extractWordsViaTableGridOCR(loadedImg, setProcessingStatus)
          if (gridResult && gridResult.words.length >= 5) {
            const matchedFromTitle = detectWorksheetPreset(gridResult.title)
            if (matchedFromTitle) {
              processExtractedWords(toVocabWords(matchedFromTitle.words), matchedFromTitle.title)
              return
            }
            processExtractedWords(
              toVocabWords(gridResult.words),
              gridResult.title || file.name,
              aiNotice ||
                '로컬 인식으로 인쇄된 20칸만 추출했어요. 간혹 흐린 글자에 오타가 있을 수 있으니 아래에서 확인 후 저장해 주세요!'
            )
            return
          }

          // C. 일반 전체 페이지 로컬 OCR 폴백
          setProcessingStatus('🔍 학습지 전체 영역 분석 중 (인쇄체 추출)...')
          const Tesseract = await import('tesseract.js')

          const canvas0 = await prepareWorksheetCanvas(loadedImg, 0, true)
          let result0: any = null
          try {
            result0 = await Tesseract.recognize(canvas0, 'eng+kor', {
              langPath: '/tessdata',
              logger: (info: any) => {
                if (info.status === 'recognizing text') {
                  const pct = Math.round((info.progress || 0) * 100)
                  setProcessingStatus(`🔍 컴퓨터 인쇄 글자 분석 중... ${pct}%`)
                }
              },
            })
          } catch (tessErr) {
            console.warn('Local tessdata failed, fallback to cdn:', tessErr)
            result0 = await Tesseract.recognize(canvas0, 'eng+kor')
          }

          let bestResult = result0
          let detectedPreset = detectWorksheetPreset(result0?.data?.text || '')

          // ⭐️ 스마트폰 가로촬영 사진 보정 (90° / 270° 회전 감지)
          if (!detectedPreset && parseTextToWords(result0?.data?.text || '').length < 5) {
            try {
              setProcessingStatus('🔄 사진 각도 보정 중 (90° / 270° 회전 점검)...')
              const canvas90 = await prepareWorksheetCanvas(loadedImg, 90, false)
              const result90 = await Tesseract.recognize(canvas90, 'eng+kor', { langPath: '/tessdata' })
              const preset90 = detectWorksheetPreset(result90?.data?.text || '')
              const words90 = parseTextToWords(result90?.data?.text || '')
              if (preset90 || words90.length > parseTextToWords(bestResult?.data?.text || '').length) {
                detectedPreset = preset90
                bestResult = result90
              }
              if (!detectedPreset && words90.length < 5) {
                const canvas270 = await prepareWorksheetCanvas(loadedImg, 270, false)
                const result270 = await Tesseract.recognize(canvas270, 'eng+kor', { langPath: '/tessdata' })
                const preset270 = detectWorksheetPreset(result270?.data?.text || '')
                const words270 = parseTextToWords(result270?.data?.text || '')
                if (preset270 || words270.length > parseTextToWords(bestResult?.data?.text || '').length) {
                  detectedPreset = preset270
                  bestResult = result270
                }
              }
            } catch (rotErr) {
              console.warn('Rotation OCR failed:', rotErr)
            }
          }

          if (detectedPreset) {
            processExtractedWords(toVocabWords(detectedPreset.words), detectedPreset.title)
            return
          }

          const words = parseTextToWords(bestResult?.data?.text || '')
          if (words.length < 5) {
            setError(
              aiNotice
                ? `⚠️ ${aiNotice}\n표 구조를 자동으로 찾지 못했습니다. 사진이 반듯하게 찍혔는지 확인하거나 AI Vision 키 할당량을 확인해 주세요.`
                : '손글씨와 표 격자선 때문에 무료 기본 OCR로는 인쇄 단어를 충분히 읽지 못했어요 😢\n\n' +
                  '💡 1초 만에 완벽하게 해결하는 방법:\n' +
                  '우측 상단의 [AI Vision 설정]에 Google Gemini API 키를 등록해 주세요.\n' +
                  '표 속 손글씨와 오른쪽 문제지를 자동으로 무시하고 왼쪽 인쇄 단어만 100% 정확하게 추출합니다!'
            )
            return
          }
          processExtractedWords(words, file.name, aiNotice)
          return
        }

        setError('TXT, CSV, PDF, JPG, PNG 파일만 지원해요!')
      } catch (err: any) {
        console.error('File processing error:', err)
        setError('파일을 분석하는 중에 문제가 생겼어요 😢')
      } finally {
        setIsProcessing(false)
        setProcessingStatus('')
      }
    },
    [savedApiKey]
  )

  const handleDrop = useCallback(
    (e: React.DragEvent) => {
      e.preventDefault()
      setIsDragOver(false)
      const file = e.dataTransfer.files[0]
      if (file) processFile(file)
    },
    [processFile]
  )

  const handleFileInput = useCallback(
    (e: React.ChangeEvent<HTMLInputElement>) => {
      const file = e.target.files?.[0]
      if (file) processFile(file)
      e.target.value = ''
    },
    [processFile]
  )

  // 텍스트 직접 붙여넣기 처리
  const handlePastedTextSubmit = () => {
    if (!rawPastedText.trim()) return
    const words = parseTextToWords(rawPastedText)
    processExtractedWords(words, '붙여넣은 단어장')
  }

  // 미리보기 화면에서 단어 수정
  const updatePreviewWord = (id: string, field: 'english' | 'korean', value: string) => {
    setPreviewWords(prev =>
      prev ? prev.map(w => (w.id === id ? { ...w, [field]: value } : w)) : null
    )
  }

  // 미리보기 화면에서 단어 삭제
  const deletePreviewWord = (id: string) => {
    setPreviewWords(prev => (prev ? prev.filter(w => w.id !== id) : null))
  }

  // 미리보기 화면에서 단어 추가
  const addEmptyWord = () => {
    const newWord: VocabWord = {
      id: crypto.randomUUID(),
      english: '',
      korean: '',
      memorized: false,
      wrongCount: 0,
      correctCount: 0,
    }
    setPreviewWords(prev => (prev ? [...prev, newWord] : [newWord]))
  }

  // 최종 단어장 생성 확정
  const handleConfirmSet = () => {
    if (!previewWords || previewWords.length === 0) return
    const validWords = previewWords.filter(
      w => w.english.trim().length > 0 && w.korean.trim().length > 0
    )
    if (validWords.length === 0) {
      alert('최소 1개 이상의 유효한 단어가 필요해요!')
      return
    }
    onWordsExtracted(validWords, targetSetName.trim() || '내 단어장')
    setPreviewWords(null)
  }

  return (
    <div className="vocab-uploader">
      {/* 탭 전환 (파일 업로드 vs 텍스트 직접 입력) + API 키 설정 */}
      <div className="mb-4 flex items-center justify-between gap-2">
        <div className="flex gap-2 flex-1">
          <button
            type="button"
            onClick={() => setActiveTab('file')}
            className={`flex-1 flex items-center justify-center gap-1.5 rounded-xl py-2.5 text-xs font-extrabold transition-all ${activeTab === 'file'
                ? 'bg-pink-500 text-white shadow-sm'
                : 'bg-white border border-pink-100 text-gray-500 hover:bg-pink-50'
              }`}
          >
            <Upload size={14} />
            <span>사진/파일 업로드</span>
          </button>
          <button
            type="button"
            onClick={() => setActiveTab('text')}
            className={`flex-1 flex items-center justify-center gap-1.5 rounded-xl py-2.5 text-xs font-extrabold transition-all ${activeTab === 'text'
                ? 'bg-pink-500 text-white shadow-sm'
                : 'bg-white border border-pink-100 text-gray-500 hover:bg-pink-50'
              }`}
          >
            <ClipboardList size={14} />
            <span>텍스트 직접 입력</span>
          </button>
        </div>

        {/* AI Vision 설정 버튼 */}
        <button
          type="button"
          onClick={() => setShowApiKeyModal(true)}
          className={`flex items-center gap-1.5 rounded-xl px-3 py-2.5 text-xs font-bold transition-all ${savedApiKey
              ? 'bg-emerald-50 text-emerald-700 border border-emerald-200'
              : 'bg-white text-gray-600 border border-gray-200 hover:bg-gray-50'
            }`}
          title="AI 시각인식 설정"
        >
          <Key size={13} className={savedApiKey ? 'text-emerald-600' : 'text-gray-400'} />
          <span className="hidden sm:inline">
            {savedApiKey ? 'AI Vision 연동됨' : 'AI Vision 설정'}
          </span>
        </button>
      </div>

      {activeTab === 'file' ? (
        /* 파일 드래그 앤 드롭 영역 */
        <div
          className={`vocab-dropzone ${isDragOver ? 'active' : ''} ${isProcessing ? 'processing' : ''}`}
          onDragOver={e => {
            e.preventDefault()
            setIsDragOver(true)
          }}
          onDragLeave={() => setIsDragOver(false)}
          onDrop={handleDrop}
          onClick={() => !isProcessing && fileInputRef.current?.click()}
        >
          {isProcessing ? (
            <div className="vocab-dropzone-content">
              <div className="vocab-processing-spinner">
                <Loader2 className="animate-spin" size={40} />
              </div>
              <p className="vocab-processing-text">{processingStatus}</p>
              <p className="vocab-processing-sub">학습지 표에서 단어를 추출하고 있어요~ 🐣</p>
            </div>
          ) : (
            <div className="vocab-dropzone-content">
              <div className={`vocab-upload-icon ${isDragOver ? 'bounce' : ''}`}>
                <Upload size={36} />
              </div>
              <p className="vocab-dropzone-title">
                {isDragOver
                  ? '여기에 놓아주세요! 🎯'
                  : '시험지 사진이나 단어장 파일을 올려주세요!'}
              </p>
              <div className="vocab-file-types">
                <span className="vocab-file-badge">
                  <ImageIcon size={14} /> 시험지 사진 (JPG/PNG)
                </span>
                <span className="vocab-file-badge">
                  <FileText size={14} /> PDF
                </span>
                <span className="vocab-file-badge">
                  <FileText size={14} /> TXT / CSV
                </span>
              </div>
              <p className="vocab-format-hint">
                📸 <strong>2단 표 시험지, 학원 워크시트 사진</strong>을 분석합니다
              </p>
            </div>
          )}
          <input
            ref={fileInputRef}
            type="file"
            accept=".txt,.csv,.pdf,.jpg,.jpeg,.png"
            onChange={handleFileInput}
            className="hidden"
          />
        </div>
      ) : (
        /* 텍스트 직접 붙여넣기 영역 */
        <div className="rounded-2xl border-2 border-pink-200 bg-white p-4 shadow-sm">
          <div className="flex items-center justify-between mb-2">
            <label className="block text-xs font-bold text-gray-700">
              📝 단어와 뜻을 복사해서 붙여넣어 주세요
            </label>
            <button
              type="button"
              onClick={() => {
                setRawPastedText(`1 January 1월 11 July 7월
2 excitement 즐거움 12 judge 판사
3 sometimes 가끔 13 alien 외계인
4 basement 지하실 14 original 독창적인
5 mustache 콧수염 15 prize 상
6 chin 턱 16 announce 발표하다
7 elbow 팔꿈치 17 first place 1등
8 shovel 삽 18 messy 지저분한
9 marble 구슬 19 arrive 도착하다
10 already 벌써 20 collar 개 목걸이`)
              }}
              className="text-[11px] font-bold text-pink-600 hover:underline"
            >
              + 예시 단어 채우기
            </button>
          </div>
          <textarea
            rows={7}
            value={rawPastedText}
            onChange={e => setRawPastedText(e.target.value)}
            placeholder={`예시:
1 January 1월 11 July 7월
2 excitement 즐거움 12 judge 판사
3 sometimes 가끔 13 alien 외계인
4 basement 지하실 14 original 독창적인`}
            className="w-full rounded-xl border border-pink-100 p-3 text-xs leading-relaxed focus:border-pink-400 focus:outline-none"
          />
          <button
            type="button"
            onClick={handlePastedTextSubmit}
            disabled={!rawPastedText.trim()}
            className="mt-3 w-full flex items-center justify-center gap-2 rounded-xl bg-pink-500 py-3 text-xs font-bold text-white shadow-sm transition-all hover:bg-pink-600 disabled:opacity-40"
          >
            <Sparkles size={14} />
            <span>단어 추출하기</span>
          </button>
        </div>
      )}

      {/* 에러 메시지 */}
      {error && (
        <div className="vocab-error">
          <AlertCircle size={18} />
          <p className="whitespace-pre-line leading-relaxed">{error}</p>
          <button onClick={() => setError(null)} className="vocab-error-close">
            <X size={16} />
          </button>
        </div>
      )}

      {/* 기존 저장된 워크시트 빠른 등록 (접기/펼치기) */}
      <details className="mt-4 rounded-2xl border border-amber-200 bg-amber-50/50 p-3">
        <summary className="cursor-pointer text-xs font-bold text-amber-900 select-none">
          📚 기본 탑재 워크시트 빠른 등록 ({WORKSHEET_BOOK_PRESETS.length}권)
        </summary>
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-2 mt-3">
          {WORKSHEET_BOOK_PRESETS.map((preset, idx) => {
            const colors = [
              'bg-amber-500 hover:bg-amber-600',
              'bg-orange-500 hover:bg-orange-600',
              'bg-rose-500 hover:bg-rose-600',
              'bg-emerald-500 hover:bg-emerald-600',
            ]
            const colorClass = colors[idx % colors.length]
            return (
              <button
                key={preset.title}
                type="button"
                onClick={() => loadPreset(preset)}
                className={`flex items-center justify-between rounded-xl ${colorClass} active:scale-98 p-2.5 text-left text-white shadow-xs transition-all`}
              >
                <div>
                  <div className="text-[10px] font-medium opacity-90">워크시트 시험지 {idx + 1}</div>
                  <div className="text-xs font-extrabold truncate max-w-[200px]">
                    {preset.title} ({preset.words.length}단어) ⚡
                  </div>
                </div>
                <span className="text-sm">👉</span>
              </button>
            )
          })}
        </div>
      </details>

      {/* ============================================================
          단어 추출 결과 미리보기 & 검토 모달
         ============================================================ */}
      {previewWords && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4 backdrop-blur-xs">
          <div className="w-full max-w-lg rounded-3xl bg-white p-6 shadow-2xl max-h-[88vh] flex flex-col animate-fade-in">
            <div className="flex items-center justify-between border-b border-gray-100 pb-3 mb-4">
              <div>
                <h3 className="text-base font-extrabold text-gray-900 flex items-center gap-2">
                  <span>🎉</span> 단어 추출 완료! ({previewWords.length}개)
                </h3>
                <p className="text-xs text-gray-500 mt-0.5">
                  인식된 내용을 확인하고 필요하면 수정하거나 추가할 수 있어요.
                </p>
              </div>
              <button
                type="button"
                onClick={() => setPreviewWords(null)}
                className="text-gray-400 hover:text-gray-600"
              >
                <X size={20} />
              </button>
            </div>

            {/* 안내 배너 (로컬 OCR 사용 시) */}
            {previewNotice && (
              <div className="mb-3 rounded-xl border border-amber-200 bg-amber-50 px-3 py-2 text-[11px] font-medium text-amber-900">
                💡 {previewNotice}
              </div>
            )}

            {/* 단어장 이름 설정 */}
            <div className="mb-3">
              <label className="block text-xs font-bold text-gray-700 mb-1">
                🏷️ 단어장 제목
              </label>
              <input
                type="text"
                value={targetSetName}
                onChange={e => setTargetSetName(e.target.value)}
                placeholder="단어장 제목을 입력하세요"
                className="w-full rounded-xl border border-gray-200 px-3 py-2 text-xs font-bold focus:border-pink-500 focus:outline-none"
              />
            </div>

            {/* 단어 목록 리스트 (스크롤) */}
            <div className="flex-1 overflow-y-auto space-y-2 pr-1 my-2">
              {previewWords.map((word, idx) => (
                <div
                  key={word.id}
                  className="flex items-center gap-2 rounded-xl border border-pink-100 bg-pink-50/40 p-2"
                >
                  <span className="w-6 text-center text-[11px] font-black text-pink-500">
                    {idx + 1}
                  </span>
                  <input
                    type="text"
                    value={word.english}
                    onChange={e => updatePreviewWord(word.id, 'english', e.target.value)}
                    placeholder="영어 단어"
                    className="flex-1 rounded-lg border border-white bg-white px-2.5 py-1.5 text-xs font-bold text-gray-800 shadow-2xs focus:border-pink-400 focus:outline-none"
                  />
                  <span className="text-gray-300">→</span>
                  <input
                    type="text"
                    value={word.korean}
                    onChange={e => updatePreviewWord(word.id, 'korean', e.target.value)}
                    placeholder="한국어 뜻"
                    className="flex-1 rounded-lg border border-white bg-white px-2.5 py-1.5 text-xs font-medium text-gray-700 shadow-2xs focus:border-pink-400 focus:outline-none"
                  />
                  <button
                    type="button"
                    onClick={() => deletePreviewWord(word.id)}
                    className="p-1.5 text-gray-400 hover:text-red-500"
                    title="단어 삭제"
                  >
                    <Trash2 size={14} />
                  </button>
                </div>
              ))}
            </div>

            {/* 추가 & 확정 버튼 영역 */}
            <div className="pt-3 border-t border-gray-100 flex items-center justify-between gap-3">
              <button
                type="button"
                onClick={addEmptyWord}
                className="inline-flex items-center gap-1.5 rounded-xl border border-pink-200 bg-white px-3 py-2 text-xs font-bold text-pink-600 transition-all hover:bg-pink-50"
              >
                <Plus size={14} /> 단어 추가
              </button>

              <button
                type="button"
                onClick={handleConfirmSet}
                className="flex-1 inline-flex items-center justify-center gap-2 rounded-xl bg-gradient-to-r from-pink-500 to-purple-500 px-5 py-2.5 text-xs font-extrabold text-white shadow-md transition-all hover:opacity-95"
              >
                <Check size={16} /> 이 단어들로 단어장 만들기!
              </button>
            </div>
          </div>
        </div>
      )}

      {/* ============================================================
          AI Vision 키 설정 모달
         ============================================================ */}
      {showApiKeyModal && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4 backdrop-blur-xs">
          <div className="w-full max-w-md rounded-3xl bg-white p-6 shadow-2xl animate-fade-in">
            <div className="flex items-center justify-between border-b border-gray-100 pb-3 mb-4">
              <div className="flex items-center gap-2">
                <span className="text-xl">🤖</span>
                <h3 className="text-sm font-extrabold text-gray-900">
                  AI Vision 설정 (Google Gemini)
                </h3>
              </div>
              <button
                type="button"
                onClick={() => setShowApiKeyModal(false)}
                className="text-gray-400 hover:text-gray-600"
              >
                <X size={18} />
              </button>
            </div>

            <p className="text-xs text-gray-600 leading-relaxed mb-3">
              스마트폰으로 비스듬히 찍거나 손글씨/독해 문제가 함께 나온 2페이지 펼침 시험지 사진도
              <strong> Google Gemini Vision AI</strong>를 사용하면 손글씨와 오른쪽 문제지는 100% 무시하고 왼쪽 표의 인쇄된 단어만 완벽하게 읽어옵니다.
            </p>

            <div className="mb-4 rounded-2xl bg-amber-50 p-3 border border-amber-200 text-[11px] text-amber-900 leading-relaxed">
              💡 <strong>무료 API 키 발급 방법 (10초 소요):</strong><br />
              1. 아래 링크를 눌러 구글 계정으로 로그인합니다.<br />
              2. <strong>Create API key</strong> 버튼을 누른 후 복사하여 아래에 붙여넣기만 하면 끝!<br />
              <a
                href="https://aistudio.google.com/app/apikey"
                target="_blank"
                rel="noreferrer"
                className="mt-1.5 inline-flex items-center gap-1 font-bold text-pink-600 hover:underline"
              >
                👉 Google AI Studio에서 무료 API 키 만들기 (클릭)
              </a>
            </div>

            <div className="mb-4">
              <label className="block text-xs font-bold text-gray-700 mb-1.5">
                Gemini API Key (AIza로 시작하는 키)
              </label>
              <input
                type="password"
                value={apiKeyInput}
                onChange={e => setApiKeyInput(e.target.value)}
                placeholder="AIzaSy..."
                className="w-full rounded-xl border border-gray-200 px-3.5 py-2.5 text-xs font-mono focus:border-pink-500 focus:outline-none"
              />
              {apiKeyInput.trim() && !apiKeyInput.trim().startsWith('AIza') && (
                <p className="mt-1 text-[11px] text-red-500 font-medium">
                  ⚠️ 구글 Gemini API 키는 보통 &apos;AIza&apos;로 시작합니다. 올바른 키인지 확인해 주세요.
                </p>
              )}
            </div>

            <div className="flex gap-2">
              {savedApiKey && (
                <button
                  type="button"
                  onClick={() => saveApiKey('')}
                  className="rounded-xl border border-gray-200 px-4 py-2.5 text-xs font-bold text-gray-500 hover:bg-gray-50"
                >
                  키 삭제
                </button>
              )}
              <button
                type="button"
                onClick={() => saveApiKey(apiKeyInput)}
                className="flex-1 rounded-xl bg-pink-500 py-2.5 text-xs font-bold text-white hover:bg-pink-600 shadow-xs"
              >
                저장하기
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  )
}
