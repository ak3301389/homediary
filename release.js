'use strict';

/**
 * release.js — единый скрипт выпуска релиза «Бытового дневника».
 *
 * Шаги:
 *   1. Версия и дата: поднимаем patch-версию package.json (1.0.0 -> 1.0.1),
 *      пишем buildDate, синхронизируем APP_VERSION / APP_BUILD_DATE (app.js),
 *      строку версии и ?v=... (index.html), versionCode +1 и versionName
 *      (android/app/build.gradle), CACHE_NAME (sw.js).
 *   2. Android APK: node sync-www.js -> npx cap copy android ->
 *      android\gradlew.bat assembleDebug -> dist\HomeDiary.apk.
 *   3. Windows NSIS: electron-builder в dist\win-build -> dist\HomeDiary-Setup.exe
 *      и dist\latest.yml (для electron-updater).
 *   4. Публикация: gh auth status + gh release create v<ver> с APK, установщиком
 *      и latest.yml.
 *
 * Запуск:
 *   npm run release              — полный релиз (с публикацией на GitHub);
 *   npm run release:dry          — то же, но без публикации (--dry-run);
 *   node release.js --no-bump    — не поднимать patch-версию.
 */

const { spawnSync } = require('child_process');
const fs = require('fs');
const path = require('path');

const ROOT_DIR = __dirname;
const DIST_DIR = path.join(ROOT_DIR, 'dist');
const WIN_BUILD_DIR = path.join(DIST_DIR, 'win-build');
const ANDROID_DIR = path.join(ROOT_DIR, 'android');

const RELEASES_REPO = 'ak3301389/homediary';
const JAVA_HOME = 'D:\\TEMP\\jdk21\\jdk-21.0.13.1+2';
const ANDROID_HOME = 'D:\\android-sdk';
const ELECTRON_MIRROR = 'https://npmmirror.com/mirrors/electron/';
const ELECTRON_BUILDER_BINARIES_MIRROR = 'https://npmmirror.com/mirrors/electron-builder-binaries/';

const APK_SOURCE = path.join(ANDROID_DIR, 'app', 'build', 'outputs', 'apk', 'debug', 'app-debug.apk');
const APK_TARGET = path.join(DIST_DIR, 'HomeDiary.apk');
const NSIS_SOURCE = path.join(WIN_BUILD_DIR, 'HomeDiary-Setup.exe');
const NSIS_TARGET = path.join(DIST_DIR, 'HomeDiary-Setup.exe');
const YML_SOURCE = path.join(WIN_BUILD_DIR, 'latest.yml');
const YML_TARGET = path.join(DIST_DIR, 'latest.yml');

const ARGS = new Set(process.argv.slice(2));
const DRY_RUN = ARGS.has('--dry-run');
const NO_BUMP = ARGS.has('--no-bump');

// ---------------------------------------------------------------------------
//  Логи и мелкие помощники
// ---------------------------------------------------------------------------
function log(message) {
  console.log(`[release] ${message}`);
}

function logStep(number, title) {
  console.log('');
  log(`=== Шаг ${number}. ${title} ===`);
}

function readText(relativePath) {
  return fs.readFileSync(path.join(ROOT_DIR, relativePath), 'utf8');
}

function writeText(relativePath, content) {
  fs.writeFileSync(path.join(ROOT_DIR, relativePath), content, 'utf8');
}

/**
 * Замена ровно по одному шаблону с проверкой: если шаблон не найден,
 * значит файл изменили руками и релиз-скрипт молча испортит версию — бросаем ошибку.
 */
function replaceOnce(content, pattern, replacement, label) {
  if (!pattern.test(content)) {
    throw new Error(`не найден шаблон для: ${label}`);
  }
  return content.replace(pattern, replacement);
}

function copyFile(from, to) {
  if (!fs.existsSync(from)) {
    throw new Error(`нет файла для копирования: ${from}`);
  }
  fs.mkdirSync(path.dirname(to), { recursive: true });
  fs.copyFileSync(from, to);
  const sizeMb = (fs.statSync(to).size / (1024 * 1024)).toFixed(1);
  log(`OK ${path.relative(ROOT_DIR, to)} (${sizeMb} МБ)`);
}

function pad(value) {
  return String(value).padStart(2, '0');
}

function formatBuildDate(date) {
  return `${pad(date.getDate())}.${pad(date.getMonth() + 1)}.${date.getFullYear()}`;
}

function formatStamp(date) {
  return (
    String(date.getFullYear()) +
    pad(date.getMonth() + 1) +
    pad(date.getDate()) +
    pad(date.getHours()) +
    pad(date.getMinutes()) +
    pad(date.getSeconds())
  );
}

