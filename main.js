'use strict';

/**
 * HomeDiary — точка входа Electron-обёртки «Бытовой дневник».
 *
 * Схема работы:
 *   1. Поднимаем локальный HTTP-сервер на 127.0.0.1:45823 и раздаём статику
 *      проекта (index.html, style.css, app.js, vendor/**, *.mp3, иконки).
 *   2. Открываем окно на http://127.0.0.1:45823/index.html — так работают
 *      ES-модули (firebase-sync.js / auth-ui.js), service worker и PWA-манифест.
 *   3. Разрешаем только один экземпляр приложения (requestSingleInstanceLock).
 *   4. Храним геометрию окна в userData/window-state.json c проверкой
 *      видимости через screen.getAllDisplays().
 *   5. Отдаём нативные уведомления Windows (POST /api/notify).
 *   6. Авто-обновление через electron-updater (API-маршруты + update.log).
 */

const fs = require('fs');
const http = require('http');
const path = require('path');

const { app, BrowserWindow, dialog, nativeImage, Notification, screen } = require('electron');

const pkg = require('./package.json');

const APP_ID = 'ru.homediary.app';
const SERVER_HOST = '127.0.0.1';
const SERVER_PORT = 45823;
const APP_ORIGIN = `http://${SERVER_HOST}:${SERVER_PORT}`;
const WINDOW_TITLE = `Бытовой дневник • v${pkg.version} (${pkg.buildDate})`;
const ROOT_DIR = __dirname;
const ICON_ICO = path.join(ROOT_DIR, 'icon.ico');
const ICON_PNG = path.join(ROOT_DIR, 'icon-192.png');

const DEFAULT_WINDOW_STATE = Object.freeze({ width: 1280, height: 880, x: null, y: null, maximized: false });
const MIN_WINDOW_WIDTH = 960;
const MIN_WINDOW_HEIGHT = 640;

const MIME_TYPES = Object.freeze({
  '.html': 'text/html; charset=utf-8',
  '.htm': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
  '.ogg': 'audio/ogg',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.webp': 'image/webp',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.txt': 'text/plain; charset=utf-8',
  '.map': 'application/json; charset=utf-8'
});

/** @type {BrowserWindow | null} */
let mainWindow = null;
/** @type {import('http').Server | null} */
let httpServer = null;
/** @type {NodeJS.Timer | null} */
let saveStateTimer = null;
let isQuitting = false;

// ---------------------------------------------------------------------------
//  Пути в userData
// ---------------------------------------------------------------------------
function userDataPath(...segments) {
  return path.join(app.getPath('userData'), ...segments);
}

function windowStatePath() {
  return userDataPath('window-state.json');
}

function updateLogPath() {
  return userDataPath('update.log');
}

function ensureUserDataDir() {
  try {
    fs.mkdirSync(app.getPath('userData'), { recursive: true });
  } catch (error) {
    console.error('[homediary] не удалось создать userData:', error.message);
  }
}

// ---------------------------------------------------------------------------
//  Состояние окна: чтение/запись с проверкой видимости на подключённых экранах
// ---------------------------------------------------------------------------
function isFiniteNumber(value) {
  return typeof value === 'number' && Number.isFinite(value);
}

function clampNumber(value, min, max, fallback) {
  if (!isFiniteNumber(value)) {
    return fallback;
  }
  return Math.min(max, Math.max(min, Math.round(value)));
}

/**
 * Пересечение окна с рабочей областью хотя бы одного монитора.
 * Слишком маленькое «пересечение» (за краем экрана) считаем невидимым.
 */
function isStateVisibleOnDisplays(state) {
  if (!isFiniteNumber(state.x) || !isFiniteNumber(state.y)) {
    return false;
  }
  const windowRect = { x: state.x, y: state.y, width: state.width, height: state.height };
  return screen.getAllDisplays().some((display) => {
    const area = display.workArea;
    const overlapWidth = Math.min(windowRect.x + windowRect.width, area.x + area.width) - Math.max(windowRect.x, area.x);
    const overlapHeight = Math.min(windowRect.y + windowRect.height, area.y + area.height) - Math.max(windowRect.y, area.y);
    return overlapWidth >= 160 && overlapHeight >= 120;
  });
}

