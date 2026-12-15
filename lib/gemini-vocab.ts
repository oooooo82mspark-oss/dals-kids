/**
 * Google Gemini Vision API를 사용하여 시험지 사진에서
 * 인쇄된 Word / Meaning 단어만 추출하는 공통 유틸리티
 */

export interface ExtractedVocabItem {
  english: string
  korean: string
}

export interface GeminiVocabResult {
  title: string
  words: ExtractedVocabItem[]
}

export const WORKSHEET_OCR_PROMPT = `You are an expert OCR assistant specializing in English vocabulary worksheets.
Examine this worksheet image carefully and extract ONLY the printed vocabulary table.

CRITICAL RULES:
1. TWO-PAGE SPREADS: If the image shows two pages side by side (LEFT page: "# | Word | Meaning" vocabulary table; RIGHT page: "Question | Answer", Q1/Q2/Q3/Opinion Q), ONLY extract from the LEFT vocabulary table page and COMPLETELY IGNORE the right-hand Q&A page.
2. PRINTED vs HANDWRITTEN: Each numbered vocabulary cell (1 to 20) has two lines:
   - TOP LINE: Computer-printed (typeset) English word and printed Korean meaning -> EXTRACT THIS ONLY.
   - BOTTOM LINE: Student's handwritten copy in pencil/pen -> COMPLETELY IGNORE THIS.
3. NOISE TO IGNORE: Ignore pencil scribbles, red/blue circles, check marks, watermarks, "Date", "Name", "Teacher", "Parents", "Book Title", "Read out loud", and footer notes.
4. BOOK TITLE: Extract the printed Book Title above the vocabulary table if visible (e.g., "Mr. Putter and Tabby Feed the Fish", "Shampoozel", "One Fine Day").
5. COMPLETENESS: The table typically has 20 items (1-10 on the left half of the table, 11-20 on the right half of the table). Extract all printed items in order (1 through 20).

Return ONLY a JSON object in this exact format:
{
  "title": "Book Title",
  "words": [
    { "english": "word1", "korean": "뜻1" }
  ]
}`

const STANDARD_GEMINI_MODELS = [
  'gemini-2.5-flash',
  'gemini-2.5-flash-lite',
  'gemini-2.0-flash',
  'gemini-2.0-flash-lite',
  'gemini-2.5-pro',
  'gemini-1.5-flash',
  'gemini-1.5-flash-latest',
]

const EXCLUDED_MODEL_PATTERNS = [
  '-image',
  'imagen',
  'embedding',
  'aqa',
  'tts',
  'audio',
  'live',
  'robotics',
  'computer-use',
  'veo',
  'lyria',
  'gemma',
  '-thinking',
  'learnlm',
]

const IGNORED_ENGLISH_PATTERNS = [
  /^q\d+[.:]?\s/i,
  /^opinion\s*q/i,
  /^(teacher|parents|book\s*title|word|meaning)$/i,
  /^read out loud/i,
]

/**
 * ListModels 응답에서 OCR에 적합한 무료/표준 멀티모달 모델만 우선순위로 정렬
 */
export function selectGeminiVisionModels(availableModels: string[]): string[] {
  const usable = availableModels.filter(
    name => !EXCLUDED_MODEL_PATTERNS.some(pat => name.toLowerCase().includes(pat))
  )

  const prioritized = STANDARD_GEMINI_MODELS.filter(m => usable.includes(m))
  const remaining = usable.filter(m => !prioritized.includes(m))

  const isPreviewOrExp = (m: string) => m.includes('preview') || m.includes('-exp')
  const stableFlash = remaining.filter(m => !isPreviewOrExp(m) && m.includes('flash'))
  const stableOther = remaining.filter(m => !isPreviewOrExp(m) && !m.includes('flash'))
  const previewFlash = remaining.filter(m => isPreviewOrExp(m) && m.includes('flash'))

  const combined = [...prioritized, ...stableFlash, ...stableOther, ...previewFlash]
  return combined.length > 0 ? combined : [...STANDARD_GEMINI_MODELS]
}

