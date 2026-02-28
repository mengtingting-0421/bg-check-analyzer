#!/bin/bash
# 背调报告教育信息提取系统 - 启动脚本

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
PORT=3000

# 检查端口是否已被占用
if lsof -Pi :$PORT -sTCP:LISTEN -t >/dev/null 2>&1; then
  echo "✅ 服务已在运行 → http://localhost:$PORT"
  open "http://localhost:$PORT"
  exit 0
fi

cd "$SCRIPT_DIR"
ruby server.rb > /tmp/bgcheck_server.log 2>&1 &
SERVER_PID=$!

echo "⏳ 启动服务中..."
sleep 2

if kill -0 $SERVER_PID 2>/dev/null; then
  echo "🚀 服务启动成功！访问地址: http://localhost:$PORT"
  open "http://localhost:$PORT"
else
  echo "❌ 启动失败，查看日志: /tmp/bgcheck_server.log"
  cat /tmp/bgcheck_server.log
fi