function loadWindowState() {
  let parsed = null;
  try {
    parsed = JSON.parse(fs.readFileSync(windowStatePath(), 'utf8'));
  } catch (error) {
    if (error && error.code !== 'ENOENT') {
      console.warn('[homediary] window-state.json не прочитан:', error.message);
    }
    return { ...DEFAULT_WINDOW_STATE };
  }
  if (!parsed || typeof parsed !== 'object') {
    return { ...DEFAULT_WINDOW_STATE };
  }

  const primaryArea = screen.getPrimaryDisplay().workAreaSize;
  const state = {
    width: clampNumber(parsed.width, MIN_WINDOW_WIDTH, Math.max(MIN_WINDOW_WIDTH, primaryArea.width), DEFAULT_WINDOW_STATE.width),
    height: clampNumber(parsed.height, MIN_WINDOW_HEIGHT, Math.max(MIN_WINDOW_HEIGHT, primaryArea.height), DEFAULT_WINDOW_STATE.height),
    x: isFiniteNumber(parsed.x) ? Math.round(parsed.x) : null,
    y: isFiniteNumber(parsed.y) ? Math.round(parsed.y) : null,
    maximized: parsed.maximized === true
  };

  if (!isStateVisibleOnDisplays(state)) {
    // Монитор отключили/сменили масштаб — окно открываем по центру.
    state.x = null;
    state.y = null;
    state.maximized = false;
  }
  return state;
}

function writeWindowState(state) {
  try {
    ensureUserDataDir();
    fs.writeFileSync(windowStatePath(), `${JSON.stringify(state, null, 2)}\n`, 'utf8');
  } catch (error) {
    console.warn('[homediary] не удалось сохранить window-state.json:', error.message);
  }
}

function saveWindowStateNow(win) {
  if (!win || win.isDestroyed()) {
    return;
  }
  const bounds = win.isMaximized() || win.isFullScreen() ? win.getNormalBounds() : win.getBounds();
  writeWindowState({
    x: Math.round(bounds.x),
    y: Math.round(bounds.y),
    width: Math.round(bounds.width),
    height: Math.round(bounds.height),
    maximized: win.isMaximized()
  });
}

function scheduleWindowStateSave(win) {
  if (!win || win.isDestroyed()) {
    return;
  }
  if (saveStateTimer) {
    clearTimeout(saveStateTimer);
  }
  saveStateTimer = setTimeout(() => {
    saveStateTimer = null;
    saveWindowStateNow(win);
  }, 400);
}

// ---------------------------------------------------------------------------
//  HTTP: общие помощники
// ---------------------------------------------------------------------------
function setCommonHeaders(res) {
  // Разрешаем обращения и из PWA-контекста (file://, другой порт и т.п.).
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
  res.setHeader('X-Content-Type-Options', 'nosniff');
}

function sendText(res, statusCode, text, contentType = 'text/plain; charset=utf-8') {
  const payload = Buffer.from(text, 'utf8');
  setCommonHeaders(res);
  res.writeHead(statusCode, {
    'Content-Type': contentType,
    'Content-Length': payload.length,
    'Cache-Control': 'no-store'
  });
  res.end(payload);
}

function sendJson(res, statusCode, data) {
  sendText(res, statusCode, `${JSON.stringify(data, null, 2)}\n`, 'application/json; charset=utf-8');
}

function readJsonBody(req, limitBytes = 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > limitBytes) {
        reject(new Error('Слишком большое тело запроса'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8').trim();
      if (!raw) {
        resolve({});
        return;
      }
      try {
        resolve(JSON.parse(raw));
      } catch (error) {
        reject(new Error(`Некорректный JSON: ${error.message}`));
      }
    });
    req.on('error', reject);
  });
}

// ---------------------------------------------------------------------------
//  HTTP: раздача статики проекта
// ---------------------------------------------------------------------------
function resolveStaticPath(pathname) {
  let decoded;
  try {
    decoded = decodeURIComponent(pathname);
  } catch {
    return null;
  }
  const relative = decoded === '/' || decoded === '' ? 'index.html' : decoded.replace(/^\/+/, '');
  const target = path.resolve(ROOT_DIR, relative);
  if (target !== ROOT_DIR && !target.startsWith(ROOT_DIR + path.sep)) {
    return null; // защита от выхода за пределы каталога приложения
  }
  return target;
}

