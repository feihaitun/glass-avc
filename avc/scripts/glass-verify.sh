#!/bin/bash
# avc-glass-verify：用测试模式的 Glass 加一台「假手机」（headless Chrome），把我们 Glass 分支的改动效果
# 一条条验一遍。升级前验新版（avc-glass-upgrade 调），平时也能单独跑。
set -euo pipefail

_avc_src="${BASH_SOURCE[0]}"
while [ -L "$_avc_src" ]; do
  _avc_d="$(cd -P "$(dirname "$_avc_src")" && pwd)"
  _avc_src="$(readlink "$_avc_src")"
  case "$_avc_src" in
    /*) ;;
    *) _avc_src="$_avc_d/$_avc_src" ;;
  esac
done
# shellcheck source=lib.sh
. "$(cd -P "$(dirname "$_avc_src")" && pwd)/lib.sh"

usage() {
  cat <<'EOF'
用法：avc-glass-verify [--root 目录] [--web 目录] [--only 项,项] [--keep] [--verbose] [--dry-run] [-q] [-h]

  在本机临时起一个测试模式的 Glass（glass --test）：画面是测试图案，收到的键鼠和麦克风只记在内存里，
  不碰真桌面，不改 Mac 的默认麦克风。它用自己的端口、只听 127.0.0.1、用临时 HOME，跟正在跑的
  Glass 服务和手机上的连接互不影响。再起一个 headless Chrome 假装成手机连上去，按
  docs/Glass改动清单.md 每条补丁的「怎么验」试一遍，每项一行：
    connect            连上、收到画面
    update-prompt      补丁 9：有新版只提示，没有 Update 按钮
    cursor-edge        补丁 1：光标到得了右下角最后一像素
    cursor-follow      改动 10：Trackpad 箭头跟随远端鼠标，忽略自己的回传
    toolbar-layout     改动 11、12：手机竖屏两排，横屏靠右两列，菜单向左打开
    mic-auto           补丁 8：第一次点屏幕后麦克风自己开
    mic-handback       补丁 8：页面切到后台关麦克风，切回来再开
    clear-feedback     改动 23：键盘模式、状态反馈、刷新记忆和自动开麦偏好
    voice-uplink       单独用 --only voice-uplink 验 Opus 上行、解码、后台让出和原始音频切换（需要 clang 和 libopus）
    two-finger-scroll  补丁 5：两指上滑不发滚动
    pinch-threshold    补丁 4：两指一起移、间距只变 10% 不算放大
    zoom-pill          补丁 3：放大后没有「2.0× Reset」小条
    zoom-resolution    补丁 6：放大后不向 Mac 要更大的画面
    stall-reconnect    补丁 7：视频停住后自己重连（在 worker 里下条件断点模拟）
    low-data           Low data（0.22.3 起官方自带）：打开后要的画面是设备像素的 60%
    low-data-cellular  改动 13：用流量时 Low data 自己开，回到 Wi-Fi 恢复原来的选择，不存
    paste-from-device  改动 14：⌘ 菜单一点，把这台设备复制的文字贴到 Mac（⌘V），图片放进 Mac 剪贴板后按 ⌃V
    compose            改动 15：✎ 先在手机上写好（打字时 Mac 收不到），Send 一次贴过去，Send ⏎ 等 Mac 收到再按 Return
    link-backup        改动 16：链路堵了回报里说丢帧，Mac 一路降码率；堵到 pong 慢 8 秒就自己换连接
    adaptive-quality   改动 19：保持帧回执，验证弱网临时降分辨率、稳定后恢复和手动关闭
    warm-start         改动 20：打开同一版本的网页，验证启动时可以复用脚本
    share-picture      改动 24：相册分享单图到 Mac 剪贴板，确认后点 Paste，换剪贴板取消，多图仍传文件
  网页剪贴板也在内存里模拟。跑完关掉测试用的 Glass 和 Chrome，删掉临时目录。大约两分钟。

  --root 目录   Glass 安装目录，用它的 bin/glass（默认 $AVC_HOME/.glass）。avc-glass-upgrade 用它验还没装的新版
  --web 目录    网页文件目录（默认 <root>/share/glass/web）
  --only 项,项  只验这几项（connect 总会跑）
  --keep        保留临时目录（里面有测试 Glass 的 host.log、client.log），路径打在最后
  --verbose     把每一步的过程打到 stderr
  --dry-run     只说会做什么

  要 node 22 以上（自带 WebSocket）和 Google Chrome（或用 AVC_CHROME 指定可执行文件）。缺了报 SKIP，退出 0。
  退出码：0 全部 OK 或 SKIP，1 有 FAIL，2 用法错误。
EOF
}

avc_parse_common "$@"
set -- ${AVC_ARGS[@]+"${AVC_ARGS[@]}"}

ROOT="${AVC_GLASS_ROOT:-$AVC_HOME/.glass}"
WEB_DIR=""
ONLY=""
KEEP=0
VERBOSE=0
need_arg() {
  if [ "$2" -lt 2 ]; then
    echo "$1 要跟一个值" >&2
    exit 2
  fi
}
while [ $# -gt 0 ]; do
  case "$1" in
    -h | --help)
      usage
      exit 0
      ;;
    --root)
      need_arg "$1" $#
      ROOT="$2"
      shift
      ;;
    --web)
      need_arg "$1" $#
      WEB_DIR="$2"
      shift
      ;;
    --only)
      need_arg "$1" $#
      ONLY="$2"
      shift
      ;;
    --keep) KEEP=1 ;;
    --verbose) VERBOSE=1 ;;
    *)
      echo "未知参数：$1" >&2
      usage >&2
      exit 2
      ;;
  esac
  shift
done
WEB_DIR="${WEB_DIR:-$ROOT/share/glass/web}"
GLASS_BIN="$ROOT/bin/glass"
MJS="$AVC_REPO/scripts/glass-verify.mjs"

find_chrome() {
  local c
  for c in "${AVC_CHROME:-}" \
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" \
    "$AVC_HOME/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"; do
    if [ -n "$c" ] && [ -x "$c" ]; then
      printf '%s\n' "$c"
      return 0
    fi
  done
  for c in google-chrome chromium; do
    if avc_have "$c"; then
      command -v "$c"
      return 0
    fi
  done
  return 1
}

# ---- 前提 ----
if [ ! -x "$GLASS_BIN" ]; then
  avc_result SKIP glass-verify "没有 ${GLASS_BIN}，没装 Glass"
  exit 0
fi
if [ ! -f "$WEB_DIR/main.js" ]; then
  avc_result FAIL glass-verify "$WEB_DIR 里没有 main.js"
  exit 1
fi
if ! avc_have node; then
  avc_result SKIP glass-verify "没有 node，验不了（要 node 22 以上）"
  exit 0
fi
node_major="$(node -p 'process.versions.node.split(".")[0]' 2>/dev/null || echo 0)"
case "$node_major" in '' | *[!0-9]*) node_major=0 ;; esac
if [ "$node_major" -lt 22 ]; then
  avc_result SKIP glass-verify "node 版本太旧（${node_major}），要 22 以上才有内置 WebSocket"
  exit 0
fi
if ! CHROME="$(find_chrome)"; then
  avc_result SKIP glass-verify "找不到 Google Chrome（可以用 AVC_CHROME 指定）"
  exit 0
fi

# 挑三个连着的空闲端口：网页、WebTransport（UDP）、Chrome 调试
port_free() {
  if ! avc_have lsof; then
    return 0
  fi
  ! lsof -nP -iTCP:"$1" -sTCP:LISTEN >/dev/null 2>&1 && ! lsof -nP -iUDP:"$1" >/dev/null 2>&1
}
pick_ports() {
  local i base
  i=0
  while [ "$i" -lt 20 ]; do
    base=$((30000 + (RANDOM % 3000) * 3))
    if port_free "$base" && port_free $((base + 1)) && port_free $((base + 2)); then
      HTTP_PORT="$base"
      WT_PORT=$((base + 1))
      CDP_PORT=$((base + 2))
      return 0
    fi
    i=$((i + 1))
  done
  return 1
}
if ! pick_ports; then
  avc_result FAIL glass-verify "找不到空闲端口"
  exit 1
fi

if [ "$AVC_DRY_RUN" = 1 ]; then
  echo "[dry-run] 会用临时 HOME 起测试模式的 Glass：$GLASS_BIN --test --bind 127.0.0.1 --http-port $HTTP_PORT --wt-port $WT_PORT --https-port 0 --web-dir $WEB_DIR"
  echo "[dry-run] 会起 headless Chrome（${CHROME}），调试端口 ${CDP_PORT}，临时用户目录"
  echo "[dry-run] 会跑 node $MJS${ONLY:+ --only $ONLY}，跑完关掉两者、删临时目录"
  exit 0
fi

# ---- 起测试用的 Glass 和 Chrome；不管怎么退出都收拾干净 ----
TMP_ROOT="$(mktemp -d "${TMPDIR:-/tmp}/avc-glass-verify.XXXXXX")"
HOST_PID=""
CHROME_PID=""
VOICE_PID=""
cleanup() {
  local p n
  for p in "$CHROME_PID" "$HOST_PID" "$VOICE_PID"; do
    [ -n "$p" ] && kill "$p" 2>/dev/null || true
  done
  for p in "$CHROME_PID" "$HOST_PID" "$VOICE_PID"; do
    [ -n "$p" ] || continue
    n=0
    while [ "$n" -lt 30 ] && kill -0 "$p" 2>/dev/null; do
      sleep 0.1
      n=$((n + 1))
    done
    kill -9 "$p" 2>/dev/null || true
  done
  if [ "$KEEP" = 1 ]; then
    echo "临时目录留着：$TMP_ROOT" >&2
  else
    rm -rf "${TMP_ROOT:?}"
  fi
}
trap cleanup EXIT
trap 'exit 130' INT TERM

mkdir -p "$TMP_ROOT/home" "$TMP_ROOT/logs" "$TMP_ROOT/downloads" "$TMP_ROOT/chrome"
export GLASS_CONFIG_DIR="$TMP_ROOT/home/.config/glass"
if [ "$ONLY" = voice-uplink ]; then
  # 测试服务只监听回环。副本替换成操作系统分配的端口，绝不连接用户的音频服务。
  AVC_HOME="$TMP_ROOT/home" AVC_STATE_DIR="$TMP_ROOT/state" AVC_LOG_DIR="$TMP_ROOT/logs" \
    /bin/bash "$AVC_REPO/scripts/glass-voice.sh" build
  voice="$TMP_ROOT/state/glass-voice-build"
  opus=/opt/homebrew/opt/opus
  clang -std=c11 -O2 -Wall -Wextra -Werror -I"$opus/include" "$AVC_REPO/tests/voice_queue.c" \
    "$opus/lib/libopus.a" -framework CoreAudio -framework CoreFoundation -o "$TMP_ROOT/voice-queue-test"
  "$TMP_ROOT/voice-queue-test"
  node "$voice/bridge.mjs" --test --sink "$voice/sink" --origin "http://127.0.0.1:$HTTP_PORT" --port 0 \
    </dev/null >"$TMP_ROOT/logs/voice.log" 2>&1 &
  VOICE_PID=$!
  n=0
  until grep -q '^LISTEN [0-9][0-9]*$' "$TMP_ROOT/logs/voice.log"; do
    n=$((n+1))
    if [ "$n" -gt 50 ] || ! kill -0 "$VOICE_PID" 2>/dev/null; then
      avc_result FAIL glass-verify/voice-uplink '未启动隔离的语音测试服务'
      exit 1
    fi
    sleep 0.1
  done
  port="$(awk '/^LISTEN / {print $2;exit}' "$TMP_ROOT/logs/voice.log")"
  cp -R "$WEB_DIR/." "$TMP_ROOT/web"
  sed "s/^export const VOICE_PORT = 49371;/export const VOICE_PORT = $port;/" \
    "$WEB_DIR/voice-link.js" >"$TMP_ROOT/web/voice-link.js"
  grep -q "^export const VOICE_PORT = $port;" "$TMP_ROOT/web/voice-link.js" || exit 1
  WEB_DIR="$TMP_ROOT/web"
  HOME="$TMP_ROOT/home" "$GLASS_BIN" config forward-ports "$port" >/dev/null
  export GLASS_TEST_TRUST_LOOPBACK=1
fi
# mic-auto、mic-handback 和 link-backup 都要读 info，不能继承终端的 RUST_LOG=warn。
# 测试编码器只在缩放比例 ≤ 0.5 时降尺寸。1440×810 能让手机横竖屏都跨过这条线。
GLASS_TEST_SIZE=1440x810 RUST_LOG=info HOME="$TMP_ROOT/home" "$GLASS_BIN" --test --bind 127.0.0.1 \
  --http-port "$HTTP_PORT" --https-port 0 --wt-port "$WT_PORT" \
  --web-dir "$WEB_DIR" --token-file "$TMP_ROOT/token" --log-dir "$TMP_ROOT/logs" \
  --downloads-dir "$TMP_ROOT/downloads" </dev/null >"$TMP_ROOT/host.out" 2>&1 &
HOST_PID=$!

n=0
until [ -s "$TMP_ROOT/token" ] && curl -s -o /dev/null -m 2 "http://127.0.0.1:$HTTP_PORT/" 2>/dev/null; do
  n=$((n + 1))
  if [ "$n" -gt 60 ] || ! kill -0 "$HOST_PID" 2>/dev/null; then
    avc_result FAIL glass-verify/connect "测试模式的 Glass 15 秒内没起来：$(tail -n 1 "$TMP_ROOT/host.out" 2>/dev/null | cut -c1-160)"
    exit 1
  fi
  sleep 0.25
done

"$CHROME" --headless=new --use-mock-keychain --user-data-dir="$TMP_ROOT/chrome" --remote-debugging-port="$CDP_PORT" \
  --no-first-run --no-default-browser-check --disable-background-networking \
  --use-fake-ui-for-media-stream --use-fake-device-for-media-stream \
  about:blank </dev/null >"$TMP_ROOT/chrome.out" 2>&1 &
CHROME_PID=$!

set -- --cdp "$CDP_PORT" --host "http://127.0.0.1:$HTTP_PORT" --token-file "$TMP_ROOT/token" --logs "$TMP_ROOT/logs"
if [ -n "$ONLY" ]; then
  set -- "$@" --only "$ONLY"
fi
if [ "$VERBOSE" = 1 ]; then
  set -- "$@" --verbose
fi
rc=0
if [ "$VERBOSE" = 1 ]; then
  avc_with_timeout 240 node "$MJS" "$@" >"$TMP_ROOT/results.tsv" || rc=$?
else
  avc_with_timeout 240 node "$MJS" "$@" >"$TMP_ROOT/results.tsv" 2>"$TMP_ROOT/node.err" || rc=$?
fi
if [ "$rc" = 2 ]; then
  cat "$TMP_ROOT/node.err" >&2 2>/dev/null || true
  exit 2
fi

seen=0
tab="$(printf '\t')"
while IFS="$tab" read -r st item detail; do
  case "$st" in
    OK | WARN | FAIL | SKIP)
      avc_result "$st" "$item" "$detail"
      seen=$((seen + 1))
      ;;
  esac
done <"$TMP_ROOT/results.tsv"
if [ "$rc" = 124 ] || [ "$rc" = 143 ] || [ "$rc" = 137 ]; then
  avc_result FAIL glass-verify "验收被中断或超过 240 秒，退出码 ${rc}"
elif [ "$rc" != 0 ] || [ "$seen" = 0 ]; then
  avc_result FAIL glass-verify "验收脚本出错（退出码 ${rc}）：$(tail -n 1 "$TMP_ROOT/node.err" 2>/dev/null | cut -c1-200)"
fi

final=0
avc_summary || final=1
exit "$final"
