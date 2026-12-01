// 폴더 컬렉션: 컬렉션 하나를 PC의 폴더 하나에 연결한다. main과 화면이 함께 쓰는 형태와 규칙.

/**
 * waiting: 아직 맞춰 보기 전, reading: 읽는 중, ok: 폴더와 맞음,
 * missing: 폴더를 찾을 수 없음(지워짐·드라이브가 빠짐), empty: 있던 PDF가 한꺼번에 안 보임(확인 전에는 빼지 않음),
 * toobig: 너무 큼, error: 그 밖의 오류. missing·empty·toobig이면 컬렉션의 내용을 건드리지 않는다.
 */
export type FolderState = 'waiting' | 'reading' | 'ok' | 'missing' | 'empty' | 'toobig' | 'error';

export interface CollectionFolder {
  path: string;
  includeSub: boolean;
  state: FolderState;
  /** 읽는 중일 때: 새로 읽을 파일 중 몇 개까지 */
  done: number;
  total: number;
  /** 읽지 못한 파일 (잠김·PDF가 아님 등). 위치와 이유 */
  unread: string[];
}

/** 폴더를 고른 뒤, 연결하기 전에 보여 줄 내용 */
export interface FolderPreview {
  path: string;
  /** 이 폴더에 바로 있는 PDF 수 / 하위 폴더까지 */
  direct: number;
  total: number;
  /** 이름이 (KO).pdf로 끝나 빼는 번역본 수 */
  translated: number;
  /** 연결할 수 없는 이유 (없으면 '') */
  problem: string;
  /** 논문 폴더·다운로드 폴더와 겹칠 때 등 알아 둘 점 */
  notes: string[];
}

export interface CollectionFolderEvent {
  collectionId: string;
  folder: CollectionFolder;
  /** 목록을 다시 읽어야 하는지 */
  changed: boolean;
  /** 맞추기가 끝났을 때만: 들어온·빠진·내용이 바뀌어 새 문서가 된 수. manual은 사용자가 시킨 것 */
  result?: { added: number; removed: number; replaced: number; manual: boolean };
}

const norm = (p: string) => p.replace(/\//g, '\\').replace(/\\+$/, '').toLowerCase();

export const sameFolder = (a: string, b: string) => norm(a) === norm(b);

/** 파일이나 폴더가 연결한 폴더의 범위 안에 있는지 (하위 폴더를 빼고 연결했으면 바로 아래만) */
export function isInFolder(target: string, folder: string, includeSub: boolean): boolean {
  const t = norm(target);
  const root = `${norm(folder)}\\`;
  return t.startsWith(root) && (includeSub || !t.slice(root.length).includes('\\'));
}

export const FOLDER_ADD_BLOCKED = '이 컬렉션은 PC 폴더와 연결돼 있어요. 문서를 넣으려면 PDF 파일을 그 폴더에 넣어 주세요. 그러면 저절로 들어와요.';
export const FOLDER_REMOVE_BLOCKED =
  '연결된 폴더에 파일이 있는 문서는 다시 읽을 때 돌아오므로 뺄 수 없어요.\n빼려면 파일을 폴더 밖으로 옮기거나, 왼쪽 목록에서 컬렉션을 우클릭해 폴더 연결을 끊어 주세요.';
