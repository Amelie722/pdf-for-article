// 화면에 띄운 PDF와 따로 여는 사본. 오래 걸리는 일(번역용 본문 분석, 질문에 보낼 본문 읽기)은 이것으로 한다:
// 화면의 PDF는 다른 논문을 열면 닫히므로, 그것을 쓰면 일이 중간에 끊긴다. 다 쓰면 destroy()로 닫는다.
import * as pdfjsLib from 'pdfjs-dist';
import type { PDFDocumentProxy } from 'pdfjs-dist';
import type { Api } from '../shared/types';

export async function openPdfCopy(api: Api, docId: string): Promise<PDFDocumentProxy> {
  const data = await api.readDocument(docId);
  try {
    return await pdfjsLib.getDocument({ data, cMapUrl: './cmaps/', cMapPacked: true, standardFontDataUrl: './standard_fonts/' }).promise;
  } catch (err) {
    console.warn('[pdf] 사본을 열지 못함', docId, err);
    throw new Error('PDF를 열지 못했어요. 암호가 걸렸거나 파일이 손상됐을 수 있어요.');
  }
}

/** main에서 온 오류의 앞부분(통신 설명)을 떼고 이유만 */
export const reasonOf = (err: unknown) => (err instanceof Error ? err.message : String(err)).replace(/^Error invoking remote method '[^']+': (Error: )?/, '');
