// renderer(화면)에 안전하게 노출하는 함수 모음.
// 새 기능을 넣을 때: shared/types.ts의 Api에 함수를, Channels에 같은 이름으로 채널을 넣으면 여기서 자동으로 연결된다.
// (화면 → main 호출은 모두 ipcRenderer.invoke. 아래 EVENT·특수 함수만 직접 쓴다)
import { contextBridge, ipcRenderer, webUtils } from 'electron';
import { AnalyzeRequest, Api, AskEvent, Channels, ClaudeChanged, DownloadArrived, RendererTask } from '../shared/types';
import type { TranslationFailure, TranslationInfo, TranslationJobs } from '../shared/translation';
import type { CompareEvent } from '../shared/compare';
import type { CollectionFolderEvent } from '../shared/folders';

/** main이 보내는 알림 채널 (invoke가 아님) */
const EVENT_CHANNELS = new Set<string>([Channels.openPathEvent, Channels.askEvent, Channels.translationEvent, Channels.downloadArrivedEvent, Channels.compareEvent, Channels.collectionFolderEvent, Channels.translationJobsEvent, Channels.translationFailureEvent, Channels.analyzeEvent, Channels.askQuitEvent, Channels.rendererTaskEvent, Channels.claudeChangedEvent]);

/** invoke가 아닌 함수들 */
type SpecialMethods = 'getPathForFile' | 'onOpenPath' | 'onAskEvent' | 'onTranslationEvent' | 'onDownloadArrived' | 'onCompareEvent' | 'onCollectionFolderEvent' | 'onTranslationJobs' | 'onTranslationFailure' | 'onAnalyzeRequest' | 'onAskQuit' | 'onRendererTask' | 'onClaudeChanged';

// 컴파일할 때 확인: Api의 모든 호출 함수에 같은 이름의 채널이 있어야 한다 (빠지면 여기서 오류)
const _everyMethodHasChannel: Record<Exclude<keyof Api, SpecialMethods>, string> = Channels;
void _everyMethodHasChannel;

const invokers: Record<string, (...args: unknown[]) => Promise<unknown>> = {};
for (const [name, channel] of Object.entries(Channels)) {
  if (EVENT_CHANNELS.has(channel)) continue;
  invokers[name] = (...args) => ipcRenderer.invoke(channel, ...args);
}

const api = {
  ...invokers,
  getPathForFile: (file: File) => webUtils.getPathForFile(file),
  onOpenPath: (cb: (path: string) => void) => {
    ipcRenderer.on(Channels.openPathEvent, (_e, path: string) => cb(path));
  },
  onAskEvent: (cb: (e: AskEvent) => void) => {
    ipcRenderer.on(Channels.askEvent, (_e, ev: AskEvent) => cb(ev));
  },
  onDownloadArrived: (cb: (e: DownloadArrived) => void) => {
    ipcRenderer.on(Channels.downloadArrivedEvent, (_e, ev: DownloadArrived) => cb(ev));
  },
  onTranslationEvent: (cb: (info: TranslationInfo) => void) => {
    ipcRenderer.on(Channels.translationEvent, (_e, info: TranslationInfo) => cb(info));
  },
  onTranslationJobs: (cb: (jobs: TranslationJobs) => void) => {
    ipcRenderer.on(Channels.translationJobsEvent, (_e, jobs: TranslationJobs) => cb(jobs));
  },
  onTranslationFailure: (cb: (f: TranslationFailure) => void) => {
    ipcRenderer.on(Channels.translationFailureEvent, (_e, f: TranslationFailure) => cb(f));
  },
  onAnalyzeRequest: (cb: (r: AnalyzeRequest) => void) => {
    ipcRenderer.on(Channels.analyzeEvent, (_e, r: AnalyzeRequest) => cb(r));
  },
  onAskQuit: (cb: () => void) => {
    ipcRenderer.on(Channels.askQuitEvent, () => cb());
  },
  onRendererTask: (cb: (t: { id: string; task: RendererTask }) => void) => {
    ipcRenderer.on(Channels.rendererTaskEvent, (_e, t: { id: string; task: RendererTask }) => cb(t));
  },
  onClaudeChanged: (cb: (e: ClaudeChanged) => void) => {
    ipcRenderer.on(Channels.claudeChangedEvent, (_e, ev: ClaudeChanged) => cb(ev));
  },
  onCollectionFolderEvent: (cb: (e: CollectionFolderEvent) => void) => {
    ipcRenderer.on(Channels.collectionFolderEvent, (_e, ev: CollectionFolderEvent) => cb(ev));
  },
  onCompareEvent: (cb: (e: CompareEvent) => void) => {
    ipcRenderer.on(Channels.compareEvent, (_e, ev: CompareEvent) => cb(ev));
  },
} as unknown as Api;

contextBridge.exposeInMainWorld('api', api);
contextBridge.exposeInMainWorld('menu', {
  onCommand: (cb: (cmd: string) => void) => ipcRenderer.on('menu:command', (_e, cmd: string) => cb(cmd)),
});
