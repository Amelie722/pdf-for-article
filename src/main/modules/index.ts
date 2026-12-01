// 등록된 기능 모듈 목록. 새 모듈은 여기에 한 줄 추가한다.
import { annotationsModule } from './annotations';
import { askModule } from './ask';
import { documentsModule } from './documents';
import { claudeLinkModule } from './claude-link';
import { collectionCheckModule } from './collection-check';
import { summaryModule } from './summary';
import { compareModule } from './compare';
import { duplicatesModule } from './duplicates';
import { foldersModule } from './folders';
import { highlightTranslateModule } from './highlight-translate';
import { libraryModule } from './library';
import { markdownModule } from './markdown';
import { paperModule } from './paper';
import { printModule } from './print';
import { settingsModule } from './settings';
import { suggestModule } from './suggest';
import { translateModule } from './translate';
import { watchModule } from './watch';
import { usageModule } from './usage';
import type { MainModule } from './types';

export const modules: MainModule[] = [documentsModule, annotationsModule, paperModule, libraryModule, settingsModule, askModule, usageModule, translateModule, suggestModule, watchModule, markdownModule, duplicatesModule, compareModule, printModule, foldersModule, highlightTranslateModule, claudeLinkModule, summaryModule, collectionCheckModule];
