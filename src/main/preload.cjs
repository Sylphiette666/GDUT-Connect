const { contextBridge, ipcRenderer } = require('electron');

const call = (endpoint) => async (value) => {
  const result = await ipcRenderer.invoke(`gdut:${endpoint}`, value);
  if (!result.ok) throw new Error(result.error);
  return result.value;
};

contextBridge.exposeInMainWorld('gdut', {
  state: call('get-state'),
  saveAccount: call('save-account'),
  removeAccount: call('remove-account'),
  saveSettings: call('save-settings'),
  connect: call('connect'),
  disconnect: call('disconnect'),
  switchAccount: call('switch-account'),
  clearLog: call('clear-log'),
  openBalance: call('open-balance'),
  openCampusLink: call('open-campus-link'),
  openPortal: call('open-portal'),
  openAgreement: call('open-agreement'),
  openDrcomDownload: call('open-drcom-download'),
  chooseDrcom: call('choose-drcom'),
  discoverDrcom: call('discover-drcom'),
  createPeerGroup: call('create-peer-group'),
  joinPeerGroup: call('join-peer-group'),
  leavePeerGroup: call('leave-peer-group'),
  copyPeerCode: call('copy-peer-code'),
  getAppearance: call('get-appearance'),
  saveAppearance: call('save-appearance'),
  chooseWallpaper: call('choose-wallpaper'),
  clearWallpaper: call('clear-wallpaper'),
  windowAction: call('window-action'),
  onState(callback) {
    ipcRenderer.on('gdut:state', (_event, state) => callback(state));
  },
});
