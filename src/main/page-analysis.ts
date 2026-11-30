// 번역용 본문 분석을 화면(renderer)에 맡긴다. 분석에는 pdf.js와 그림판이 필요해 화면 쪽에서 하지만,
// 언제·어느 논문을 할지는 main의 번역 줄이 정하므로 무엇을 보고 있든 이어진다 (화면은 계산만 빌려준다).
// 창을 최소화하면 화면의 그리기 신호가 완전히 멈춰 분석도 멈추므로, 분석하는 동안만 그 절약 기능을 끈다.
import type { BrowserWindow } from 'electron';
import type { TPage } from '../shared/translation';
import { Channels, type AnalyzeReport } from '../shared/types';

interface Request {
  id: number;
  docId: string;
  excludeRefs: boolean;
  onProgress: (page: number, total: number) => void;
  resolve: (pages: TPage[]) => void;
  reject: (err: Error) => void;
}

export class PageAnalysis {
  private seq = 0;
  private ready = false;
  private request: Request | null = null;

  constructor(private readonly getWindow: () => BrowserWindow | null) {}

  /** 화면이 준비됨 (처음 켰거나 다시 불러옴): 하던 분석이 있으면 처음부터 다시 맡긴다 */
  onReady(): void {
    this.ready = true;
    this.send();
  }

  private send(): void {
    const r = this.request;
    const win = this.getWindow();
    if (!r || !this.ready || !win || win.isDestroyed()) return;
    win.webContents.send(Channels.analyzeEvent, { id: r.id, docId: r.docId, excludeRefs: r.excludeRefs });
  }

  report(m: AnalyzeReport): void {
    const r = this.request;
    if (!r || m.id !== r.id) return; // 멈춘 분석의 늦은 결과
    if (m.type === 'progress') r.onProgress(m.page, m.total);
    else if (m.type === 'done') r.resolve(m.pages);
    else r.reject(new Error(m.error));
  }

  /** 번역 줄이 한 번에 하나씩만 부른다. 멈추려면 cancel() */
  async run(docId: string, excludeRefs: boolean, onProgress: Request['onProgress']): Promise<TPage[]> {
    const wc = this.getWindow()?.webContents;
    const throttled = wc?.getBackgroundThrottling() ?? false;
    wc?.setBackgroundThrottling(false);
    try {
      return await new Promise<TPage[]>((resolve, reject) => {
        this.request = { id: ++this.seq, docId, excludeRefs, onProgress, resolve, reject };
        this.send();
      });
    } finally {
      this.request = null;
      if (wc && !wc.isDestroyed()) wc.setBackgroundThrottling(throttled);
    }
  }

  cancel(): void {
    this.request?.reject(new Error('멈췄습니다.'));
  }
}
