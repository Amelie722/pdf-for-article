// Windows 알림. 자동 시험에서는 쓰고 있는 화면에 알림이 뜨지 않게, 띄우지 않고 기록만 한다.
import { app, Notification } from 'electron';

/** 시험이 확인할 수 있게 남기는 기록 */
const log: Array<{ title: string; body: string }> = [];
(globalThis as { testNotifications?: typeof log }).testNotifications = log;

export function notify(title: string, body: string, onClick?: () => void): void {
  if (!app.isPackaged && process.env.PAPER_READER_DATA_DIR) {
    log.push({ title, body });
    return;
  }
  if (!Notification.isSupported()) return;
  const n = new Notification({ title, body });
  if (onClick) n.on('click', onClick);
  n.show();
}
