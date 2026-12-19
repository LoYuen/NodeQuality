#!/bin/bash
# 本文件基于 LloydAsp/NodeQuality（AGPL-3.0）修改，2026-12-19，LoYuen 维护的非官方版本。
# 改动：报告上传到自建的报告服务（worker/ 目录，图片按需渲染，不再截图传图床）；
# IP 质量改用本仓库 ipquality/ip.sh（只修了 Reddit 误报“屏蔽”，赞助与统计保持原样）；
# 网络质量改用本仓库 netquality/net.sh（国内测速换 TcpQuality 三网单线程节点，
# 不再全是 ERROR；低数据模式会明说已跳过。赞助与统计保持原样）；
# 上传失败时保留本地结果包、成功后退出码为 0。其余测试与原版一致。

current_time="$(date +%Y_%m_%d_%H_%M_%S)"
work_name=".nodequality${current_time}_$$"
work_dir="$work_name"
bench_os_url=""
bench_os_sha256=""
nexttrace_arch=""
nexttrace_sha256=""
raw_file_prefix="https://raw.githubusercontent.com/LoYuen/NodeQuality/main"
ipquality_script_url="$raw_file_prefix/ipquality/ip.sh"
ipquality_script_sha256="faeb4104ea72841dfd701e5a1b11df1c3b341f08825588aab8fb2c11c301f654"
netquality_script_url="$raw_file_prefix/netquality/net.sh"
netquality_script_sha256="a7464125b8f3cd9765236bcfee5ae036583c376898167ad11791b7e16696c229"
# 报告服务地址，可用环境变量 NQ_REPORT_API 换成自己部署的（见 worker/ 目录）
uploadAPI="${NQ_REPORT_API:-https://nq-report.luoyiuan.workers.dev/api/v1/record}"

case "$(uname -m)" in
    x86_64|amd64)
        bench_os_url="https://github.com/LloydAsp/NodeQuality/releases/download/v0.0.2/BenchOs.tar.gz"
        bench_os_sha256="5f844e73941c3623175c5cdc16b01db34c155d0d1bd9b0cf71f3d72e8b1148e1"
        nexttrace_arch="amd64"
        nexttrace_sha256="cffdcbbb4ed328b9a4e238dde9cb68d4263b3a5769f340d8a55a98fa8e99294c"
        ;;
    aarch64|arm64)
        bench_os_url="https://github.com/LloydAsp/NodeQuality/releases/download/v0.0.2/BenchOs-arm.tar.gz"
        bench_os_sha256="a4dd4e55b129157a02dab437b78e41b5797a7a79a0f0b7febdecab8eb2a312c7"
        nexttrace_arch="arm64"
        nexttrace_sha256="644d4994b2e949a8adc5b8a4bf9bcb77b1367d3b995d3a6370b671f0ed57fcf0"
        ;;
esac
header_script_sha256="02300022b97caee470fd1b0e5ef33840ed8011e75edcca9773157630b242227e"

header_info_filename=header_info.log
ip_quality_filename=ip_quality.log
ip_quality_json_filename=ip_quality.json
hardware_quality_filename=hardware_quality.log
hardware_quality_json_filename=hardware_quality.json
net_quality_filename=net_quality.log
net_quality_json_filename=net_quality.json
backroute_trace_filename=backroute_trace.log
backroute_trace_json_filename=backroute_trace.json
port_filename=port.log

lang="cn"
opt_ipv=""
opt_lang=""
err_code=0

