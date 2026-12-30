#!/usr/bin/env bash
# 打包 AI 小说创作台 Windows 版（Electron 壳，可在 Linux 上交叉打包）
# 用法：bash scripts/build-windows.sh [输出目录]
# 产物：<输出目录>/AI小说创作台-Windows版.zip（解压后双击 AI小说创作台.exe）
set -euo pipefail
ELECTRON_VERSION="39.2.7"   # Node 22.20，node:sqlite 可用
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
OUT="${1:-$ROOT/dist}"
WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT
mkdir -p "$OUT"

ZIP="$WORK/electron.zip"
if [ -n "${ELECTRON_ZIP:-}" ] && [ -f "$ELECTRON_ZIP" ]; then
  cp "$ELECTRON_ZIP" "$ZIP"
else
  curl -fL -o "$ZIP" "https://github.com/electron/electron/releases/download/v${ELECTRON_VERSION}/electron-v${ELECTRON_VERSION}-win32-x64.zip"
fi
mkdir -p "$WORK/app-dist"
unzip -q "$ZIP" -d "$WORK/app-dist"
rm -f "$WORK/app-dist/resources/default_app.asar"
mv "$WORK/app-dist/electron.exe" "$WORK/app-dist/AI小说创作台.exe"

APP="$WORK/app-dist/resources/app"
mkdir -p "$APP/desktop"
cp "$ROOT/server.js" "$ROOT/package.json" "$APP/"
cp -r "$ROOT/public" "$ROOT/prompts" "$APP/"
cp "$ROOT/desktop/main.js" "$APP/desktop/"
cp "$ROOT/desktop/使用说明.txt" "$WORK/app-dist/使用说明.txt"
mkdir -p "$WORK/app-dist/data"

cd "$WORK"
mv app-dist "AI小说创作台-Windows版"
zip -qr "$OUT/AI小说创作台-Windows版.zip" "AI小说创作台-Windows版"
echo "已打包：$OUT/AI小说创作台-Windows版.zip"
ls -lh "$OUT/AI小说创作台-Windows版.zip"
