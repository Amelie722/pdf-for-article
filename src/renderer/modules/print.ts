// 인쇄 (화면 쪽): 인쇄 창에서 대상(원문·번역본·둘 다)·쪽·메모 표시를 고르고, PDF 원본을 쪽마다 인쇄 해상도로 새로 그려 main에 넘긴다.
// 화면에 보이는 그림은 쓰지 않는다 (배율에 따라 흐릿함). 프린터·매수·양면·용지는 Windows 인쇄 창에서 고른다.
import * as pdfjsLib from 'pdfjs-dist';
import type { PDFDocumentProxy, PDFPageProxy } from 'pdfjs-dist';
import { parsePageRange, type PrintInfo, type PrintNotes, type PrintSide } from '../../shared/print';
import type { Annotation } from '../../shared/types';
import { escapeHtml, toast } from '../ui';
import { isPin, NO_FILL } from './annotations';
import type { RendererContext, RendererModule } from './types';

/** 인쇄 해상도. 쪽이 많으면 준비 시간과 메모리를 줄이려고 낮춘다 (인쇄 창에 알린다) */
const DPI = 300;
const DPI_MANY = 200;
const MANY_SHEETS = 60;
/** 포스터처럼 아주 큰 쪽의 그림 크기 상한 */
const MAX_PIXELS = 36_000_000;
const MAX_SIDE = 16_000;

const SIDE_NAME: Record<PrintSide, string> = { orig: '원문', ko: '번역본' };
const errorText = (err: unknown) => (err instanceof Error ? err.message : String(err)).replace(/^Error invoking remote method '[^']+': (Error: )?/, '');

/** 쪽 위에 하이라이트와 메모 번호를 그린다 (화면과 같은 색·같은 자리, 위치는 쪽 대비 비율) */
function drawAnnotations(g: CanvasRenderingContext2D, anns: Annotation[], numbers: Map<string, number>, dpi: number): void {
  const { width: W, height: H } = g.canvas;
  for (const a of anns) {
    if (isPin(a)) continue;
    for (const r of a.rects) {
      const [x, y, w, h] = [r.x * W, r.y * H, r.w * W, r.h * H];
      g.save();
      if (a.color === NO_FILL) {
        g.strokeStyle = '#6b7280';
        g.lineWidth = dpi / 60;
        g.setLineDash([dpi / 60, dpi / 40]);
        g.beginPath();
        g.moveTo(x, y + h);
        g.lineTo(x + w, y + h);
        g.stroke();
      } else {
        g.globalCompositeOperation = 'multiply';
        g.globalAlpha = a.kind === 'note' ? 0.5 : 0.42;
        g.fillStyle = a.color;
        g.fillRect(x, y, w, h);
      }
      g.restore();
    }
  }
  for (const a of anns) {
    const no = numbers.get(a.id);
    const first = a.rects[0];
    if (!no || !first) continue;
    const radius = dpi * 0.075;
    const x = Math.min(W - radius, Math.max(radius, first.x * W - radius * 0.6));
    const y = Math.min(H - radius, Math.max(radius, first.y * H));
    g.save();
    g.fillStyle = '#fff';
    g.strokeStyle = '#000';
    g.lineWidth = dpi / 150;
    g.beginPath();
    g.arc(x, y, radius, 0, Math.PI * 2);
    g.fill();
    g.stroke();
    g.fillStyle = '#000';
    g.font = `bold ${radius * (no > 99 ? 0.8 : 1.1)}px sans-serif`;
    g.textAlign = 'center';
    g.textBaseline = 'middle';
    g.fillText(String(no), x, y);
    g.restore();
  }
}

