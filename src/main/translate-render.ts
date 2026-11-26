// 번역본 PDF 만들기: 원본 쪽을 그대로 두고, 번역할 블록 자리를 흰색으로 덮은 뒤 한글을 같은 자리에 배치한다.
// 문장마다 번역본에서 차지한 위치를 기록해, 원문·번역 하이라이트를 연결하는 데 쓴다.
import fontkit from '@pdf-lib/fontkit';
import { existsSync, readFileSync } from 'node:fs';
import { PDFDocument, PDFFont, rgb } from 'pdf-lib';
import type { SentenceLink, TPage } from '../shared/translation';
import type { NormRect } from '../shared/types';

/** 한글 글꼴: Windows 기본 '맑은 고딕'을 쓰고, 문서에는 쓴 글자만 담는다 */
const FONT_CANDIDATES = ['C:\\Windows\\Fonts\\malgun.ttf', '/System/Library/Fonts/AppleSDGothicNeo.ttc', '/usr/share/fonts/truetype/nanum/NanumGothic.ttf'];

export function findKoreanFont(): string {
  return FONT_CANDIDATES.find((p) => existsSync(p)) ?? '';
}

interface Token {
  text: string;
  sent: number; // 블록 안 문장 번호
  space: boolean; // 앞에 띄어쓰기
}

/** 띄어쓰기 단위로 자르되, 너무 긴 덩어리는 글자 단위로 쪼갠다 */
function tokenize(sentences: string[]): Token[] {
  const out: Token[] = [];
  sentences.forEach((s, si) => {
    s.split(/\s+/)
      .filter(Boolean)
      .forEach((w, wi) => out.push({ text: w, sent: si, space: out.length > 0 && (wi > 0 || true) }));
  });
  if (out[0]) out[0].space = false;
  return out;
}

interface Placed {
  line: number;
  x: number;
  w: number;
  sent: number;
  text: string;
}

/** 폭 width 안에 줄바꿈. 반환: 놓인 조각들과 줄 수 */
function layout(tokens: Token[], font: PDFFont, size: number, width: number): { placed: Placed[]; lines: number } {
  const placed: Placed[] = [];
  const space = font.widthOfTextAtSize(' ', size);
  let line = 0;
  let x = 0;
  const put = (text: string, sent: number, withSpace: boolean) => {
    const w = font.widthOfTextAtSize(text, size);
    const sp = withSpace && x > 0 ? space : 0;
    if (x > 0 && x + sp + w > width) {
      line++;
      x = 0;
      placed.push({ line, x, w, sent, text });
      x = w;
      return;
    }
    placed.push({ line, x: x + sp, w, sent, text });
    x += sp + w;
  };
  for (const t of tokens) {
    const w = font.widthOfTextAtSize(t.text, size);
    if (w <= width) {
      put(t.text, t.sent, t.space);
      continue;
    }
    // 한 단어가 폭보다 길면 글자 단위로
    let first = true;
    for (const ch of Array.from(t.text)) {
      put(ch, t.sent, first && t.space);
      first = false;
    }
  }
  return { placed, lines: placed.length ? line + 1 : 0 };
}

