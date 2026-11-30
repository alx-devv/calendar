const { contextBridge, ipcRenderer } = require("electron");

contextBridge.exposeInMainWorld("gcal", {
  status: () => ipcRenderer.invoke("g:status"),
  saveConfig: (c) => ipcRenderer.invoke("g:config", c),
  signIn: () => ipcRenderer.invoke("g:signin"),
  signOut: () => ipcRenderer.invoke("g:signout"),
  api: (o) => ipcRenderer.invoke("g:api", o),
  version: () => ipcRenderer.invoke("u:version"),
  checkUpdate: () => ipcRenderer.invoke("u:check")
});
