// Claude(MCP)가 앱에 부탁할 수 있는 일과 그 값의 규칙. MCP 서버와 앱이 함께 쓴다.
// 앱은 통로로 들어온 값을 이 규칙으로 스스로 다시 검사한다 (서버가 검사했을 것이라고 믿지 않는다).
// - 문서는 ID(내용의 SHA-256)로만 가리킨다. 파일 경로를 받는 것은 add_document 하나뿐이다.
// - 여기에 없는 일은 할 수 없다. API 키와 설정은 읽거나 바꿀 수 없다.
import * as z from 'zod';

export const documentId = z.string().regex(/^[0-9a-f]{64}$/, '문서 ID(64자리)여야 해요').describe('문서 ID. search_library 결과의 document_id');
const rowId = z.string().regex(/^[0-9a-f-]{36}$/, 'ID 형식이 아니에요');
const color = z.enum(['yellow', 'green', 'blue', 'pink']).describe('형광펜 색');
export const COLOR_VALUES = { yellow: '#ffd54f', green: '#81c784', blue: '#64b5f6', pink: '#f48fb1' } as const;

/** 한 번에 맡길 수 있는 양 (사용량이 드는 일) */
export const LIMITS = { translations: 5, queue: 10, questionDocs: 20, questions: 5, cells: 50, documents: 50 } as const;

const estimateId = z.object({ estimate_id: rowId.describe('바로 앞의 estimate_* 결과에 있는 estimate_id. 15분 안에 한 번만 쓸 수 있다') });

