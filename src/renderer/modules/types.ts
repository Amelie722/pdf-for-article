// 화면 쪽 기능 모듈의 공통 형태.
import type { Api, DocumentRecord } from '../../shared/types';
import type { Bus } from '../bus';
import type { PdfViewer } from './viewer';

export interface RendererContext {
  api: Api;
  bus: Bus;
  viewer: PdfViewer;
  /** 번역본 보기 (번역본이 있을 때만 내용이 있다) */
  koViewer: PdfViewer;
  /** 지금 쓰고 있는 창 (나란히 보기에서는 마지막으로 누르거나 휠을 돌린 쪽) */
  activeViewer(): PdfViewer;
  /** 지금 열려 있는 문서 (없으면 null) */
  currentDoc(): DocumentRecord | null;
  /** 경로로 PDF를 연다. 이미 열린 문서면 다시 읽지 않는다. */
  openPath(path: string): Promise<void>;
  /** 라이브러리 화면으로 */
  goHome(): Promise<void>;
}

export interface RendererModule {
  id: string;
  setup(ctx: RendererContext): void;
}
