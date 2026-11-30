// Claude에 설치할 파일(release/paper-reader.mcpb)을 만든다: npm run pack:mcp
// 앱이 쓰는 dist는 건드리지 않는다. 만들기만 하고 어디에도 등록하지 않는다.
// 서버 파일은 release/mcpb/server에도 남는다 (Claude Code에 등록할 때 쓴다. 앱을 켤 때마다 새로 만드는 dist보다 안전하다)
import { build } from 'esbuild';
import { execFileSync } from 'node:child_process';
import { cpSync, mkdirSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const { version } = require('../package.json');
const out = join(root, 'release/mcpb');
mkdirSync(join(out, 'server'), { recursive: true });

await build({
  entryPoints: [join(root, 'src/mcp/server.ts')],
  outfile: join(out, 'server/server.js'),
  bundle: true,
  platform: 'node',
  format: 'cjs',
  define: { APP_VERSION: JSON.stringify(version) },
});
cpSync(join(dirname(require.resolve('sql.js/package.json')), 'dist/sql-wasm.wasm'), join(out, 'server/sql-wasm.wasm'));
cpSync(join(root, 'build/icon.png'), join(out, 'icon.png'));
const manifest = {
  manifest_version: '0.3',
  name: 'paper-reader',
  display_name: '논문 리더',
  version,
  description: '이 PC의 논문 리더 라이브러리를 읽고, 앱에 메모·정리·번역을 부탁합니다.',
  author: { name: 'Amelie722' },
  icon: 'icon.png',
  server: {
    type: 'node',
    entry_point: 'server/server.js',
    mcp_config: { command: 'node', args: ['${__dirname}/server/server.js'], env: { PAPER_READER_LIBRARY: '${user_config.library}' } },
  },
  user_config: {
    library: {
      type: 'directory',
      title: '라이브러리 폴더',
      description: '비워 두면 바탕화면 아이콘으로 켜는 앱의 라이브러리(사용자 폴더의 PaperReader-dev)를 씁니다.',
      required: false,
    },
  },
  tools_generated: true,
  compatibility: { platforms: ['win32'] },
};
writeFileSync(join(out, 'manifest.json'), JSON.stringify(manifest, null, 2));

// 공식 도구로 형식을 검사하고 묶는다 (버전 고정)
const mcpb = (args) => execFileSync(`npx --yes --ignore-scripts @anthropic-ai/mcpb@2.1.2 ${args}`, { cwd: join(root, 'release'), stdio: 'inherit', shell: true });
mcpb('validate mcpb/manifest.json');
mcpb('pack mcpb paper-reader.mcpb');