export const REQUESTS = {
  open_in_app: z.object({ document_id: documentId, page: z.number().int().min(1).max(20000).optional().describe('열 쪽 (1부터)') }),
  add_highlight: z.object({
    document_id: documentId,
    page: z.number().int().min(1).max(20000).describe('인용한 글이 있는 쪽 (1부터)'),
    quote: z.string().trim().min(6).max(2000).describe('하이라이트할 원문. PDF에 있는 글자 그대로 (번역문 아님)'),
    occurrence: z.number().int().min(1).max(50).optional().describe('같은 글이 그 쪽에 여러 번 나오면 몇 번째인지'),
    color: color.optional(),
    note: z.string().trim().max(5000).optional().describe('함께 남길 메모'),
  }),
  update_highlight: z
    .object({ highlight_id: rowId, note: z.string().trim().max(5000).optional().describe('새 메모 (기존 메모를 바꾼다. 빈 글이면 메모를 비운다)'), color: color.optional() })
    .refine((v) => v.note !== undefined || v.color !== undefined, '바꿀 것(note나 color)이 있어야 해요'),
  create_collection: z.object({
    name: z.string().trim().min(1).max(80),
    parent_id: rowId.optional().describe('하위 컬렉션으로 만들 때 위 컬렉션의 ID'),
    document_ids: z.array(documentId).max(LIMITS.documents).optional().describe('만들면서 넣을 문서'),
  }),
  update_collection_members: z
    .object({ collection_id: rowId, add: z.array(documentId).max(LIMITS.documents).optional(), remove: z.array(documentId).max(LIMITS.documents).optional() })
    .refine((v) => (v.add?.length ?? 0) + (v.remove?.length ?? 0) > 0, '넣거나 뺄 문서가 있어야 해요'),
  set_document_flags: z
    .object({
      document_ids: z.array(documentId).min(1).max(LIMITS.documents),
      starred: z.boolean().optional().describe('중요 표시'),
      read_status: z.enum(['unread', 'reading', 'done']).optional().describe('읽기 상태'),
    })
    .refine((v) => v.starred !== undefined || v.read_status !== undefined, '바꿀 것(starred나 read_status)이 있어야 해요'),
  update_bibliography: z
    .object({
      document_id: documentId,
      title: z.string().trim().min(1).max(500).optional(),
      authors: z
        .array(z.object({ family: z.string().trim().min(1).max(100).describe('성 (한국 저자는 이름 전체)'), given: z.string().trim().max(100).default('').describe('이름') }))
        .min(1)
        .max(100)
        .optional(),
      year: z.number().int().min(1500).max(2200).optional(),
      journal: z.string().trim().max(300).optional(),
      doi: z.string().trim().max(200).optional(),
    })
    .refine((v) => Object.keys(v).length > 1, '고칠 서지가 있어야 해요'),
  add_document: z.object({ file_path: z.string().min(4).max(1000).describe('이 PC에 있는 PDF의 전체 경로 (예: C:\\논문\\a.pdf). 사용자가 알려 준 경로만 쓴다') }),
  estimate_translation: z.object({ document_ids: z.array(documentId).min(1).max(LIMITS.translations), exclude_references: z.boolean().optional().describe('참고문헌 목록은 번역하지 않기 (기본 true)') }),
  start_translation: estimateId,
  stop_translation: z.object({ document_id: documentId }),
  get_translation_status: z.object({}),
  estimate_questions: z
    .object({
      questions: z.array(z.string().trim().min(3).max(500)).min(1).max(LIMITS.questions),
      document_ids: z.array(documentId).min(1).max(LIMITS.questionDocs).optional().describe('새 표로 물을 문서들'),
      table_id: rowId.optional().describe('이미 있는 질문 표에 질문을 더할 때 그 표의 ID'),
      title: z.string().trim().min(1).max(100).optional().describe('새 표의 이름'),
    })
    .refine((v) => !!v.document_ids !== !!v.table_id, 'document_ids와 table_id 중 하나만 있어야 해요'),
  run_questions: estimateId,
  stop_questions: z.object({ table_id: rowId }),
  request_confirmed_action: z.discriminatedUnion('action', [
    z.object({ action: z.literal('delete_from_library'), document_ids: z.array(documentId).min(1).max(LIMITS.documents), trash_files: z.boolean().default(false).describe('PDF 파일도 Windows 휴지통으로 보낼지') }),
    z.object({ action: z.literal('rename_file'), document_id: documentId, new_name: z.string().trim().min(1).max(150).regex(/^[^\\/:*?"<>|\u0000-\u001f]+$/, '파일 이름에 쓸 수 없는 글자가 있어요') }),
    z.object({ action: z.literal('move_to_paper_folder'), document_id: documentId }),
    z.object({ action: z.literal('delete_highlight'), highlight_id: rowId }),
    z.object({ action: z.literal('delete_collection'), collection_id: rowId }),
    z.object({ action: z.literal('link_folder'), collection_id: rowId.optional().describe('연결할 컬렉션. 없으면 폴더로 새 컬렉션을 만든다. 폴더는 사용자가 앱에서 고른다') }),
  ]),
  check_request: z.object({ request_id: rowId }),
} as const;

export type RequestName = keyof typeof REQUESTS;
export type RequestParams<N extends RequestName> = z.output<(typeof REQUESTS)[N]>;

/** 앱이 켜질 때마다 데이터 폴더에 적어 두는 연결 정보 (이 PC의 이 사용자만 읽을 수 있는 폴더) */
export interface LinkFile {
  version: 1;
  /** 앱 설정에서 "Claude에서 이 앱 쓰기"를 켰는지 */
  enabled: boolean;
  /** 앱이 켜져 있고 허용됐을 때만: 통로 이름과 이번에만 쓰는 열쇠 */
  pipe?: string;
  token?: string;
  /** 켜져 있는 앱의 프로세스 번호 (문제를 찾을 때) */
  pid?: number;
  /** 앱을 켜는 방법 */
  launch: { exe: string; args: string[]; cwd: string };
}
export const LINK_FILE = 'claude-link.json';

/** 오류 글에 들어간 파일 위치를 가린다 (문서 위치는 Claude에게 주지 않는다) */
export const hidePaths = (s: string) => s.replace(/(?:[A-Za-z]:|\\\\)[\\/][^\n"'<>|]*/g, '(파일 위치)');
