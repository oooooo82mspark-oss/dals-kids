import { NextRequest, NextResponse } from 'next/server'
import { requestGeminiVocabExtraction } from '@/lib/gemini-vocab'

export async function POST(req: NextRequest) {
  try {
    const formData = await req.formData()
    const file = formData.get('file') as File | null
    const apiKey = ((formData.get('apiKey') as string) || process.env.GEMINI_API_KEY || '').trim()

    if (!file) {
      return NextResponse.json({ error: '파일이 제공되지 않았습니다.' }, { status: 400 })
    }

    if (!apiKey) {
      return NextResponse.json(
        {
          error: 'NO_API_KEY',
          message: '사진 속 표와 손글씨를 정확하게 읽으려면 무료 Gemini API 키가 필요합니다.',
        },
        { status: 400 }
      )
    }

    const arrayBuffer = await file.arrayBuffer()
    const base64Data = Buffer.from(arrayBuffer).toString('base64')
    const mimeType = file.type || 'image/jpeg'

    const { words, title } = await requestGeminiVocabExtraction(base64Data, mimeType, apiKey)
    return NextResponse.json({ words, title })
  } catch (err: any) {
    console.error('Extract words error:', err)
    return NextResponse.json(
      { error: 'SERVER_ERROR', message: err?.message || '단어 추출 중 오류가 발생했습니다.' },
      { status: 500 }
    )
  }
}
