// 논문인지 판정하고 서지를 찾는 데 쓰는 PDF의 글 (문서를 열 때, 폴더 컬렉션의 문서를 뒤에서 판정할 때)
import type { PDFDocumentProxy } from 'pdfjs-dist';
import type { PaperProbe } from '../shared/types';
import { largestText, rangeText } from './pdftext';

export async function probe(pdf: PDFDocumentProxy): Promise<PaperProbe> {
  const meta = await pdf.getMetadata().catch(() => null);
  const info = (meta?.info ?? {}) as Record<string, unknown>;
  const str = (v: unknown) => (typeof v === 'string' ? v : undefined);
  return {
    numPages: pdf.numPages,
    info: { title: str(info.Title), author: str(info.Author), subject: str(info.Subject), keywords: str(info.Keywords) },
    headText: (await rangeText(pdf, 1, 3)).slice(0, 20000),
    tailText: (await rangeText(pdf, pdf.numPages - 1, pdf.numPages)).slice(0, 20000),
    largestText: await largestText(pdf, 1),
  };
}