declare -A LANG
# ===== English =====
LANG[en.err01]="Error: work_dir does not contain 'nodequality'!"
LANG[en.err02]="Error: Unsupported parameters!"
LANG[en.err03]="Error: the specified work_dir does not exist or is not readable/writable!"
LANG[en.cleanup]="Cleaning, please wait a moment."
LANG[en.clean_fail]="An unexpected situation occurred: the BenchOS directory mount was not cleaned up properly. For safety, please reboot and then delete this directory."
LANG[en.ask_hq]="Run HardwareQuality test? (Enter for default 'y', 'f' for fast mode, 'v' for all test details) [y/f/v/n]: "
LANG[en.ask_iq]="Run IPQuality test? (Enter for default 'y') [y/n]: "
LANG[en.ask_nq]="Run NetQuality test? (Enter for default 'y', 'l' for low-data mode) [y/l/n]: "
LANG[en.ask_bt]="Run Backroute Trace test? (Enter for default 'y') [y/n]: "
LANG[en.cleanup_before]="Clean Up before Installation"
LANG[en.loadbench]="Load BenchOs"
LANG[en.basicinfo]="Hardware Info"
LANG[en.run_hq]="Running Hardware Quality Test..."
LANG[en.run_iq]="Running IP Quality Test..."
LANG[en.run_nq]="Running Network Quality Test..."
LANG[en.run_bt]="Running Backroute Trace..."
LANG[en.cleanup_after]="Clean Up after Installation"
LANG[en.err_root]="Error: please run as root (mount/chroot required)."
LANG[en.err_arch]="Error: unsupported CPU architecture (only x86_64 and aarch64 are supported)."
LANG[en.err_tool]="Error: missing required command:"
LANG[en.err_disk]="Error: less than 2 GiB free disk space in the work directory."
LANG[en.err_noexec]="Error: the work directory is on a noexec filesystem; choose another with -D."
LANG[en.err_bench]="Error: failed to download or load BenchOS, aborting."
LANG[en.err_all_no]="All tests skipped, nothing to do."
LANG[en.report_link]="Report link:"
LANG[en.upload_fail_saved]="Report upload failed, result package saved to:"
LANG[en.upload_fail_nosave]="Report upload failed and the result package could not be saved."
LANG[en.dl_fail]="script download failed, skipping this test"
LANG[en.dl_bad]="script checksum mismatch, aborting this test"
# ===== Chinese =====
LANG[cn.err01]="错误：work_dir不包含'nodequality'！"
LANG[cn.err02]="错误：不支持的参数！"
LANG[cn.err03]="错误：指定的 work_dir 不存在，或不可读/不可写！"
LANG[cn.cleanup]="清理中，请稍后。"
LANG[cn.clean_fail]="出现了预料之外的情况，BenchOS目录的挂载未被清理干净，保险起见请重启后删除该目录。"
LANG[cn.ask_hq]="运行 HardwareQuality 测试？（回车默认 'y'，'f' 为快速模式，'v' 为深度模式）[y/f/v/n]："
LANG[cn.ask_iq]="运行 IPQuality 测试？（回车默认 'y'）[y/n]："
LANG[cn.ask_nq]="运行 NetQuality 测试？（回车默认 'y'，'l' 为低流量模式）[y/l/n]："
LANG[cn.ask_bt]="运行 回程路由追踪（Backroute Trace）测试？（回车默认 'y'）[y/n]："
LANG[cn.cleanup_before]="安装前清理"
LANG[cn.loadbench]="加载 BenchOs"
LANG[cn.basicinfo]="硬件信息"
LANG[cn.run_hq]="正在运行硬件质量测试..."
LANG[cn.run_iq]="正在运行 IP 质量测试..."
LANG[cn.run_nq]="正在运行网络质量测试..."
LANG[cn.run_bt]="正在运行回程路由追踪..."
LANG[cn.cleanup_after]="安装后清理"
LANG[cn.err_root]="错误：请用 root 运行（需要 mount/chroot 权限）。"
LANG[cn.err_arch]="错误：不支持的 CPU 架构（只支持 x86_64 和 aarch64）。"
LANG[cn.err_tool]="错误：缺少必需命令："
LANG[cn.err_disk]="错误：工作目录所在磁盘可用空间不足 2 GiB。"
LANG[cn.err_noexec]="错误：工作目录在 noexec 文件系统上，请用 -D 换一个目录。"
LANG[cn.err_bench]="错误：BenchOS 下载或加载失败，已中止。"
LANG[cn.err_all_no]="全部测试都跳过了，没有可做的事。"
LANG[cn.report_link]="报告链接："
LANG[cn.upload_fail_saved]="报告上传失败，结果包已保留："
LANG[cn.upload_fail_nosave]="报告上传失败，结果包也未能保留。"
LANG[cn.dl_fail]="脚本下载失败，跳过该项测试"
LANG[cn.dl_bad]="脚本校验失败，已中止该项测试"

function L(){
    local key="${lang}.${1}"
    echo "${LANG[$key]:-${LANG[en.$1]}}"
}


