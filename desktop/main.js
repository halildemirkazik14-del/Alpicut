// Alpicut Windows — aynı www/ arayüzünü masaüstü penceresinde çalıştırır.
const { app, BrowserWindow, protocol, net, session, shell, Menu } = require('electron');
const path = require('node:path');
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
    webPreferences: { contextIsolation: true, nodeIntegration: false, sandbox: true, spellcheck: false },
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
    if (!file.startsWith(WWW)) return new Response('Bulunamadı', { status: 404 });
    return net.fetch(pathToFileURL(file).toString());
  });

  // Yapay zekâ servisleri (Claude, ChatGPT, Gemini…) tarayıcı CORS'u yüzünden reddetmesin:
  // Android'de CapacitorHttp'nin yaptığını burada yanıt başlıklarıyla yapıyoruz — yalnızca uygulamanın kendi isteklerinde.
  session.defaultSession.webRequest.onHeadersReceived((details, cb) => {

    if (!/^https:/.test(details.url)) return cb({});
    const h = { ...details.responseHeaders };
    for (const k of Object.keys(h)) if (/^access-control-allow-/i.test(k)) delete h[k];
    h['Access-Control-Allow-Origin'] = ['app://alpicut'];
    h['Access-Control-Allow-Headers'] = ['*'];
    h['Access-Control-Allow-Methods'] = ['GET, POST, PUT, DELETE, OPTIONS'];
    if (details.method === 'OPTIONS') return cb({ responseHeaders: h, statusLine: 'HTTP/1.1 204 No Content' });
    cb({ responseHeaders: h });
  });

  // Mikrofon (seslendirme kaydı) ve tam ekran izinleri; gerisi kapalı.
  session.defaultSession.setPermissionRequestHandler((_wc, perm, cb) => cb(['media', 'fullscreen', 'clipboard-sanitized-write'].includes(perm)));

  createWindow();
});

app.on('window-all-closed', () => app.quit());
