// PDF 보기: 페이지 표시, 확대/축소, 텍스트 선택 레이어, 화면에 보이는 페이지만 그리기.
import * as pdfjsLib from 'pdfjs-dist';
import type { PDFDocumentProxy, PDFPageProxy, RenderTask } from 'pdfjs-dist';

pdfjsLib.GlobalWorkerOptions.workerSrc = './pdf.worker.min.mjs';

export interface PageView {
  index: number; // 1부터
  div: HTMLDivElement;
  canvas: HTMLCanvasElement;
  textLayer: HTMLDivElement;
  /** 하이라이트를 그리는 층. 위치는 % 단위라 확대해도 다시 그릴 필요가 없다. */
  hlLayer: HTMLDivElement;
  baseWidth: number; // scale 1 기준 크기 (pt)
  baseHeight: number;
  renderedScale: number | null;
  renderTask: RenderTask | null;
  /** 글자 층은 배율과 무관(CSS 변수로 늘어남)이라 한 번만 만든다 */
  textBuilt?: boolean;
  /** 글자 층이 다 만들어지면: PDF 글자 조각(getTextContent의 items)과 같은 순서의 요소들 (본문 찾기가 정확한 자리를 구하는 데 씀) */
  textDivs?: HTMLElement[];
}

/** 쪽 하나의 그림 크기 상한. 크게 확대해도 이 이상은 그리지 않는다 (느려짐·메모리 방지) */
const MAX_CANVAS_PIXELS = 8_000_000;

export class PdfViewer {
  pdf: PDFDocumentProxy | null = null;
  pages: PageView[] = [];
  scale = 1.25;
  private observer: IntersectionObserver;
  private visible = new Set<number>();
  private pageListeners: ((page: PageView) => void)[] = [];

  /**
   * textFont: 글자 층(선택용 투명 글자)에 쓸 글꼴. 번역본은 맑은 고딕으로 그렸으므로 같은 글꼴로 재야
   * 드래그한 자리와 하이라이트 자리가 정확히 맞는다 (기본 sans-serif로 재면 한글·영문 폭 비율이 달라 어긋남).
   */
  constructor(readonly container: HTMLElement, private readonly textFont?: string) {
    this.observer = new IntersectionObserver(
      (entries) => {
        for (const e of entries) {
          const idx = Number((e.target as HTMLElement).dataset.page);
          if (e.isIntersecting) this.visible.add(idx);
          else this.visible.delete(idx);
        }
        this.renderVisible();
      },
      { root: container, rootMargin: '600px 0px' },
    );
  }

  /** 페이지 div가 만들어질 때마다 호출 (주석 모듈이 하이라이트를 붙이는 데 사용) */
  onPageCreated(fn: (page: PageView) => void): void {
    this.pageListeners.push(fn);
  }

  private textListeners: ((page: PageView) => void)[] = [];
  /** 쪽의 글자 층이 만들어질 때마다 호출 */
  onTextLayer(fn: (page: PageView) => void): void {
    this.textListeners.push(fn);
  }

  /** keepScroll: 같은 문서를 새로 고칠 때 보던 위치 유지 (번역본 갱신용) */
  async load(data: Uint8Array, keepScroll = false): Promise<PDFDocumentProxy> {
    // 새 문서를 먼저 읽고 쪽 크기를 구한 뒤에 기존 화면을 바꾼다 (번역본을 다시 불러올 때 깜빡임을 줄임)
    const pdf = await pdfjsLib.getDocument({
      data,
      cMapUrl: './cmaps/',
      cMapPacked: true,
      standardFontDataUrl: './standard_fonts/',
    }).promise;
    // 쪽 크기를 한꺼번에 읽는다 (쪽이 많은 문서도 빨리 열리게)
    const sizes = await Promise.all(
      Array.from({ length: pdf.numPages }, async (_, k): Promise<[number, number]> => {
        const vp = (await pdf.getPage(k + 1)).getViewport({ scale: 1 });
        return [vp.width, vp.height];
      }),
    );
    const keepTop = this.container.scrollTop;
    await this.close();
    this.pdf = pdf;
    sizes.forEach(([w, h], k) => this.pages.push(this.createPage(k + 1, w, h)));
    this.container.scrollTop = keepScroll ? keepTop : 0;
    return pdf;
  }