function serveStatic(req, res, pathname) {
  const filePath = resolveStaticPath(pathname);
  if (!filePath) {
    sendText(res, 403, 'Forbidden');
    return;
  }

  fs.stat(filePath, (statError, stat) => {
    if (statError || !stat.isFile()) {
      sendText(res, 404, 'Not found');
      return;
    }

    const extension = path.extname(filePath).toLowerCase();
    const contentType = MIME_TYPES[extension] || 'application/octet-stream';
    const headers = {
      'Content-Type': contentType,
      'Cache-Control': 'no-cache',
      'Accept-Ranges': 'bytes'
    };
    const isHead = req.method === 'HEAD';
    const rangeHeader = typeof req.headers.range === 'string' ? req.headers.range : '';
    const rangeMatch = /^bytes=(\d*)-(\d*)$/.exec(rangeHeader.trim());

    if (rangeMatch && stat.size > 0) {
      let start = rangeMatch[1] === '' ? null : Number(rangeMatch[1]);
      let end = rangeMatch[2] === '' ? null : Number(rangeMatch[2]);
      if (start === null && end === null) {
        start = 0;
        end = stat.size - 1;
      } else if (start === null) {
        start = Math.max(0, stat.size - end);
        end = stat.size - 1;
      } else if (end === null || end >= stat.size) {
        end = stat.size - 1;
      }
      if (start > end || start >= stat.size) {
        setCommonHeaders(res);
        res.writeHead(416, { 'Content-Range': `bytes */${stat.size}` });
        res.end();
        return;
      }
      setCommonHeaders(res);
      res.writeHead(206, {
        ...headers,
        'Content-Range': `bytes ${start}-${end}/${stat.size}`,
        'Content-Length': end - start + 1
      });
      if (isHead) {
        res.end();
        return;
      }
      fs.createReadStream(filePath, { start, end }).on('error', () => res.destroy()).pipe(res);
      return;
    }

    setCommonHeaders(res);
    res.writeHead(200, { ...headers, 'Content-Length': stat.size });
    if (isHead) {
      res.end();
      return;
    }
    fs.createReadStream(filePath).on('error', () => res.destroy()).pipe(res);
  });
}


// ---------------------------------------------------------------------------
//  Авто-обновление (electron-updater)
// ---------------------------------------------------------------------------
const updateStatus = {
  status: 'idle', // idle | checking | up-to-date | available | downloading | downloaded | error | unsupported
  version: null,
  releaseName: null,
  releaseDate: null,
  progress: null,
  error: null,
  changedAt: null
};

let autoUpdaterRef = undefined; // undefined — ещё не инициализировали, null — модуль недоступен

function writeUpdateLog(message) {
  const line = `[${new Date().toISOString()}] ${message}\n`;
  try {
    ensureUserDataDir();
    fs.appendFileSync(updateLogPath(), line, 'utf8');
  } catch (error) {
    console.warn('[homediary] update.log недоступен:', error.message);
  }
}

function setUpdateStatus(patch) {
  Object.assign(updateStatus, patch, { changedAt: new Date().toISOString() });
}

function releaseInfoToStatus(info) {
  return {
    version: info && info.version ? String(info.version) : null,
    releaseName: info && info.releaseName ? String(info.releaseName) : null,
    releaseDate: info && info.releaseDate ? String(info.releaseDate) : null
  };
}

function getAutoUpdater() {
  if (autoUpdaterRef !== undefined) {
    return autoUpdaterRef;
  }
  try {
    // require внутри функции: без node_modules приложение всё равно стартует.
    autoUpdaterRef = require('electron-updater').autoUpdater;
  } catch (error) {
    autoUpdaterRef = null;
    writeUpdateLog(`electron-updater недоступен: ${error.message}`);
    setUpdateStatus({ status: 'unsupported', error: error.message });
    return null;
  }
  return autoUpdaterRef;
}

