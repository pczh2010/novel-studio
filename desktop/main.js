// AI 小说创作台 · Windows 桌面壳（Electron）
// 职责：启动本地服务（server.js）、打开窗口、数据存 exe 同目录 data/
'use strict';
const { app, BrowserWindow, shell, dialog } = require('electron');
const path = require('node:path');
const fs = require('node:fs');
const net = require('node:net');

// 数据目录：打包后为 exe 同目录 data/；开发运行时为项目目录 data/
const exeName = path.basename(process.execPath).toLowerCase();
const exeDir = (app.isPackaged || !/^(electron|node)(\.exe)?$/.test(exeName))
  ? path.dirname(process.execPath) : path.join(__dirname, '..');
const dataDir = path.join(exeDir, 'data');
try { fs.mkdirSync(dataDir, { recursive: true }); } catch (e) {
  dialog.showErrorBox('无法创建数据目录', `请把程序放到可写的文件夹里再运行。\n${dataDir}\n${e.message}`);
  app.quit();
}
process.env.NOVEL_DATA_DIR = dataDir;
process.env.NOVEL_DB = path.join(dataDir, 'novel.db');

function freePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.once('error', reject);
    s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); });
  });
}

let win = null;
async function start() {
  const port = await freePort();
  process.env.PORT = String(port);
  require(path.join(__dirname, '..', 'server.js'));

  win = new BrowserWindow({
    width: 1280, height: 860, minWidth: 900, minHeight: 600,
    title: 'AI 小说创作台',
    autoHideMenuBar: true,
    webPreferences: { contextIsolation: true, nodeIntegration: false },
  });
  // 外部链接用系统浏览器打开
  win.webContents.setWindowOpenHandler(({ url }) => { shell.openExternal(url); return { action: 'deny' }; });
  await win.loadURL(`http://127.0.0.1:${port}/`);
}

app.whenReady().then(start).catch(e => {
  dialog.showErrorBox('启动失败', String(e && e.stack || e));
  app.quit();
});
app.on('window-all-closed', () => app.quit());
