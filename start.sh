#!/usr/bin/env bash
cd "$(dirname "$0")"
if ! command -v node >/dev/null 2>&1; then
  echo "未检测到 Node.js，请先安装 Node.js 22 或更高版本：https://nodejs.org/"; exit 1
fi
echo "正在启动 AI 小说创作台: http://127.0.0.1:5173"
node server.js
