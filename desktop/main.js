// Alpicut Windows — aynı www/ arayüzünü masaüstü penceresinde çalıştırır.
const { app, BrowserWindow, protocol, net, session, shell, Menu, ipcMain } = require('electron');
const path = require('node:path');
const fs = require('node:fs');
const { pathToFileURL } = require('node:url');

const WWW = path.join(__dirname, 'www');

// app://alpicut/ güvenli, standart bir köken: IndexedDB, localStorage, WebCodecs, Worker hepsi çalışır.
protocol.registerSchemesAsPrivileged([
  { scheme: 'app', privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: true, stream: true, codeCache: true } },
]);

// Tek pencere: ikinci kez açılırsa mevcut pencereyi öne getir.
if (!app.requestSingleInstanceLock()) app.quit();

let win;
function createWindow() {
  win = new BrowserWindow({
    width: 480,
    height: 920,
    minWidth: 380,
    minHeight: 640,
    backgroundColor: '#0E0A17',
    title: 'Alpicut',
    icon: path.join(__dirname, 'icon.png'),
    autoHideMenuBar: true,
    webPreferences: { preload: path.join(__dirname, 'preload.js'), contextIsolation: true, nodeIntegration: false, sandbox: true, spellcheck: false },
  });
  win.loadURL('app://alpicut/index.html');
  // Dış bağlantılar (API anahtarı sayfaları vb.) varsayılan tarayıcıda açılır.
  win.webContents.setWindowOpenHandler(({ url }) => { if (/^https?:/.test(url)) shell.openExternal(url); return { action: 'deny' }; });
  win.webContents.on('will-navigate', (e, url) => { if (!url.startsWith('app://')) { e.preventDefault(); if (/^https?:/.test(url)) shell.openExternal(url); } });
}

app.on('second-instance', () => { if (win) { if (win.isMinimized()) win.restore(); win.focus(); } });

app.whenReady().then(() => {
  Menu.setApplicationMenu(null);

  protocol.handle('app', (req) => {
    const { pathname } = new URL(req.url);
    const file = path.normalize(path.join(WWW, decodeURIComponent(pathname)));
    if (!file.startsWith(WWW) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) return new Response('Bulunamadı', { status: 404 });
    return net.fetch(pathToFileURL(file).toString());
  });

  // Yapay zekâ servisleri: tarayıcı CORS'una takılan JSON istekleri Android'deki CapacitorHttp gibi buradan gider.
  ipcMain.handle('alpicut:http', async (_e, { url, method = 'POST', headers = {}, data } = {}) => {
    if (!/^https:\/\//.test(String(url))) throw new Error('Yalnızca https');
    const r = await net.fetch(url, { method, headers, body: data == null || method === 'GET' ? undefined : JSON.stringify(data) });
    return { status: r.status, data: await r.text() };
  });

  // Mikrofon (seslendirme kaydı) ve tam ekran izinleri; gerisi kapalı.
  session.defaultSession.setPermissionRequestHandler((_wc, perm, cb) => cb(['media', 'fullscreen', 'clipboard-sanitized-write'].includes(perm)));

  createWindow();
});

app.on('window-all-closed', () => app.quit());
