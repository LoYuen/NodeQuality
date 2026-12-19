#!/bin/bash

HEADING_DATE="$(TZ='Asia/Shanghai' date +'%Y-%m-%d %H:%M:%S CST')"
echo -ne "\e[0;36m"
cat <<-EOF
########################################################################
                        NodeQuality 修改版
                   https://github.com/LoYuen/NodeQuality
        报告时间：$HEADING_DATE  脚本版本：v0.0.2（基于 LloydAsp/NodeQuality 修改）
########################################################################
EOF
echo -ne "\033[0m"
