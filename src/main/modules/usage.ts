// 사용량 모듈: 논문별 누적, 기간·종류별 합계 조회.
import { Channels } from '../../shared/types';
import { docUsage, usageSummary } from '../usage-store';
import type { MainModule } from './types';

export const usageModule: MainModule = {
  id: 'usage',
  setup({ db, handle }) {
    handle(Channels.docUsage, (_e, docId: string) => docUsage(db, docId));
    handle(Channels.usageSummary, () => usageSummary(db));
  },
};
