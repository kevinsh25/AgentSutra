// The only bridge into the page: lets a clicked notification bring a hidden
// window back. Sandboxed preloads cannot be ES modules, hence .cjs.
const { contextBridge, ipcRenderer } = require('electron');
contextBridge.exposeInMainWorld('agentsutraDesktop', { showWindow: () => ipcRenderer.send('agentsutra:show') });