function initAutoUpdater() {
  const updater = getAutoUpdater();
  if (!updater) {
    return;
  }

  updater.autoDownload = false;
  updater.autoInstallOnAppQuit = true;
  updater.logger = {
    info: (message) => writeUpdateLog(`info: ${message}`),
    warn: (message) => writeUpdateLog(`warn: ${message}`),
    error: (message) => writeUpdateLog(`error: ${message}`),
    debug: (message) => writeUpdateLog(`debug: ${message}`)
  };

  updater.on('checking-for-update', () => {
    writeUpdateLog('проверка обновлений начата');
    setUpdateStatus({ status: 'checking', error: null });
  });

  updater.on('update-available', (info) => {
    writeUpdateLog(`доступно обновление ${info && info.version}`);
    setUpdateStatus({ status: 'available', ...releaseInfoToStatus(info), error: null, progress: null });
  });

  updater.on('update-not-available', (info) => {
    writeUpdateLog('обновлений нет');
    setUpdateStatus({ status: 'up-to-date', ...releaseInfoToStatus(info), error: null, progress: null });
  });

  updater.on('download-progress', (progress) => {
    setUpdateStatus({
      status: 'downloading',
      progress: {
        percent: Number(progress && progress.percent) || 0,
        transferred: Number(progress && progress.transferred) || 0,
        total: Number(progress && progress.total) || 0,
        bytesPerSecond: Number(progress && progress.bytesPerSecond) || 0
      }
    });
  });

  updater.on('update-downloaded', (info) => {
    writeUpdateLog(`обновление ${info && info.version} скачано, запускаем установку`);
    setUpdateStatus({ status: 'downloaded', ...releaseInfoToStatus(info), progress: null, error: null });
    setImmediate(() => {
      try {
        updater.quitAndInstall(false, true);
      } catch (error) {
        writeUpdateLog(`не удалось запустить установку обновления: ${error.message}`);
        setUpdateStatus({ status: 'error', error: error.message });
      }
    });
  });

  updater.on('error', (error) => {
    const message = error && error.message ? error.message : String(error);
    writeUpdateLog(`ошибка обновления: ${message}`);
    setUpdateStatus({ status: 'error', error: message, progress: null });
  });
}

async function runUpdateAction(action) {
  const updater = getAutoUpdater();
  if (!updater) {
    return { statusCode: 503, payload: { ok: false, error: 'electron-updater недоступен', update: updateStatus } };
  }
  try {
    if (action === 'check') {
      writeUpdateLog('API: запрос проверки обновлений');
      const result = await updater.checkForUpdates();
      if (result && result.updateInfo) {
        setUpdateStatus({ ...releaseInfoToStatus(result.updateInfo) });
      }
      return { statusCode: 200, payload: { ok: true, update: updateStatus } };
    }
    if (action === 'download') {
      writeUpdateLog('API: запрос скачивания обновления');
      await updater.downloadUpdate();
      return { statusCode: 200, payload: { ok: true, update: updateStatus } };
    }
    if (action === 'install') {
      writeUpdateLog('API: запрос установки обновления');
      setImmediate(() => updater.quitAndInstall(false, true));
      return { statusCode: 200, payload: { ok: true, update: updateStatus } };
    }
    return { statusCode: 404, payload: { ok: false, error: `Неизвестное действие: ${action}` } };
  } catch (error) {
    const message = error && error.message ? error.message : String(error);
    writeUpdateLog(`действие «${action}» завершилось ошибкой: ${message}`);
    setUpdateStatus({ status: 'error', error: message });
    return { statusCode: 502, payload: { ok: false, error: message, update: updateStatus } };
  }
}

// ---------------------------------------------------------------------------
//  Нативные уведомления Windows
// ---------------------------------------------------------------------------
function showNativeNotification(payload) {
  if (!Notification.isSupported()) {
    writeUpdateLog('уведомления не поддерживаются системой');
    return false;
  }
  const rawTitle = payload && payload.title;
  const rawBody = payload && payload.body;
  const title = typeof rawTitle === 'string' && rawTitle.trim() ? rawTitle.trim() : 'Бытовой дневник';
  const body = typeof rawBody === 'string' ? rawBody : '';

  const options = { title, body, silent: true };
  const iconPath = [ICON_PNG, ICON_ICO].find((candidate) => fs.existsSync(candidate));
  if (iconPath) {
    const icon = nativeImage.createFromPath(iconPath);
    if (!icon.isEmpty()) {
      options.icon = icon;
    }
  }

  new Notification(options).show();
  return true;
}

