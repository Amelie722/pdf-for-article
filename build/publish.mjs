// 빌드 결과를 dist에 넣는다. 켜 둔 앱은 dist의 파일(PDF 작업 스레드·글꼴 등)을 쓰는 중에도 읽으므로,
// 폴더를 비우고 새로 만들면 그 사이(또는 빌드가 겹쳐 실패하면 그 뒤로 계속) 논문이 열리지 않는다.
// 그래서 따로 만든 뒤 파일마다 바꿔 넣는다. 어느 순간에도 있던 파일이 없어지지 않는다.
import { copyFileSync, existsSync, mkdirSync, openSync, closeSync, readdirSync, readFileSync, renameSync, rmSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, relative } from 'node:path';

const filesIn = (dir) =>
  existsSync(dir)
    ? readdirSync(dir, { recursive: true, withFileTypes: true })
        .filter((e) => e.isFile())
        .map((e) => relative(dir, join(e.parentPath ?? e.path, e.name)))
    : [];
const same = (a, b) => {
  try {
    return readFileSync(a).equals(readFileSync(b));
  } catch {
    return false;
  }
};
const wait = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

/** 개발판 앱이 켜져 있는지. Electron이 켜져 있는 동안 데이터 폴더에 lockfile을 쥐고 있고, 꺼지면 Windows가 지운다 */
export const isAppRunning = (home = homedir()) => {
  const lock = join(home, 'PaperReader-dev', 'lockfile');
  if (!existsSync(lock)) return false;
  try {
    closeSync(openSync(lock, 'r+'));
    return false; // 아무도 쥐고 있지 않은, 남은 파일
  } catch (err) {
    return err.code !== 'ENOENT';
  }
};

/** 앱을 켜고 논문을 여는 데 꼭 있어야 하는 파일이 모두 있는지 */
export const isComplete = (dist) =>
  ['main/main.js', 'main/preload.js', 'main/render-worker.js', 'main/sql-wasm.wasm', 'mcp/server.js', 'mcp/sql-wasm.wasm', 'renderer/index.html', 'renderer/app.js', 'renderer/styles.css', 'renderer/pdf_viewer.css', 'renderer/pdf.worker.min.mjs', 'renderer/cmaps', 'renderer/standard_fonts'].every((f) => existsSync(join(dist, f)));

/** staging의 파일을 dist로. removeOld면 새 빌드에 없는 예전 파일도 지운다 */
export const publish = (staging, dist, { removeOld }) => {
  const files = filesIn(staging);
  for (const f of files) {
    const to = join(dist, f);
    if (same(join(staging, f), to)) continue;
    mkdirSync(dirname(to), { recursive: true });
    const tmp = `${to}.${process.pid}.tmp`;
    copyFileSync(join(staging, f), tmp);
    for (let i = 0; ; i++) {
      try {
        renameSync(tmp, to); // 한 번에 바뀐다: 읽는 쪽은 예전 것이나 새 것을 본다
        break;
      } catch (err) {
        // 다른 프로그램이 잠깐 읽는 중이면 Windows가 막는다
        if (i < 30) {
          wait(100);
          continue;
        }
        rmSync(tmp, { force: true });
        throw err;
      }
    }
  }
  if (!removeOld) return;
  const keep = new Set(files);
  // 겹쳐 도는 다른 빌드의 .tmp는 건드리지 않는다
  for (const f of filesIn(dist)) if (!keep.has(f) && !f.endsWith('.tmp')) rmSync(join(dist, f), { force: true });
};
