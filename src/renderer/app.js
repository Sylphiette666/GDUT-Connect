import { campusLinkGroups } from '../main/campus-links.mjs';

const api = window.gdut;
const $ = (selector) => document.querySelector(selector);
const accountForm = $('#account-form');
const accountDialog = $('#account-dialog');
const form = $('#settings-form');
const appearanceForm = $('#appearance-form');
const time = new Intl.DateTimeFormat('zh-CN', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', second: '2-digit' });
const campuses = { 'university-town': '大学城', panyu: '番禺', dongfeng: '东风路', longdong: '龙洞' };
const statusLabels = { idle: '待连接', unconfigured: '待设置', checking: '正在检查', connecting: '正在连接', online: '已连接', offline: '未连接', waiting: '等待网络', paused: '已暂停', error: '连接异常', external: '学校客户端', unknown: '状态未知' };
const platforms = { macos: 'macOS', windows: 'Windows', android: 'Android' };

const icons = {
  wifi: '<path d="M2 8.9a15 15 0 0 1 20 0M5 12.2a10.5 10.5 0 0 1 14 0m-11 3a6 6 0 0 1 8 0"/><circle cx="12" cy="19" r="1" fill="currentColor" stroke="none"/>',
  user: '<circle cx="12" cy="8" r="3.5"/><path d="M4.7 20v-1.7A4.4 4.4 0 0 1 9.1 14h5.8a4.4 4.4 0 0 1 4.4 4.3V20"/>',
  wallet: '<rect x="3" y="5" width="18" height="14" rx="3"/><path d="M3 9h18m-5 5h2"/>',
  settings: '<path d="M4 7h16M4 17h16"/><circle cx="8" cy="7" r="2.5" fill="#f0f5ff"/><circle cx="15" cy="17" r="2.5" fill="#f0f5ff"/>',
  log: '<path d="M7 3h7l4 4v14H6V3zm7 0v5h4M9 12h6m-6 4h6"/>',
  lock: '<rect x="5.5" y="10" width="13" height="11" rx="2"/><path d="M8 10V7a4 4 0 0 1 8 0v3m-4 5v2"/>',
  power: '<path d="M12 3v8m5.5-5a8 8 0 1 1-11 0"/>',
  arrow: '<path d="M4 12h15m-5-5 5 5-5 5"/>',
  external: '<path d="M13 4h7v7m0-7-9 9m8 1v6H4V5h6"/>',
  plus: '<path d="M12 5v14M5 12h14"/>',
  trash: '<path d="M5 6h14m-9-3h4m3 3-.6 14H7.6L7 6m3 4v7m4-7v7"/>',
  close: '<path d="m6 6 12 12M6 18 18 6"/>',
  devices: '<rect x="2" y="4" width="14" height="11" rx="2"/><path d="M5 19h7m-3-4v4"/><rect x="16" y="10" width="6" height="11" rx="1.5"/>',
  appearance: '<path d="M12 2c4.2 5 7 8.1 7 12a7 7 0 0 1-14 0c0-3.9 2.8-7 7-12Z"/><path d="M9 16a3 3 0 0 0 3 2"/>',
  minus: '<path d="M5 12h14"/>',
  square: '<rect x="5" y="5" width="14" height="14" rx="1.3"/>',
  link: '<path d="M9.6 12.5a4 4 0 0 0 5.7.2l3.7-3.5a4 4 0 0 0-5.5-5.8l-1.9 1.8m2.8 6.2a4 4 0 0 0-5.7-.2L5 14.8a4 4 0 1 0 5.5 5.8l1.9-1.8"/>',
};

let model;
let currentPage = 'overview';
let editingId = null;
let settingsDirty = false;
let toastTimer;
let confirmAction;
let looks = { opacity: 0, wallpaperOpacity: 100, fit: 'cover', tone: 'auto' };
let wallpaper = null;
let appearanceQueue = Promise.resolve();
const systemDark = window.matchMedia('(prefers-color-scheme: dark)');

function decorate(root = document) {
  for (const icon of root.querySelectorAll('i[data-icon]:empty')) {
    const path = icons[icon.dataset.icon];
    if (path) {
      icon.setAttribute('aria-hidden', 'true');
      icon.innerHTML = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round">${path}</svg>`;
    }
  }
}

function notify(message) {
  clearTimeout(toastTimer);
  $('#toast').textContent = message;
  $('#toast').hidden = false;
  toastTimer = setTimeout(() => { $('#toast').hidden = true; }, 4600);
}

function node(tag, className, text) {
  const element = document.createElement(tag);
  if (className) element.className = className;
  if (text !== undefined) element.textContent = text;
  return element;
}

function button(label, action, id, className = 'button soft') {
  const result = node('button', className, label);
  result.type = 'button';
  result.dataset.action = action;
  if (id) result.dataset.id = id;
  return result;
}

function openPage(page) {
  if (!$('#' + page)) return;
  currentPage = page;
  document.querySelectorAll('.page').forEach((section) => { section.hidden = section.id !== page; });
  document.querySelectorAll('nav button').forEach((item) => {
    if (item.dataset.page === page) item.setAttribute('aria-current', 'page');
    else item.removeAttribute('aria-current');
  });
  render();
}

function activeAccount() {
  return model?.accounts.find(({ id }) => id === model.activeId);
}

function modeText(account) {
  if (account.mode === 'portal') return `${campuses[account.campus]} · ${account.username}`;
  if (account.mode === 'pppoe') return `系统 PPPoE · ${account.profile}`;
  return '学校 Dr.COM 客户端';
}

function renderOverview() {
  const account = activeAccount();
  const { status, running } = model;
  $('#status-pill').dataset.state = status.kind;
  $('#status-label').textContent = statusLabels[status.kind] ?? '待连接';
  $('#hero-title').textContent = status.kind === 'online' ? '互联网已连通' : account ? '校园网连接' : '连接到广工校园网';
  $('#status-detail').textContent = status.detail;
  const primary = $('#primary');
  primary.disabled = running;
  primary.dataset.action = account ? 'connect' : 'add';
  primary.querySelector('span').textContent = account ? '检查并连接' : '添加账号';
  const disconnect = $('#disconnect');
  const connectedAccount = model.accounts.find(({ id }) => id === status.accountId);
  disconnect.hidden = !account || model.paused || !model.settings.autoConnect;
  disconnect.textContent = status.kind === 'online' && connectedAccount && connectedAccount.mode !== 'drcom' ? '断开并暂停' : '暂停恢复';
  disconnect.disabled = running;
  $('#active-label').textContent = account?.label ?? '未添加账号';
  $('#active-subtitle').textContent = account ? modeText(account) : model.accounts.length ? '请在账号管理中切换到一个账号' : '可添加无线账号或系统拨号连接';
  const balance = status.balanceCny;
  $('#balance-value').textContent = Number.isFinite(balance) ? `¥ ${balance.toFixed(2)}` : '—';
  $('#balance-caption').textContent = Number.isFinite(balance) ? '当前在线账号 · 校园网网费' : '学校自助服务可查询余额';
  $('#checked-at').textContent = account && status.checkedAt ? `最近检查 ${time.format(new Date(status.checkedAt))}` : '';
  $('#open-portal').hidden = account?.mode !== 'portal';
}

function renderAccounts() {
  const list = $('#account-list');
  if (!model.accounts.length) {
    list.replaceChildren(node('div', 'glass empty', '还没有保存的连接配置。'));
    return;
  }
  const rows = model.accounts.map((account) => {
    const row = node('article', 'glass account-row');
    const glyph = node('span', 'glyph lavender');
    const icon = node('i');
    icon.dataset.icon = account.mode === 'portal' ? 'wifi' : 'devices';
    glyph.append(icon);
    const info = node('div', 'account-info');
    const title = node('h3', '', account.label);
    if (account.id === model.activeId) title.append(node('span', 'badge', '当前'));
    info.append(title, node('p', '', modeText(account)));
    const actions = node('div', 'account-actions');
    if (account.id !== model.activeId) actions.append(button('切换连接', 'switch', account.id));
    actions.append(button('余额', 'balance', account.id), button('编辑', 'edit', account.id));
    const remove = button('', 'delete', account.id, 'icon-button');
    remove.setAttribute('aria-label', `移除 ${account.label}`);
    const trash = node('i');
    trash.dataset.icon = 'trash';
    remove.append(trash);
    actions.append(remove);
    actions.querySelectorAll('button').forEach((control) => { control.disabled = model.running; });
    row.append(glyph, info, actions);
    decorate(row);
    return row;
  });
  list.replaceChildren(...rows);
}

function renderDevices() {
  const group = model.peers;
  if (!group) return;
  $('.pair-fields').hidden = Boolean(group.code);
  $('.pair-active').hidden = !group.code;
  $('#peer-code-display').textContent = group.code ?? '';
  $('#peer-help').textContent = group.error || '设备只交换连接和错误状态。校网隔离或防火墙可能阻止设备互访。';
  const list = $('#device-list');
  if (!group.devices.length) {
    list.replaceChildren(node('div', 'empty', group.code ? '等待其他已配对设备。' : '创建配对码或加入已有设备组。'));
    return;
  }
  list.replaceChildren(...group.devices.map((device) => {
    const row = node('div', 'log-line');
    const summary = node('div');
    const lastSeen = new Date(device.seenAt);
    const stale = Date.now() - lastSeen.valueOf() > 35_000;
    const internet = { verified: '外网可用', unavailable: '外网不可用', unknown: '外网未验证' }[device.internet];
    summary.append(node('strong', 'device-name', `${platforms[device.platform] || '设备'} · ${device.id.slice(-6)}`));
    summary.append(node('span', 'device-state', stale ? '已失联' : [statusLabels[device.status] ?? '状态未知', internet, device.detail].filter(Boolean).join(' · ')));
    const timestamp = node('time', '', `上次状态 ${time.format(lastSeen)}`);
    row.append(summary, timestamp);
    return row;
  }));
}

function renderCampusLinks() {
  const list = $('#campus-link-list');
  const groups = campusLinkGroups.map(({ title, icon, links }) => {
    const section = node('section', 'glass campus-links-group');
    const heading = node('div', 'card-heading');
    const glyph = node('span', 'glyph blue');
    const mark = node('i');
    mark.dataset.icon = icon;
    glyph.append(mark);
    heading.append(glyph, node('h2', '', title));
    section.append(heading);
    for (const link of links) {
      const row = button('', 'campus-link', link.id, 'campus-link-row');
      const details = node('span', 'campus-link-description');
      details.append(node('strong', '', link.name), node('small', '', link.detail));
      const arrow = node('i');
      arrow.dataset.icon = link.id === 'balance' ? 'arrow' : 'external';
      row.append(details, node('span', 'campus-link-host', new URL(link.url).hostname), arrow);
      section.append(row);
    }
    decorate(section);
    return section;
  });
  list.replaceChildren(...groups);
}

function renderSettings() {
  $('#startup-issue').textContent = model.startupIssue || '';
  $('#startup-issue').hidden = !model.startupIssue;
  $('#wireless-recovery').textContent = model.recovery.wireless?.label || '未配置';
  $('#wired-recovery').textContent = model.recovery.wired?.label || '未配置';
  if (settingsDirty) return;
  for (const [key, value] of Object.entries(model.settings)) {
    const field = form.elements.namedItem(key);
    if (field.type === 'checkbox') field.checked = value;
    else field.value = value;
  }
}

function logTime(at) {
  const date = new Date(at);
  if (!Number.isFinite(date.valueOf())) return node('span');
  const stamp = node('time', '', time.format(date));
  stamp.dateTime = date.toISOString();
  return stamp;
}

function renderLogs() {
  const history = $('#recovery-log');
  const recoveries = model.recoveries ?? [];
  const failures = model.failures ?? [];
  $('#clear-log').disabled = !failures.length && !recoveries.length;

  const open = new Set([...history.querySelectorAll('details[open]')].map((item) => item.dataset.recovery));
  const results = { online: '已连通', retrying: '重试中', paused: '已暂停', stopped: '已停止' };
  history.replaceChildren(node('h2', 'log-heading', '自动连接记录'));
  if (!recoveries.length) history.append(node('div', 'empty', '暂无自动连接记录。'));
  for (const run of recoveries) {
    const detail = node('details', 'recovery-entry');
    detail.dataset.recovery = run.id;
    const summary = node('summary', 'log-line');
    summary.append(node('strong', '', `${results[run.status]} · 重试 ${run.retryCount} 次`), logTime(run.updatedAt));
    const attempts = node('ol', 'recovery-attempts');
    const showAttempts = () => {
      if (!detail.open || attempts.childElementCount) return;
      run.attempts.forEach(({ at, problems, online }, number) => {
        const row = node('li', 'recovery-attempt');
        const heading = node('div', 'recovery-attempt-heading');
        heading.append(node('strong', '', number === 0 ? '首次尝试' : `第 ${number} 次重试`), logTime(at));
        row.append(heading);
        for (const problem of problems) row.append(node('p', '', problem));
        if (online) row.append(node('p', '', '已确认互联网连通。'));
        attempts.append(row);
      });
    };
    detail.append(summary, attempts);
    detail.open = open.has(run.id);
    detail.addEventListener('toggle', showAttempts);
    showAttempts();
    history.append(detail);
  }
  if (model.logError) history.prepend(node('div', 'log-line error', model.logError));

  const list = $('#log-list');
  list.replaceChildren(node('h2', 'log-heading', '失败记录'));
  if (!failures.length) list.append(node('div', 'empty', '暂无失败记录。'));
  for (const { at, title } of failures) {
    const row = node('div', 'log-line');
    row.append(node('span', '', title), logTime(at));
    list.append(row);
  }
}

function render() {
  if (!model) return;
  document.documentElement.dataset.platform = model.platform;
  $('.window-controls').hidden = model.platform !== 'win32';
  if (currentPage === 'overview') renderOverview();
  if (currentPage === 'accounts') renderAccounts();
  if (currentPage === 'devices') renderDevices();
  if (currentPage === 'settings') renderSettings();
  if (currentPage === 'appearance') renderAppearance();
  if (currentPage === 'logs') renderLogs();
}

function renderAppearance() {
  const root = document.documentElement;
  const { opacity, wallpaperOpacity, fit, tone } = looks;
  root.style.setProperty('--surface', opacity / 100);
  root.style.setProperty('--wallpaper', wallpaperOpacity / 100);
  root.style.setProperty('--wallpaper-fit', fit);
  root.dataset.clear = opacity === 0;
  root.dataset.wallpaper = Boolean(wallpaper);
  root.dataset.tone = tone === 'auto' ? (systemDark.matches ? 'light' : 'dark') : tone;
  for (const key of ['opacity', 'wallpaperOpacity', 'fit', 'tone']) {
    const field = appearanceForm.elements[key];
    if (String(field.value) !== String(looks[key])) field.value = looks[key];
  }
  $('#opacity-value').textContent = `${opacity}%`;
  $('#wallpaper-opacity-value').textContent = `${wallpaperOpacity}%`;
  $('#wallpaper-label').textContent = wallpaper ? '图片已保存在此设备' : '保持透明，显示窗口后方内容';
  $('#clear-wallpaper').hidden = !wallpaper;
  appearanceForm.elements.wallpaperOpacity.disabled = !wallpaper;
  appearanceForm.elements.fit.disabled = !wallpaper;
  const image = $('#wallpaper-image');
  if (wallpaper && image.getAttribute('src') !== wallpaper) image.src = wallpaper;
  if (!wallpaper) image.removeAttribute('src');
  image.hidden = !wallpaper;
}

function saveAppearance() {
  const values = { ...looks };
  appearanceQueue = appearanceQueue.catch(() => {}).then(() => api.saveAppearance(values));
  return appearanceQueue;
}

function updateDialogFields() {
  const { mode, campus } = accountForm.elements;
  $('#portal-fields').hidden = mode.value !== 'portal';
  $('#pppoe-fields').hidden = mode.value !== 'pppoe';
  $('#drcom-fields').hidden = mode.value !== 'drcom';
  $('.agreement').hidden = !['dongfeng', 'longdong'].includes(campus.value);
  if (mode.value === 'drcom' && !accountForm.elements.clientPath.value) {
    void api.discoverDrcom().then((path) => {
      if (path && accountDialog.open && mode.value === 'drcom' && !accountForm.elements.clientPath.value) {
        accountForm.elements.clientPath.value = path;
      }
    }).catch(() => {});
  }
}

function openEditor(id) {
  const account = model?.accounts.find((item) => item.id === id);
  editingId = account?.id ?? null;
  accountForm.reset();
  $('#dialog-title').textContent = account ? '编辑账号' : '添加账号';
  $('#dialog-error').hidden = true;
  for (const field of ['label', 'mode', 'campus', 'username', 'profile', 'clientPath']) {
    if (account?.[field]) accountForm.elements[field].value = account[field];
  }
  accountForm.elements.consent.checked = Boolean(account?.consent);
  accountForm.elements.agreementAccepted.checked = Boolean(account?.agreementAccepted);
  accountForm.elements.password.placeholder = account?.hasPassword ? '留空保留已存密码' : '输入校园网密码';
  updateDialogFields();
  accountDialog.showModal();
}

function confirm(title, detail, action) {
  $('#confirm-title').textContent = title;
  $('#confirm-detail').textContent = detail;
  confirmAction = action;
  $('#confirm-dialog').showModal();
}

async function handleAction(action, id) {
  if (action === 'add' || action === 'edit') openEditor(id);
  if (action === 'close-dialog') accountDialog.close();
  if (action === 'cancel-confirm') $('#confirm-dialog').close();
  if (action === 'accept-confirm') {
    $('#confirm-dialog').close();
    await confirmAction?.();
  }
  if (action === 'connect') await api.connect();
  if (action === 'disconnect') await api.disconnect();
  if (action === 'switch') confirm('切换连接配置', '此配置将用于对应接入方式的离线恢复。切换无线账号时，可能先退出本机的原认证会话。', () => api.switchAccount(id));
  if (action === 'delete') confirm('移除此账号', '此设备保存的连接配置和密码将被删除。', async () => { await api.removeAccount(id); notify('账号已移除。'); });
  if (action === 'balance') await api.openBalance(id ?? activeAccount()?.id);
  if (action === 'campus-link') await api.openCampusLink(id);
  if (action === 'portal') await api.openPortal(activeAccount()?.campus);
  if (action === 'agreement') await api.openAgreement(accountForm.elements.campus.value);
  if (action === 'download') await api.openDrcomDownload();
  if (action === 'choose-drcom') {
    const path = await api.chooseDrcom();
    if (path) accountForm.elements.clientPath.value = path;
  }
  if (action === 'clear-log') confirm('清空连接日志', '此设备的自动连接和失败记录将被删除。', () => api.clearLog());
  if (action === 'new-group') await api.createPeerGroup();
  if (action === 'copy-code') { await api.copyPeerCode(); notify('配对码已复制。'); }
  if (action === 'leave-group') confirm('退出设备共享', '此设备将停止发送和接收设备状态。', () => api.leavePeerGroup());
  if (action === 'choose-wallpaper') {
    const image = await api.chooseWallpaper();
    if (image) {
      wallpaper = image;
      renderAppearance();
    }
  }
  if (action === 'clear-wallpaper') {
    await api.clearWallpaper();
    wallpaper = null;
    renderAppearance();
  }
  if (action === 'reset-appearance') {
    await api.clearWallpaper();
    wallpaper = null;
    looks = { opacity: 0, wallpaperOpacity: 100, fit: 'cover', tone: 'auto' };
    renderAppearance();
    await saveAppearance();
  }
  if (['minimize', 'maximize', 'close-window'].includes(action)) {
    await api.windowAction(action === 'close-window' ? 'close' : action);
  }
}

document.body.addEventListener('click', (event) => {
  const target = event.target.closest('button');
  if (!target) return;
  if (target.dataset.page) openPage(target.dataset.page);
  if (target.dataset.action) void handleAction(target.dataset.action, target.dataset.id).catch((error) => notify(error.message));
});
accountForm.elements.mode.addEventListener('change', updateDialogFields);
accountForm.elements.campus.addEventListener('change', updateDialogFields);
accountDialog.addEventListener('close', () => { accountForm.elements.password.value = ''; });
accountForm.addEventListener('submit', async (event) => {
  event.preventDefault();
  const save = $('#save-account');
  const errorText = $('#dialog-error');
  save.disabled = true;
  errorText.hidden = true;
  const values = Object.fromEntries(new FormData(accountForm));
  for (const key of ['consent', 'agreementAccepted']) values[key] = accountForm.elements[key].checked;
  try {
    await api.saveAccount({ id: editingId, ...values });
    accountDialog.close();
    notify('账号已保存。');
  } catch (error) {
    errorText.textContent = error.message;
    errorText.hidden = false;
  } finally {
    save.disabled = false;
  }
});

form.addEventListener('input', () => { settingsDirty = true; });
form.addEventListener('submit', async (event) => {
  event.preventDefault();
  const submit = form.querySelector('[type=submit]');
  const values = Object.fromEntries([...form.elements].filter((field) => field.name).map((field) =>
    [field.name, field.type === 'checkbox' ? field.checked : field.valueAsNumber]));
  if (values.maxRetrySeconds < values.retrySeconds) {
    notify('最长等待应大于或等于首次等待。');
    return;
  }
  submit.disabled = true;
  try {
    await api.saveSettings(values);
    settingsDirty = false;
    render();
    notify('设置已保存。');
  } catch (error) {
    notify(error.message);
  } finally {
    submit.disabled = false;
  }
});

$('#peer-form').addEventListener('submit', async (event) => {
  event.preventDefault();
  const input = $('#peer-code');
  try {
    await api.joinPeerGroup(input.value);
    input.value = '';
  } catch (error) {
    notify(error.message);
  }
});

appearanceForm.addEventListener('input', ({ target }) => {
  if (!Object.hasOwn(looks, target.name)) return;
  looks[target.name] = target.type === 'range' ? target.valueAsNumber : target.value;
  renderAppearance();
});
appearanceForm.addEventListener('change', () => {
  void saveAppearance().catch((error) => notify(error.message));
});
systemDark.addEventListener('change', renderAppearance);

decorate();
renderCampusLinks();
renderAppearance();
void api.getAppearance().then((saved) => {
  looks = saved.settings;
  wallpaper = saved.wallpaper;
  renderAppearance();
}).catch((error) => notify(error.message));
api.onState((state) => { model = state; render(); });
void api.state().then((state) => { model = state; render(); }).catch((error) => notify(error.message));