/**
 * Gemini 2.5의 thought 파트를 제외하고 실제 응답 텍스트만 추출
 */
export function extractGeminiText(resData: any): string {
  const parts = resData?.candidates?.[0]?.content?.parts
  if (!Array.isArray(parts)) return ''
  return parts
    .filter((p: any) => !p?.thought && typeof p?.text === 'string')
    .map((p: any) => p.text)
    .join('\n')
    .trim()
}

/**
 * Gemini JSON 응답 파싱 및 Q&A·손글씨 중복·번호 노이즈 제거
 */
export function parseGeminiVocabResponse(textOutput: string): GeminiVocabResult {
  const cleanedText = textOutput.replace(/```(?:json)?/gi, '').replace(/```/g, '').trim()
  let parsed: any = null

  try {
    parsed = JSON.parse(cleanedText)
  } catch {
    const match = cleanedText.match(/\{[\s\S]*\}|\[[\s\S]*\]/)
    if (match) {
      try {
        parsed = JSON.parse(match[0])
      } catch {
        parsed = null
      }
    }
  }

  let rawWords: any[] = []
  let title = ''

  if (Array.isArray(parsed)) {
    rawWords = parsed
  } else if (parsed && typeof parsed === 'object') {
    rawWords = Array.isArray(parsed.words) ? parsed.words : []
    title = String(parsed.title || '')
      .replace(/^book\s*title\s*[:;.\-]?\s*/i, '')
      .trim()
  }

  const words: ExtractedVocabItem[] = []
  const seen = new Set<string>()

  for (const item of rawWords) {
    if (!item || typeof item !== 'object') continue
    const english = String(item.english || '')
      .replace(/^\d+[.)\s]+/, '')
      .replace(/\s+/g, ' ')
      .trim()
    const korean = String(item.korean || '')
      .replace(/^\d+[.)\s]+/, '')
      .replace(/\s+/g, ' ')
      .trim()

    if (!english || !korean) continue
    if (IGNORED_ENGLISH_PATTERNS.some(re => re.test(english))) continue

    const key = english.toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    words.push({ english, korean })
  }

  return { title, words }
}

const workingModelCache = new Map<string, string>()

function getCachedModel(apiKey: string): string | null {
  const keyTag = apiKey.slice(-8)
  const mem = workingModelCache.get(keyTag)
  if (mem) return mem
  if (typeof window !== 'undefined') {
    try {
      const raw = localStorage.getItem(`dals-gemini-model-${keyTag}`)
      if (raw) {
        workingModelCache.set(keyTag, raw)
        return raw
      }
    } catch {
      // ignore storage errors
    }
  }
  return null
}

function setCachedModel(apiKey: string, model: string) {
  const keyTag = apiKey.slice(-8)
  workingModelCache.set(keyTag, model)
  if (typeof window !== 'undefined') {
    try {
      localStorage.setItem(`dals-gemini-model-${keyTag}`, model)
    } catch {
      // ignore storage errors
    }
  }
}

