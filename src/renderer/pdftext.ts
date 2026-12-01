// PDF에서 글자 꺼내기 (논문 판정, Claude 질문에 사용).
import type { PDFDocumentProxy } from 'pdfjs-dist';

interface Item {
  str: string;
  hasEOL: boolean;
  transform: number[];
}

async function items(pdf: PDFDocumentProxy, page: number): Promise<Item[]> {
  const p = await pdf.getPage(page);
  const content = await p.getTextContent();
  return content.items.filter((i) => 'str' in i) as Item[];
}

export async function pageText(pdf: PDFDocumentProxy, page: number): Promise<string> {
  return (await items(pdf, page))
    .map((i) => i.str + (i.hasEOL ? '\n' : ''))
    .join('')
    .replace(/[ \t]+/g, ' ')
    .trim();
}

/** 여러 쪽 글자를 이어 붙인다 (from~to, 1부터) */
export async function rangeText(pdf: PDFDocumentProxy, from: number, to: number): Promise<string> {
  const out: string[] = [];
  for (let i = Math.max(1, from); i <= Math.min(pdf.numPages, to); i++) out.push(await pageText(pdf, i));
  return out.join('\n');
}

/** 그 쪽에서 가장 큰 글씨로 쓰인 줄 (보통 논문 제목) */
export async function largestText(pdf: PDFDocumentProxy, page = 1): Promise<string> {
  const list = (await items(pdf, page)).filter((i) => i.str.trim());
  const size = (i: Item) => Math.abs(i.transform[3]) || Math.abs(i.transform[0]);
  const max = Math.max(0, ...list.filter((i) => i.str.trim().length >= 3).map(size));
  if (!max) return '';
  return list
    .filter((i) => size(i) >= max * 0.9)
    .map((i) => i.str)
    .join(' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 300);
}

/** 글자 수 제한. 이 정도면 대부분의 논문이 통째로 들어간다 (약 15만 토큰). */
const MAX_CHARS = 500_000;

/** 전체 본문을 [p.N] 표시와 함께. 너무 길면 쪽 단위로 자르고 자른 쪽을 알려 준다. */
export async function fullText(pdf: PDFDocumentProxy): Promise<{ text: string; truncatedAtPage?: number }> {
  const parts: string[] = [];
  let len = 0;
  for (let i = 1; i <= pdf.numPages; i++) {
    const t = `[p.${i}]\n${await pageText(pdf, i)}\n`;
    if (len + t.length > MAX_CHARS && parts.length) return { text: parts.join('\n'), truncatedAtPage: i - 1 };
    parts.push(t);
    len += t.length;
  }
  return { text: parts.join('\n') };
}