  async close(): Promise<void> {
    this.observer.disconnect();
    this.visible.clear();
    for (const p of this.pages) p.renderTask?.cancel();
    this.pages = [];
    this.container.innerHTML = '';
    // 먼저 비워 둔다: 닫는 사이에 새 문서를 열어도 새 문서를 지우지 않게
    const pdf = this.pdf;
    this.pdf = null;
    if (pdf) await pdf.destroy();
  }

  private createPage(index: number, w: number, h: number): PageView {
    const div = document.createElement('div');
    div.className = 'page';
    div.dataset.page = String(index);
    const canvasWrapper = document.createElement('div');
    canvasWrapper.className = 'canvasWrapper';
    const canvas = document.createElement('canvas');
    canvasWrapper.appendChild(canvas);
    const hlLayer = document.createElement('div');
    hlLayer.className = 'hl-layer';
    const textLayer = document.createElement('div');
    textLayer.className = 'textLayer';
    div.append(canvasWrapper, hlLayer, textLayer);
    this.container.appendChild(div);
    const view: PageView = {
      index,
      div,
      canvas,
      textLayer,
      hlLayer,
      baseWidth: w,
      baseHeight: h,
      renderedScale: null,
      renderTask: null,
    };
    this.applySize(view);
    this.observer.observe(div);
    for (const fn of this.pageListeners) fn(view);
    return view;
  }

  private applySize(p: PageView): void {
    p.div.style.width = `${Math.floor(p.baseWidth * this.scale)}px`;
    p.div.style.height = `${Math.floor(p.baseHeight * this.scale)}px`;
    p.div.style.setProperty('--scale-factor', String(this.scale));
  }

  private queue: PageView[] = [];
  private working = false;

  /** 보이는 쪽을 화면 가운데에 가까운 것부터 하나씩 그린다 (동시에 여러 장 그리면 서로 느려짐) */
  private renderVisible(): void {
    if (this.zooming) return;
    const c = this.container;
    const mid = c.scrollTop + c.clientHeight / 2;
    const dist = (p: PageView) => Math.abs(p.div.offsetTop + p.div.offsetHeight / 2 - mid);
    this.queue = [...this.visible]
      .map((i) => this.pages[i - 1])
      .filter((p) => p && p.renderedScale !== this.scale)
      .sort((a, b) => dist(a) - dist(b));
    void this.pump();
  }

  private async pump(): Promise<void> {
    if (this.working) return;
    this.working = true;
    try {
      while (this.queue.length && !this.zooming) {
        const p = this.queue.shift()!;
        if (p.renderedScale === this.scale || !this.pages.includes(p)) continue;
        await this.renderPage(p).catch((err) => console.error('[viewer] 그리기 실패', err));
      }
    } finally {
      this.working = false;
    }
  }