// ---------------------------------------------------------------------------
//  HTTP: маршруты API
// ---------------------------------------------------------------------------
async function handleApiRequest(req, res, pathname) {
  if (req.method === 'OPTIONS') {
    setCommonHeaders(res);
    res.writeHead(204);
    res.end();
    return;
  }

  if (pathname === '/api/notify') {
    if (req.method !== 'POST') {
      sendJson(res, 405, { ok: false, error: 'Используйте POST /api/notify' });
      return;
    }
    try {
      const body = await readJsonBody(req);
      const shown = showNativeNotification(body);
      sendJson(res, shown ? 200 : 501, { ok: shown, supported: Notification.isSupported() });
    } catch (error) {
      sendJson(res, 400, { ok: false, error: error.message });
    }
    return;
  }

  if (pathname === '/api/update/status') {
    sendJson(res, 200, { ok: true, update: updateStatus, version: pkg.version, buildDate: pkg.buildDate });
    return;
  }

  if (pathname === '/api/update/check' || pathname === '/api/update/download' || pathname === '/api/update/install') {
    if (req.method !== 'POST' && req.method !== 'GET') {
      sendJson(res, 405, { ok: false, error: 'Метод не поддерживается' });
      return;
    }
    const action = pathname.slice('/api/update/'.length);
    const { statusCode, payload } = await runUpdateAction(action);
    sendJson(res, statusCode, payload);
    return;
  }

  if (pathname === '/api/health') {
    const productName = (pkg.build && pkg.build.productName) || pkg.name;
    sendJson(res, 200, { ok: true, name: productName, version: pkg.version, buildDate: pkg.buildDate });
    return;
  }

  sendJson(res, 404, { ok: false, error: `Неизвестный маршрут API: ${pathname}` });
}

function handleHttpRequest(req, res) {
  let parsedUrl;
  try {
    parsedUrl = new URL(req.url || '/', APP_ORIGIN);
  } catch {
    sendJson(res, 400, { ok: false, error: 'Некорректный URL' });
    return;
  }

  const pathname = parsedUrl.pathname;

  if (pathname.startsWith('/api/')) {
    handleApiRequest(req, res, pathname).catch((error) => {
      console.error('[homediary] ошибка обработки API:', error);
      if (!res.headersSent) {
        sendJson(res, 500, { ok: false, error: error.message });
      } else {
        res.end();
      }
    });
    return;
  }

  if (req.method !== 'GET' && req.method !== 'HEAD') {
    sendJson(res, 405, { ok: false, error: 'Метод не поддерживается' });
    return;
  }

  serveStatic(req, res, pathname);
}

// ---------------------------------------------------------------------------
//  HTTP: запуск/остановка сервера
// ---------------------------------------------------------------------------
function startHttpServer() {
  return new Promise((resolve, reject) => {
    const server = http.createServer(handleHttpRequest);

    server.once('error', (error) => {
      reject(error);
    });

    server.listen(SERVER_PORT, SERVER_HOST, () => {
      server.removeAllListeners('error');
      server.on('error', (error) => {
        console.error('[homediary] ошибка HTTP-сервера:', error.message);
      });
      httpServer = server;
      console.log(`[homediary] сервер: ${APP_ORIGIN}`);
      resolve(server);
    });
  });
}

function stopHttpServer() {
  return new Promise((resolve) => {
    const server = httpServer;
    if (!server) {
      resolve();
      return;
    }
    httpServer = null;
    try {
      if (typeof server.closeAllConnections === 'function') {
        server.closeAllConnections();
      }
      server.close(() => resolve());
    } catch (error) {
      console.warn('[homediary] ошибка остановки сервера:', error.message);
      resolve();
    }
    // страховка: не держим процесс из-за keep-alive соединений
    setTimeout(resolve, 1500).unref?.();
  });
}

