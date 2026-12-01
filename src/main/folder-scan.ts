// 연결한 폴더 읽기: PDF 찾기와 내용 확인. 파일은 읽기만 하고 바꾸지 않는다.
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { lstat, readdir, stat } from 'node:fs/promises';
import { join, parse } from 'node:path';

/** 한 컬렉션에 연결할 수 있는 크기 (실수로 사용자 폴더 전체를 고르는 일을 막는다) */
const MAX_PDFS = 3000;
const MAX_DIRS = 5000;

/** 내려받는 중이거나 다른 프로그램이 잠깐 만든 파일 */
export const PARTIAL = /\.(crdownload|part|partial|download|tmp)$/i;
const SKIP_NAME = /^(~\$|\.)/;
const SKIP_DIR = /^(\$recycle\.bin|system volume information|node_modules)$/i;
/** 이 앱이 만드는 번역본 이름 (탐색기에서 복사한 사본도). 원본 이름을 바꾸면 기록만으로는 알아볼 수 없어 이름으로 가린다 */
const TRANSLATED = /\(KO\)( \(\d+\)| - (복사본|Copy).*)?\.pdf$/i;

export interface ScanFile {
  /** 연결한 폴더를 기준으로 한 위치 */
  rel: string;
  size: number;
  mtime: number;
  /** 마지막으로 쓰거나 만든 때 (복사한 파일은 수정 시각이 옛날이라 만든 때도 본다) */
  touched: number;
}

export interface Scan {
  /** 소문자로 바꾼 rel → 파일 */
  files: Map<string, ScanFile>;
  /** 읽지 못한 하위 폴더 (소문자, 끝에 \). 이 안의 파일은 없어졌다고 보지 않는다 */
  failedDirs: string[];
  /** 읽은 폴더(절대 위치)와 그때의 수정 시각. 파일이 생기거나 없어지거나 이름이 바뀌면 그 폴더의 시각이 바뀐다 */
  dirs: Map<string, number>;
  translated: number;
}

export class FolderTooBig extends Error {}

/** 폴더 안의 PDF를 찾는다. 폴더 자체를 읽지 못하면 오류를 낸다 (빈 폴더로 보지 않게) */
export async function scanFolder(root: string, includeSub: boolean): Promise<Scan> {
  const scan: Scan = { files: new Map(), failedDirs: [], dirs: new Map(), translated: 0 };
  const dirs = [''];
  let seen = 0;
  while (dirs.length) {
    const dir = dirs.pop()!;
    if (++seen > MAX_DIRS) throw new FolderTooBig();
    let entries;
    try {
      // 시각을 먼저 적어 두어야, 읽는 사이에 바뀐 것을 다음 확인에서 알 수 있다
      scan.dirs.set(join(root, dir), (await stat(join(root, dir))).mtimeMs);
      entries = await readdir(join(root, dir), { withFileTypes: true });
    } catch (err) {
      if (!dir) throw err;
      scan.failedDirs.push(`${dir.toLowerCase()}\\`);
      continue;
    }
    for (const e of entries) {
      if (SKIP_NAME.test(e.name) || PARTIAL.test(e.name)) continue;
      const rel = dir ? `${dir}\\${e.name}` : e.name;
      let isDir = e.isDirectory();
      let isFile = e.isFile();
      if (e.isSymbolicLink()) {
        // 바로가기 폴더(정션·링크)는 따라가지 않는다 (끝없이 돌 수 있음). 클라우드 파일은 여기서 보통 파일·폴더로 나온다
        const real = await lstat(join(root, rel)).catch(() => null);
        isDir = !!real?.isDirectory();
        isFile = !!real?.isFile();
        if (!real) scan.failedDirs.push(`${rel.toLowerCase()}\\`);
      }
      if (isDir) {
        if (includeSub && !SKIP_DIR.test(e.name)) dirs.push(rel);
        continue;
      }
      if (!isFile || !/\.pdf$/i.test(e.name)) continue;
      if (TRANSLATED.test(e.name)) {
        scan.translated++;
        continue;
      }
      const s = await stat(join(root, rel)).catch(() => null);
      // 크기가 0이면 아직 쓰기 전. 다음에 다시 본다
      if (!s?.size) continue;
      scan.files.set(rel.toLowerCase(), { rel, size: s.size, mtime: s.mtimeMs, touched: Math.max(s.mtimeMs, s.ctimeMs, s.birthtimeMs) });
      if (scan.files.size > MAX_PDFS) throw new FolderTooBig();
    }
  }
  return scan;
}

/** 지난번에 읽은 뒤로 폴더에 변화가 있었는지 (파일은 보지 않아 가볍다) */
export async function dirsChanged(dirs: Map<string, number>): Promise<boolean> {
  for (const [dir, mtime] of dirs) if ((await stat(dir).catch(() => null))?.mtimeMs !== mtime) return true;
  return false;
}

/** 파일이 없는지. 권한·연결 문제로 확인할 수 없으면 "있다"고 본다 */
export async function isGone(path: string): Promise<boolean> {
  try {
    await stat(path);
    return false;
  } catch (err) {
    return ['ENOENT', 'ENOTDIR'].includes((err as NodeJS.ErrnoException).code ?? '');
  }
}

/** 그 파일이 있던 드라이브(네트워크 위치)에 지금 닿을 수 있는지. 드라이브가 빠지면 모든 파일이 "없음"으로 나온다 */
export const isDriveThere = (path: string): Promise<boolean> =>
  stat(parse(path).root || path).then(
    () => true,
    () => false,
  );

export type HashResult = { id: string } | { problem: 'locked' | 'gone' | 'changing' | 'notpdf' | 'error' };

/**
 * 문서 ID(내용의 SHA-256). 큰 파일도 앱이 멈추지 않게 조금씩 읽는다.
 * 읽는 사이에 바뀌었으면(내려받는 중 등) changing, PDF가 아니면 notpdf.
 */
export async function hashPdf(path: string, file: ScanFile): Promise<HashResult> {
  try {
    const hash = createHash('sha256');
    let head = '';
    for await (const chunk of createReadStream(path, { highWaterMark: 1 << 20 })) {
      const buf = chunk as Buffer;
      if (!head) head = buf.toString('latin1', 0, 1024);
      hash.update(buf);
    }
    const now = await stat(path);
    if (now.size !== file.size || now.mtimeMs !== file.mtime) return { problem: 'changing' };
    if (!head.includes('%PDF-')) return { problem: 'notpdf' };
    return { id: hash.digest('hex') };
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code ?? '';
    if (code === 'ENOENT' || code === 'ENOTDIR') return { problem: 'gone' };
    return { problem: ['EBUSY', 'EPERM', 'EACCES'].includes(code) ? 'locked' : 'error' };
  }
}