  private async renderPage(p: PageView): Promise<void> {
    if (!this.pdf) return;
    const scale = this.scale;
    p.renderTask?.cancel();
    p.renderedScale = scale;
    const page: PDFPageProxy = await this.pdf.getPage(p.index);
    const vp = page.getViewport({ scale });
    // 화면 배율(dpr)만큼 선명하게 그리되, 너무 크면 상한에 맞춰 줄인다
    const dpr0 = window.devicePixelRatio || 1;
    const dpr = Math.min(dpr0, Math.sqrt(MAX_CANVAS_PIXELS / (vp.width * vp.height)));
    const canvas = document.createElement('canvas');
    canvas.width = Math.floor(vp.width * dpr);
    canvas.height = Math.floor(vp.height * dpr);
    canvas.style.width = '100%';
    canvas.style.height = '100%';
    const task = page.render({
      canvasContext: canvas.getContext('2d')!,
      viewport: vp,
      transform: dpr !== 1 ? [dpr, 0, 0, dpr, 0, 0] : undefined,
    });
    p.renderTask = task;
    try {
      await task.promise;
    } catch (err: any) {
      if (err?.name === 'RenderingCancelledException') return;
      throw err;
    }
    if (p.renderedScale !== scale) return;
    p.canvas.replaceWith(canvas);
    p.canvas = canvas;
    p.renderTask = null;

    if (p.textBuilt) return;
    p.textBuilt = true;
    p.textLayer.innerHTML = '';
    // 글자 흐름(stream)은 만든 뒤 끝까지 읽지 않으면 PDF 작업자가 그 흐름을 기다리느라 문서 닫기(destroy)가 끝나지 않는다.
    // 그래서 쓸 것 하나만 만든다: 글꼴을 바꿀 때는 한 번에 받아(getTextContent) 고치고, 아니면 흐름을 그대로 넘긴다.
    let source: ConstructorParameters<typeof pdfjsLib.TextLayer>[0]['textContentSource'];
    if (this.textFont) {
      const tc = await page.getTextContent();
      for (const st of Object.values(tc.styles)) st.fontFamily = this.textFont;
      source = tc;
    } else {
      source = page.streamTextContent();
    }
    const textLayer = new pdfjsLib.TextLayer({
      textContentSource: source,
      container: p.textLayer,
      viewport: vp,
    });
    await textLayer.render();
    p.textDivs = textLayer.textDivs;
    for (const fn of this.textListeners) fn(p);
  }

  /**
   * 배율 바꾸기. 화면은 바로 늘리고(이미 그린 그림을 늘려 보여 줌),
   * 선명하게 다시 그리는 일은 확대·축소를 멈춘 뒤 한 번만 한다 → 휠로 여러 번 돌려도 빠르다.
   * anchor: 이 화면 좌표(마우스 위치)를 기준으로 확대한다
   */
  setScale(scale: number, anchor?: { x: number; y: number }): void {
    const clamped = Math.min(5, Math.max(0.1, scale));
    if (!this.pdf || Math.abs(clamped - this.scale) < 1e-4) {
      this.scale = clamped;
      return;
    }
    const c = this.container;
    const box = c.getBoundingClientRect();
    const ax = anchor ? anchor.x - box.left : c.clientWidth / 2;
    const ay = anchor ? anchor.y - box.top : 0;
    const k = clamped / this.scale;
    const top = c.scrollTop + ay;
    const left = c.scrollLeft + ax;
    this.scale = clamped;
    this.queue = [];
    for (const p of this.pages) {
      if (p.renderTask) {
        p.renderTask.cancel();
        p.renderTask = null;
        p.renderedScale = null;
      }
      this.applySize(p);
    }
    // 기준점 아래 내용이 그대로 그 자리에 있도록 (위 여백 16px은 늘어나지 않음)
    c.scrollTop = Math.max(0, (top - 16) * k + 16 - ay);
    c.scrollLeft = Math.max(0, left * k - ax);
    this.zooming = true;
    if (this.renderTimer) clearTimeout(this.renderTimer);
    this.renderTimer = setTimeout(() => {
      this.zooming = false;
      this.renderVisible();
    }, 160);
  }

  private zooming = false;
  private renderTimer: ReturnType<typeof setTimeout> | null = null;

  fitWidth(): void {
    const first = this.pages[0];
    if (!first) return;
    const avail = this.container.clientWidth - 48;
    this.setScale(avail / first.baseWidth);
  }

  /** 페이지(1부터)의 yRatio(0~1) 위치로 이동 */
  /** smooth: 부드럽게 (근거·메모 찾아가기). 쪽 번호로 바로 갈 때는 즉시 — 부드러운 스크롤은 그사이 쪽 다시 그리기 등으로 끊길 수 있다 */
  scrollTo(page: number, yRatio = 0, smooth = true): void {
    const p = this.pages[page - 1];
    if (!p) return;
    const top = p.div.offsetTop + yRatio * p.div.offsetHeight - 80;
    this.container.scrollTo({ top: Math.max(0, top), behavior: smooth ? 'smooth' : 'auto' });
  }

  currentPage(): number {
    const mid = this.container.scrollTop + this.container.clientHeight / 3;
    for (const p of this.pages) {
      if (p.div.offsetTop + p.div.offsetHeight > mid) return p.index;
    }
    return this.pages.length;
  }
}
