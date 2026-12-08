/**
 * 2단 영단어 시험지(# | Word | Meaning | # | Word | Meaning) 표 구조를
 * 픽셀 단위로 자동 감지하여 "컴퓨터 인쇄 행(각 칸 상단)"만 잘라내어 인식하는 로컬 OCR 모듈
 */

export interface GridExtractedResult {
  title: string
  words: { english: string; korean: string }[]
}

/** 2페이지 펼침 이미지 여부 (가로가 세로보다 1.15배 이상 넓으면 좌/우 펼침) */
export function isSpreadImage(width: number, height: number): boolean {
  return width > height * 1.15
}

/** 모든 브라우저·모바일 WebView에서 EXIF 회전을 반영해 안전하게 이미지를 로드 */
export function loadImageElement(file: File): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(file)
    const img = new Image()
    img.onload = () => {
      URL.revokeObjectURL(url)
      resolve(img)
    }
    img.onerror = err => {
      URL.revokeObjectURL(url)
      reject(err)
    }
    img.src = url
  })
}

interface TableGridLayout {
  hTop: number
  hBot: number
  hRight: number
  tableBot: number
  leftNumEnd: number
  leftDivider: number
  leftEnd: number
  rightNumEnd: number
  rightDivider: number
}

function isColoredPixel(r: number, g: number, b: number, minDiff = 20, minChannel = 55): boolean {
  const maxC = Math.max(r, g, b)
  const minC = Math.min(r, g, b)
  return maxC - minC > minDiff && minC > minChannel
}

/** 노란색 또는 파란색 헤더 바와 두 개의 # 세로 색상 열을 통해 표 좌표 자동 탐지 */
function detectTableGrid(data: Uint8ClampedArray, pw: number, ph: number): TableGridLayout | null {
  const yHeaderMin = Math.floor(ph * 0.12)
  const yHeaderMax = Math.floor(ph * 0.40)
  const xScanStart = Math.floor(pw * 0.08)
  const xScanEnd = Math.floor(pw * 0.90)

  const headerRows: number[] = []
  for (let y = yHeaderMin; y < yHeaderMax; y++) {
    let colored = 0
    let samples = 0
    for (let x = xScanStart; x < xScanEnd; x += 3) {
      const idx = (y * pw + x) * 4
      if (isColoredPixel(data[idx], data[idx + 1], data[idx + 2])) colored++
      samples++
    }
    if (samples > 0 && colored > samples * 0.52) {
      headerRows.push(y)
    }
  }

  if (headerRows.length < 8) return null
  const hTop = headerRows[0]
  const hBot = headerRows[headerRows.length - 1]

  // 헤더 우측 끝 탐지
  let hRight = pw - 1
  for (let x = pw - 1; x > Math.floor(pw * 0.5); x--) {
    let c = 0
    for (let y = hTop + 2; y <= hBot - 2; y += 2) {
      const idx = (y * pw + x) * 4
      if (isColoredPixel(data[idx], data[idx + 1], data[idx + 2], 18, 50)) c++
    }
    if (c >= 3) {
      hRight = x
      break
    }
  }

  // 세로 색상 열(#1-10, #11-20) 2개 탐지
  const yBodyStart = hBot + 5
  const yBodyMidEnd = Math.floor(ph * 0.80)
  const stripXs: number[] = []

  for (let x = 2; x < Math.floor(pw * 0.72); x++) {
    let colored = 0
    let samples = 0
    for (let y = yBodyStart; y < yBodyMidEnd; y += 3) {
      const idx = (y * pw + x) * 4
      if (isColoredPixel(data[idx], data[idx + 1], data[idx + 2])) colored++
      samples++
    }
    if (samples > 0 && colored > samples * 0.52) {
      stripXs.push(x)
    }
  }

  const clusters: { s: number; e: number }[] = []
  for (const x of stripXs) {
    if (clusters.length === 0 || x - clusters[clusters.length - 1].e > 5) {
      clusters.push({ s: x, e: x })
    } else {
      clusters[clusters.length - 1].e = x
    }
  }

  if (clusters.length < 2) return null
  const s0 = clusters[0]
  const s1 = clusters[1]

  // 첫 번째 # 색상 열의 하단 끝 탐지
  const mx = Math.floor((s0.s + s0.e) / 2)
  let tableBot = Math.floor(ph * 0.88)
  for (let y = Math.floor(ph * 0.96); y > hBot + 30; y--) {
    const idx = (y * pw + mx) * 4
    if (isColoredPixel(data[idx], data[idx + 1], data[idx + 2], 18, 50)) {
      tableBot = y
      break
    }
  }

  if (tableBot - hBot < ph * 0.35) return null

  const findDivider = (xStart: number, xEnd: number): number => {
    let bestX = Math.floor((xStart + xEnd) / 2)
    let bestDark = -1
    const mid0 = Math.floor(xStart + (xEnd - xStart) * 0.40)
    const mid1 = Math.floor(xStart + (xEnd - xStart) * 0.62)

    for (let x = mid0; x <= mid1; x++) {
      let dark = 0
      for (let y = hTop; y <= hBot; y++) {
        const idx = (y * pw + x) * 4
        const m = Math.max(data[idx], data[idx + 1], data[idx + 2])
        if (m < 145) dark++
      }
      if (dark > bestDark) {
        bestDark = dark
        bestX = x
      }
    }
    return bestX
  }

  const leftDivider = findDivider(s0.e, s1.s)
  const rightDivider = findDivider(s1.e, hRight)

  return {
    hTop,
    hBot,
    hRight,
    tableBot,
    leftNumEnd: s0.e,
    leftDivider,
    leftEnd: s1.s,
    rightNumEnd: s1.e,
    rightDivider,
  }
}