/** 1.0.0 -> 1.0.1; версии вида 1.0 тоже поддерживаются (добиваем нулями). */
function bumpPatch(version) {
  const parts = String(version).split('.');
  while (parts.length < 3) parts.push('0');
  const patch = Number.parseInt(parts[2], 10);
  if (!Number.isFinite(patch)) {
    throw new Error(`некорректная версия в package.json: ${version}`);
  }
  return `${parts[0]}.${parts[1]}.${patch + 1}`;
}

// ---------------------------------------------------------------------------
//  Шаг 1. Версия и дата
// ---------------------------------------------------------------------------
function stepVersion() {
  logStep(1, 'Версия и дата');

  const pkgPath = path.join(ROOT_DIR, 'package.json');
  const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
  const previous = String(pkg.version);
  const version = NO_BUMP ? previous : bumpPatch(previous);

  const now = new Date();
  const buildDate = formatBuildDate(now);
  const stamp = formatStamp(now);

  pkg.version = version;
  pkg.buildDate = buildDate;
  fs.writeFileSync(pkgPath, `${JSON.stringify(pkg, null, 2)}\n`, 'utf8');
  log(`package.json: version ${previous} -> ${version}, buildDate ${buildDate}`);

  // app.js — версия показывается в интерфейсе и сравнивается с релизом на GitHub.
  // Якорь ^ обязателен: в шапке файла есть комментарий с образцом
  // «const APP_VERSION = "x.y.z";», и без ^ правка уходила бы в комментарий.
  let appJs = readText('app.js');
  appJs = replaceOnce(
    appJs,
    /^const APP_VERSION = "[^"]*";/m,
    `const APP_VERSION = "${version}";`,
    'APP_VERSION в app.js'
  );
  appJs = replaceOnce(
    appJs,
    /^const APP_BUILD_DATE = "[^"]*";/m,
    `const APP_BUILD_DATE = "${buildDate}";`,
    'APP_BUILD_DATE в app.js'
  );
  writeText('app.js', appJs);
  log('app.js: APP_VERSION / APP_BUILD_DATE обновлены');

  // index.html — видимая строка версии и кэш-бастеры ?v=... у css и js.
  let html = readText('index.html');
  html = replaceOnce(
    html,
    /(<div class="app-version-info" id="app-version-info">)[^<]*(<\/div>)/,
    `$1Версия ${version} (${buildDate})$2`,
    'строки версии в index.html'
  );
  html = html.replace(/\?v=\d+/g, `?v=${stamp}`);
  writeText('index.html', html);
  log(`index.html: версия в #app-version-info и ?v=${stamp}`);

  // android/app/build.gradle — versionCode обязан расти, иначе Android
  // не увидит обновление поверх установленного APK.
  let gradle = readText('android/app/build.gradle');
  const codeMatch = /versionCode\s+(\d+)/.exec(gradle);
  if (!codeMatch) {
    throw new Error('не найден versionCode в android/app/build.gradle');
  }
  const versionCode = Number.parseInt(codeMatch[1], 10) + 1;
  gradle = gradle.replace(/versionCode\s+\d+/, `versionCode ${versionCode}`);
  gradle = replaceOnce(
    gradle,
    /versionName\s+"[^"]*"/,
    `versionName "${version}"`,
    'versionName в android/app/build.gradle'
  );
  writeText('android/app/build.gradle', gradle);
  log(`android/app/build.gradle: versionCode ${codeMatch[1]} -> ${versionCode}, versionName "${version}"`);

  // sw.js — новое имя кэша выбрасывает старые файлы у пользователей.
  let sw = readText('sw.js');
  sw = replaceOnce(
    sw,
    /(const CACHE = )'[^']*';/,
    `$1'home-diary-v${version}';`,
    'CACHE в sw.js'
  );
  writeText('sw.js', sw);
  log(`sw.js: CACHE_NAME = home-diary-v${version}`);

  return { previous, version, buildDate, stamp, versionCode };
}