function start_ascii() {
    echo -e "\e[1;36m"
    cat <<'EOF'

███╗   ██╗ ██████╗ ██████╗ ███████╗ ██████╗ ██╗   ██╗ █████╗ ██╗     ██╗████████╗██╗   ██╗
████╗  ██║██╔═══██╗██╔══██╗██╔════╝██╔═══██╗██║   ██║██╔══██╗██║     ██║╚══██╔══╝╚██╗ ██╔╝
██╔██╗ ██║██║   ██║██║  ██║█████╗  ██║   ██║██║   ██║███████║██║     ██║   ██║    ╚████╔╝ 
██║╚██╗██║██║   ██║██║  ██║██╔══╝  ██║▄▄ ██║██║   ██║██╔══██║██║     ██║   ██║     ╚██╔╝  
██║ ╚████║╚██████╔╝██████╔╝███████╗╚██████╔╝╚██████╔╝██║  ██║███████╗██║   ██║      ██║   
╚═╝  ╚═══╝ ╚═════╝ ╚═════╝ ╚══════╝ ╚══▀▀═╝  ╚═════╝ ╚═╝  ╚═╝╚══════╝╚═╝   ╚═╝      ╚═╝   

EOF
    if [[ "$lang" == "en" ]]; then
        cat <<'EOF'
Benchmark script for server, collects basic hardware information, IP quality and network quality

The benchmark will be performed in a temporary system, and all traces will be deleted after that.
Therefore, it has no impact on the original environment and supports almost all linux systems.

Author: Lloyd@nodeseek.com (original), LoYuen (this fork)
Github: github.com/LoYuen/NodeQuality
Command: bash <(curl -fsSL https://raw.githubusercontent.com/LoYuen/NodeQuality/main/NodeQuality.sh)
EOF
    else
        cat <<'EOF'
网络服务器的专业测评脚本，检测硬件质量、IP质量和网络质量

脚本测试是纯净的，在临时系统中执行，之后所有的痕迹都会被删除
因此，它不会对原始环境产生任何影响，并且支持几乎所有 Linux 系统

作者：Lloyd@nodeseek.com（原版），LoYuen（本修改版）
仓库：github.com/LoYuen/NodeQuality
命令：bash <(curl -fsSL https://raw.githubusercontent.com/LoYuen/NodeQuality/main/NodeQuality.sh)
EOF
    fi
    echo -e "\033[0m"
}

function _red() {
    echo -e "\033[0;31m$1\033[0m"
}

function _yellow() {
    echo -e "\033[0;33m$1\033[0m"
}

function _blue() {
    echo -e "\033[0;36m$1\033[0m"
}

function _green() {
    echo -e "\033[0;32m$1\033[0m"
}

function _red_bold() {
    echo -e "\033[1;31m$1\033[0m"
}

function _yellow_bold() {
    echo -e "\033[1;33m$1\033[0m"
}

function _blue_bold() {
    echo -e "\033[1;36m$1\033[0m"
}

function _green_bold() {
    echo -e "\033[1;32m$1\033[0m"
}

function get_opts(){
    while getopts "D:d:46Ee" opt; do
        case $opt in
            4)
                if [[ "$opt_ipv" == "-6" ]]; then
                    opt_ipv=""
                else
                    opt_ipv="-4"
                fi
                ;;
            6)
                if [[ "$opt_ipv" == "-4" ]]; then
                    opt_ipv=""
                else
                    opt_ipv="-6"
                fi
                ;;
            D|d)
                local opt_dir="${OPTARG%/}"
                [[ -z "$opt_dir" ]] && opt_dir="/"
                if [[ ! -d "$opt_dir" || ! -r "$opt_dir" || ! -w "$opt_dir" ]]; then
                    echo "$(L err03)"
                    exit 1
                else
                    work_dir="${opt_dir}/${work_name}"
                fi
                ;;
            E|e)
                lang="en"
                opt_lang="-E"
                ;;
            \?)
                echo "$(L err02)"
                exit 1
                ;;
        esac
    done
    shift $((OPTIND - 1))
    if [[ $# -gt 0 ]]; then
        echo "$(L err02)"
        exit 1
    fi
}

# 纯 awk 去重连续相同的 ANSI 颜色/样式控制序列
# 支持：默认原地修改文件、-o 输出到指定文件、stdin 管道输入
dedup_ansi() {
  local file=""
  local out_file=""
  local literal_mode=0
  local has_out=0

  while [[ $# -gt 0 ]]; do
    case "$1" in
      -l|--literal)
        literal_mode=1
        shift
        ;;
      -o|--output)
        if [[ -z "${2:-}" ]]; then
          echo "错误: -o/--output 需要指定输出文件路径" >&2
          return 1
        fi
        out_file="$2"
        has_out=1
        shift 2
        ;;
      --output=*)
        out_file="${1#*=}"
        has_out=1
        shift
        ;;
      -h|--help)
        echo "用法: dedup_ansi [-l|--literal] [-o|--output <输出文件>] [输入文件]"
        echo ""
        echo "行为说明:"
        echo "  1. 传入 [输入文件] 且未指定 -o : 默认原地修改该文件"
        echo "  2. 指定 -o <输出文件>         : 结果写入指定文件（输入可为文件或 stdin）"
        echo "  3. 无 [输入文件] 且无 -o      : 从 stdin 读取并输出到 stdout"
        echo ""
        echo "选项:"
        echo "  -l, --literal       同时合并无 ESC 的纯文本字面量序列（如 [33m[33m -> [33m）"
        echo "  -o, --output <路径> 将结果写入指定文件（不修改原输入文件）"
        echo "  -h, --help          显示帮助信息"
        return 0
        ;;
      --)
        shift
        if [[ $# -gt 0 && -z "$file" ]]; then
          file="$1"
          shift
        fi
        break
        ;;
      -*)
        echo "未知参数: $1" >&2
        return 1
        ;;
      *)
        if [[ -z "$file" ]]; then
          file="$1"
        else
          echo "错误: 多余的参数 '$1'" >&2
          return 1
        fi
        shift
        ;;
    esac
  done

  # 核心纯 awk 过滤器（从 stdin 读取，写入 stdout）
  _dedup_ansi_awk() {
    awk -v lit="$literal_mode" '
      BEGIN {
        prev_seq = ""
      }
      {
        line = $0
        out = ""
        if (lit == 1) {
          pat = "(\033)?\\[[0-9;]*m"
        } else {
          pat = "\033\\[[0-9;]*m"
        }

        while (match(line, pat)) {
          pre = substr(line, 1, RSTART - 1)
          seq = substr(line, RSTART, RLENGTH)
          out = out pre
          if (seq != prev_seq) {
            out = out seq
            prev_seq = seq
          }
          line = substr(line, RSTART + RLENGTH)
        }
        print out line
      }
    '
  }

  # 情况 1：指定了输出文件 -o
  if [[ "$has_out" -eq 1 ]]; then
    if [[ -n "$file" ]]; then
      if [[ ! -f "$file" ]]; then
        echo "错误: 输入文件不存在 '$file'" >&2
        return 1
      fi
      _dedup_ansi_awk < "$file" > "$out_file" || return $?
    else
      if [[ -t 0 ]]; then
        echo "错误: 未提供输入文件，且标准输入为空" >&2
        return 1
      fi
      _dedup_ansi_awk > "$out_file" || return $?
    fi
    return 0
  fi

  # 情况 2：未指定 -o，且传入了文件 -> 默认原地修改
  if [[ -n "$file" ]]; then
    if [[ ! -f "$file" ]]; then
      echo "错误: 文件不存在 '$file'" >&2
      return 1
    fi

    local dir tmp rc
    dir="$(cd "$(dirname "$file")" && pwd)" || return 1
    tmp="$(mktemp "$dir/.dedup_ansi.XXXXXX")" || return 1

    _dedup_ansi_awk < "$file" > "$tmp"
    rc=$?
    if [[ $rc -ne 0 ]]; then
      rm -f -- "$tmp"
      return $rc
    fi

    if command -v chmod >/dev/null 2>&1 && command -v stat >/dev/null 2>&1; then
      local mode
      mode="$(stat -c '%a' "$file" 2>/dev/null || stat -f '%OLp' "$file" 2>/dev/null)"
      [[ -n "$mode" ]] && chmod "$mode" "$tmp" 2>/dev/null
    fi

    mv -f -- "$tmp" "$file"
    return $?
  fi

  # 情况 3：未指定 -o，也未传文件 -> 从 pipe/stdin 读取并输出到 stdout
  if [[ -t 0 ]]; then
    echo "错误: 请传入文件路径，或通过管道输入数据（使用 -h 查看帮助）" >&2
    return 1
  fi

  _dedup_ansi_awk
}

