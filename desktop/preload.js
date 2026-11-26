// Arayüze yalnızca tek bir dar köprü açılır: https JSON isteği (CORS'suz).
const { contextBridge, ipcRenderer } = require('electron');
contextBridge.exposeInMainWorld('alpicutDesktop', {
  platform: 'windows',
  http: { request: (opts) => ipcRenderer.invoke('alpicut:http', opts) },
});