// ---------------------------------------------------------------------------
//  Запуск внешних команд
// ---------------------------------------------------------------------------
function quoteArg(part) {
  return /[\s"&|<>]/.test(part) ? `"${part.replace(/"/g, '""')}"` : part;
}

function formatCommand(command, args) {
  return [command, ...args].map(quoteArg).join(' ');
}

function run(label, command, args, options = {}) {
  const line = formatCommand(command, args);
  log(`> ${label}`);
  log(`  ${line}`);

  const result = spawnSync(line, {
    cwd: options.cwd || ROOT_DIR,
    stdio: 'inherit',
    shell: true,
    env: { ...process.env, ...(options.env || {}) }
  });

  if (result.error) {
    throw new Error(`${label}: ${result.error.message}`);
  }
  if (result.status !== 0) {
    throw new Error(`${label}: команда завершилась с кодом ${result.status}`);
  }
}

function probe(command, args) {
  return spawnSync(formatCommand(command, args), {
    cwd: ROOT_DIR,
    encoding: 'utf8',
    shell: true,
    env: process.env
  });
}

// ---------------------------------------------------------------------------
//  Шаг 2. Сборка Android APK
// ---------------------------------------------------------------------------
function stepAndroid() {
  logStep(2, 'Сборка Android APK');

  run('sync-www.js', 'node', ['sync-www.js']);
  run('cap copy android', 'npx', ['cap', 'copy', 'android']);
  run(
    'gradlew assembleDebug',
    path.join(ANDROID_DIR, 'gradlew.bat'),
    ['assembleDebug'],
    {
      cwd: ANDROID_DIR,
      env: {
        JAVA_HOME,
        ANDROID_HOME,
        ANDROID_SDK_ROOT: ANDROID_HOME
      }
    }
  );

  copyFile(APK_SOURCE, APK_TARGET);
  return APK_TARGET;
}

// ---------------------------------------------------------------------------
//  Шаг 3. Сборка Windows NSIS + latest.yml
// ---------------------------------------------------------------------------
function stepWindows() {
  logStep(3, 'Сборка Windows NSIS + latest.yml');

  log(`Чищу ${path.relative(ROOT_DIR, WIN_BUILD_DIR)}...`);
  fs.rmSync(WIN_BUILD_DIR, { recursive: true, force: true });
  fs.mkdirSync(DIST_DIR, { recursive: true });

  run(
    'electron-builder --win nsis',
    'npx',
    ['electron-builder', '--win', 'nsis', '--config.directories.output=dist/win-build'],
    {
      env: {
        ELECTRON_MIRROR,
        ELECTRON_BUILDER_BINARIES_MIRROR
      }
    }
  );

  copyFile(NSIS_SOURCE, NSIS_TARGET);
  copyFile(YML_SOURCE, YML_TARGET);
}

// ---------------------------------------------------------------------------
//  Шаг 4. Публикация на GitHub
// ---------------------------------------------------------------------------
function stepPublish(info) {
  logStep(4, 'Публикация на GitHub');

  const tag = `v${info.version}`;
  const title = `${tag} (${info.buildDate})`;
  const notes = `Обновление ${tag} от ${info.buildDate}`;
  const assets = [
    path.relative(ROOT_DIR, APK_TARGET).replace(/\\/g, '/'),
    path.relative(ROOT_DIR, NSIS_TARGET).replace(/\\/g, '/'),
    path.relative(ROOT_DIR, YML_TARGET).replace(/\\/g, '/')
  ];
  const args = [
    'release',
    'create',
    tag,
    ...assets,
    '--repo',
    RELEASES_REPO,
    '--title',
    title,
    '--notes',
    notes
  ];

  if (DRY_RUN) {
    log('DRY-RUN: публикация пропущена. Команда для реального релиза:');
    log(`  ${formatCommand('gh', args)}`);
    return;
  }

  const auth = probe('gh', ['auth', 'status']);
  if (auth.error) {
    throw new Error(`gh недоступен: ${auth.error.message}. Установите GitHub CLI и повторите.`);
  }
  const authOutput = `${auth.stdout || ''}${auth.stderr || ''}`.trim();
  if (authOutput) {
    authOutput.split(/\r?\n/).forEach((line) => log(`  ${line}`));
  }
  if (auth.status !== 0) {
    throw new Error('gh auth status: нет авторизации. Выполните «gh auth login» и повторите релиз.');
  }

  run('gh release create', 'gh', args);
  log(`Релиз ${tag} опубликован: https://github.com/${RELEASES_REPO}/releases/tag/${tag}`);
}

// ---------------------------------------------------------------------------
//  Точка входа
// ---------------------------------------------------------------------------
function main() {
  log(`Режим: ${DRY_RUN ? 'DRY-RUN (без публикации)' : 'полный релиз'}, версия ${NO_BUMP ? 'без подъёма' : 'patch +1'}`);

  const info = stepVersion();
  stepAndroid();
  stepWindows();
  stepPublish(info);

  console.log('');
  log(`Готово: v${info.version} (${info.buildDate}), versionCode ${info.versionCode}`);
  log(`Артефакты: ${path.relative(ROOT_DIR, APK_TARGET)}, ${path.relative(ROOT_DIR, NSIS_TARGET)}, ${path.relative(ROOT_DIR, YML_TARGET)}`);
}

try {
  main();
} catch (error) {
  console.error('');
  console.error(`[release] ОШИБКА: ${error && error.message ? error.message : error}`);
  process.exit(1);
}

