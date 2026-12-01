// main이 화면에 일을 부탁하고 결과를 기다린다 (글 위치 찾기, 확인 창, 논문 열기처럼 화면에서만 할 수 있는 것).
import { randomUUID } from 'node:crypto';
import type { BrowserWindow } from 'electron';
import { Channels, type RendererTask, type RendererTaskResult } from '../shared/types';

export class RendererTasks {
  private readonly waiting = new Map<string, { resolve: (v: unknown) => void; reject: (e: Error) => void; timer: NodeJS.Timeout }>();

  constructor(private readonly getWindow: () => BrowserWindow | null) {}

  request<T>(task: RendererTask, timeoutMs: number): Promise<T> {
    const win = this.getWindow();
    if (!win || win.isDestroyed()) return Promise.reject(new Error('앱 창이 없어요.'));
    const id = randomUUID();
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.waiting.delete(id);
        reject(new Error('앱이 제때 답하지 않았어요.'));
      }, timeoutMs);
      this.waiting.set(id, { resolve: resolve as (v: unknown) => void, reject, timer });
      win.webContents.send(Channels.rendererTaskEvent, { id, task });
    });
  }

  report(r: RendererTaskResult): void {
    const w = this.waiting.get(r.id);
    if (!w) return;
    this.waiting.delete(r.id);
    clearTimeout(w.timer);
    if (r.error) w.reject(new Error(r.error));
    else w.resolve(r.value);
  }
}