function work_dir_is_safe(){
    [[ "$work_dir" != "/" ]] || return 1
    case "$(basename -- "$work_dir")" in
        .nodequality*) return 0 ;;
        *) return 1 ;;
    esac
}

function is_valid_report_url(){
    [[ "$1" =~ ^https?://[^[:space:]]+$ ]]
}

function preflight(){
    if [[ "${BASH_VERSINFO[0]:-0}" -lt 4 ]]; then
        echo "Error: bash 4+ required."
        return 1
    fi
    if [[ "$EUID" -ne 0 ]]; then
        echo "$(L err_root)"
        return 1
    fi
    if [[ -z "$bench_os_url" ]]; then
        echo "$(L err_arch)"
        return 1
    fi
    local tool
    for tool in curl tar mount umount chroot base64 sha256sum awk; do
        if ! command -v "$tool" >/dev/null 2>&1; then
            echo "$(L err_tool) $tool"
            return 1
        fi
    done
}

function check_work_dir_space(){
    local avail_kb
    avail_kb="$(df -Pk "$work_dir" 2>/dev/null | awk 'NR==2 {print $4}')"
    if [[ "$avail_kb" =~ ^[0-9]+$ && "$avail_kb" -lt 2097152 ]]; then
        echo "$(L err_disk)"
        return 1
    fi
    if command -v findmnt >/dev/null 2>&1; then
        local opts
        opts="$(findmnt -no OPTIONS -T "$work_dir" 2>/dev/null)"
        case ",$opts," in
            *,noexec,*)
                echo "$(L err_noexec)"
                return 1
                ;;
        esac
    fi
}

function pre_init(){
    mkdir -p "$work_dir" || return 1
    cd "$work_dir" || return 1
    work_dir="$(pwd -P)"
}

function pre_cleanup(){
    # incase interupted last time
    clear_mount
    if mount | grep -q "nodequality$current_time"; then
        echo "$(L clean_fail)" >&2
        return 1
    fi
    if work_dir_is_safe; then
        rm -rf "${work_dir:?}"/*
    else
        echo "$(L err01)"
        return 1
    fi
}

function clear_mount(){
    swapoff "$work_dir/swap" 2>/dev/null

    umount "$work_dir/BenchOs/proc/" 2> /dev/null
    umount "$work_dir/BenchOs/sys/" 2> /dev/null
    umount -R "$work_dir/BenchOs/dev/" 2> /dev/null
}

function load_bench_os(){
    cd "$work_dir" || return 1
    rm -rf BenchOs

    if ! curl -fL# --retry 3 --connect-timeout 15 -o BenchOs.tar.gz "$bench_os_url"; then
        echo "$(L err_bench)" >&2
        return 1
    fi
    local actual
    actual="$(sha256sum BenchOs.tar.gz | awk '{print $1}')"
    if [[ "$actual" != "$bench_os_sha256" ]]; then
        echo "$(L err_bench)" >&2
        rm -f BenchOs.tar.gz
        return 1
    fi
    if ! tar -xzf BenchOs.tar.gz || [[ ! -d "$work_dir/BenchOs" ]]; then
        echo "$(L err_bench)" >&2
        return 1
    fi
    rm -f BenchOs.tar.gz
    cd "$work_dir/BenchOs" || return 1

    mount -t proc /proc proc/ || return 1
    mount --bind /sys sys/ || return 1
    mount --rbind /dev dev/ || return 1
    mount --make-rslave dev || return 1

    rm -f etc/resolv.conf 2>/dev/null
    cp /etc/resolv.conf etc/resolv.conf 2>/dev/null
}

function chroot_run(){
    chroot "$work_dir/BenchOs" /bin/bash -c "$*"
}

# 下载本仓库脚本到 BenchOS 里并验 sha256，$1=仓库内路径 $2=sha256 $3=目标文件名
function fetch_repo_script(){
    local dest="$work_dir/BenchOs/tmp/$3"
    [[ -f "$dest" ]] && return 0
    mkdir -p "$work_dir/BenchOs/tmp" || return 1
    if ! curl -fsSL --retry 3 --connect-timeout 15 "$raw_file_prefix/$1" -o "$dest.part"; then
        rm -f "$dest.part"
        return 1
    fi
    local actual
    actual="$(sha256sum "$dest.part" | awk '{print $1}')"
    if [[ "$actual" != "$2" ]]; then
        rm -f "$dest.part"
        return 2
    fi
    mv "$dest.part" "$dest"
}

function load_3rd_program(){
    local dest="$work_dir/BenchOs/usr/local/bin/nexttrace"
    mkdir -p "$work_dir/BenchOs/usr/local/bin" || return 1
    if ! curl -fsSL --retry 3 --connect-timeout 15 \
        "https://github.com/nxtrace/NTrace-core/releases/download/v1.3.7/nexttrace_linux_$nexttrace_arch" \
        -o "$dest.part"; then
        echo "nexttrace $(L dl_fail)" >&2
        rm -f "$dest.part"
        return 1
    fi
    local actual
    actual="$(sha256sum "$dest.part" | awk '{print $1}')"
    if [[ "$actual" != "$nexttrace_sha256" ]]; then
        echo "nexttrace $(L dl_bad)" >&2
        rm -f "$dest.part"
        return 1
    fi
    mv "$dest.part" "$dest"
    chmod u+x "$dest"
}

function run_header(){
    if fetch_repo_script "part/header.sh" "$header_script_sha256" "nodequality-header.sh"; then
        chroot_run bash /tmp/nodequality-header.sh
    else
        echo "header $(L dl_fail)" >&2
        return 1
    fi
}

function detect_virt() {
    if [[ -f /run/systemd/container ]]; then
        cat /run/systemd/container
        return
    fi
    if [[ -f /.dockerenv ]]; then
        echo docker
        return
    fi
    if [[ -f /run/.containerenv ]]; then
        echo podman
        return
    fi
    if grep -qa 'lxc' /proc/1/cgroup 2>/dev/null; then
        echo lxc
        return
    fi
    if grep -qa 'hypervisor' /proc/cpuinfo 2>/dev/null; then
        echo kvm
        return
    fi
    echo none
}

############ 以下内容为HQ预处理部分 ############
function detect_testdev_type(){
    local dev="$1"
    dev="$(readlink -f "$dev" 2>/dev/null)"
    if [[ "$dev" == /dev/md* ]]; then
        local lvl
        lvl=$(
            awk -v md="$(basename "$dev")" '
                $1 == md {
                    for (i=1;i<=NF;i++)
                        if ($i ~ /^raid[0-9]+$/) {
                            print toupper($i)
                            exit
                        }
                }
            ' /proc/mdstat
        )
        [[ -n "$lvl" ]] && echo "$lvl" || echo "RAID"
        return
    fi
    if [[ "$dev" == /dev/mapper/* || "$dev" == /dev/dm-* ]]; then
        echo "LVM"
        return
    fi
    if lsblk -no TYPE "$dev" 2>/dev/null | grep -qE 'disk|part'; then
        echo "DISK"
        return
    fi
    echo ""
}

function get_testdev_members_from_diskinfo(){
    local dev="$1"
    local i
    for ((i=1; i<=diskinfo[raid_count]; i++)); do
        if [[ "${diskinfo[raid$i.name]}" == "$dev" ]]; then
            echo "${diskinfo[raid$i.devs]}"
            return
        fi
    done
}

function get_testdev_mount_from_diskinfo(){
    local dev="$1"
    local i
    for ((i=1; i<=diskinfo[raid_count]; i++)); do
        if [[ "${diskinfo[raid$i.name]}" == "$dev" ]]; then
            echo "${diskinfo[raid$i.mount]}"
            return
        fi
    done
}

function get_md_mount(){
    local md="$1"
    local mp=""
    mp="$(findmnt -n -o TARGET "/dev/$md" 2>/dev/null)"
    [[ -n "$mp" ]] && { echo "$mp"; return; }
    mp="$(
        lsblk -o NAME,PKNAME,TYPE,MOUNTPOINT -r 2>/dev/null \
        | awk -v md="$md" '$2==md && $4!="" {print $4}' \
        | sort -u | paste -sd "," -
    )"
    [[ -n "$mp" ]] && echo "$mp"
}

function pre_fetch_info(){
    local virt_type="$(detect_virt)"
    declare -gA osinfo
    osinfo[proc]=$(ps -e 2>/dev/null | wc -l | tr -d ' ')
    if command -v loginctl >/dev/null 2>&1; then
        tmpuc="$(loginctl list-users 2>/dev/null | tail -n +2 | wc -l | tr -d ' ')"
        [[ "$tmpuc" =~ ^[0-9]+$ && "$tmpuc" -gt 0 ]] && osinfo[user]="$tmpuc"
    elif [[ "$(uname -s)" == "Darwin" ]]; then
        tmpuc="$(stat -f '%Su' /dev/console 2>/dev/null | wc -l | tr -d ' ')"
        [[ "$tmpuc" =~ ^[0-9]+$ && "$tmpuc" -gt 0 ]] && osinfo[user]="$tmpuc"
    else
        tmpuc="$(who 2>/dev/null | wc -l | tr -d ' ')"
        [[ "$tmpuc" =~ ^[0-9]+$ && "$tmpuc" -gt 0 ]] && osinfo[user]="$tmpuc"
    fi
    if [[ "${virt_type}" =~ ^(docker|podman|lxc|container)$ ]] && [[ "$(ps -p 1 -o comm= 2>/dev/null)" != "systemd" ]]; then
        osinfo[svcr]=""
        osinfo[svct]=""
    elif command -v systemctl >/dev/null 2>&1; then
        osinfo[svcr]=$(systemctl list-units --type=service --state=running 2>/dev/null | grep '\.service' | wc -l | tr -d ' ')
        osinfo[svct]=$(systemctl list-unit-files --type=service 2>/dev/null | grep '\.service' | wc -l | tr -d ' ')
    elif command -v rc-service >/dev/null 2>&1; then
        osinfo[svcr]=$(rc-service -r 2>/dev/null | wc -l | tr -d ' ')
        osinfo[svct]=$(rc-service -l 2>/dev/null | wc -l | tr -d ' ')
    elif [[ "$(uname -s)" == "Darwin" ]] && command -v launchctl >/dev/null 2>&1; then
        osinfo[svcr]=$(launchctl list 2>/dev/null | tail -n +2 | wc -l | tr -d ' ')
        osinfo[svct]="${osinfo[svcr]}"
    fi
    declare -gA meminfo
    case "${virt_type}" in
        kvm)
            if lsmod 2>/dev/null | grep -q '^virtio_balloon'; then
                meminfo[balloon]=1
            else
                meminfo[balloon]=0
            fi
            if [[ -r /sys/kernel/mm/ksm/run ]] && [[ "$(cat /sys/kernel/mm/ksm/run)" == "1" ]]; then
                meminfo[ksm]=1
            else
                meminfo[ksm]=0
            fi
            ;;
        lxc)
            meminfo[neighbor]=$(ls /sys/devices/virtual/block 2>/dev/null | grep -c '^dm')
            ;;
    esac
    declare -gA diskinfo
    local ridx=0
    if [[ -r /proc/mdstat ]]; then
        while read -r line; do
            if [[ "$line" =~ ^(md[0-9]+)[[:space:]]*:[[:space:]]*active[[:space:]]+([a-z0-9]+)[[:space:]]+(.*)$ ]]; then
                ((ridx++))
                local rname="${BASH_REMATCH[1]}"
                local rlevel="${BASH_REMATCH[2]}"
                local rdevs="${BASH_REMATCH[3]}"
                rlevel="${rlevel^^}"
                rdevs="$(awk '{for(i=1;i<=NF;i++) if ($i ~ /\[[0-9]+\]/) printf "%s ", $i}' <<<"$rdevs")"
                rdevs="${rdevs% }"
                diskinfo["raid$ridx.name"]="$rname"
                diskinfo["raid$ridx.level"]="$rlevel"
                diskinfo["raid$ridx.devs"]="$rdevs"
                diskinfo["raid$ridx.mount"]="$(get_md_mount "$rname")"
            fi
        done < /proc/mdstat
    fi
    diskinfo[raid_count]="$ridx"
    diskinfo[testdir]="${work_dir%/*}"
    diskinfo[testdev]=$(df --output=source "$work_dir" 2>/dev/null | awk 'NR==2')
    diskinfo[testdev_type]=$(detect_testdev_type "${diskinfo[testdev]}")
    diskinfo[testdev]="${diskinfo[testdev]#/dev/}"
    if [[ "${diskinfo[testdev_type]}" == RAID* ]]; then
        diskinfo[testdev_members]=$(get_testdev_members_from_diskinfo "${diskinfo[testdev]}")
        diskinfo[testdev_mount]=$(get_testdev_mount_from_diskinfo "${diskinfo[testdev]}")
    fi
}
############ 以上内容为HQ预处理部分 ############

function run_HardwareQuality(){
    local params=""
    [[ "$run_hardware_quality_test" =~ ^[Ff]$ ]] && params=" -F"
    [[ "$run_hardware_quality_test" =~ ^[Vv]$ ]] && params=" -V"
    pre_fetch_info # HQ预处理
    payload=$(declare -p osinfo meminfo diskinfo) # HQ预处理
    curl -fsSL --retry 3 --connect-timeout 15 https://Hardware.Check.Place | chroot_run "env NQENV=$(printf '%q' "$payload") bash -s -- $opt_lang $params -y -o /result/$hardware_quality_json_filename" # HQ预处理
    local pipe_status=("${PIPESTATUS[@]}")
    if [[ "${pipe_status[0]}" -ne 0 ]]; then
        echo "HardwareQuality $(L dl_fail)" >&2
        return 1
    fi
    # 原始语句为：chroot_run bash <(curl -Ls https://Hardware.Check.Place) $opt_lang -y -o /result/$hardware_quality_json_filename
}


function run_ip_quality(){
    # 用本仓库的 ip.sh（只修 Reddit 误报），下载后先验 sha256，对不上就不跑
    fetch_repo_script "ipquality/ip.sh" "$ipquality_script_sha256" "nodequality-ipquality.sh"
    local rc=$?
    if [[ "$rc" -ne 0 ]]; then
        [[ "$rc" -eq 2 ]] && echo "IPQuality $(L dl_bad)" >&2 || echo "IPQuality $(L dl_fail)" >&2
        return 1
    fi
    chroot_run bash /tmp/nodequality-ipquality.sh $opt_ipv $opt_lang -y -o /result/$ip_quality_json_filename
}

function fetch_netquality(){
    # 用本仓库的 net.sh（国内测速换 TcpQuality 节点），下载后先验 sha256
    fetch_repo_script "netquality/net.sh" "$netquality_script_sha256" "nodequality-netquality.sh"
    local rc=$?
    if [[ "$rc" -ne 0 ]]; then
        [[ "$rc" -eq 2 ]] && echo "NetQuality $(L dl_bad)" >&2 || echo "NetQuality $(L dl_fail)" >&2
        return 1
    fi
}

function run_net_quality(){
    local params=""
    [[ "$run_net_quality_test" =~ ^[Ll]$ ]] && params=" -L"
    fetch_netquality || return 1
    chroot_run bash /tmp/nodequality-netquality.sh $opt_ipv $opt_lang $params -y -o /result/$net_quality_json_filename
}

function run_net_trace(){
    fetch_netquality || return 1
    chroot_run bash /tmp/nodequality-netquality.sh $opt_ipv $opt_lang -R -n -S 123 -o /result/$backroute_trace_json_filename
}

function upload_result(){
    local f
    for f in "$result_directory"/*.log; do
        [[ -f "$f" ]] && dedup_ansi "$f"
    done

    local has_log=0
    for f in "$result_directory"/*.log; do
        [[ -f "$f" ]] && has_log=1
    done
    if [[ "$has_log" -eq 0 ]]; then
        echo "$(L upload_fail_nosave)" >&2
        return 1
    fi
    chroot_run zip -j - "/result/*" > "$work_dir/result.zip" || return 1
    if [[ ! -s "$work_dir/result.zip" ]]; then
        echo "$(L upload_fail_nosave)" >&2
        return 1
    fi

    local report_url="" attempt
    for attempt in 1 2 3; do
        report_url="$(base64 "$work_dir/result.zip" | curl -fsS --connect-timeout 10 --max-time 60 --data-binary @- "$uploadAPI")"
        report_url="${report_url//[$' 	
']/}"
        if is_valid_report_url "$report_url"; then
            break
        fi
        report_url=""
        [[ "$attempt" -lt 3 ]] && sleep 2
    done

    if [[ -n "$report_url" ]]; then
        echo
        echo "$(L report_link)$report_url"
        echo
        return 0
    fi

    # 上传失败也不丢结果：把结果包留到工作目录外，删临时目录时不会被清掉
    local saved="$(dirname "$work_dir")/nodequality-result-$(date +%Y%m%d%H%M%S)_$$.zip"
    if cp "$work_dir/result.zip" "$saved" 2>/dev/null; then
        echo "$(L upload_fail_saved)$saved" >&2
    else
        echo "$(L upload_fail_nosave)" >&2
    fi
    return 1
}

function post_cleanup(){
    chroot_run umount -R /dev &> /dev/null
    clear_mount

    post_check_mount || return 1

    rm -rf "${work_dir:?}/BenchOs"

    if work_dir_is_safe; then
        rm -rf "${work_dir:?}"/
    else
        echo "$(L err01)"
        return 1
    fi
}

function sig_cleanup(){
    local status="${1:-$?}"
    trap '' INT TERM SIGHUP EXIT
    local child
    for child in $(jobs -p); do
        kill "$child" 2>/dev/null
    done
    _green_bold "$(L cleanup)"
    post_cleanup || status=1
    exit "$status"
}

function post_check_mount(){
    if mount | grep -q "nodequality$current_time" ; then
        echo "$(L clean_fail)" | tee "$work_dir/error.log" >&2
        return 1
    fi
}


function ask_question(){
    local yellow='\033[1;33m'  # Set yellow color
    local reset='\033[0m'      # Reset to default color

    echo -en "${yellow}$(L ask_hq)${reset}"
    read -r run_hardware_quality_test
    run_hardware_quality_test=${run_hardware_quality_test:-y}

    echo -en "${yellow}$(L ask_iq)${reset}"
    read -r run_ip_quality_test
    run_ip_quality_test=${run_ip_quality_test:-y}

    echo -en "${yellow}$(L ask_nq)${reset}"
    read -r run_net_quality_test
    run_net_quality_test=${run_net_quality_test:-y}

    echo -en "${yellow}$(L ask_bt)${reset}"
    read -r run_net_trace_test
    run_net_trace_test=${run_net_trace_test:-y}

    local v
    for v in run_hardware_quality_test run_ip_quality_test run_net_quality_test run_net_trace_test; do
        local val="${!v}"
        val="${val//[[:space:]]/}"
        [[ "$val" =~ ^[Yy][Ee][Ss]$ ]] && val="y"
        [[ "$val" =~ ^[Nn][Oo]$ ]] && val="n"
        printf -v "$v" '%s' "$val"
    done
}

function main(){
    start_ascii

    preflight || exit 1

    ask_question
    if [[ ! "$run_hardware_quality_test" =~ ^[YyFfVv]$ && ! "$run_ip_quality_test" =~ ^[Yy]$ && \
          ! "$run_net_quality_test" =~ ^[YyLl]$ && ! "$run_net_trace_test" =~ ^[Yy]$ ]]; then
        echo "$(L err_all_no)"
        exit 0
    fi

    trap 'sig_cleanup 130' INT
    trap 'sig_cleanup 143' TERM
    trap 'sig_cleanup 129' SIGHUP
    trap 'sig_cleanup' EXIT

    _green_bold "$(L cleanup_before)"
    pre_init || return 1
    check_work_dir_space || return 1
    pre_cleanup || return 1
    _green_bold "$(L loadbench)"
    load_bench_os || return 1

    load_3rd_program

    _green_bold "$(L basicinfo)"

    result_directory="$work_dir/BenchOs/result"
    mkdir -p "$result_directory"
    run_header > "$result_directory/$header_info_filename"

    if [[ "$run_hardware_quality_test" =~ ^[YyFfVv]$ ]]; then
        _green_bold "$(L run_hq)"
        run_HardwareQuality | tee "$result_directory/$hardware_quality_filename"
    fi

    if [[ "$run_ip_quality_test" =~ ^[Yy]$ ]]; then
        _green_bold "$(L run_iq)"
        run_ip_quality | tee "$result_directory/$ip_quality_filename"
    fi

    if [[ "$run_net_quality_test" =~ ^[YyLl]$ ]]; then
        _green_bold "$(L run_nq)"
        run_net_quality | tee "$result_directory/$net_quality_filename"
    fi

    if [[ "$run_net_trace_test" =~ ^[Yy]$ ]]; then
        _green_bold "$(L run_bt)"
        run_net_trace | tee "$result_directory/$backroute_trace_filename"
    fi

    upload_result
    local status=$?
    trap '' INT TERM SIGHUP EXIT
    _green_bold "$(L cleanup_after)"
    post_cleanup || status=1
    exit "$status"
}

get_opts "$@"
main
