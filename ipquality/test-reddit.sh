#!/bin/bash
# Mock test for MediaUnlockTest_Reddit in ip.sh.
# Extracts and sources ONLY that one function; the full ip.sh is never run.
set -u
cd "$(dirname "$0")" || exit 1
tmpdir=$(mktemp -d)
trap 'rm -rf "$tmpdir"' EXIT
awk '/^function MediaUnlockTest_Reddit\(\)\{/{f=1} /^function OpenAITest\(\)\{/{f=0} f' ip.sh > "$tmpdir/reddit-fn.sh"
grep -q '^function MediaUnlockTest_Reddit' "$tmpdir/reddit-fn.sh" || { echo "FAIL: function not extracted"; exit 1; }
if grep -q 'OpenAITest' "$tmpdir/reddit-fn.sh"; then echo "FAIL: extracted too much"; exit 1; fi

declare -A reddit smedia sinfo
Font_Cyan=""; Font_B=""; Font_I=""; Font_Suffix=""
sinfo[media]="media:"; sinfo[lmedia]=6
smedia[yes]="YES"; smedia[no]="NO"; smedia[bad]="BAD"
smedia[nodata]="NODATA"; smedia[limited]="LIMITED"
ibar_step=0; useNIC=""; usePROXY=""; UA_Browser="TestUA/1.0"
MOCK_BODY=""; MOCK_CODE="000"
CURL_LOG="$tmpdir/curl.log"; : > "$CURL_LOG"

show_progress_bar(){ sleep 0.05; }
kill_progress_bar(){ :; }
Check_DNS_1(){ echo dns1; }
Check_DNS_2(){ echo dns2; }
Get_Unlock_Type(){ echo TYPE; }
DIG_LOG="$tmpdir/dig.log"; : > "$DIG_LOG"
dig(){ printf '%s\n' "$*" >> "$DIG_LOG"; printf 'dualstack.example.\n2001:db8::1\n'; }
curl(){
  printf '%s\n' "$*" >> "$CURL_LOG"
  printf '%s\n%s' "$MOCK_BODY" "$MOCK_CODE"
}

# shellcheck disable=SC1091
source "$tmpdir/reddit-fn.sh"

pass=0; fail=0
run_case(){
  local name="$1" body="$2" code="$3" want_status="$4" want_region="$5" want_calls="$6" family="${7:-4}"
  MOCK_BODY="$body"; MOCK_CODE="$code"; : > "$CURL_LOG"; reddit=()
  MediaUnlockTest_Reddit "$family"
  local calls want_type
  calls=$(wc -l < "$CURL_LOG" | tr -d ' ')
  if [ "$want_status" = "YES" ]; then want_type="TYPE"; else want_type="NODATA"; fi
  if [ "${reddit[ustatus]:-}" = "$want_status" ] && [ "${reddit[uregion]:-}" = "$want_region" ] \
     && [ "${reddit[utype]:-}" = "$want_type" ] && [ "$calls" = "$want_calls" ]; then
    echo "PASS: $name (status=${reddit[ustatus]} region='${reddit[uregion]}' calls=$calls)"
    pass=$((pass+1))
  else
    echo "FAIL: $name got status='${reddit[ustatus]:-}' region='${reddit[uregion]:-}' type='${reddit[utype]:-}' calls=$calls; want status=$want_status region='$want_region' type=$want_type calls=$want_calls"
    fail=$((fail+1))
  fi
}

run_case "200 normal"            '<html country="US">welcome</html>'        200 YES "  [US]   " 1
run_case "200 invalid region"    '<html country="USA">welcome</html>'       200 YES "NODATA"     1
run_case "200 block-page body"   'Whoa there, pardner! blocked by network security' 200 NO "NODATA" 3
run_case "403 block-page body"   'You have been blocked by network security'        403 NO "NODATA" 3
run_case "403 plain"             'Forbidden'                                403 BAD "NODATA"     3
run_case "429 rate limited"      'Too Many Requests'                        429 BAD "NODATA"     3
run_case "000 timeout"           ''                                         000 BAD "NODATA"     3
run_case "200 normal page containing block wording in scripts" '<html country="US">blocked by network security</html>' 200 YES "  [US]   " 1
run_case "IPv6 403 block-page body" 'Whoa there, pardner!' 403 NO "NODATA" 3 6
run_case "IPv6 resolve parsing"  '<html country="JP">welcome</html>'        200 YES "  [JP]   " 1 6
if grep -q -- '--resolve www.reddit.com:443:\[2001:db8::1\]' "$CURL_LOG"; then
  echo "PASS: IPv6 --resolve uses first dig line containing ':'"
  pass=$((pass+1))
else
  echo "FAIL: IPv6 --resolve arg missing; curl args were: $(cat "$CURL_LOG")"
  fail=$((fail+1))
fi

if grep -q -- '+time=3' "$DIG_LOG"; then
  echo "PASS: dig has a timeout"
  pass=$((pass+1))
else
  echo "FAIL: dig called without timeout: $(cat "$DIG_LOG")"
  fail=$((fail+1))
fi

echo "----"
echo "passed=$pass failed=$fail"
[ "$fail" -eq 0 ]
