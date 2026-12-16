#!/bin/bash
# scripts/lib.sh：公共库，被 source，不单独执行。
# 兼容 macOS 自带 bash 3.2：不用关联数组、mapfile、${x,,}、&>>、|&。
# 注意：这里不 set -e/-u，由调用的脚本自己决定。
# shellcheck shell=bash

# ---------------------------------------------------------------------------
# 路径：AVC_REPO 从 ${BASH_SOURCE[0]} 出发逐层解析 symlink（不用 readlink -f）
# ---------------------------------------------------------------------------
_avc_resolve_dir() {
  local src="$1" dir
  while [ -L "$src" ]; do
    dir="$(cd -P "$(dirname "$src")" && pwd)"
    src="$(readlink "$src")"
    case "$src" in
      /*) ;;
      *) src="$dir/$src" ;;
    esac
  done
  (cd -P "$(dirname "$src")" && pwd)
}

AVC_LIB_DIR="$(_avc_resolve_dir "${BASH_SOURCE[0]}")"
# shellcheck disable=SC2034  # 给 source 本文件的脚本用
AVC_REPO="$(cd "$AVC_LIB_DIR/.." && pwd -P)"

AVC_HOME="${AVC_HOME:-$HOME}"
AVC_STATE_DIR="${AVC_STATE_DIR:-$AVC_HOME/Library/Application Support/avc}"
AVC_LOG_DIR="${AVC_LOG_DIR:-$AVC_HOME/Library/Logs/avc}"
AVC_DRY_RUN="${AVC_DRY_RUN:-0}"
AVC_QUIET="${AVC_QUIET:-0}"
AVC_ARGS=()

AVC_N_OK="${AVC_N_OK:-0}"
AVC_N_WARN="${AVC_N_WARN:-0}"
AVC_N_FAIL="${AVC_N_FAIL:-0}"
AVC_N_SKIP="${AVC_N_SKIP:-0}"
AVC_N_INFO="${AVC_N_INFO:-0}"

avc_have() { command -v "$1" >/dev/null 2>&1; }

# avc_version_ge a b：a >= b（点分版本号，纯 bash）
avc_version_ge() {
  local a="${1:-0}" b="${2:-0}" IFS=. i n x y
  local -a av bv
  read -r -a av <<<"$a"
  read -r -a bv <<<"$b"
  n=${#av[@]}
  if [ "${#bv[@]}" -gt "$n" ]; then n=${#bv[@]}; fi
  i=0
  while [ "$i" -lt "$n" ]; do
    x="${av[$i]:-0}"
    y="${bv[$i]:-0}"
    x="${x//[!0-9]/}"
    y="${y//[!0-9]/}"
    x=$((10#${x:-0}))
    y=$((10#${y:-0}))
    if [ "$x" -gt "$y" ]; then return 0; fi
    if [ "$x" -lt "$y" ]; then return 1; fi
    i=$((i + 1))
  done
  return 0
}

# avc_with_timeout secs cmd…：macOS 没有 timeout。后台跑 + sleep 看门狗 + kill。
# 注意：被限时的命令 stdin 是 /dev/null，不要拿它读管道。
# 命令单独放进一个进程组（临时 set -m），超时时杀整个进程组：只杀直接子进程的话，
# 像 /usr/local/bin/tailscale 这种不 exec 的 sh 包装，孙进程会活下来、占着 stdout，$( ) 要等它自己结束。
# 超时以后是「TERM 整组 → 最多等 1 秒 → KILL 整组」，一旦开始就做完（SHELL-07）：包装进程响应 TERM 先退出时，
# 主流程不能顺手把看门狗取消掉，否则忽略 TERM 的孙进程永远收不到 KILL。
# 返回命令自己的退出码（被信号杀掉是 128+信号，TERM 是 143）。没超时的正常路径照旧立刻返回，
# 不管命令自己留在组里的后台进程；超时路径返回前确认整组已经没有成员。
# AVC_PGROUP_DIR 设了（目录要已存在）时，跑命令期间在里面放一个以进程组号为名的空文件，返回前删掉；
# 脚本的全局看门狗靠它找到还在跑的命令组（avc_kill_pgroups，见 heartbeat.sh）。
#
# 嵌套（R-TIMEOUT-NEST）：命令里面又调 avc_with_timeout 时，内层的命令在另一个新进程组里，外层只杀自己的组
# 杀不到它。所以每一层都建一个登记目录，经环境变量 AVC_TIMEOUT_REG 传给自己的命令；内层看到上一层的目录，
# 就在里面建 g.XXXXXX/ 当自己的登记目录、把自己命令的进程组号写进 g.XXXXXX/pgid，再往下传。
# 哪一层超时，就把自己的组和登记目录树里所有内层的组一起「TERM → 最多 1 秒 → KILL」，返回前确认它们都空了。
# 内层正常返回时删掉自己的 g.XXXXXX/，外层不会去杀一个已经结束、组号可能被重用的组。
avc_with_timeout() {
  local secs="$1" pid wd rc=0 wdrc=0 had_m=0 n reg="" treg="" subs="" g
  shift
  if [ -n "${AVC_TIMEOUT_REG:-}" ] && [ -d "$AVC_TIMEOUT_REG" ]; then
    treg="$(mktemp -d "$AVC_TIMEOUT_REG/g.XXXXXX" 2>/dev/null)" || treg=""
  else
    treg="$(mktemp -d "${TMPDIR:-/tmp}/avc-timeout.XXXXXX" 2>/dev/null)" || treg=""
  fi
  case "$-" in *m*) had_m=1 ;; esac
  set -m
  # 开了 job control，bash 不再自动把后台命令的 stdin 接到 /dev/null，所以显式写
  AVC_TIMEOUT_REG="$treg" "$@" </dev/null &
  pid=$!
  if [ "$had_m" = 0 ]; then set +m; fi
  if [ -n "$treg" ]; then printf '%s\n' "$pid" >"$treg/pgid" 2>/dev/null || true; fi
  if [ -n "${AVC_PGROUP_DIR:-}" ] && [ -d "$AVC_PGROUP_DIR" ]; then
    reg="$AVC_PGROUP_DIR/$pid"
    : >"$reg" 2>/dev/null || reg=""
  fi
  # 看门狗分两段：
  # 1) sleep 等时限。主流程取消它的办法是 pkill 这个 sleep；sleep 被杀就直接 exit 0，别往下发信号
  #    （在 $( ) 里调用时子 shell 没有 set -e，不写 || exit 0 就会对一个已经退出的 pid 发信号）。
  # 2) 时限到了先 trap '' TERM：从这里起主流程的 kill 取消不了它，这一段派生的 sleep 也继承「忽略 TERM」，
  #    pkill 杀不掉。自己的组和登记的内层组一起 TERM → 还有进程就每 0.1 秒看一次、最多 1 秒 → 一起 KILL；
  #    退出 124 告诉主流程超时了。kill -0 对只剩僵尸的进程组返回失败（macOS 实测），组长还没被 wait 也不会白等。
  (
    sleep "$secs" || exit 0
    trap '' TERM
    subs="$(_avc_reg_groups "$treg")"
    kill -TERM -- "-$pid" 2>/dev/null || kill -TERM "$pid" 2>/dev/null || true
    for g in $subs; do kill -TERM -- "-$g" 2>/dev/null || true; done
    n=0
    # shellcheck disable=SC2086  # subs 是空白分隔的组号列表，故意拆开
    while [ "$n" -lt 10 ] && _avc_any_group_alive "$pid" $subs; do
      sleep 0.1 || true
      n=$((n + 1))
    done
    subs="$subs $(_avc_reg_groups "$treg")"
    kill -KILL -- "-$pid" 2>/dev/null || kill -KILL "$pid" 2>/dev/null || true
    for g in $subs; do kill -KILL -- "-$g" 2>/dev/null || true; done
    exit 124
  ) >/dev/null 2>&1 &
  wd=$!
  wait "$pid" 2>/dev/null || rc=$?
  pkill -P "$wd" 2>/dev/null || true
  kill "$wd" 2>/dev/null || true
  wait "$wd" 2>/dev/null || wdrc=$?
  if [ "$wdrc" = 124 ]; then
    # KILL 之后组员由 launchd 回收，通常几毫秒；最多再等 1 秒，期间还在的再补 KILL（内层组也一样）
    subs="$(_avc_reg_groups "$treg")"
    n=0
    # shellcheck disable=SC2086  # 同上
    while [ "$n" -lt 20 ] && _avc_any_group_alive "$pid" $subs; do
      kill -KILL -- "-$pid" 2>/dev/null || true
      for g in $subs; do kill -KILL -- "-$g" 2>/dev/null || true; done
      sleep 0.05 || true
      n=$((n + 1))
    done
  fi
  if [ -n "$reg" ]; then rm -f "$reg" 2>/dev/null || true; fi
  if [ -n "$treg" ]; then rm -rf "$treg" 2>/dev/null || true; fi
  return "$rc"
}

# _avc_reg_groups 目录：打印 avc_with_timeout 登记目录树里所有内层的进程组号，每行一个（R-TIMEOUT-NEST）
_avc_reg_groups() {
  local d="${1:-}" sub g
  [ -n "$d" ] && [ -d "$d" ] || return 0
  for sub in "$d"/g.*; do
    [ -d "$sub" ] || continue
    g=""
    if [ -f "$sub/pgid" ]; then
      IFS= read -r g 2>/dev/null <"$sub/pgid" || true
    fi
    case "$g" in '' | *[!0-9]*) ;; *) printf '%s\n' "$g" ;; esac
    _avc_reg_groups "$sub"
  done
  return 0
}

# _avc_any_group_alive 组号…：任何一个进程组还有（非僵尸）成员就返回 0
_avc_any_group_alive() {
  local g
  for g in "$@"; do
    if kill -0 -- "-$g" 2>/dev/null; then return 0; fi
  done
  return 1
}

# avc_result STATUS item detail → "OK    item: detail"，同时累计计数。
# -q（AVC_QUIET=1）时不打印 OK 行，但仍计数。
avc_result() {
  local st="$1" item="$2" detail="${3:-}"
  case "$st" in
    OK) AVC_N_OK=$((AVC_N_OK + 1)) ;;
    WARN) AVC_N_WARN=$((AVC_N_WARN + 1)) ;;
    FAIL) AVC_N_FAIL=$((AVC_N_FAIL + 1)) ;;
    SKIP) AVC_N_SKIP=$((AVC_N_SKIP + 1)) ;;
    INFO) AVC_N_INFO=$((AVC_N_INFO + 1)) ;;
  esac
  if [ "$AVC_QUIET" = 1 ] && [ "$st" = OK ]; then
    return 0
  fi
  printf '%-5s %s: %s\n' "$st" "$item" "$detail"
  return 0
}

# avc_summary：打印总计，有 FAIL 返回 1（set -e 下调用方要写 avc_summary || rc=1）
avc_summary() {
  printf '总计：%s OK，%s WARN，%s FAIL，%s SKIP\n' "$AVC_N_OK" "$AVC_N_WARN" "$AVC_N_FAIL" "$AVC_N_SKIP"
  if [ "$AVC_N_FAIL" -gt 0 ]; then
    return 1
  fi
  return 0
}

# avc_parse_common "$@"：处理 --dry-run、-q/--quiet，其余参数放进 AVC_ARGS（保持顺序）。
# 用法：
#   avc_parse_common "$@"
#   set -- ${AVC_ARGS[@]+"${AVC_ARGS[@]}"}
avc_parse_common() {
  AVC_ARGS=()
  while [ $# -gt 0 ]; do
    case "$1" in
      --dry-run) AVC_DRY_RUN=1 ;;
      -q | --quiet) AVC_QUIET=1 ;;
      --)
        AVC_ARGS+=("$@")
        break
        ;;
      *) AVC_ARGS+=("$1") ;;
    esac
    shift
  done
  return 0
}
