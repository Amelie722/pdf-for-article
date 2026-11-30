// PDF 파일 읽기 (인쇄·번역용 본문 분석이 함께 쓴다). 없거나 잠겨 있으면 알기 쉬운 오류로 알린다.
import { readFile } from 'node:fs/promises';

const LOCKED = new Set(['EBUSY', 'EPERM', 'EACCES']);

export async function readPdf(path: string): Promise<Uint8Array> {
  for (let i = 0; ; i++) {
    try {
      const buf = await readFile(path);
      return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
    } catch (err: any) {
      if (err?.code === 'ENOENT') throw new Error(`PDF 파일을 찾을 수 없어요. 옮겼거나 지웠는지 확인해 주세요: ${path}`);
      if (!LOCKED.has(err?.code)) throw new Error(`PDF 파일을 읽지 못했어요: ${path} (${err?.message ?? err})`);
      // 백신 검사처럼 잠깐 잠긴 경우는 기다렸다 다시
      if (i >= 3) throw new Error(`다른 프로그램이 이 PDF를 잠그고 있어 읽을 수 없어요. 그 프로그램에서 파일을 닫은 뒤 다시 해 주세요: ${path}`);
      await new Promise((r) => setTimeout(r, 300 * (i + 1)));
    }
  }
}
