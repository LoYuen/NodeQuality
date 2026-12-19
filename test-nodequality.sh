#!/bin/bash
# NodeQuality.sh 纯函数静态测试：抽取函数定义测试，不运行脚本主体（不做 chroot/mount）。
set -u
cd "$(dirname "$0")" || exit 1
SRC=NodeQuality.sh
pass=0; fail=0
ok() { if [[ "$1" -eq 0 ]]; then echo "ok - $2"; pass=$((pass+1)); else echo "FAIL - $2"; fail=$((fail+1)); fi; }

extract() { # $1=函数名起始行正则
    awk -v pat="$1" '$0 ~ pat {f=1} f {print} f && /^\}/ {exit}' "$SRC"
}

# 依赖的全局变量与语言函数桩
lang=cn; opt_ipv=""; opt_lang=""; work_name=".nodequality_test_$$"; work_dir="$work_name"
declare -A LANG; LANG[cn.err02]="err02"; LANG[cn.err03]="err03"
L() { echo "${LANG[cn.$1]:-$1}"; }
eval "$(extract '^function get_opts')"
eval "$(extract '^dedup_ansi')"
eval "$(extract '^function work_dir_is_safe')"
eval "$(extract '^function is_valid_report_url')"

# dedup_ansi 去掉连续重复颜色序列
out="$(printf '\033[31m\033[31mRED\033[0m\n' | dedup_ansi)"
[[ "$out" == "$(printf '\033[31mRED\033[0m')" ]]; ok $? "dedup_ansi collapses duplicate SGR"

# 报告 URL 校验
is_valid_report_url "https://nq-report.luoyiuan.workers.dev/r/abc123"; ok $? "valid report url accepted"
is_valid_report_url "<html><body>error</body></html>"; [[ $? -ne 0 ]]; ok $? "HTML error page rejected"
is_valid_report_url ""; [[ $? -ne 0 ]]; ok $? "empty url rejected"
is_valid_report_url "https://example.com/a b"; [[ $? -ne 0 ]]; ok $? "url with space rejected"
u=$'  https://example.com/r/x\r\n'; u="${u//[$' \t\r\n']/}"
[[ "$u" == "https://example.com/r/x" ]] && is_valid_report_url "$u"; ok $? "url whitespace stripped then valid"

# work_dir 安全守卫
work_dir="/tmp/.nodequality2026_01_01_00_00_00_123"; work_dir_is_safe; ok $? "nodequality work_dir safe"
work_dir="/tmp/important"; work_dir_is_safe; [[ $? -ne 0 ]]; ok $? "non-nodequality dir unsafe"
work_dir="/"; work_dir_is_safe; [[ $? -ne 0 ]]; ok $? "root unsafe"

# get_opts：未知参数/多余参数必须退出非 0（子 shell 里测）
( get_opts -Z ) >/dev/null 2>&1; [[ $? -ne 0 ]]; ok $? "unknown option exits nonzero"
( get_opts extra ) >/dev/null 2>&1; [[ $? -ne 0 ]]; ok $? "positional arg exits nonzero"
( get_opts -D ) >/dev/null 2>&1; [[ $? -ne 0 ]]; ok $? "missing -D arg exits nonzero"
opt_ipv=""; OPTIND=1; get_opts -4; [[ "$opt_ipv" == "-4" ]]; ok $? "-4 sets ipv4"
OPTIND=1; get_opts -6; [[ "$opt_ipv" == "" ]]; ok $? "-4 then -6 = dual stack"
d1="$(mktemp -d)"; d2="$(mktemp -d)"
work_dir="$work_name"; OPTIND=1; get_opts -D "$d1" -D "$d2"; [[ "$work_dir" == "$d2/$work_name" ]]; ok $? "repeated -D does not nest"
rmdir "$d1" "$d2"

# EXIT trap 状态传递（模拟 sig_cleanup 的 status 取法）
out="$(bash -c 'f(){ local s="${1:-$?}"; echo "status=$s"; }; trap f EXIT; exit 3')"
[[ "$out" == "status=3" ]]; ok $? "EXIT trap preserves exit status"

bash -n "$SRC"; ok $? "bash -n clean"

echo "passed $pass, failed $fail"
[[ "$fail" -eq 0 ]]
