import type { Metadata, Viewport } from 'next'
import '../vocab/vocab.css'

export const metadata: Metadata = {
  title: '달스키즈 북 리포트 📝 | BOOK REPORT 보관함',
  description:
    '영어 학원에서 작성한 BOOK REPORT 페이지만 깔끔하게 캡쳐해서 날짜별로 모아두고, 아이가 공책에 받아적을 때 크게 열어볼 수 있어요.',
}

export const viewport: Viewport = {
  colorScheme: 'light',
  themeColor: '#fff0f6',
}

export default function BookReportLayout({
  children,
}: {
  children: React.ReactNode
}) {
  return <>{children}</>
}