// ---------------------------------------------------------------------------
//  Окно приложения
// ---------------------------------------------------------------------------
function createMainWindow() {
  const state = loadWindowState();
  const iconPath = process.platform === 'win32' && fs.existsSync(ICON_ICO) ? ICON_ICO : ICON_PNG;

  const options = {
    width: state.width,
    height: state.height,
    minWidth: MIN_WINDOW_WIDTH,
    minHeight: MIN_WINDOW_HEIGHT,
    title: WINDOW_TITLE,
    show: false,
    backgroundColor: '#f5f7fa',
    autoHideMenuBar: true,
    icon: iconPath,
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      spellcheck: true,
      devTools: !app.isPackaged
    }
  };
  if (state.x !== null && state.y !== null) {
    options.x = state.x;
    options.y = state.y;
  }

  const win = new BrowserWindow(options);
  mainWindow = win;

  // Заголовок фиксируем: renderer не может его переписать.
  win.on('page-title-updated', (event) => {
    event.preventDefault();
    if (win.getTitle() !== WINDOW_TITLE) {
      win.setTitle(WINDOW_TITLE);
    }
  });

  win.once('ready-to-show', () => {
    if (win.isDestroyed()) {
      return;
    }
    if (state.maximized) {
      win.maximize();
    }
    win.show();
    win.focus();
  });

  win.on('resize', () => scheduleWindowStateSave(win));
  win.on('move', () => scheduleWindowStateSave(win));
  win.on('close', () => saveWindowStateNow(win));
  win.on('closed', () => {
    if (mainWindow === win) {
      mainWindow = null;
    }
  });

  win.webContents.on('did-fail-load', (event, errorCode, errorDescription, validatedURL) => {
    console.error(`[homediary] не удалось загрузить ${validatedURL}: ${errorDescription} (${errorCode})`);
  });

  // Внешние ссылки — в системный браузер; окна Firebase-авторизации (window.open)
  // дочерние BrowserWindow, их не перехватываем.
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (url.startsWith(APP_ORIGIN) || url.startsWith('https://') || url.startsWith('http://')) {
      return { action: 'allow' };
    }
    return { action: 'deny' };
  });

  win.loadURL(`${APP_ORIGIN}/index.html`).catch((error) => {
    console.error('[homediary] ошибка загрузки окна:', error.message);
  });

  return win;
}

function focusMainWindow() {
  if (!mainWindow || mainWindow.isDestroyed()) {
    return;
  }
  if (mainWindow.isMinimized()) {
    mainWindow.restore();
  }
  if (!mainWindow.isVisible()) {
    mainWindow.show();
  }
  mainWindow.focus();
}

// ---------------------------------------------------------------------------
//  Старт приложения
// ---------------------------------------------------------------------------
async function bootstrap() {
  if (process.platform === 'win32') {
    // Нужно для нативных уведомлений Windows (тосты привязываются к appId).
    app.setAppUserModelId(APP_ID);
  }

  try {
    await startHttpServer();
  } catch (error) {
    const message = `Не удалось запустить локальный сервер ${APP_ORIGIN}.\n${error.message}`;
    console.error('[homediary]', message);
    dialog.showErrorBox('Бытовой дневник', message);
    app.quit();
    return;
  }

  initAutoUpdater();
  createMainWindow();
}

const hasSingleInstanceLock = app.requestSingleInstanceLock();

if (!hasSingleInstanceLock) {
  // Приложение уже запущено — второй экземпляр просто закрывается.
  app.quit();
} else {
  app.on('second-instance', () => {
    focusMainWindow();
  });

  app.whenReady()
    .then(bootstrap)
    .catch((error) => {
      console.error('[homediary] критическая ошибка запуска:', error);
      dialog.showErrorBox('Бытовой дневник', `Критическая ошибка запуска:\n${error && error.message ? error.message : error}`);
      app.quit();
    });

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) {
      createMainWindow();
    } else {
      focusMainWindow();
    }
  });

  // Окно закрыто: гасим HTTP-сервер и корректно завершаем приложение.
  app.on('window-all-closed', () => {
    if (saveStateTimer) {
      clearTimeout(saveStateTimer);
      saveStateTimer = null;
    }
    if (isQuitting) {
      return;
    }
    isQuitting = true;
    stopHttpServer()
      .catch((error) => console.warn('[homediary] ошибка остановки сервера:', error.message))
      .finally(() => app.quit());
  });

  app.on('before-quit', () => {
    isQuitting = true;
    if (mainWindow && !mainWindow.isDestroyed()) {
      saveWindowStateNow(mainWindow);
    }
    stopHttpServer();
  });
}

