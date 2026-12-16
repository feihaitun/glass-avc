#!/bin/bash
# 在官方 Glass 前面加同源语音转发。只管理本脚本创建的 LaunchAgent 和端口。
set -euo pipefail
_avc_src="${BASH_SOURCE[0]}"
while [ -L "$_avc_src" ]; do
  _avc_d="$(cd -P "$(dirname "$_avc_src")" && pwd)"
  _avc_src="$(readlink "$_avc_src")"
  case "$_avc_src" in /*) ;; *) _avc_src="$_avc_d/$_avc_src" ;; esac
done
# shellcheck source=lib.sh
. "$(cd -P "$(dirname "$_avc_src")" && pwd)/lib.sh"

usage() {
  cat <<'EOF'
用法：scripts/glass-voice.sh [build|install|check|uninstall] [--dry-run] [-q]
  build      只编译到 AVC_STATE_DIR/glass-voice-build，不开端口
  install    编译、自检，在当前图形会话加载 LaunchAgent，验证监听后添加 Glass 转发
  check      核对本脚本的安装记录、LaunchAgent、TCP 监听和转发（默认）
  uninstall  先移除本脚本的转发，再停止 LaunchAgent 并删除部署副本
  --dry-run  只打印计划，不运行外部服务或编译器
  -h, --help 显示帮助
默认只接受本机 Tailscale DNS 名的 HTTPS 8080 站点。可用 AVC_GLASS_VOICE_ORIGIN 指定 HTTPS origin。
EOF
}
avc_parse_common "$@"
set -- ${AVC_ARGS[@]+"${AVC_ARGS[@]}"}
action="${1:-check}"
if [ "$#" -gt 1 ]; then usage >&2; exit 2; fi
case "$action" in
  -h|--help) usage; exit 0 ;;
  build|install|check|uninstall) ;;
  *) usage >&2; exit 2 ;;
esac

umask 077
label=local.avc.glass-voice
port=49371
src="$AVC_REPO/native/glass-voice"
live="$AVC_STATE_DIR/glass-voice"
build="$AVC_STATE_DIR/glass-voice-build"
lock="$AVC_STATE_DIR/.glass-voice.lock"
plist="$AVC_HOME/Library/LaunchAgents/$label.plist"
glass="$AVC_HOME/.glass/bin/glass"
if [ "$AVC_DRY_RUN" = 1 ]; then
  echo "DRY-RUN: glass-voice $action"
  usage | grep -E "^  $action "
  exit 0
fi
fail() { avc_result FAIL glass-voice "$1"; exit 1; }
ok() { avc_result OK glass-voice "$1"; }
for path in "$AVC_HOME" "$AVC_STATE_DIR" "$AVC_LOG_DIR"; do
  [[ "$path" = /* ]] || fail 'HOME、状态和日志目录须为绝对路径'
done
domain="gui/$(id -u)"
job="$domain/$label"
loaded() { launchctl print "$job" 2>/dev/null; }
listeners() { lsof -nP -iTCP:"$port" -sTCP:LISTEN -Fpn 2>/dev/null; }

# 不以 TCP 能连通作为唯一凭证。所有监听必须属于当前 LaunchAgent 的 PID，且仅限回环地址。
healthy() {
  local pid sockets
  pid="$(loaded | awk '$1=="pid" && $2=="=" {if (!seen++) print $3}')" || return 1
  [[ "$pid" =~ ^[1-9][0-9]*$ ]] || return 1
  # macOS lsof -Fpn 也会在进程和地址之间输出文件描述符（如 f12）。
  sockets="$(listeners | sed -E '/^f[0-9]+$/d')" || return 1
  [ "$sockets" = "p$pid"$'\n'"n127.0.0.1:$port" ] || return 1
  nc -4 -G 1 -z 127.0.0.1 "$port" >/dev/null 2>&1
}

start() {
  local i
  launchctl bootstrap "$domain" "$plist" >/dev/null 2>&1 || return 1
  for ((i=0;i<30;i++)); do
    if healthy; then return 0; fi
    sleep 0.2
  done
  return 1
}

stop() {
  local i
  if ! loaded >/dev/null; then return 0; fi
  launchctl bootout "$job" >/dev/null 2>&1 || return 1
  for ((i=0;i<30;i++)); do
    if ! loaded >/dev/null && ! listeners >/dev/null; then return 0; fi
    sleep 0.2
  done
  return 1
}

# 每次修改前重新读取，保留用户安装后增加或删除的其他端口。
ports() {
  local list
  list="$(HOME="$AVC_HOME" "$glass" config forward-ports 2>/dev/null)" || return 1
  [[ -z "$list" || "$list" =~ ^[0-9]+(,[0-9]+)*$ ]] || return 1
  printf '%s' "$list"
}
includes_port() { [[ ",$1," = *",$port,"* ]]; }
forward() {
  local list next
  list="$(ports)" || return 1
  if [ "$1" = add ]; then
    if includes_port "$list"; then return 0; fi
    next="${list:+$list,}$port"
  else
    if ! includes_port "$list"; then return 0; fi
    next=",$list,"
    next="${next/,$port,/,}"
    next="${next#,}"; next="${next%,}"
    if includes_port "$next"; then return 1; fi
  fi
  HOME="$AVC_HOME" "$glass" config forward-ports "$next" >/dev/null 2>&1 || return 1
  list="$(ports)" && [ "$list" = "$next" ]
}

compile() {
  local out="$1" opus=/opt/homebrew/opt/opus
  mkdir "$out"
  cp "$src/bridge.mjs" "$out/bridge.mjs"
  node --check "$out/bridge.mjs" || fail 'bridge.mjs 语法检查失败'
  clang -std=c11 -O2 -Wall -Wextra -Werror -I"$opus/include" "$src/sink.c" \
    "$opus/lib/libopus.a" -framework CoreAudio -framework CoreFoundation -o "$out/sink" ||
    fail '编译失败，请检查 clang 和 Homebrew 的 opus 静态库'
  printf '%s\n' "$label" >"$out/owner"
}

render() {
  local origin="${AVC_GLASS_VOICE_ORIGIN:-}" exe
  exe="$(command -v node)"
  [[ "$exe" = /* ]] || fail '找不到 node 的绝对路径'
  if [ -z "$origin" ]; then
    origin="$(avc_with_timeout 8 tailscale status --json 2>/dev/null | node -e '
      const dns = JSON.parse(require("node:fs").readFileSync(0,"utf8")).Self.DNSName.replace(/\.$/,"");
      if (!dns || !/^[a-z0-9.-]+$/i.test(dns)) process.exit(1);
      console.log("https://"+dns+":8080");
    ' 2>/dev/null)" || fail '取不到 Tailscale 名，请确认本机已登录或设置 AVC_GLASS_VOICE_ORIGIN'
  fi
  # plutil 处理路径中的空格、中文和 XML 特殊字符。启动参数中不依赖 PATH 或源码目录。
  node -e '
    const [label,log,...args]=process.argv.slice(1);
    const origin=args[5];
    if (!URL.canParse(origin) || new URL(origin).protocol!=="https:" || new URL(origin).origin!==origin) process.exit(1);
    console.log(JSON.stringify({Label:label,ProgramArguments:args,RunAtLoad:true,KeepAlive:true,
      EnvironmentVariables:{PATH:"/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin"},
      StandardOutPath:log,StandardErrorPath:log}));
  ' "$label" "$AVC_LOG_DIR/glass-voice.log" "$exe" "$live/bridge.mjs" --port "$port" --origin "$origin" --sink "$live/sink" |
    plutil -convert xml1 -o "$lock/new/agent.plist" -- - >/dev/null 2>&1 || fail '请检查 HTTPS origin 和 plist'
  plutil -lint "$lock/new/agent.plist" >/dev/null || fail 'LaunchAgent 配置无效'
}

owned() {
  [ -d "$1" ] && [ ! -L "$1" ] && [ -f "$1/owner" ] && [ ! -L "$1/owner" ] &&
    [ "$(cat "$1/owner")" = "$label" ] &&
    [ -z "$(find "$1" -mindepth 1 -maxdepth 1 ! -name owner ! -name agent.plist ! -name sink ! -name bridge.mjs -print -quit)" ]
}
installed=0
running=0
allowed=0
inspect() {
  local list current
  [ -x "$glass" ] || fail '没有找到已安装的 Glass'
  avc_have launchctl && avc_have lsof && avc_have nc || fail '缺少 launchctl、lsof 或 nc'
  list="$(ports)" || fail '读取 Glass 的转发设置失败'
  if includes_port "$list"; then allowed=1; fi
  if current="$(loaded)"; then running=1; fi
  if [ -e "$live" ] || [ -L "$live" ]; then
    owned "$live" && [ ! -L "$plist" ] && [ ! -L "$live/agent.plist" ] &&
      cmp -s "$live/agent.plist" "$plist" || fail '部署目录或 plist 归属不明，保留原状'
    if [ "$running" = 1 ]; then
      [[ "$current" = *"path = $plist"$'\n'* ]] || fail '同名服务来自另一份 plist，保留原状'
    fi
    installed=1
  elif [ -e "$plist" ] || [ -L "$plist" ] || [ "$running" = 1 ]; then
    fail '同名 LaunchAgent 已存在，保留原状'
  fi
}

if [ "$action" = check ]; then
  inspect
  [ "$installed" = 1 ] && [ -x "$live/sink" ] && [ -f "$live/bridge.mjs" ] || fail '未安装或文件不完整'
  healthy || fail 'LaunchAgent 未在本机回环地址正常监听'
  [ "$allowed" = 1 ] || fail 'Glass 尚未转发语音端口'
  ok 'LaunchAgent、TCP 回环监听和 Glass 转发均正常'
  exit 0
fi

# 编译和驱动检查均在动现有服务前完成。切换时先关闭转发，成功后才重新开放。
mkdir -p "$AVC_STATE_DIR"
mkdir "$lock" 2>/dev/null || fail '安装锁已存在，请确认是否有另一个操作在运行'
transaction=0
replaced=0
rollback() {
  if [ "$replaced" = 1 ]; then
    forward remove || return 1
    stop || return 1
    rm -f "$plist" || return 1
    mv "$live" "$lock/failed" || return 1
  fi
  if [ -d "$lock/old" ]; then
    mv "$lock/old" "$live" || return 1
    cp "$live/agent.plist" "$plist" || return 1
  fi
  if [ "$running" = 1 ] && ! loaded >/dev/null; then start || return 1; fi
  if [ "$allowed" = 1 ]; then healthy && forward add || return 1; fi
}
cleanup() {
  if [ "$transaction" = 1 ] && ! rollback; then
    avc_result FAIL glass-voice "未能完整回滚，保留现场 $lock"
    return 1
  fi
  rm -rf "$lock"
}
trap cleanup EXIT
trap 'exit 1' HUP INT TERM

if [ "$action" = build ]; then
  compile "$lock/new"
  if [ -e "$build" ] || [ -L "$build" ]; then
    owned "$build" || fail '编译目录归属不明'
    mv "$build" "$lock/old"
  fi
  mv "$lock/new" "$build" || { if [ -d "$lock/old" ]; then mv "$lock/old" "$build"; fi; exit 1; }
  ok "已编译到 $build"
  exit 0
fi

inspect
if [ "$action" = uninstall ]; then
  if [ "$installed" = 0 ]; then ok '未安装，未修改已有转发'; exit 0; fi
  forward remove || fail '移除语音转发失败，保留服务'
  stop || fail '停止 LaunchAgent 失败，转发已关闭'
  rm -f "$plist" "$live"/{agent.plist,owner,bridge.mjs,sink}
  rmdir "$live" || fail '部署目录仍有其他文件，已保留'
  ok '已移除语音转发和 LaunchAgent'
  exit 0
fi

if [ "$installed" = 0 ] && [ "$allowed" = 1 ]; then fail '49371 已在转发列表，拒绝接管'; fi
if [ "$running" = 0 ] && listeners >/dev/null; then fail '49371 正被其他程序使用'; fi
compile "$lock/new"
render
"$lock/new/sink" --check >/dev/null 2>&1 || fail 'Glass Microphone 输出设备或解码器不可用'
if [ "$running" = 1 ] && cmp -s "$live/agent.plist" "$lock/new/agent.plist" &&
    cmp -s "$live/bridge.mjs" "$lock/new/bridge.mjs" && cmp -s "$live/sink" "$lock/new/sink" && healthy; then
  if [ "$allowed" = 0 ] && ! forward add; then
    forward remove || fail '补回语音转发失败，请核对 Glass 转发列表'
    fail '补回语音转发失败'
  fi
  ok '当前版本已运行'
  exit 0
fi

mkdir -p "$AVC_HOME/Library/LaunchAgents" "$AVC_LOG_DIR"
transaction=1
if [ "$installed" = 1 ]; then
  forward remove || fail '暂停语音转发失败'
  stop || fail '停止旧版失败'
  mv "$live" "$lock/old"
fi
mv "$lock/new" "$live"
replaced=1
cp "$live/agent.plist" "$plist"
start || fail '新服务未就绪，准备回滚'
forward add || fail '添加语音转发失败，准备回滚'
transaction=0
ok 'LaunchAgent 已启动，确认本机回环监听后已添加转发'
