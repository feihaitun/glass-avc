#!/bin/bash
# Install or check the nine web files for this release.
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
Run bash avc/scripts/glass-web.sh [check|install] [--dry-run] [-q]
  check     Compare installed web assets with the committed version.
  install   Install AVC web assets over unmodified Glass 0.20.0 files.
  --dry-run Preview file changes. Set AVC_GLASS_ROOT to change the target directory.
EOF
}

avc_parse_common "$@"
set -- ${AVC_ARGS[@]+"${AVC_ARGS[@]}"}

ACTION=check
while [ $# -gt 0 ]; do
  case "$1" in
    -h | --help)
      usage
      exit 0
      ;;
    install | check) ACTION="$1" ;;
    --check) ACTION=check ;; # 跟以前的 avc-glass-patch --check 兼容（avc-glass-upgrade 这么调）
    *)
      echo "未知参数：$1" >&2
      usage >&2
      exit 2
      ;;
  esac
  shift
done

GLASS_ROOT="${AVC_GLASS_ROOT:-$AVC_HOME/.glass}"
SRC="$(cd "$AVC_REPO/.." && pwd -P)"
REF=HEAD
BASE=3270a0dfc664ebabbf45f56b09b8d93dcc3e6807
WEB="$GLASS_ROOT/share/glass/web"
ITEM=glass

g() { git -C "$SRC" "$@"; }

glass_version() {
  local out=""
  if [ -x "$GLASS_ROOT/bin/glass" ]; then
    out="$(avc_with_timeout 5 "$GLASS_ROOT/bin/glass" --version 2>/dev/null || true)"
  elif avc_have glass; then
    out="$(avc_with_timeout 5 glass --version 2>/dev/null || true)"
  fi
  printf '%s\n' "$out" | sed -n 's/^glass[[:space:]]*v\{0,1\}\([0-9][0-9A-Za-z.+-]*\).*/\1/p' | head -n 1
}

summary_exit() {
  local rc=0
  avc_summary || rc=1
  exit "$rc"
}

if [ ! -d "$SRC/.git" ] && ! g rev-parse --git-dir >/dev/null 2>&1; then
  avc_result FAIL "$ITEM/src" "找不到 Glass 源码仓库 ${SRC}（换新机器时要把它一起拷过来）"
  summary_exit
fi

# ---------------------------------------------------------------- install / check
if [ ! -d "$WEB" ]; then
  if [ "$ACTION" = check ]; then
    avc_result SKIP "$ITEM/web" "没装 Glass（$WEB 不存在）"
  else
    avc_result FAIL "$ITEM/web" "没装 Glass（$WEB 不存在）"
  fi
  summary_exit
fi

VERSION="$(glass_version)"
if [ -z "$VERSION" ]; then
  avc_result FAIL "$ITEM/version" "读不出 Glass 的版本号（$GLASS_ROOT/bin/glass --version）"
  summary_exit
fi
if [ "$VERSION" != 0.20.0 ]; then
  avc_result FAIL "$ITEM/version" "This release requires Glass 0.20.0, found $VERSION"
  summary_exit
fi
if ! g cat-file -e "$BASE^{commit}" 2>/dev/null || ! g merge-base --is-ancestor "$BASE" HEAD; then
  avc_result FAIL "$ITEM/src" "Use a full clone that includes the upstream 0.20.0 commit."
  summary_exit
fi

TMP="$(mktemp "${TMPDIR:-/tmp}/avc-glass-web.XXXXXX")"
trap 'rm -f "$TMP"' EXIT

# A revert can remove a path from the aggregate diff while its previous
# contents are still installed. Include those paths in the same ownership
# checks. Never recreate a file that was both added and removed on the branch.
web_changes() {
  {
    g diff --name-status --no-renames "$BASE" "$REF" -- web/
    g log --format= --name-only --diff-filter=M --no-renames "$BASE..$REF" -- web/ |
      awk 'NF {print "restored\t" $0}'
  } | awk -F '\t' 'NF == 2 && !seen[$2]++'
}

n_files=0
while IFS="$(printf '\t')" read -r status path; do
  [ -n "$path" ] || continue
  if [ "$status" = restored ] && ! g cat-file -e "$REF:$path" 2>/dev/null; then
    continue
  fi
  rel="${path#web/}"
  dest="$WEB/$rel"
  n_files=$((n_files + 1))
  if [ "$status" = D ]; then
    avc_result WARN "$ITEM/$rel" "分支里删了这个文件，这里不处理"
    continue
  fi
  g show "$REF:$path" >"$TMP"
  if [ -f "$dest" ] && cmp -s "$TMP" "$dest"; then
    avc_result OK "$ITEM/$rel" "是我们的版本（Glass ${VERSION}，${REF}）"
    continue
  fi
  pristine=0
  if [ "$status" = A ] && [ ! -e "$dest" ]; then
    pristine=1
  elif [ -f "$dest" ] && g show "$BASE:$path" 2>/dev/null | cmp -s - "$dest"; then
    pristine=1
  elif [ -f "$dest" ]; then
    # 分支上后来又加了改动：装着的是这个文件在分支上的某个旧版本，也可以直接换成新的
    have="$(g hash-object --no-filters "$dest" 2>/dev/null || true)"
    for c in $(g rev-list "$BASE..$REF" -- "$path" 2>/dev/null); do
      if [ "$(g rev-parse -q --verify "$c:$path" 2>/dev/null || true)" = "$have" ]; then
        pristine=2
        break
      fi
    done
  fi
  if [ "$pristine" = 0 ]; then
    avc_result FAIL "$ITEM/$rel" "跟官方 v$VERSION 和我们的都对不上（手动改过？），没动它"
    continue
  fi
  if [ "$ACTION" = check ] && [ "$pristine" = 2 ]; then
    avc_result WARN "$ITEM/$rel" "是我们的旧版本，分支上有新改动（运行 install 更新）"
  elif [ "$ACTION" = check ]; then
    avc_result WARN "$ITEM/$rel" "还是官方原版（运行 install 安装）"
  elif [ "$AVC_DRY_RUN" = 1 ]; then
    echo "[dry-run] 会把 $REF:$path 装到 $dest"
  else
    mkdir -p "$(dirname "$dest")"
    cp "$TMP" "$dest.avc-tmp"
    chmod 644 "$dest.avc-tmp"
    mv -f "$dest.avc-tmp" "$dest"
    if [ "$pristine" = 2 ]; then
      avc_result OK "$ITEM/$rel" "从我们的旧版本更新到最新（Glass ${VERSION}，${REF}）"
    else
      avc_result OK "$ITEM/$rel" "装上了我们的版本（Glass ${VERSION}，${REF}）"
    fi
  fi
done < <(web_changes)

if [ "$n_files" = 0 ]; then
  avc_result SKIP "$ITEM/web" "$REF 跟官方 v$VERSION 一样，没有要装的"
fi
summary_exit
