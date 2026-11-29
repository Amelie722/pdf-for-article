// 인쇄 모듈 (main 쪽): PDF 읽기, 인쇄용 그림 모으기, 숨은 인쇄 창에서 Windows 인쇄 창 열기.
//
// 방식: 화면(renderer)이 PDF 원본을 쪽마다 인쇄 해상도(300dpi)로 새로 그려 넘기면, 한 장에 한 쪽씩 놓은 문서를 숨은 창에 만들어 인쇄한다.
// - 숨은 창에 PDF를 바로 띄워 인쇄하는 방법은 쓰지 않는다: Chromium의 PDF 뷰어가 다 그려진 때를 알 수 없어 빈 종이가 나올 수 있고,
//   printToPDF로는 확인할 수 없어 실제 프린터로 뽑아 봐야만 맞는지 알 수 있다.
// - 이 방식은 실제 인쇄와 같은 배치를 printToPDF로 확인할 수 있고, 쪽이 그림이라 번역문에 덮인 원문 글자가 인쇄물에 남지 않는다.
// 프린터·매수·양면·용지는 Windows 인쇄 창에 맡긴다.
import { app, BrowserWindow, type WebContentsPrintOptions } from 'electron';
import { randomUUID } from 'node:crypto';
import { existsSync, rmSync } from 'node:fs';
import { copyFile, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { PrintInfo, PrintOptions, PrintResult, PrintSheet, PrintSide } from '../../shared/print';
import { Channels } from '../../shared/types';
import type { Db } from '../db';
import { getDocument, relocateDocument } from './documents';
import type { MainModule } from './types';

const LOCKED = new Set(['EBUSY', 'EPERM', 'EACCES']);

/** PDF 읽기. 없거나 잠겨 있으면 알기 쉬운 오류로 */
async function readPdf(path: string): Promise<Uint8Array> {
  for (let i = 0; ; i++) {
    try {
      const buf = await readFile(path);
      return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
    } catch (err: any) {
      if (err?.code === 'ENOENT') throw new Error(`PDF 파일을 찾을 수 없어요. 옮겼거나 지웠는지 확인해 주세요: ${path}`);
      if (!LOCKED.has(err?.code)) throw new Error(`PDF 파일을 읽지 못했어요: ${path} (${err?.message ?? err})`);
      // 백신 검사처럼 잠깐 잠긴 경우는 기다렸다 다시
      if (i >= 3) throw new Error(`다른 프로그램이 이 PDF를 잠그고 있어 읽을 수 없어요. 그 프로그램에서 파일을 닫은 뒤 다시 인쇄해 주세요: ${path}`);
      await new Promise((r) => setTimeout(r, 300 * (i + 1)));
    }
  }
}

interface TrRow {
  status: string;
  out_path: string;
}
const translation = (db: Db, docId: string) => db.get<TrRow>('SELECT status, out_path FROM translations WHERE doc_id = ?', [docId]);

function koInfo(db: Db, docId: string): PrintInfo['ko'] {
  const t = translation(db, docId);
  if (!t?.out_path) return { available: false, note: '번역본 없음' };
  if (!existsSync(t.out_path)) return { available: false, note: '번역본 파일이 없음 (논문을 열면 다시 만들어요)' };
  return { available: true, note: t.status === 'done' ? '' : '번역이 다 끝나지 않아, 남은 쪽은 원문 그대로 인쇄돼요' };
}

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);

/**
 * 인쇄할 문서: 한 장에 한 쪽. 어떤 용지를 골라도 잘리지 않게, 원래 크기를 넘지 않는 선에서 종이의 인쇄할 수 있는 영역에 맞춘다.
 * 높이를 1px 줄이는 것은 반올림 때문에 빈 종이가 끼지 않게 하려는 것.
 */
function printHtml(sheets: Array<{ file: string; width: number; height: number }>, opts: PrintOptions): string {
  const pages = sheets.map(
    (s) => `<div class="sheet"><img src="${s.file}" style="width:min(100%,${s.width}pt,calc((100vh - 1px)*${s.width / s.height}))"></div>`,
  );
  const notes = opts.notes
    .filter((n) => n.items.length)
    .map(
      (n) =>
        `<section><h1>${esc(n.title)}</h1>${n.items
          .map((i) => `<article><b>${i.no}</b> <span>p.${i.page}</span>${i.quote ? `<blockquote>${esc(i.quote)}</blockquote>` : ''}<p>${esc(i.note)}</p></article>`)
          .join('')}</section>`,
    );
  return `<!doctype html><html lang="ko"><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src file:; style-src 'unsafe-inline'">
<title>${esc(opts.title)}</title><style>
html,body{margin:0;padding:0;background:#fff;color:#000}
.sheet{height:calc(100vh - 1px);display:flex;align-items:center;justify-content:center;overflow:hidden;break-inside:avoid}
.sheet+.sheet,section{break-before:page}
.sheet img{display:block;height:auto;flex:none}
section{font:10.5pt/1.6 "Malgun Gothic",sans-serif;padding:8mm}
h1{font-size:14pt;margin:0 0 5mm}
article{break-inside:avoid;margin:0 0 4mm}
article b{display:inline-block;min-width:6mm;text-align:center;border:1px solid #000;border-radius:3mm}
blockquote{margin:1mm 0;padding-left:3mm;border-left:2px solid #999;color:#444}
p{margin:1mm 0;white-space:pre-wrap;overflow-wrap:anywhere}
</style></head><body>${pages.join('')}${notes.join('')}</body></html>`;
}

/** 인쇄 창에 넘기는 값: 프린터·매수·양면·용지는 정하지 않고, 프린터가 찍을 수 있는 영역 안에 맞추게만 한다 */
const printerOptions = (opts: PrintOptions): WebContentsPrintOptions => ({
  silent: false,
  printBackground: true,
  color: true,
  landscape: opts.landscape,
  margins: { marginType: 'printableArea' },
});

