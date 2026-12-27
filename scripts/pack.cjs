'use strict';

/**
 * Сборка переносимой (portable) версии athead через @electron/packager.
 *
 * Результат: dist/athead-win32-x64/athead.exe — папка, которую можно
 * скопировать на другой компьютер и запустить без установки.
 * (electron-builder при этом кладёт свои файлы в dist/win-unpacked и
 * dist/athead Setup <версия>.exe, поэтому сборки не мешают друг другу.)
 *
 * Запуск: npm run pack
 */

const path = require('node:path');
const fs = require('node:fs');

async function main() {
  // @electron/packager v20 — ESM-пакет, поэтому импортируем его динамически.
  const { packager } = await import('@electron/packager');

  const root = path.resolve(__dirname, '..');
  const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
  const electronVersion = String((pkg.devDependencies && pkg.devDependencies.electron) || '').replace(/^[^\d]*/, '');
  const iconIco = path.join(root, 'assets', 'icon.ico');
  const outDir = path.join(root, 'dist');

  console.log(`Сборка athead ${pkg.version} (Electron ${electronVersion || 'из зависимостей'})…`);

  const appPaths = await packager({
    dir: root,
    out: outDir,
    name: 'athead',
    executableName: 'athead',
    appVersion: pkg.version,
    electronVersion: electronVersion || undefined,
    platform: 'win32',
    arch: 'x64',
    asar: true,
    prune: true,
    overwrite: true,
    quiet: true,
    icon: fs.existsSync(iconIco) ? iconIco : undefined,
    // electron-updater подключён в dependencies, но загружается лениво и только
    // в установленной NSIS-сборке, поэтому в портативный архив node_modules
    // не кладём (там нет ни одного обязательного production-модуля).
    ignore: [
      /^\/dist($|\/)/,
      /^\/trash($|\/)/,
      /^\/scripts($|\/)/,
      /^\/docs($|\/)/,
      /^\/node_modules($|\/)/,
      /^\/README\.md$/,
      /^\/\.gitignore$/,
      /^\/\.github($|\/)/,
      /^\/package-lock\.json$/,
    ],
    win32metadata: {
      CompanyName: 'athead',
      FileDescription: 'athead — музыкальный плеер для Яндекс Музыки',
      ProductName: 'athead',
      InternalName: 'athead',
      OriginalFilename: 'athead.exe',
    },
  });

  console.log(`Готово: ${appPaths[0]}`);
  console.log(`Запуск:  ${path.join(appPaths[0], 'athead.exe')}`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
