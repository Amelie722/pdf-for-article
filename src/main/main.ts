// 앱 시작점: 창 생성, 데이터베이스 열기, 기능 모듈 등록, "PDF로 열기" 처리.
import { app, BrowserWindow, ipcMain, Menu, session, shell, type IpcMainInvokeEvent } from 'electron';
import { copyFileSync, cpSync, existsSync, mkdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { Channels } from '../shared/types';
import { Db } from './db';
import { modules } from './modules';
import type { ModuleContext } from './modules/types';
import { confirmQuit, guardClose } from './quit-guard';
import { checkForUpdatesManually, setupUpdater } from './updater';

// 데이터 폴더를 영문 이름으로 고정 (Windows: %APPDATA%\\PaperReader)
// 개발 모드(npm start)는 따로 PaperReader-dev 를 써서 설치본의 데이터와 섞이지 않게 하고,
// 설치본과 동시에 실행할 수 있게 한다 (단일 실행 잠금도 데이터 폴더 기준).
// 자동 테스트는 PAPER_READER_DATA_DIR로 임시 폴더를 쓴다 (개발 모드에서만)
const testDataDir = !app.isPackaged ? process.env.PAPER_READER_DATA_DIR : undefined;
// 개발판 데이터는 AppData가 아닌 사용자 폴더(C:\Users\이름\PaperReader-dev)에 둔다.
// AppData는 앱을 누가 켰는지에 따라 다른 곳이 될 수 있다: Claude 데스크톱 앱(스토어 앱) 안에서 켜면
// Windows가 AppData 쓰기를 그 앱 전용 폴더(...\Packages\Claude_...\LocalCache)로 돌려서, 바탕화면 아이콘으로
// 켰을 때와 서로 다른 라이브러리를 보게 된다. 사용자 폴더는 그렇게 바뀌지 않는다.
const devDataDir = join(app.getPath('home'), 'PaperReader-dev');
app.setPath('userData', testDataDir || (app.isPackaged ? join(app.getPath('appData'), 'PaperReader') : devDataDir));
if (!testDataDir && !app.isPackaged) moveOldDevData(join(app.getPath('appData'), 'PaperReader-dev'), devDataDir);

/** 예전 개발판 데이터(AppData\PaperReader-dev)를 새 위치로 한 번 옮긴다 (새 위치에 라이브러리가 없을 때만) */
function moveOldDevData(oldDir: string, newDir: string): void {
  try {
    if (existsSync(join(newDir, 'library.sqlite')) || !existsSync(join(oldDir, 'library.sqlite'))) return;
    mkdirSync(newDir, { recursive: true });
    copyFileSync(join(oldDir, 'library.sqlite'), join(newDir, 'library.sqlite'));
    if (existsSync(join(oldDir, 'claude-sessions'))) cpSync(join(oldDir, 'claude-sessions'), join(newDir, 'claude-sessions'), { recursive: true });
  } catch (err) {
    console.error('[main] 예전 데이터 옮기기 실패', err);
  }
}

let win: BrowserWindow | null = null;
let db: Db | null = null;
let pendingPath: string | null = findPdfArg(process.argv);

/** 명령줄 인자에서 PDF 경로를 찾는다. 탐색기에서 PDF를 더블클릭하면 이렇게 전달된다. */
function findPdfArg(argv: string[]): string | null {
  for (const arg of argv.slice(1).reverse()) {
    if (arg.toLowerCase().endsWith('.pdf')) {
      const p = resolve(arg);
      if (existsSync(p)) return p;
    }
  }
  return null;
}

function sendOpenPath(path: string): void {
  if (!win) {
    pendingPath = path;
    return;
  }
  if (win.isMinimized()) win.restore();
  win.focus();
  win.webContents.send(Channels.openPathEvent, path);
}

// 이미 실행 중이면 새 창을 띄우지 않고 기존 창에서 연다.
if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', (_e, argv) => {
    const p = findPdfArg(argv);
    if (p) sendOpenPath(p);
    else if (win) win.focus();
  });
  app.on('open-file', (e, path) => {
    e.preventDefault();
    sendOpenPath(path);
  });
  app.whenReady().then(start);
}

function buildMenu(): void {
  const send = (cmd: string) => () => win?.webContents.send('menu:command', cmd);
  Menu.setApplicationMenu(
    Menu.buildFromTemplate([
      {
        label: '파일',
        submenu: [
          { label: 'PDF 열기…', accelerator: 'CmdOrCtrl+O', click: send('open') },
          { label: '라이브러리', accelerator: 'CmdOrCtrl+H', click: send('home') },
          { type: 'separator' },
          { label: '인쇄…', accelerator: 'CmdOrCtrl+P', registerAccelerator: false, click: send('print') },
          { type: 'separator' },
          { label: '설정…', accelerator: 'CmdOrCtrl+,', click: send('settings') },
          { type: 'separator' },
          { label: '종료', role: 'quit' },
        ],
      },
      {
        // 단축키는 화면에서 처리한다 (글 입력 칸에서는 원래 실행 취소가 동작하도록 메뉴가 가로채지 않음)
        label: '편집',
        submenu: [
          { label: '실행 취소', accelerator: 'CmdOrCtrl+Z', registerAccelerator: false, click: send('undo') },
          { label: '다시 실행', accelerator: 'CmdOrCtrl+Y', registerAccelerator: false, click: send('redo') },
          { type: 'separator' },
          { label: '잘라내기', role: 'cut' },
          { label: '복사', role: 'copy' },
          { label: '붙여넣기', role: 'paste' },
          { label: '모두 선택', role: 'selectAll' },
          { type: 'separator' },
          { label: '본문에서 찾기', accelerator: 'CmdOrCtrl+F', registerAccelerator: false, click: send('find') },
        ],
      },
      {
        label: '보기',
        submenu: [
          { label: '확대', accelerator: 'CmdOrCtrl+=', click: send('zoom-in') },
          { label: '축소', accelerator: 'CmdOrCtrl+-', click: send('zoom-out') },
          { label: '폭 맞춤', accelerator: 'CmdOrCtrl+0', click: send('zoom-fit') },
          { type: 'separator' },
          { label: '하이라이트·메모 모아보기', accelerator: 'CmdOrCtrl+Shift+A', click: send('collection') },
          { label: '서지 정보·논문 모드', accelerator: 'CmdOrCtrl+I', click: send('paper-info') },
          { label: 'Claude에게 질문', accelerator: 'CmdOrCtrl+K', click: send('ask') },
          { label: '논문 전체 번역', accelerator: 'CmdOrCtrl+T', click: send('translate') },
          { label: 'Claude가 한 변경', click: send('claude-changes') },
          { type: 'separator' },
          { label: '개발자 도구', role: 'toggleDevTools' },
        ],
      },
      {
        label: '도움말',
        submenu: [
          { label: '업데이트 확인', click: () => checkForUpdatesManually() },
          { label: `버전 ${app.getVersion()}`, enabled: false },
        ],
      },
    ]),
  );
}