export const printModule: MainModule = {
  id: 'print',
  setup({ db, handle, getWindow }) {
    // 자동 시험에서는 절대로 프린터나 Windows 인쇄 창을 쓰지 않는다. 대신 같은 배치를 PDF 파일로 뽑는다.
    const testing = !app.isPackaged && !!process.env.PAPER_READER_DATA_DIR;
    const fakeDir = testing ? process.env.PAPER_READER_FAKE_PRINT : undefined;

    // 인쇄용 그림을 잠깐 두는 곳. 지난번에 남은 것(인쇄 중에 앱이 꺼진 경우)은 켤 때 지운다
    const root = join(app.getPath('userData'), 'print-tmp');
    rmSync(root, { recursive: true, force: true });
    const jobs = new Map<string, { dir: string; sheets: Array<{ file: string; width: number; height: number }> }>();
    const job = (id: string) => {
      const j = jobs.get(id);
      if (!j) throw new Error('인쇄 준비가 이미 끝났거나 취소됐어요. 다시 인쇄해 주세요.');
      return j;
    };
    const cleanUp = async (id: string) => {
      const j = jobs.get(id);
      jobs.delete(id);
      if (j) await rm(j.dir, { recursive: true, force: true }).catch((err) => console.warn('[print] 임시 파일을 지우지 못함', err));
    };

    handle(Channels.printInfo, async (_e, docId: string): Promise<PrintInfo> => {
      const doc = (await relocateDocument(db, docId)) ?? getDocument(db, docId);
      return { docId, fileName: doc.fileName, ko: koInfo(db, docId) };
    });

    handle(Channels.printSource, async (_e, docId: string, side: PrintSide): Promise<Uint8Array> => {
      if (side === 'ko') {
        const info = koInfo(db, docId);
        if (!info.available) throw new Error(info.note);
        return readPdf(translation(db, docId)!.out_path);
      }
      return readPdf(((await relocateDocument(db, docId)) ?? getDocument(db, docId)).path);
    });

    handle(Channels.printBegin, async (): Promise<string> => {
      const id = randomUUID();
      const dir = join(root, id);
      await mkdir(dir, { recursive: true });
      jobs.set(id, { dir, sheets: [] });
      return id;
    });

    handle(Channels.printAddSheet, async (_e, id: string, sheet: PrintSheet) => {
      const j = job(id);
      const [width, height] = [Number(sheet.width), Number(sheet.height)];
      if (!(width > 0 && height > 0)) throw new Error('쪽 크기를 알 수 없어요.');
      const file = `${j.sheets.length + 1}.png`;
      j.sheets.push({ file, width, height });
      await writeFile(join(j.dir, file), sheet.png);
    });

    handle(Channels.printAbort, (_e, id: string) => cleanUp(id));

    handle(Channels.printRun, async (_e, id: string, opts: PrintOptions): Promise<PrintResult> => {
      const j = job(id);
      let win: BrowserWindow | null = null;
      try {
        const html = join(j.dir, 'print.html');
        await writeFile(html, printHtml(j.sheets, opts), 'utf8');
        if (testing && !fakeDir) return { status: 'failed', error: '자동 시험에서는 인쇄하지 않습니다.' };
        // 숨은 창. 앱 창에 딸린 창으로 만들어 Windows 인쇄 창이 앱 뒤에 숨지 않게 한다. 스크립트는 쓰지 않는다
        win = new BrowserWindow({
          show: false,
          parent: getWindow() ?? undefined,
          skipTaskbar: true,
          title: opts.title,
          webPreferences: { javascript: false, sandbox: true, contextIsolation: true, nodeIntegration: false },
        });
        win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
        await win.loadFile(html); // 그림까지 모두 불러온 뒤에 끝난다
        const options = printerOptions(opts);
        if (fakeDir) {
          await mkdir(fakeDir, { recursive: true });
          // 프린터마다 다른 '찍을 수 없는 가장자리'를 6mm로 흉내 낸다
          const m = 6 / 25.4;
          for (const pageSize of ['A4', 'Letter'] as const) {
            const pdf = await win.webContents.printToPDF({ pageSize, landscape: opts.landscape, printBackground: true, margins: { top: m, bottom: m, left: m, right: m } });
            await writeFile(join(fakeDir, `${pageSize}.pdf`), pdf);
          }
          for (const s of j.sheets) await copyFile(join(j.dir, s.file), join(fakeDir, s.file));
          await writeFile(join(fakeDir, 'job.json'), JSON.stringify({ sheets: j.sheets, opts, options }));
          return { status: 'sent' };
        }
        const target = win;
        return await new Promise<PrintResult>((resolve) => {
          target.once('closed', () => resolve({ status: 'failed', error: '인쇄가 끝나기 전에 창이 닫혔어요.' }));
          target.webContents.print(options, (ok, reason) => {
            if (ok) return resolve({ status: 'sent' });
            if (/cancel/i.test(reason)) return resolve({ status: 'canceled' });
            console.warn('[print] 인쇄 실패', reason);
            resolve({
              status: 'failed',
              error: /printer/i.test(reason)
                ? '쓸 수 있는 프린터를 찾지 못했어요. Windows 설정의 "프린터 및 스캐너"에서 프린터를 확인해 주세요.'
                : `인쇄하지 못했어요. 프린터가 켜져 있고 연결돼 있는지 확인해 주세요. (${reason})`,
            });
          });
        });
      } finally {
        if (win && !win.isDestroyed()) win.destroy();
        await cleanUp(id);
      }
    });
  },
};
