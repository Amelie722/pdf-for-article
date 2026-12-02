// 지금 고른 글을 쪽마다 글자·위치(쪽 대비 비율)로 읽는다.
// annotations 모듈의 readSelection과 같은 결과를 내야 한다: 고르기만 했을 때의 번역과 칠한 뒤의 번역이 같은 글로 저장된 번역을 함께 쓴다.
// (annotations.ts는 지금 손댈 수 없는 수정이 남아 있어 같은 계산을 여기 둔다. 그 파일을 정리하면 annotations도 이것을 쓰게 바꾼다.
//  둘이 같은지는 drag-translate-test.js가 "고른 뒤 칠해도 Claude를 다시 부르지 않음"으로 잰다.)
import type { SnippetPart } from '../shared/types';
import { mergeRects } from './modules/annotations';
import type { PageView } from './modules/viewer';

/** 줄바꿈 하이픈은 남기고(복합어 보호), 공백을 정리한다. */
const cleanText = (s: string) => s.replace(/-\n\s*/g, '-').replace(/\s+/g, ' ').trim();

/** 선택 범위의 글자. pdf.js는 줄 끝을 <br>로 표시하므로 공백으로 바꿔 단어가 붙지 않게 한다. */
function rangeText(r: Range): string {
  const frag = r.cloneContents();
  frag.querySelectorAll('br').forEach((br) => br.replaceWith('\n'));
  return frag.textContent ?? '';
}

export function readSelectionParts(pages: PageView[]): SnippetPart[] {
  const sel = window.getSelection();
  if (!sel || sel.isCollapsed || sel.rangeCount === 0) return [];
  const range = sel.getRangeAt(0);
  const result: SnippetPart[] = [];
  for (const page of pages) {
    if (!range.intersectsNode(page.textLayer)) continue;
    // 이 페이지에 해당하는 부분만 잘라낸다
    const pr = document.createRange();
    pr.selectNodeContents(page.textLayer);
    if (range.compareBoundaryPoints(Range.START_TO_START, pr) > 0) pr.setStart(range.startContainer, range.startOffset);
    if (range.compareBoundaryPoints(Range.END_TO_END, pr) < 0) pr.setEnd(range.endContainer, range.endOffset);
    const box = page.div.getBoundingClientRect();
    const rects = Array.from(pr.getClientRects())
      .filter((r) => r.width > 1 && r.height > 1)
      .map((r) => ({
        x: (r.left - box.left) / box.width,
        y: (r.top - box.top) / box.height,
        w: r.width / box.width,
        h: r.height / box.height,
      }))
      .filter((r) => r.x >= -0.01 && r.y >= -0.01 && r.x < 1 && r.y < 1);
    const text = cleanText(rangeText(pr));
    if (rects.length && text) result.push({ page: page.index, rects: mergeRects(rects), text });
  }
  return result;
}