export async function renderTranslation(
  original: Uint8Array,
  pages: TPage[],
  translated: Record<string, string>,
): Promise<{ bytes: Uint8Array; links: SentenceLink[] }> {
  const fontPath = findKoreanFont();
  if (!fontPath) throw new Error('한글 글꼴을 찾지 못했습니다 (맑은 고딕).');
  const doc = await PDFDocument.load(original, { ignoreEncryption: true });
  doc.registerFontkit(fontkit);
  const fontBytes = readFileSync(fontPath);
  const font = await doc.embedFont(fontBytes, { subset: true });
  // 글꼴에 없는 기호(특수 글머리표 등)는 비슷한 기호로 바꿔 깨지지 않게 한다
  const fk = fontkit.create(fontBytes) as unknown as { hasGlyphForCodePoint(cp: number): boolean };
  const has = (ch: string) => fk.hasGlyphForCodePoint(ch.codePointAt(0)!);
  const bullet = ['•', '·', '-'].find(has) ?? '-';
  const SIMILAR: Array<[RegExp, string]> = [
    [/[▪■●◆◇◼◾▫□○◦⚫⚪⦁∙❖➢➤►▶▸▹➔➜✦✧★☆]/u, bullet],
    [/[✓✔☑]/u, '√'],
    [/[✗✘☒]/u, '×'],
    [/[‐‑‒–—―]/u, '-'],
    [/[“”„]/u, '"'],
    [/[‘’‚]/u, "'"],
  ];
  // 기호 글꼴(Symbol·Wingdings)의 글머리표는 PDF에서 사용자 정의 영역(U+E000~F8FF) 문자나 \uFFFD(U+FFFD)로 나온다.
  // 맑은 고딕에 \uFFFD가 있어서 그대로 그리면 깨진 글자처럼 보이므로 글머리표로 바꾼다.
  const SYMBOL_BULLET = /[\uE000-\uF8FF\uFFFD\uFFFC]/u;
  const safeText = (s: string) =>
    Array.from(s)
      .map((ch) => {
        if (SYMBOL_BULLET.test(ch)) return bullet;
        if (/\s/.test(ch) || has(ch)) return ch;
        const sub = SIMILAR.find(([re]) => re.test(ch))?.[1];
        return sub && has(sub) ? sub : '';
      })
      .join('');
  const links: SentenceLink[] = [];
  const pdfPages = doc.getPages();

  for (const tp of pages) {
    const page = pdfPages[tp.page - 1];
    if (!page) continue;
    const [vx0, , vx1, vy1] = tp.view;
    const W = vx1 - vx0;
    const H = tp.view[3] - tp.view[1];
    const norm = (x0: number, yTop: number, x1: number, yBot: number): NormRect => ({
      x: (x0 - vx0) / W,
      y: (vy1 - yTop) / H,
      w: (x1 - x0) / W,
      h: (yTop - yBot) / H,
    });

    for (const b of tp.blocks) {
      if (b.skip) continue;
      const ko = b.sentences.map((s) => safeText(translated[s.id]?.trim() || s.text));
      if (b.sentences.every((s) => !translated[s.id])) continue; // 번역 결과가 없으면 원문 그대로 둔다
      const width = Math.max(10, b.x1 - b.x0);
      const height = Math.max(b.size, b.y1 - b.y0);
      const tokens = tokenize(ko);

      // 들어갈 때까지 글자 크기를 줄인다 (원래의 55%까지). 그래도 넘치면 조금 넘치게 둔다.
      let size = b.size * 0.92;
      const minSize = Math.max(4.5, b.size * 0.55);
      let lay = layout(tokens, font, size, width);
      while (lay.lines * size * 1.3 > height + size * 0.4 && size > minSize) {
        size = Math.max(minSize, size * 0.94);
        lay = layout(tokens, font, size, width);
      }
      const lineH = size * 1.3;

      // 원문 글자 덮기
      page.drawRectangle({
        x: b.x0 - 1,
        y: b.y0 - 1,
        width: width + 2,
        height: b.y1 - b.y0 + 2,
        color: b.bg ? rgb(b.bg[0], b.bg[1], b.bg[2]) : rgb(1, 1, 1),
      });
      // 같은 줄·같은 문장 조각은 한 번에 그린다 (글자 사이 간격 유지)
      const runs = new Map<string, { line: number; sent: number; x0: number; x1: number; parts: Placed[] }>();
      for (const p of lay.placed) {
        const key = `${p.line}:${p.sent}`;
        const r = runs.get(key);
        if (r) {
          r.x1 = p.x + p.w;
          r.parts.push(p);
        } else runs.set(key, { line: p.line, sent: p.sent, x0: p.x, x1: p.x + p.w, parts: [p] });
      }
      const sentRects = new Map<number, NormRect[]>();
      for (const r of runs.values()) {
        const baseline = b.y1 - size * 0.95 - r.line * lineH;
        if (!sentRects.has(r.sent)) sentRects.set(r.sent, []);
        sentRects.get(r.sent)!.push(norm(b.x0 + r.x0, baseline + size * 0.9, b.x0 + r.x1, baseline - size * 0.28));
      }
      // 한 줄을 띄어쓰기까지 포함한 하나의 글로 그린다 (단어마다 따로 그리면 글자 선택이 단어 단위로 끊긴다)
      const spaceW = font.widthOfTextAtSize(' ', size);
      const lines = new Map<number, Placed[]>();
      for (const p of lay.placed) {
        if (!lines.has(p.line)) lines.set(p.line, []);
        lines.get(p.line)!.push(p);
      }
      for (const [line, parts] of lines) {
        parts.sort((a, c) => a.x - c.x);
        let text = '';
        let end = parts[0].x;
        for (const p of parts) {
          if (text && p.x - end > spaceW * 0.5) text += ' ';
          text += p.text;
          end = p.x + p.w;
        }
        page.drawText(text, { x: b.x0 + parts[0].x, y: b.y1 - size * 0.95 - line * lineH, size, font, color: rgb(0.08, 0.08, 0.1) });
      }
      b.sentences.forEach((s, si) =>
        links.push({ id: s.id, page: tp.page, orig: s.rects, ko: sentRects.get(si) ?? [], text: s.text, koText: ko[si] }),
      );
    }
  }
  const bytes = await doc.save();
  return { bytes, links };
}