/**
 * max(R, G, B) 정규화를 통해 파란/노란 형광펜, 빨간 채점선, 연한 연필 자국을 관통하고
 * 새까만 컴퓨터 인쇄 잉크만 3배 확대 + 여백 패딩으로 선명하게 추출
 */
function renderMaxRgbUpscaledCell(
  srcData: Uint8ClampedArray,
  srcW: number,
  sx: number,
  sy: number,
  sw: number,
  sh: number
): HTMLCanvasElement | null {
  if (sw < 6 || sh < 6) return null

  const small = document.createElement('canvas')
  small.width = sw
  small.height = sh
  const sCtx = small.getContext('2d')
  if (!sCtx) return null

  const outImg = sCtx.createImageData(sw, sh)
  const dst = outImg.data

  let minM = 255
  let maxM = 0
  for (let y = 0; y < sh; y++) {
    for (let x = 0; x < sw; x++) {
      const idx = ((sy + y) * srcW + (sx + x)) * 4
      const m = Math.max(srcData[idx], srcData[idx + 1], srcData[idx + 2])
      if (m < minM) minM = m
      if (m > maxM) maxM = m
    }
  }

  const range = Math.max(1, maxM - minM)
  for (let y = 0; y < sh; y++) {
    for (let x = 0; x < sw; x++) {
      const sIdx = ((sy + y) * srcW + (sx + x)) * 4
      const dIdx = (y * sw + x) * 4
      const m = Math.max(srcData[sIdx], srcData[sIdx + 1], srcData[sIdx + 2])
      const norm = (m - minM) / range
      const v =
        norm < 0.42 ? 0 : norm > 0.68 ? 255 : Math.round(((norm - 0.42) / 0.26) * 255)
      dst[dIdx] = v
      dst[dIdx + 1] = v
      dst[dIdx + 2] = v
      dst[dIdx + 3] = 255
    }
  }
  sCtx.putImageData(outImg, 0, 0)

  const scale = 3
  const pad = 16
  const up = document.createElement('canvas')
  up.width = sw * scale + pad * 2
  up.height = sh * scale + pad * 2
  const uCtx = up.getContext('2d')
  if (!uCtx) return small

  uCtx.fillStyle = '#ffffff'
  uCtx.fillRect(0, 0, up.width, up.height)
  uCtx.imageSmoothingEnabled = true
  uCtx.imageSmoothingQuality = 'high'
  uCtx.drawImage(small, pad, pad, sw * scale, sh * scale)
  return up
}

function cleanCellEnglish(raw: string): string {
  return raw
    .replace(/^[^a-zA-Z]+|[^a-zA-Z~]+$/g, '')
    .replace(/\s+/g, ' ')
    .trim()
}

