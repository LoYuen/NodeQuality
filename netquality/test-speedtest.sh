#!/bin/bash
# Mock tests for the patched domestic speedtest in net.sh.
# Stubs curl to serve a fake TcpQuality core that writes a sample CSV,
# then sources only the needed functions from net.sh and checks output.
# Run: bash netquality/test-speedtest.sh
set -u
cd "$(dirname "$0")"
pass=0
fail=0
check(){
if [[ $2 -eq 0 ]];then
echo "ok - $1"
pass=$((pass+1))
else
echo "FAIL - $1"
fail=$((fail+1))
fi
}
strip_ansi(){ sed $'s/\033\\[[0-9;]*m//g'; }

workdir=$(mktemp -d)
fake_csv="/tmp/zstatic_nping_20990101_000000.csv"
pre_csv="/tmp/zstatic_nping_20000101_000000.csv"
rm -f "$fake_csv"
echo "pre-existing, must survive" >"$pre_csv"
trap 'rm -rf "$workdir"; rm -f "$fake_csv" "$pre_csv"' EXIT

# Fake core: records its arguments and writes a sample CSV (with BOM,
# 9 domestic rows incl. one FAIL and one SKIP, plus IPv6/AppleCDN rows
# that must be filtered out).
cat >"$workdir/fake-core.sh" <<EOF
#!/bin/bash
echo "\$@" >"$workdir/core-args.txt"
{
printf '\xef\xbb\xbf'
cat <<'CSV'
三网单线程速度,北京,电信,北京,1001,,OK,50.5,3,120.25,,,10,20,11,21
三网单线程速度,北京,联通,北京,1002,,OK,40,1,90,,,12,22,13,23
三网单线程速度,北京,移动,北京,,,FAIL,failed,0,failed,,,-,-,-,-
三网单线程速度,上海,电信,上海,2001,,OK,60,2,150,,,15,25,16,26
三网单线程速度,上海,联通,上海,2002,,OK,55.5,0,140,,,17,27,18,28
三网单线程速度,上海,移动,上海,2003,,OK,45,5,110,,,19,29,20,30
三网单线程速度,广东,电信,广州,3001,,OK,70,1,180,,,21,31,22,32
三网单线程速度,广东,联通,广州,3002,,OK,65,4,170,,,23,33,24,34
三网单线程速度,广东,移动,广州,,,SKIP,-,0,-,,,-,-,-,-
三网单线程速度,IPv6,IPv6,IPv6,9001,,OK,10,0,20,,,5,6,5,6
三网单线程速度,AppleCDN,AppleCDN,AppleCDN,cdn.example,,OK,10,0,20,,,5,6,5,6
CSV
} >"$fake_csv"
EOF

export NQ_TCPQUALITY_CORE_URL="https://example.invalid/runTcpQuality-core.sh"
export NQ_TCPQUALITY_CORE_SHA256=$(sha256sum "$workdir/fake-core.sh"|awk '{print $1}')

# Stub curl: serve the fake core for any -o download.
curl(){
local out=""
while [[ $# -gt 0 ]];do
case "$1" in
-o)out="$2";shift 2;;
*)shift;;
esac
done
[[ -n $out ]]&&cp "$workdir/fake-core.sh" "$out"
}
# bc is a runtime dependency of net.sh but may be absent here; stub the
# two expression shapes convert_b2m uses.
if ! command -v bc >/dev/null 2>&1;then
bc(){
local expr
read -r expr
awk -v e="$expr" 'BEGIN{
if(e ~ /</){split(e,a,"<");print (a[1]+0<a[2]+0)?1:0}
else if(e ~ /\//){split(e,a,"/");printf "%d\n",a[1]/a[2]}
}'
}
fi
show_progress_bar(){ :; }
kill_progress_bar(){ :; }

# Globals net.sh normally sets up before these functions run.
Font_B=$'\033[1m';Font_I=$'\033[3m';Font_U=$'\033[4m'
Font_Red=$'\033[31m';Font_Green=$'\033[32m';Font_Yellow=$'\033[33m'
Font_Cyan=$'\033[36m';Font_Suffix=$'\033[0m'
declare -A scity spv sid sout sresu sspeedtest sinfo
YY="cn"
mode_low=0
ibar_step=0
bar_pid=""
CurlARG=""
# Language strings straight from net.sh (Chinese block comes last, wins).
eval "$(grep -E '^(sspeedtest|sinfo)\[' net.sh)"
# Needed functions only: convert_b2m .. show_speedtest.
eval "$(sed -n '/^convert_b2m(){/,/^show_head(){/p' net.sh|sed '$d')"

# --- main run: 9 nodes parsed and displayed ---
speedtest_test
out=$(show_speedtest|strip_ansi)
echo "$out"
[[ $(cat "$workdir/core-args.txt") == "--only-speedtest --no-rank-upload --v4" ]]
check "core run with --only-speedtest --no-rank-upload --v4" $?
[[ ${#sresu[@]} -eq 9 ]]
check "9 nodes parsed" $?
for label in 北京电信 北京联通 北京移动 上海电信 上海联通 上海移动 广东电信 广东联通 广东移动;do
grep -q "$label" <<<"$out"||break
done
[[ $label == "广东移动" ]]&&grep -q "广东移动" <<<"$out"
check "all 9 city+carrier labels shown" $?
! grep -q "ERROR" <<<"$out"
check "no ERROR text" $?
grep -E "北京移动.*-.*-.*-.*-" <<<"$out" >/dev/null
check "FAIL node shows '-' placeholders" $?
grep -E "广东移动.*-.*-" <<<"$out" >/dev/null
check "SKIP node shows '-' placeholders" $?
[[ ${sout[1011]} -eq 50500000 && ${sout[1012]} -eq 10 && ${sout[1013]} -eq 120250000 && ${sout[1014]} -eq 11 ]]
check "JSON fields: Mbps->bps, delay=tls/2" $?
[[ ${scity[101]} == "北京" && ${spv[101]} == "电信" && ${sid[101]} == "1001" ]]
check "JSON City/Provider/ID populated" $?
[[ ! -e $fake_csv ]]
check "CSV created by the run is cleaned up" $?
[[ -e $pre_csv ]]
check "pre-existing CSV left untouched" $?

grep -q 'ibsgss/TcpQuality/fb421a605f3e9490c49bffdf7048486c88452625/' net.sh
check "core URL pinned to a commit, not main" $?
[[ $(fmt_speedtest_speed 500000|strip_ansi|tr -d ' ') == "0.5" ]]
check "sub-1Mbps speed shows one decimal, not 0" $?
grep -q 'command -v ip' net.sh&&grep -q 'iproute2' net.sh
check "iproute2 in dependency check/install" $?

# --- low-data mode: section still appears with skipped line ---
sresu=()
mode_low=1
out=$(show_speedtest|strip_ansi)
grep -q "六、国内测速" <<<"$out"&&grep -q "低数据模式，已跳过国内测速" <<<"$out"
check "low-data mode shows section with skipped line" $?
mode_low=0

# --- hash mismatch: clear failure line, no ERROR columns ---
sresu=()
scity=()
tcpquality_core_sha256="0000000000000000000000000000000000000000000000000000000000000000"
speedtest_test
out=$(show_speedtest|strip_ansi)
grep -q "六、国内测速" <<<"$out"&&grep -q "国内测速未完成" <<<"$out"&&! grep -q "ERROR" <<<"$out"
check "hash mismatch shows failure line, no ERROR" $?
[[ ${#sresu[@]} -eq 0 ]]
check "hash mismatch leaves no node results" $?

echo "passed $pass, failed $fail"
[[ $fail -eq 0 ]]