async function trySingleGeminiModel(
  model: string,
  baseContents: any[],
  apiKey: string
): Promise<{ result?: GeminiVocabResult; error?: string; fatal?: boolean }> {
  const is25Flash = model.includes('2.5-flash')
  const attempts: { apiVer: 'v1beta' | 'v1'; useJsonMime: boolean; disableThinking: boolean }[] = [
    { apiVer: 'v1beta', useJsonMime: true, disableThinking: is25Flash },
  ]

  for (let idx = 0; idx < attempts.length; idx++) {
    const { apiVer, useJsonMime, disableThinking } = attempts[idx]
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), 18000)

    try {
      const url = `https://generativelanguage.googleapis.com/${apiVer}/models/${model}:generateContent?key=${apiKey}`
      const generationConfig: Record<string, any> = {
        temperature: 0.1,
        maxOutputTokens: 4096,
      }
      if (useJsonMime) {
        generationConfig.responseMimeType = 'application/json'
      }
      if (disableThinking && apiVer === 'v1beta') {
        generationConfig.thinkingConfig = { thinkingBudget: 0 }
      }

      const res = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ contents: baseContents, generationConfig }),
        signal: controller.signal,
      })

      if (!res.ok) {
        const errJson = await res.json().catch(() => ({}))
        const errMsg = errJson?.error?.message || `HTTP ${res.status}`

        if (
          res.status === 400 &&
          (errMsg.includes('API key not valid') || errJson?.error?.details?.[0]?.reason === 'API_KEY_INVALID')
        ) {
          return { error: `유효하지 않은 Gemini API 키입니다. (${errMsg})`, fatal: true }
        }

        // thinkingConfig 미지원 모델인 경우 1회 재시도
        if (res.status === 400 && disableThinking && errMsg.toLowerCase().includes('thinking')) {
          attempts.push({ apiVer, useJsonMime, disableThinking: false })
          continue
        }

        if (res.status === 404 && apiVer === 'v1beta') {
          attempts.push({ apiVer: 'v1', useJsonMime: false, disableThinking: false })
        }

        return { error: `${model} (${apiVer}): ${errMsg}` }
      }

      const resData = await res.json()
      const textOutput = extractGeminiText(resData)
      if (!textOutput) {
        return { error: `${model}: 빈 응답` }
      }

      const result = parseGeminiVocabResponse(textOutput)
      if (result.words.length > 0) {
        return { result }
      }
      return { error: `${model}: 단어 추출 결과 없음` }
    } catch (e: any) {
      const msg = e?.name === 'AbortError' ? '응답 시간 초과' : e?.message || String(e)
      return { error: `${model}: ${msg}` }
    } finally {
      clearTimeout(timer)
    }
  }

  return { error: `${model}: 호출 실패` }
}

/**
 * 사용 가능한 모델을 캐시 및 동적 탐색으로 빠르게 호출하여 Gemini Vision OCR 수행
 */
export async function requestGeminiVocabExtraction(
  base64Data: string,
  mimeType: string,
  apiKey: string
): Promise<GeminiVocabResult> {
  const baseContents = [
    {
      parts: [
        { text: WORKSHEET_OCR_PROMPT },
        {
          inline_data: {
            mime_type: mimeType,
            data: base64Data,
          },
        },
      ],
    },
  ]

  const errors: string[] = []
  const cachedModel = getCachedModel(apiKey)

  // 1단계: 직전에 성공한 모델이 있으면 ListModels 조회 없이 즉시 호출 (1~2초대 완료)
  if (cachedModel) {
    const quick = await trySingleGeminiModel(cachedModel, baseContents, apiKey)
    if (quick.fatal) throw new Error(quick.error)
    if (quick.result) return quick.result
    if (quick.error) errors.push(quick.error)
  }

  // 2단계: 캐시 미스 또는 실패 시 ListModels로 가용 모델 탐색 후 순차 시도
  let candidateModels = [...STANDARD_GEMINI_MODELS]
  try {
    const listRes = await fetch(
      `https://generativelanguage.googleapis.com/v1beta/models?key=${apiKey}`
    )
    if (listRes.ok) {
      const listData = await listRes.json()
      const available = (listData.models || [])
        .filter((m: any) => m.supportedGenerationMethods?.includes('generateContent'))
        .map((m: any) => String(m.name || '').replace(/^models\//, ''))
        .filter(Boolean)

      if (available.length > 0) {
        candidateModels = selectGeminiVisionModels(available)
      }
    }
  } catch (listErr) {
    console.warn('ListModels query failed, using default model list:', listErr)
  }

  for (const model of candidateModels.filter(m => m !== cachedModel).slice(0, 6)) {
    const attempt = await trySingleGeminiModel(model, baseContents, apiKey)
    if (attempt.fatal) throw new Error(attempt.error)
    if (attempt.result) {
      setCachedModel(apiKey, model)
      return attempt.result
    }
    if (attempt.error) errors.push(attempt.error)
  }

  throw new Error(`Google AI Vision 분석 실패: ${errors[0] || '단어를 인식하지 못했습니다.'}`)
}