function cleanCellKorean(raw: string): string {
  return raw
    .replace(/^[|\[\]{}_\\\/'"`.,]+|[|\[\]{}_\\\/'"`.,]+$/g, '')
    .replace(/\s+/g, ' ')
    .trim()
}

/**
 * 2단 표 구조가 감지되면 각 행 상단의 컴퓨터 인쇄 셀(1~20)만 잘라내어 정밀 인식
 */
export async function extractWordsViaTableGridOCR(
  img: HTMLImageElement,
  onProgress?: (msg: string) => void
): Promise<GridExtractedResult | null> {
  const natW = img.naturalWidth || img.width
  const natH = img.naturalHeight || img.height
  if (!natW || !natH) return null

  const spread = isSpreadImage(natW, natH)
  const srcW = spread ? Math.round(natW * 0.54) : natW
  const srcH = natH

  const workCanvas = document.createElement('canvas')
  workCanvas.width = srcW
  workCanvas.height = srcH
  const wCtx = workCanvas.getContext('2d')
  if (!wCtx) return null
  wCtx.drawImage(img, 0, 0, srcW, srcH, 0, 0, srcW, srcH)

  const imgData = wCtx.getImageData(0, 0, srcW, srcH).data
  const grid = detectTableGrid(imgData, srcW, srcH)
  if (!grid) return null

  onProgress?.('📐 단어 표 격자 감지 완료! 인쇄된 20칸 분리 중...')

  const Tesseract = await import('tesseract.js')
  const createSafeWorker = async (lang: string) => {
    try {
      return await Tesseract.createWorker(lang, 1, { langPath: '/tessdata' })
    } catch {
      return await Tesseract.createWorker(lang)
    }
  }

  const wEng = await createSafeWorker('eng')
  const wKor = await createSafeWorker('kor')

  try {
    await wEng.setParameters({ tessedit_pageseg_mode: Tesseract.PSM.SINGLE_LINE })
    await wKor.setParameters({ tessedit_pageseg_mode: Tesseract.PSM.SINGLE_LINE })

    // 상단 Book Title 추출 시도
    let detectedTitle = ''
    try {
      const titleTop = Math.max(0, grid.hTop - Math.round(srcH * 0.14))
      const titleH = Math.max(20, grid.hTop - titleTop - 4)
      const titleCanvas = document.createElement('canvas')
      titleCanvas.width = srcW * 2
      titleCanvas.height = titleH * 2
      const tCtx = titleCanvas.getContext('2d')
      if (tCtx) {
        tCtx.imageSmoothingEnabled = true
        tCtx.imageSmoothingQuality = 'high'
        tCtx.drawImage(workCanvas, 0, titleTop, srcW, titleH, 0, 0, titleCanvas.width, titleCanvas.height)
        await wEng.setParameters({ tessedit_pageseg_mode: Tesseract.PSM.AUTO })
        const tRes = await wEng.recognize(titleCanvas)
        const lines = (tRes?.data?.text || '').split(/\r?\n/).map(l => l.trim()).filter(Boolean)
        const titleLine = lines.find(l => /book\s*title/i.test(l))
        if (titleLine) {
          detectedTitle = titleLine.replace(/.*book\s*title\s*[:;.\-]?\s*/i, '').trim()
        }
        await wEng.setParameters({ tessedit_pageseg_mode: Tesseract.PSM.SINGLE_LINE })
      }
    } catch {
      // 제목 추출 실패 시 무시
    }

    const rowH = (grid.tableBot - grid.hBot) / 10
    const leftWords: { english: string; korean: string }[] = []
    const rightWords: { english: string; korean: string }[] = []

    const recognizeCell = async (
      sx: number,
      sy: number,
      sw: number,
      sh: number,
      worker: Awaited<ReturnType<typeof createSafeWorker>>
    ) => {
      const cellCanvas = renderMaxRgbUpscaledCell(imgData, srcW, sx, sy, sw, sh)
      if (!cellCanvas) return ''
      const res = await worker.recognize(cellCanvas)
      return res?.data?.text || ''
    }

    for (let r = 0; r < 10; r++) {
      onProgress?.(`🔍 인쇄 단어 추출 중... (${r * 2 + 1}/20)`)
      const y = Math.max(0, Math.round(grid.hBot + r * rowH + 2))
      const h = Math.max(10, Math.round(rowH * 0.43))

      const rawEn1 = await recognizeCell(
        grid.leftNumEnd + 3,
        y,
        grid.leftDivider - grid.leftNumEnd - 6,
        h,
        wEng
      )
      const rawKo1 = await recognizeCell(
        grid.leftDivider + 3,
        y,
        grid.leftEnd - grid.leftDivider - 6,
        h,
        wKor
      )

      const en1 = cleanCellEnglish(rawEn1)
      const ko1 = cleanCellKorean(rawKo1)
      if (en1 || ko1) {
        leftWords.push({
          english: en1 || '(직접 입력)',
          korean: ko1 || '(뜻 입력)',
        })
      }

      const rawEn2 = await recognizeCell(
        grid.rightNumEnd + 3,
        y,
        grid.rightDivider - grid.rightNumEnd - 6,
        h,
        wEng
      )
      const rawKo2 = await recognizeCell(
        grid.rightDivider + 3,
        y,
        grid.hRight - grid.rightDivider - 6,
        h,
        wKor
      )

      const en2 = cleanCellEnglish(rawEn2)
      const ko2 = cleanCellKorean(rawKo2)
      if (en2 || ko2) {
        rightWords.push({
          english: en2 || '(직접 입력)',
          korean: ko2 || '(뜻 입력)',
        })
      }
    }

    const combined = [...leftWords, ...rightWords].filter(
      w => w.english !== '(직접 입력)' && w.korean !== '(뜻 입력)'
    )
    if (combined.length < 5) return null

    return {
      title: detectedTitle,
      words: [...leftWords, ...rightWords],
    }
  } finally {
    await wEng.terminate()
    await wKor.terminate()
  }
}