// 예상 못 한 오류는 기록만 하고 앱은 계속 동작
process.on('unhandledRejection', (err) => console.error('[main] 처리되지 않은 오류', err));
process.on('uncaughtException', (err) => console.error('[main] 처리되지 않은 예외', err));

/** 카메라·마이크·위치 등 권한 요청은 모두 거절, 웹뷰는 붙이지 못하게 */
function lockDown(): void {
  // 모아보기 '복사'에 쓰는 클립보드 쓰기만 허용
  const allowed = new Set(['clipboard-sanitized-write']);
  session.defaultSession.setPermissionRequestHandler((_wc, perm, cb) => cb(allowed.has(perm)));
  session.defaultSession.setPermissionCheckHandler((_wc, perm) => allowed.has(perm));
  app.on('web-contents-created', (_e, wc) => {
    wc.on('will-attach-webview', (ev) => ev.preventDefault());
  });
}

async function start(): Promise<void> {
  lockDown();
  db = await Db.open(join(app.getPath('userData'), 'library.sqlite'));

  const handlers = new Map<string, (event: IpcMainInvokeEvent, ...args: any[]) => unknown>();
  const ctx: ModuleContext = {
    db,
    getWindow: () => win,
    handle: (channel, fn) => {
      handlers.set(channel, fn);
      ipcMain.handle(channel, fn);
    },
    call: (channel, ...args) => {
      const fn = handlers.get(channel);
      if (!fn) throw new Error(`등록되지 않은 기능: ${channel}`);
      return fn({} as IpcMainInvokeEvent, ...args);
    },
  };
  for (const m of modules) await m.setup(ctx);

  ipcMain.handle(Channels.getInitialPath, () => {
    const p = pendingPath;
    pendingPath = null;
    return p;
  });

  ipcMain.handle(Channels.confirmQuit, () => confirmQuit(win));

  buildMenu();

  win = new BrowserWindow({
    width: 1400,
    height: 900,
    title: testDataDir ? '논문 리더 (자동 시험)' : '논문 리더',
    // 개발 모드 창 아이콘 (설치본은 실행 파일에 들어간 아이콘을 쓴다)
    ...(existsSync(join(__dirname, '../../build/icon.png')) ? { icon: join(__dirname, '../../build/icon.png') } : {}),
    // 자동 시험 창은 쓰고 있는 창을 가리거나 입력을 빼앗지 않게 포커스 없이 띄운다
    show: !testDataDir,
    skipTaskbar: !!testDataDir,
    webPreferences: {
      preload: join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
    },
  });
  // 새 창은 열지 않고, 웹 주소(http/https)만 기본 브라우저로 연다
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//i.test(url)) void shell.openExternal(url);
    return { action: 'deny' };
  });
  // 앱 화면이 다른 주소로 바뀌지 않게 (끌어다 놓은 링크 등)
  win.webContents.on('will-navigate', (e, url) => {
    if (!url.startsWith('file://')) e.preventDefault();
  });
  guardClose(win);
  win.on('closed', () => (win = null));
  if (testDataDir && process.env.PAPER_READER_HIDDEN_WINDOW === '1') {
    // 숨긴 시험 창: 화면 밖에, 완전히 투명하게, 포커스를 받을 수 없게 띄운다 (쓰고 있는 화면·입력에 영향 없음).
    // show:false로만 두면 그리기·애니메이션이 멈춰 PDF 화면 시험이 안 되므로 "보이지만 화면 밖"으로 둔다.
    win.setFocusable(false);
    win.setOpacity(0);
    win.setBounds({ x: -32000, y: -32000, width: 1400, height: 900 });
    win.webContents.setBackgroundThrottling(false);
    win.showInactive();
    win.setBounds({ x: -32000, y: -32000, width: 1400, height: 900 });
  } else if (testDataDir) {
    win.showInactive();
  }
  if (testDataDir) {
    // 화면 제목이 바뀌어도 시험 창이라는 표시는 남긴다 (사용 중인 앱과 헷갈리지 않게)
    win.on('page-title-updated', (e, t) => {
      e.preventDefault();
      win?.setTitle(`${t} (자동 시험)`);
    });
  }
  await win.loadFile(join(__dirname, '../renderer/index.html'));
  setupUpdater(() => win);
}

app.on('before-quit', () => db?.saveNow());
app.on('window-all-closed', () => app.quit());
