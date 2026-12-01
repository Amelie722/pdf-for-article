// 화면 쪽 기능 모듈 목록. 새 모듈은 여기에 한 줄 추가한다.
import { annotationsModule } from './annotations';
import { askModule } from './ask';
import { citeModule } from './cite';
import { claudeLinkModule } from './claude-link';
import { collectionCheckModule } from './collection-check';
import { collectionModule } from './collection';
import { compareModule } from './compare';
import { findModule } from './find';
import { historyModule } from './history';
import { libraryModule } from './library';
import { foldersModule } from './folders';
import { highlightKoModule } from './highlight-ko';
import { markdownModule } from './markdown';
import { paperModule } from './paper';
import { printModule } from './print';
import { settingsModule } from './settings';
import { translateModule } from './translate';
import { translateJobsModule } from './translate-jobs';
import type { RendererModule } from './types';

export const modules: RendererModule[] = [libraryModule, annotationsModule, collectionModule, paperModule, settingsModule, askModule, citeModule, translateModule, markdownModule, compareModule, historyModule, findModule, printModule, foldersModule, highlightKoModule, translateJobsModule, claudeLinkModule, collectionCheckModule];
