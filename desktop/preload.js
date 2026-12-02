// The only bridge between the windows and the app: the pages never see the brain key or Node.
const { contextBridge, ipcRenderer } = require('electron');
contextBridge.exposeInMainWorld('jarvis', {
  ask: a => ipcRenderer.invoke('ask', a),
  pair: code => ipcRenderer.invoke('pair', code),
  state: () => ipcRenderer.invoke('state'),
  history: () => ipcRenderer.invoke('history'),
  cursor: () => ipcRenderer.invoke('cursor'),
  bubbleMove: (dx, dy) => ipcRenderer.send('bubble-move', { dx, dy }),
  bubbleMoved: () => ipcRenderer.send('bubble-moved'),
  bubbleClick: () => ipcRenderer.send('bubble-click'),
  bubbleMenu: () => ipcRenderer.send('bubble-menu'),
  hidePanel: () => ipcRenderer.send('panel-hide'),
  mood: m => ipcRenderer.send('mood', m),
  brain: (p, body) => ipcRenderer.invoke('brain', p, body),
  power: a => ipcRenderer.invoke('power', a),
  focus: a => ipcRenderer.invoke('focus', a),
  energy: () => ipcRenderer.invoke('energy'),
  openDashboard: () => ipcRenderer.send('open-dashboard'),
  dashHide: () => ipcRenderer.send('dash-hide'),
  dashMin: () => ipcRenderer.send('dash-min'),
  chat: t => ipcRenderer.send('chat', t),
  on: (ch, fn) => { const ok = ['mood', 'tool', 'state', 'say', 'focus-input', 'voice-start', 'history-changed', 'power', 'focus', 'data-changed', 'chat']; if (ok.includes(ch)) ipcRenderer.on(ch, (_e, d) => fn(d)); },
});
