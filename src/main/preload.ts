// renderer(화면)에 안전하게 노출하는 함수 모음.
import { contextBridge, ipcRenderer, webUtils } from 'electron';
import { Api, AskEvent, Channels } from '../shared/types';
import type { TranslationInfo } from '../shared/translation';

const api: Api = {
  openFileDialog: () => ipcRenderer.invoke(Channels.openFileDialog),
  openPath: (path) => ipcRenderer.invoke(Channels.openPath, path),
  getInitialPath: () => ipcRenderer.invoke(Channels.initialPath),
  onOpenPath: (cb) => {
    ipcRenderer.on(Channels.openPathEvent, (_e, path: string) => cb(path));
  },
  getPathForFile: (file) => webUtils.getPathForFile(file),
  recentDocuments: (limit) => ipcRenderer.invoke(Channels.recent, limit),
  listAnnotations: (docId) => ipcRenderer.invoke(Channels.listAnnotations, docId),
  listAllAnnotations: () => ipcRenderer.invoke(Channels.listAllAnnotations),
  addAnnotation: (a) => ipcRenderer.invoke(Channels.addAnnotation, a),
  updateAnnotation: (id, patch) => ipcRenderer.invoke(Channels.updateAnnotation, id, patch),
  deleteAnnotation: (id) => ipcRenderer.invoke(Channels.deleteAnnotation, id),
  getPaper: (docId) => ipcRenderer.invoke(Channels.getPaper, docId),
  detectPaper: (docId, probe) => ipcRenderer.invoke(Channels.detectPaper, docId, probe),
  updatePaper: (docId, patch) => ipcRenderer.invoke(Channels.updatePaper, docId, patch),
  lookupDoi: (doi) => ipcRenderer.invoke(Channels.lookupDoi, doi),
  renameDocument: (docId, fileName) => ipcRenderer.invoke(Channels.renameDocument, docId, fileName),
  moveToPaperFolder: (docId) => ipcRenderer.invoke(Channels.moveToPaperFolder, docId),
  listLibrary: () => ipcRenderer.invoke(Channels.listLibrary),
  listCollections: () => ipcRenderer.invoke(Channels.listCollections),
  createCollection: (name, parentId) => ipcRenderer.invoke(Channels.createCollection, name, parentId),
  renameCollection: (id, name) => ipcRenderer.invoke(Channels.renameCollection, id, name),
  deleteCollection: (id) => ipcRenderer.invoke(Channels.deleteCollection, id),
  addToCollection: (collectionId, docIds) => ipcRenderer.invoke(Channels.addToCollection, collectionId, docIds),
  removeFromCollection: (collectionId, docIds) => ipcRenderer.invoke(Channels.removeFromCollection, collectionId, docIds),
  revealDocument: (docId) => ipcRenderer.invoke(Channels.revealDocument, docId),
  setStarred: (docIds, starred) => ipcRenderer.invoke(Channels.setStarred, docIds, starred),
  getSettings: () => ipcRenderer.invoke(Channels.getSettings),
  setClaudeModel: (model) => ipcRenderer.invoke(Channels.setClaudeModel, model),
  setClaudeProvider: (provider) => ipcRenderer.invoke(Channels.setClaudeProvider, provider),
  setMyField: (field) => ipcRenderer.invoke(Channels.setMyField, field),
  listJournalLists: () => ipcRenderer.invoke(Channels.listJournalLists),
  importJournalList: (label) => ipcRenderer.invoke(Channels.importJournalList, label),
  deleteJournalList: (id) => ipcRenderer.invoke(Channels.deleteJournalList, id),
  cliLoginState: () => ipcRenderer.invoke(Channels.cliLoginState),
  cliLogin: () => ipcRenderer.invoke(Channels.cliLogin),
  cliVersion: () => ipcRenderer.invoke(Channels.cliVersion),
  cliUpdate: () => ipcRenderer.invoke(Channels.cliUpdate),
  choosePaperFolder: () => ipcRenderer.invoke(Channels.choosePaperFolder),
  setApiKey: (key) => ipcRenderer.invoke(Channels.setApiKey, key),
  clearApiKey: () => ipcRenderer.invoke(Channels.clearApiKey),
  chatHistory: (docId) => ipcRenderer.invoke(Channels.chatHistory, docId),
  docUsage: (docId) => ipcRenderer.invoke(Channels.docUsage, docId),
  usageSummary: () => ipcRenderer.invoke(Channels.usageSummary),
  translationInfo: (docId) => ipcRenderer.invoke(Channels.translationInfo, docId),
  prepareTranslation: (docId, pages, opts) => ipcRenderer.invoke(Channels.prepareTranslation, docId, pages, opts),
  startTranslation: (docId, glossary, field) => ipcRenderer.invoke(Channels.startTranslation, docId, glossary, field),
  cancelTranslation: (docId) => ipcRenderer.invoke(Channels.cancelTranslation, docId),
  focusTranslation: (docId, page) => ipcRenderer.invoke(Channels.focusTranslation, docId, page),
  openTranslation: (docId) => ipcRenderer.invoke(Channels.openTranslation, docId),
  deleteTranslation: (docId) => ipcRenderer.invoke(Channels.deleteTranslation, docId),
  onTranslationEvent: (cb) => {
    ipcRenderer.on(Channels.translationEvent, (_e, info: TranslationInfo) => cb(info));
  },
  clearChat: (docId) => ipcRenderer.invoke(Channels.clearChat, docId),
  ask: (req) => ipcRenderer.invoke(Channels.ask, req),
  cancelAsk: (requestId) => ipcRenderer.invoke(Channels.cancelAsk, requestId),
  onAskEvent: (cb) => {
    ipcRenderer.on(Channels.askEvent, (_e, ev: AskEvent) => cb(ev));
  },
};

contextBridge.exposeInMainWorld('api', api);
contextBridge.exposeInMainWorld('menu', {
  onCommand: (cb: (cmd: string) => void) => ipcRenderer.on('menu:command', (_e, cmd: string) => cb(cmd)),
});
