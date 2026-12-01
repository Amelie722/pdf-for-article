// 번역 중에 앱을 끄려고 하면 먼저 물어본다 (묻는 창은 화면이 띄운다: renderer의 translate-jobs).
import type { BrowserWindow } from 'electron';
import { Channels } from '../shared/types';

let busy: () => boolean = () => false;
let confirmed = false;

/** 끄면 멈추는 일이 있는지 알려 주는 함수를 등록한다 */
export const setBusyCheck = (fn: () => boolean) => void (busy = fn);

export function guardClose(win: BrowserWindow): void {
  // 자동 시험은 번역이 남은 채로도 끌 수 있어야 한다 (묻는 것을 시험할 때만 켠다)
  const off = !!process.env.PAPER_READER_DATA_DIR && process.env.PAPER_READER_ASK_QUIT !== '1';
  let stuck = false;
  win.on('unresponsive', () => (stuck = true));
  win.on('responsive', () => (stuck = false));
  win.on('close', (e) => {
    // 화면이 멈췄거나 꺼졌으면 물을 수 없으므로 그냥 닫는다 (앱을 끌 수 없게 되지 않도록)
    if (off || confirmed || stuck || win.webContents.isCrashed() || !busy()) return;
    e.preventDefault();
    if (win.isMinimized()) win.restore();
    win.webContents.send(Channels.askQuitEvent);
  });
}

export function confirmQuit(win: BrowserWindow | null): void {
  confirmed = true;
  win?.close();
}
