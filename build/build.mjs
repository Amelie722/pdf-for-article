// 빌드 스크립트: main / preload / renderer를 각각 묶고, 정적 파일을 dist로 복사한다.
import { build } from 'esbuild';
import { cpSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { isAppRunning, isComplete, publish } from './publish.mjs';

const require = createRequire(import.meta.url);
const root = join(dirname(fileURLToPath(import.meta.url)), '..');
// 켜 둔 앱이 dist를 쓰고 있을 때, 시험용은 PAPER_READER_DIST로 다른 폴더에 만든다 (그 폴더에서 새 빌드에 없는 파일은 지운다)
const target = process.env.PAPER_READER_DIST || join(root, 'dist');
const running = !process.env.PAPER_READER_DIST && isAppRunning();
if (running && isComplete(target)) {
  // 앱 켜기(--start): 새로 만들지 않고, 이어서 켜는 앱이 이미 켜진 창을 앞으로 가져온다
  if (process.argv.includes('--start')) {
    console.log('앱이 이미 켜져 있어 빌드를 건너뜁니다. 새 코드는 앱을 껐다 켜면 들어갑니다.');
    process.exit(0);
  }
  console.error('논문 리더 개발판이 켜져 있어 dist를 바꾸지 않았습니다. 앱을 끄거나, PAPER_READER_DIST로 다른 폴더에 빌드하세요.');
  process.exit(1);
}
// 따로 만든 뒤 dist에 파일마다 바꿔 넣는다 (dist를 비우지 않는다. publish.mjs)
const dist = mkdtempSync(join(tmpdir(), 'paper-reader-build-'));
process.on('exit', () => rmSync(dist, { recursive: true, force: true }));
mkdirSync(join(dist, 'main'), { recursive: true });
mkdirSync(join(dist, 'renderer'), { recursive: true });

const common = { bundle: true, sourcemap: true, logLevel: 'info' };

await build({
  ...common,
  entryPoints: [join(root, 'src/main/main.ts')],
  outfile: join(dist, 'main/main.js'),
  platform: 'node',
  format: 'cjs',
  external: ['electron'],
});

// 번역본 만들기 작업 스레드 (pdf-lib·fontkit만 포함)
await build({
  ...common,
  entryPoints: [join(root, 'src/main/render-worker.ts')],
  outfile: join(dist, 'main/render-worker.js'),
  platform: 'node',
  format: 'cjs',
  external: ['electron'],
});

await build({
  ...common,
  entryPoints: [join(root, 'src/main/preload.ts')],
  outfile: join(dist, 'main/preload.js'),
  platform: 'node',
  format: 'cjs',
  external: ['electron'],
});

// MCP 서버 (Claude가 켜는 별도 프로그램. Electron 없이 Node로 돈다)
await build({
  ...common,
  entryPoints: [join(root, 'src/mcp/server.ts')],
  outfile: join(dist, 'mcp/server.js'),
  platform: 'node',
  format: 'cjs',
  define: { APP_VERSION: JSON.stringify(require('../package.json').version) },
});

await build({
  ...common,
  entryPoints: [join(root, 'src/renderer/app.ts')],
  outfile: join(dist, 'renderer/app.js'),
  platform: 'browser',
  format: 'esm',
});

// 정적 파일
cpSync(join(root, 'src/renderer/index.html'), join(dist, 'renderer/index.html'));
cpSync(join(root, 'src/renderer/styles.css'), join(dist, 'renderer/styles.css'));
const pdfjsDir = dirname(require.resolve('pdfjs-dist/package.json'));
cpSync(join(pdfjsDir, 'build/pdf.worker.min.mjs'), join(dist, 'renderer/pdf.worker.min.mjs'));
cpSync(join(pdfjsDir, 'web/pdf_viewer.css'), join(dist, 'renderer/pdf_viewer.css'));
cpSync(join(pdfjsDir, 'cmaps'), join(dist, 'renderer/cmaps'), { recursive: true });
cpSync(join(pdfjsDir, 'standard_fonts'), join(dist, 'renderer/standard_fonts'), { recursive: true });
const sqlDir = dirname(require.resolve('sql.js/package.json'));
cpSync(join(sqlDir, 'dist/sql-wasm.wasm'), join(dist, 'main/sql-wasm.wasm'));
cpSync(join(sqlDir, 'dist/sql-wasm.wasm'), join(dist, 'mcp/sql-wasm.wasm'));

publish(dist, target, { removeOld: !running });
