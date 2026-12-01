// 빌드 스크립트: main / preload / renderer를 각각 묶고, 정적 파일을 dist로 복사한다.
import { build } from 'esbuild';
import { cpSync, mkdirSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const root = join(dirname(fileURLToPath(import.meta.url)), '..');
// 켜 둔 앱이 dist를 쓰고 있을 때, 시험용은 PAPER_READER_DIST로 다른 폴더에 만든다 (그 폴더는 비우고 새로 만든다)
const dist = process.env.PAPER_READER_DIST || join(root, 'dist');
rmSync(dist, { recursive: true, force: true });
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
