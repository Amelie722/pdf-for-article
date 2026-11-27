// 다운로드 폴더 지켜보기: 새 PDF가 다 내려받아지면 라이브러리에 넣고 화면·윈도우 알림으로 알려 준다.
// "논문을 다운로드하면 바로 연결된다"는 이 앱의 첫 경험.
import { Notification } from 'electron';
import { existsSync, statSync, watch, type FSWatcher } from 'node:fs';
import { readdir } from 'node:fs/promises';
import { basename, extname, join } from 'node:path';
import { Channels, type DownloadArrived } from '../../shared/types';
import { onSettingChanged, readSettings } from '../settings-store';
import { openDocument } from './documents';
import type { MainModule } from './types';

/** 내려받는 중인 임시 파일 */
const PARTIAL = /\.(crdownload|part|partial|download|tmp)$/i;

export const watchModule: MainModule = {
  id: 'watch',
  setup({ db, getWindow }) {
    let watcher: FSWatcher | null = null;
    let folder = '';
    /** 지켜보기 시작할 때 이미 있던 파일 (이것들은 새로 받은 것이 아니다) */
    let before = new Set<string>();
    const timers = new Map<string, NodeJS.Timeout>();

    const stop = () => {
      watcher?.close();
      watcher = null;
      for (const t of timers.values()) clearTimeout(t);
      timers.clear();
    };

    const arrived = async (path: string) => {
      // 이미 라이브러리에 있는 파일(같은 경로)이면 넘어간다. 내용이 같은 파일은 openDocument가 같은 항목으로 묶는다.
      // 라이브러리에서 지운 문서는 "있는 것"으로 치지 않는다: 같은 이름으로 새로 받으면 다시 넣는다.
      if (db.get('SELECT 1 AS x FROM documents WHERE lower(path) = lower(?) AND deleted_at IS NULL', [path])) return;
      const { doc, alreadyIn } = await openDocument(db, path);
      // 내용이 같은 문서가 이미 있으면 새로 넣지 않고 "이미 있음"으로 알린다 (열기는 기존 항목)
      const ev: DownloadArrived = { docId: doc.id, path: alreadyIn?.path ?? path, fileName: basename(path), ...(alreadyIn ? { duplicate: true } : {}) };
      const win = getWindow();
      win?.webContents.send(Channels.downloadArrivedEvent, ev);
      // 앱이 뒤에 있으면 윈도우 알림도 (누르면 앱을 앞으로 가져와 연다)
      if (win && !win.isFocused() && Notification.isSupported()) {
        const n = new Notification({ title: ev.duplicate ? '이미 라이브러리에 있는 문서예요' : '논문이 도착했어요', body: `${ev.fileName}\n눌러서 바로 읽기` });
        n.on('click', () => {
          if (win.isMinimized()) win.restore();
          win.show();
          win.focus();
          win.webContents.send(Channels.openPathEvent, ev.path);
        });
        n.show();
      }
    };

    /** 다 받아질 때까지(크기가 1초 동안 그대로일 때까지) 기다렸다가 넣는다 */
    const check = (name: string, lastSize = -1, tries = 0) => {
      const path = join(folder, name);
      timers.delete(name);
      if (!existsSync(path)) return;
      let size = 0;
      try {
        size = statSync(path).size;
      } catch {
        return;
      }
      if (size === 0 || size !== lastSize) {
        if (tries < 120) timers.set(name, setTimeout(() => check(name, size, tries + 1), 1000));
        return;
      }
      arrived(path).catch((err) => console.warn('[watch] 넣지 못함', path, err));
    };

    const start = async () => {
      stop();
      const s = readSettings(db);
      if (!s.watchEnabled || !s.watchFolder || !existsSync(s.watchFolder)) return;
      folder = s.watchFolder;
      before = new Set((await readdir(folder).catch(() => [] as string[])).map((n) => n.toLowerCase()));
      try {
        watcher = watch(folder, (_ev, name) => {
          if (!name || extname(name).toLowerCase() !== '.pdf' || PARTIAL.test(name)) return;
          const key = name.toLowerCase();
          if (before.has(key)) {
            // 원래 있던 이름이라도 지웠다가 새로 받은 것이면 새 파일로 본다
            const p = join(folder, name);
            if (existsSync(p) && Date.now() - statSync(p).birthtimeMs > 60_000) return;
            before.delete(key);
          }
          if (timers.has(name)) clearTimeout(timers.get(name)!);
          timers.set(name, setTimeout(() => check(name), 800));
        });
        watcher.on('error', (err) => console.warn('[watch] 지켜보기 오류', err));
      } catch (err) {
        console.warn('[watch] 폴더를 지켜볼 수 없음', folder, err);
      }
    };

    onSettingChanged((key) => {
      if (key === 'watchEnabled' || key === 'watchFolder') void start();
    });
    void start();
  },
};
