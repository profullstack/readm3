/**
 * The bridge the page uses for files the desktop opened (command line, "Open with").
 * It exists only on readm3's own pages, and main.cjs writes only to files it opened.
 */
const { contextBridge, ipcRenderer } = require("electron");

const origin = location.origin;
// READM3_URL points the app at a local server while developing it.
const custom = typeof process !== "undefined" ? process.env?.READM3_URL?.replace(/\/$/, "") : undefined;
if (origin === "https://readm3.com" || origin === "app://readm3" || (custom && origin === custom)) {
  contextBridge.exposeInMainWorld("readm3Desktop", {
    takeLaunchFiles: () => ipcRenderer.invoke("launch-files"),
    signInWithBrowser: () => ipcRenderer.invoke("sign-in-with-browser"),
    onOpenFiles: (callback) => { ipcRenderer.on("open-files", (_event, files) => callback(files)); },
    onFilesChanged: (callback) => { ipcRenderer.on("files-changed", (_event, paths) => callback(paths)); },
    readFile: (path) => ipcRenderer.invoke("read-file", path),
    readRange: (path, start, end) => ipcRenderer.invoke("read-range", path, start, end),
    stat: (path) => ipcRenderer.invoke("stat-file", path),
    reopen: (paths) => ipcRenderer.invoke("reopen-files", paths),
    findOpened: (relatives, search) => ipcRenderer.invoke("find-opened", relatives, search),
    locate: (name) => ipcRenderer.invoke("locate", name),
    checkFiles: (paths) => ipcRenderer.invoke("check-files", paths),
    rescan: () => ipcRenderer.invoke("rescan"),
    onFoldersChanged: (callback) => { ipcRenderer.on("folders-changed", () => callback()); },
    writeFile: (path, data) => ipcRenderer.invoke("write-file", path, data),
    pick: (folder) => ipcRenderer.invoke("pick", folder),
    saveAs: (name) => ipcRenderer.invoke("save-as", name),
    mirrorStart: () => ipcRenderer.invoke("mirror-start"),
    mirrorStop: () => ipcRenderer.invoke("mirror-stop"),
    mirrorWrite: (relative, data, offset, done, replace) => ipcRenderer.invoke("mirror-write", relative, data, offset, done, replace),
    mirrorMove: (from, relative) => ipcRenderer.invoke("mirror-move", from, relative),
    mirrorTrash: (path) => ipcRenderer.invoke("mirror-trash", path),
    mirrorShow: () => ipcRenderer.invoke("mirror-show"),
    openPath: (path, name, data) => ipcRenderer.invoke("open-path", path, name, data),
    showPath: (path) => ipcRenderer.invoke("show-path", path),
    openWithList: (name) => ipcRenderer.invoke("open-with-list", name),
    openWith: (path, name, data, app) => ipcRenderer.invoke("open-with", path, name, data, app),
  });
}