export const printModule: RendererModule = {
  id: 'print',
  setup(ctx: RendererContext) {
    const { api, bus } = ctx;
    const dlg = document.getElementById('print-dialog') as HTMLDialogElement;
    const form = dlg.querySelector('form')!;
    const f = (sel: string) => form.querySelector<HTMLInputElement>(sel)!;
    const statusEl = dlg.querySelector<HTMLElement>('.print-status')!;
    const goBtn = dlg.querySelector<HTMLButtonElement>('.primary')!;
    const cancelBtn = dlg.querySelector<HTMLButtonElement>('[data-act=cancel]')!;
    const fields = dlg.querySelector('fieldset')!;

    let info: PrintInfo | null = null;
    let phase: 'choose' | 'prepare' | 'system' = 'choose';
    let canceled = false;

    const setStatus = (text: string, error = false) => {
      statusEl.textContent = text;
      statusEl.classList.toggle('err', error);
    };
    const setPhase = (p: typeof phase) => {
      phase = p;
      fields.disabled = p !== 'choose';
      goBtn.disabled = p !== 'choose';
      // Windows 인쇄 창이 떠 있는 동안에는 그 창에서 취소한다
      cancelBtn.disabled = p === 'system';
    };

    /** 쪽 하나를 인쇄용으로 새로 그린다. rotate: 종이 방향에 맞게 90도 돌림 */
    const renderSheet = async (page: PDFPageProxy, dpi: number, rotate: boolean, anns: Annotation[], numbers: Map<string, number>) => {
      const size = page.getViewport({ scale: 1 });
      const scale = Math.min(dpi / 72, Math.sqrt(MAX_PIXELS / (size.width * size.height)), MAX_SIDE / Math.max(size.width, size.height));
      const viewport = page.getViewport({ scale });
      let canvas = document.createElement('canvas');
      canvas.width = Math.round(viewport.width);
      canvas.height = Math.round(viewport.height);
      // alpha: false로 만들지 않는다: 불투명한 캔버스에는 모니터용 글자 다듬기(색 테두리)가 적용돼, 검은 글자 둘레에 색이 찍힌다
      const g = canvas.getContext('2d');
      if (!g) throw new Error('메모리가 부족해 쪽을 그리지 못했어요. 쪽을 나눠 인쇄해 주세요.');
      await page.render({ canvasContext: g, viewport, intent: 'print', background: '#ffffff' }).promise;
      drawAnnotations(g, anns, numbers, scale * 72);
      if (rotate) {
        const turned = document.createElement('canvas');
        turned.width = canvas.height;
        turned.height = canvas.width;
        const t = turned.getContext('2d');
        if (!t) throw new Error('메모리가 부족해 쪽을 그리지 못했어요. 쪽을 나눠 인쇄해 주세요.');
        t.translate(turned.width, 0);
        t.rotate(Math.PI / 2);
        t.drawImage(canvas, 0, 0);
        canvas.width = canvas.height = 0;
        canvas = turned;
      }
      const blob = await new Promise<Blob | null>((r) => canvas.toBlob(r, 'image/png'));
      // 큰 그림의 메모리를 바로 돌려준다
      canvas.width = canvas.height = 0;
      if (!blob) throw new Error('메모리가 부족해 쪽을 그리지 못했어요. 쪽을 나눠 인쇄해 주세요.');
      const [width, height] = rotate ? [size.height, size.width] : [size.width, size.height];
      return { png: new Uint8Array(await blob.arrayBuffer()), width, height };
    };

    class Canceled extends Error {}
    const checkCanceled = () => {
      if (canceled) throw new Canceled();
    };

    const start = async () => {
      if (!info || phase !== 'choose') return;
      const { docId, fileName } = info;
      const what = f('[name=side]:checked').value as PrintSide | 'both';
      const sides: PrintSide[] = what === 'both' ? ['orig', 'ko'] : [what];
      const pagesMode = f('[name=pages]:checked').value;
      const currentPage = Number(f('[name=pages][value=current]').dataset.page);
      const withNotes = f('[name=notes]').checked;
      canceled = false;
      setPhase('prepare');
      setStatus('PDF를 읽는 중…');
      const opened: PDFDocumentProxy[] = [];
      let jobId: string | null = null;
      try {
        const plan: Array<{ side: PrintSide; page: PDFPageProxy }> = [];
        for (const side of sides) {
          const data = await api.printSource(docId, side);
          checkCanceled();
          let pdf: PDFDocumentProxy;
          try {
            pdf = await pdfjsLib.getDocument({ data, cMapUrl: './cmaps/', cMapPacked: true, standardFontDataUrl: './standard_fonts/' }).promise;
          } catch (err) {
            console.warn('[print] PDF를 열지 못함', err);
            throw new Error(`${SIDE_NAME[side]} PDF를 열지 못했어요. 암호가 걸렸거나 파일이 손상됐을 수 있어요.`);
          }
          opened.push(pdf);
          const range = pagesMode === 'all' ? `1-${pdf.numPages}` : pagesMode === 'current' ? String(currentPage) : f('[name=range]').value;
          for (const n of parsePageRange(range, pdf.numPages)) plan.push({ side, page: await pdf.getPage(n) });
          checkCanceled();
        }

        // 종이 방향은 하나만 정할 수 있으므로 많은 쪽을 따르고, 방향이 다른 쪽은 돌려서 종이를 꽉 쓴다
        const isWide = (p: PDFPageProxy) => {
          const v = p.getViewport({ scale: 1 });
          return v.width > v.height + 1;
        };
        const isTall = (p: PDFPageProxy) => {
          const v = p.getViewport({ scale: 1 });
          return v.height > v.width + 1;
        };
        const landscape = plan.filter((x) => isWide(x.page)).length > plan.filter((x) => isTall(x.page)).length;

        const all = withNotes ? await api.listAnnotations(docId) : [];
        const printed = (side: PrintSide) => new Set(plan.filter((x) => x.side === side).map((x) => x.page.pageNumber));
        const numbers = new Map<string, number>();
        const notes: PrintNotes[] = [];
        for (const side of sides) {
          const on = printed(side);
          const list = all.filter((a) => (a.side ?? 'orig') === side && on.has(a.page) && a.note.trim());
          list.sort((a, b) => a.page - b.page || (a.rects[0]?.y ?? 0) - (b.rects[0]?.y ?? 0));
          list.forEach((a, i) => numbers.set(a.id, i + 1));
          notes.push({ title: `${SIDE_NAME[side]} 메모 — ${fileName}`, items: list.map((a, i) => ({ no: i + 1, page: a.page, quote: isPin(a) ? '' : a.text, ko: side === 'orig' ? (a.ko ?? '') : '', note: a.note })) });
        }

        const dpi = plan.length > MANY_SHEETS ? DPI_MANY : DPI;
        jobId = await api.printBegin();
        for (const [i, { side, page }] of plan.entries()) {
          checkCanceled();
          setStatus(`인쇄 준비 중 ${i + 1}/${plan.length}쪽 (${dpi}dpi)`);
          const rotate = landscape ? isTall(page) : isWide(page);
          const anns = all.filter((a) => a.page === page.pageNumber && (a.side ?? 'orig') === side);
          await api.printAddSheet(jobId, await renderSheet(page, dpi, rotate, anns, numbers));
          page.cleanup();
        }
        checkCanceled();
        setPhase('system');
        setStatus('Windows 인쇄 창에서 프린터를 고르고 인쇄하세요.');
        const res = await api.printRun(jobId, { title: fileName.replace(/\.pdf$/i, ''), landscape, notes });
        jobId = null; // main이 정리했다
        if (res.status === 'sent') {
          setPhase('choose');
          dlg.close();
          toast({ title: `${plan.length}쪽을 프린터로 보냈어요`, text: '인쇄가 끝났는지는 프린터에서 확인해 주세요.', kind: 'ok' });
        } else if (res.status === 'canceled') setStatus('인쇄를 취소했어요.');
        else setStatus(res.error ?? '인쇄하지 못했어요.', true);
      } catch (err) {
        if (err instanceof Canceled) setStatus('인쇄를 취소했어요.');
        else {
          console.warn('[print] 인쇄 실패', err);
          setStatus(errorText(err), true);
        }
      } finally {
        if (jobId) await api.printAbort(jobId).catch(() => undefined);
        for (const pdf of opened) void pdf.destroy();
        setPhase('choose');
      }
    };

    const open = async (docId: string) => {
      if (dlg.open || document.querySelector('dialog:modal')) return;
      try {
        info = await api.printInfo(docId);
      } catch (err) {
        toast({ title: '인쇄할 수 없어요', text: errorText(err), kind: 'warn' });
        return;
      }
      if (document.querySelector('dialog:modal')) return;
      const isCurrent = ctx.currentDoc()?.id === docId && document.body.dataset.view === 'reader';
      const viewer = ctx.activeViewer();
      const { available, note } = info.ko;
      dlg.querySelector('.print-doc')!.innerHTML = escapeHtml(info.fileName);
      for (const side of ['ko', 'both']) {
        const input = f(`[name=side][value=${side}]`);
        input.disabled = !available;
        input.closest('label')!.classList.toggle('off', !available);
      }
      dlg.querySelector('.print-ko-note')!.textContent = note ? `(${note})` : '';
      // 기본값: 지금 보고 있는 창 (나란히 보기면 선택된 창)
      f(`[name=side][value=${isCurrent && available && viewer === ctx.koViewer ? 'ko' : 'orig'}]`).checked = true;
      const cur = f('[name=pages][value=current]');
      cur.disabled = !isCurrent;
      cur.closest('label')!.classList.toggle('off', !isCurrent);
      cur.dataset.page = isCurrent ? String(viewer.currentPage()) : '';
      dlg.querySelector('.print-current')!.textContent = isCurrent ? `(${viewer.currentPage()}쪽)` : '(문서를 열었을 때만)';
      f('[name=pages][value=all]').checked = true;
      f('[name=range]').value = '';
      f('[name=notes]').checked = false;
      setPhase('choose');
      setStatus('');
      dlg.showModal();
      goBtn.focus();
    };

    form.addEventListener('submit', (e) => {
      e.preventDefault();
      void start();
    });
    f('[name=range]').addEventListener('input', () => (f('[name=pages][value=range]').checked = true));
    f('[name=range]').addEventListener('focus', () => (f('[name=pages][value=range]').checked = true));
    const cancel = () => {
      if (phase === 'prepare') {
        canceled = true;
        setStatus('취소하는 중…');
      } else if (phase === 'choose') dlg.close();
    };
    cancelBtn.addEventListener('click', cancel);
    dlg.addEventListener('cancel', (e) => {
      e.preventDefault();
      cancel();
    });

    const openCurrent = () => {
      const doc = ctx.currentDoc();
      if (!doc || document.body.dataset.view !== 'reader') return;
      if (!document.getElementById('compare')!.hidden || !document.getElementById('collection')!.hidden) return;
      void open(doc.id);
    };
    bus.on('print:open', ({ docId }) => void open(docId));
    window.addEventListener('app:command', (e) => {
      if ((e as CustomEvent).detail === 'print') openCurrent();
    });
    window.addEventListener('keydown', (e) => {
      if (e.ctrlKey && !e.shiftKey && !e.altKey && (e.code === 'KeyP' || e.key.toLowerCase() === 'p')) {
        e.preventDefault();
        openCurrent();
      }
    });
  },
};
