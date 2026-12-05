'use strict';

/**
 * sync-www.js — готовит папку www/ для Capacitor (Android-сборка).
 *
 * Схема работы:
 *   1. Полностью удаляем www/ и создаём её заново — никакого «мусора» от
 *      предыдущих сборок не остаётся.
 *   2. Копируем ТОЛЬКО клиентские файлы из белого списка FILES.
 *   3. Рекурсивно копируем папки из DIRS (vendor/ с локальным Firebase SDK).
 *   4. Жёстко исключаем всё, что относится к Electron и сборкам:
 *      main.js, dist/, node_modules/, android/, build/ и т.п.
 *
 * Запуск: npm run sync:www   (или node sync-www.js)
 */

const fs = require('fs');
const path = require('path');

const ROOT_DIR = __dirname;
const WWW_DIR = path.join(ROOT_DIR, 'www');

// Файлы, которые нужны WebView-версии приложения.
const FILES = [
  'index.html',
  'style.css',
  'app.js',
  'auth-ui.js',
  'firebase-sync.js',
  'firebase-config.js',
  'sw.js',
  'manifest.json',
  'icon-192.png',
  'icon-512.png',
  'icon.svg',
  'notification.mp3'
];

// Папки, которые копируются целиком (рекурсивно).
const DIRS = ['vendor'];

// Исключения: служебные/сборочные каталоги и файлы.
const EXCLUDE_DIRS = new Set(['node_modules', 'dist', 'android', 'build', '.git']);
const EXCLUDE_FILES = new Set([
  'main.js',
  'package.json',
  'package-lock.json',
  'capacitor.config.json',
  'firebase.json',
  '.firebaserc',
  'sync-www.js',
  'deploy.bat',
  'make-icons.html'
]);

let copiedFiles = 0;
let copiedBytes = 0;

function removeDir(target) {
  fs.rmSync(target, { recursive: true, force: true });
}

function ensureDir(target) {
  fs.mkdirSync(target, { recursive: true });
}

function copyFile(from, to) {
  fs.copyFileSync(from, to);
  copiedFiles += 1;
  copiedBytes += fs.statSync(to).size;
}

function isExcludedFile(name) {
  return EXCLUDE_FILES.has(name) || name.endsWith('.map');
}

function copyDir(from, to) {
  ensureDir(to);

  for (const entry of fs.readdirSync(from, { withFileTypes: true })) {
    const src = path.join(from, entry.name);
    const dest = path.join(to, entry.name);

    if (entry.isDirectory()) {
      if (EXCLUDE_DIRS.has(entry.name)) continue;
      copyDir(src, dest);
      continue;
    }

    if (!entry.isFile()) continue;
    if (isExcludedFile(entry.name)) continue;

    copyFile(src, dest);
  }
}

function main() {
  console.log('[sync-www] Очищаю ' + path.relative(ROOT_DIR, WWW_DIR) + '...');
  removeDir(WWW_DIR);
  ensureDir(WWW_DIR);

  for (const file of FILES) {
    const src = path.join(ROOT_DIR, file);

    if (!fs.existsSync(src)) {
      console.warn('[sync-www] ПРОПУСК (нет файла): ' + file);
      continue;
    }

    copyFile(src, path.join(WWW_DIR, file));
  }

  for (const dir of DIRS) {
    const src = path.join(ROOT_DIR, dir);

    if (!fs.existsSync(src)) {
      console.warn('[sync-www] ПРОПУСК (нет папки): ' + dir);
      continue;
    }

    copyDir(src, path.join(WWW_DIR, dir));
  }

  const sizeKb = (copiedBytes / 1024).toFixed(1);
  console.log('[sync-www] Готово: ' + copiedFiles + ' файлов, ' + sizeKb + ' КБ в www/.');
}

main();
