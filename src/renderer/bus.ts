// 화면 쪽 모듈끼리 주고받는 이벤트. 모듈은 서로를 직접 부르지 않고 이벤트로 연결한다.
import type { PDFDocumentProxy } from 'pdfjs-dist';
import type { Annotation, DocumentRecord, PaperMeta, SnippetPart } from '../shared/types';
import type { SentenceLink } from '../shared/translation';
import type { Cover } from './textfind';

export interface BusEvents {
  'document:opened': { doc: DocumentRecord; pdf: PDFDocumentProxy };
  'document:closed': undefined;
  'annotations:changed': { docId: string };
  /** 다른 모듈(근거 팝업 등)이 주석을 만들었을 때 — 실행 취소 목록에 넣는다 */
  'annotations:created': { annotations: Annotation[]; label: string };
  /** 지금 연 논문의 실행 취소 차례에 넣는다. undo·redo가 false를 돌려주면 하지 못한 것 (이유는 알린 뒤) */
  'undo:push': { label: string; undo(): Promise<boolean>; redo(): Promise<boolean> };
  /** 원문에 새로 하이라이트함 (번역을 붙일 수 있게) */
  'highlight:made': { docId: string; annotations: Annotation[] };
  /** 실행 취소했던 것을 다시 만듦 (ID가 새로 생김) */
  'highlight:restored': { annotations: Annotation[] };
  /** 본문의 하이라이트를 누름 */
  'highlight:clicked': { annotation: Annotation };
  /** 선택 메뉴의 [번역] (하이라이트하지 않음) */
  'selection:translate': { docId: string; parts: SnippetPart[] };
  'viewer:pages-rendered': { page: number };
  /** 파일 이름 변경·이동으로 문서 정보가 바뀜 */
  'document:updated': { doc: DocumentRecord };
  /** 논문 판정·서지가 바뀜 */
  'paper:changed': { docId: string; paper: PaperMeta };
  /** 서지 창에서 [적용]한 일(서지 저장·이름 변경·폴더 이동)이 모두 끝남 */
  'paper:applied': { docId: string };
  /** 이 문서들의 MD가 꼭 필요함: 없는 것만 먼저 만들고, 다 되면(실패한 것 포함) done을 부른다 */
  'markdown:need': { docIds: string[]; progress: (done: number, total: number) => void; done: () => void };
  /** 폴더 컬렉션 동작. link에서 collectionId가 null이면 폴더로 새 컬렉션 만들기 */
  'folder:action': { action: 'link' | 'open' | 'rescan' | 'empty' | 'unread' | 'unlink'; collectionId: string | null };
  /** 라이브러리에서 이 컬렉션을 보여 준다 (목록을 다시 읽음) */
  'library:select': { collectionId: string };
  /** 선택한 문장으로 Claude에게 질문 시작 */
  'ask:quote': { text: string; page: number };
  /** 라이브러리 목록을 다시 읽어야 함 */
  'library:changed': undefined;
  /** 번역본을 오른쪽 보기에 불러옴 (문장 위치 포함) */
  'translation:loaded': { docId: string; links: SentenceLink[]; covers: Cover[] };
  /** 지금 연 문서의 번역 보기: 번역본이 있으면 나란히 보기로, dialog면 번역 창도 연다 (번역을 시작하지는 않음) */
  /** 번역 작업 목록 열기 */
  'translation:jobs': undefined;
  'translation:show': { docId: string; dialog: boolean };
  /** 번역본을 닫거나 지움 */
  'translation:cleared': undefined;
  /** 여러 논문 질문 표 열기: docIds를 주면 그 논문들로 새 표, 없으면 저장한 표(마지막 것) */
  'compare:open': { docIds?: string[]; title?: string; sessionId?: string; scrollTop?: number; scrollLeft?: number; cell?: string };
  /** 이 문서의 인쇄 창 열기 */
  'print:open': { docId: string };
  /** 메모 모음 열기 (범위·스크롤 위치) — 뒤로 가기로 돌아올 때 */
  'collection:open': { scope: string; scrollTop: number };
  /** 뛰어서 이동하기 직전: 지금 자리를 이동 기록에 남긴다 (뒤로 가기용) */
  'nav:record': undefined;
  /** 뒤로·앞으로 이동이 끝남 */
  'nav:restored': undefined;
  /** 쓰고 있는 창(원문·번역본)이나 보기 방식이 바뀜 */
  'viewer:active': undefined;
  /** Claude 답변의 근거를 본문에서 찾아 표시 */
  'cite:show': { id: number; page: number; quote: string; ko: string; lang: string };
}

type Handler<T> = (payload: T) => void;

export class Bus {
  private handlers = new Map<keyof BusEvents, Set<Handler<any>>>();

  on<K extends keyof BusEvents>(event: K, fn: Handler<BusEvents[K]>): () => void {
    let set = this.handlers.get(event);
    if (!set) this.handlers.set(event, (set = new Set()));
    set.add(fn);
    return () => set!.delete(fn);
  }

  emit<K extends keyof BusEvents>(event: K, payload: BusEvents[K]): void {
    for (const fn of this.handlers.get(event) ?? []) {
      try {
        fn(payload);
      } catch (err) {
        console.error(`[bus] ${String(event)} 처리 중 오류`, err);
      }
    }
  }
}
