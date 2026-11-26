// 번역본 PDF 만들기를 별도 작업 스레드에서 한다.
// pdf-lib·글꼴 처리가 1초 남짓 걸리는데, main 프로세스에서 하면 그동안 저장·질문 응답 등이 멈추기 때문.
// 번역하는 동안 같은 스레드를 계속 쓴다: 원본 PDF·쪽 정보는 처음 한 번만 받고, 이후엔 번역문만 받는다.
import { parentPort } from 'node:worker_threads';
import type { TPage } from '../shared/translation';
import { renderTranslation } from './translate-render';

let original: Uint8Array | null = null;
let pages: TPage[] = [];

type Msg =
  | { type: 'init'; original: Uint8Array; pages: TPage[] }
  | { type: 'render'; id: number; translated: Record<string, string> };

parentPort!.on('message', async (m: Msg) => {
  if (m.type === 'init') {
    original = m.original;
    pages = m.pages;
    return;
  }
  try {
    if (!original) throw new Error('원본 PDF를 받지 못했습니다');
    const r = await renderTranslation(original, pages, m.translated);
    parentPort!.postMessage({ id: m.id, ok: true, bytes: r.bytes, links: r.links }, [r.bytes.buffer as ArrayBuffer]);
  } catch (err) {
    parentPort!.postMessage({ id: m.id, ok: false, error: err instanceof Error ? (err.stack ?? err.message) : String(err) });
  }
});
