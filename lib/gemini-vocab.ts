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
  /^q\d+\b/i,
  /^opinion\s*q/i,
  /^(question|answer|teacher|parents|date|name|book\s*title|word|meaning)$/i,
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
      parsed = JSON.parse(match[0])
    }
  }

  let rawWords: any[] = []
  let title = ''

  if (Array.isArray(parsed)) {
    rawWords = parsed
  } else if (parsed && typeof parsed === 'object') {
    rawWords = Array.isArray(parsed.words) ? parsed.words : []
    title = String(parsed.title || '').trim()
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

/**
 * 사용 가능한 모델을 동적으로 탐색하여 Gemini Vision API 호출
 */
export async function requestGeminiVocabExtraction(
  base64Data: string,
  mimeType: string,
  apiKey: string
): Promise<GeminiVocabResult> {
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

  for (const model of candidateModels.slice(0, 8)) {
    // v1beta는 responseMimeType 지원, v1은 미지원(404 시에만 fallback)
    const attempts: { apiVer: 'v1beta' | 'v1'; useJsonMime: boolean }[] = [
      { apiVer: 'v1beta', useJsonMime: true },
    ]

    for (let idx = 0; idx < attempts.length; idx++) {
      const { apiVer, useJsonMime } = attempts[idx]
      try {
        const url = `https://generativelanguage.googleapis.com/${apiVer}/models/${model}:generateContent?key=${apiKey}`
        const body: Record<string, any> = {
          contents: baseContents,
          generationConfig: useJsonMime
            ? { responseMimeType: 'application/json', temperature: 0.1 }
            : { temperature: 0.1 },
        }

        const res = await fetch(url, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
        })

        if (!res.ok) {
          const errJson = await res.json().catch(() => ({}))
          const errMsg = errJson?.error?.message || `HTTP ${res.status}`

          // API 키 자체 오류는 재시도하지 않고 즉시 보고
          if (
            res.status === 400 &&
            (errMsg.includes('API key not valid') || errJson?.error?.details?.[0]?.reason === 'API_KEY_INVALID')
          ) {
            throw new Error(`유효하지 않은 Gemini API 키입니다. (${errMsg})`)
          }

          if (res.status === 404 && apiVer === 'v1beta') {
            attempts.push({ apiVer: 'v1', useJsonMime: false })
          }

          errors.push(`${model} (${apiVer}): ${errMsg}`)
          continue
        }

        const resData = await res.json()
        const textOutput = extractGeminiText(resData)
        if (!textOutput) {
          errors.push(`${model}: 빈 응답`)
          continue
        }

        const result = parseGeminiVocabResponse(textOutput)
        if (result.words.length > 0) {
          return result
        }
        errors.push(`${model}: 단어 추출 결과 없음`)
      } catch (e: any) {
        if (e?.message?.includes('유효하지 않은 Gemini API 키')) {
          throw e
        }
        errors.push(`${model}: ${e?.message || String(e)}`)
      }
    }
  }

  throw new Error(`Google AI Vision 분석 실패: ${errors[0] || '단어를 인식하지 못했습니다.'}`)
}
