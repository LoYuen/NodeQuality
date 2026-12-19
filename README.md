# NodeQuality（修改版）

在沙箱环境中运行 VPS 测试脚本，并排版测试结果。

这是 [LloydAsp/NodeQuality](https://github.com/LloydAsp/NodeQuality) 的非官方修改版，测试本身和原版一样：硬件质量、IP 质量、网络质量、回程路由，在临时系统 BenchOS 里跑，测完自动清理，不留痕迹。

改动都是冲着原版报告导出和检测误报的问题去的：

- **报告不再截图传图床。** 原版复制时要在浏览器里现场截图，再传到第三方图床，经常传失败，复制出来就是 404，还特别慢。这个版本把原始报告上传到自建的报告服务（代码在 `worker/` 目录），图片打开时按需渲染成 SVG，复制是瞬间完成的，不会丢图。
- **Reddit 不再误报“屏蔽”。** IP 质量用的是本仓库 `ipquality/ip.sh`，基于 [xykt/IPQuality](https://github.com/xykt/IPQuality)，只改了 Reddit 检测：先走 TLS 1.3、失败重试、只有 Reddit 明确返回封锁页面才报“屏蔽”，其余情况报“失败”。赞助和统计保持原样。脚本下载后会先验 sha256，对不上不运行。
- **国内测速不再全是 ERROR。** 网络质量用的是本仓库 `netquality/net.sh`，基于 [xykt/NetQuality](https://github.com/xykt/NetQuality)，只改了国内测速：换成 [TcpQuality](https://github.com/ibsgss/TcpQuality) 的三网单线程节点（北京/上海/广东 × 电信/联通/移动），失败的节点显示 `-`，不再刷 ERROR。低数据模式（选 `l`）会跳过测速，报告里会明说已跳过，不会整节消失。赞助和统计保持原样，脚本下载后同样先验 sha256。
- **上传失败不丢结果。** 报告上传重试 3 次，还失败就把结果包留在当前目录，并告诉你路径；跑成功退出码是 0（原版一直是 1）。

## 使用

```bash
bash <(curl -fsSL https://raw.githubusercontent.com/LoYuen/NodeQuality/main/NodeQuality.sh)
```

需要 root 运行，当前目录至少留 2GB 空闲空间（临时系统约 312MB）。测完会给出报告链接。打开链接，点按钮就能复制 NodeSeek 格式、通用 Markdown 或 ANSI 文本格式，直接粘贴发帖，不用等导出。

注意：报告里包含服务器 IP 等测试信息，链接谁拿到谁能看，发帖前想清楚。默认报告上传到维护者的报告服务；不想用别人的服务，可以自己部署一份（见下），然后这样运行：

```bash
NQ_REPORT_API=https://你的报告服务/api/v1/record bash <(curl -fsSL https://raw.githubusercontent.com/LoYuen/NodeQuality/main/NodeQuality.sh)
```

## 自己部署报告服务

报告服务是一个 Cloudflare Worker，代码在 `worker/`，需要绑定一个 KV 命名空间 `REPORTS` 存报告。

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/LoYuen/NodeQuality/tree/main/worker)

也可以手动部署：

```bash
cd worker
npx wrangler deploy   # KV 命名空间会自动创建，不用提前建
```

部署好后把 `NQ_REPORT_API` 换成你自己的地址即可。

## 说明

- 硬件质量仍调用 xykt 的原版脚本（Check.Place），和原版 NodeQuality 一致。
- BenchOS 仍用原版发布的镜像。
- 本仓库按 AGPL-3.0 发布（见 `LICENSE`）；`ipquality/`、`netquality/` 目录按 xykt 的 XYCS-1.0 发布（见各自的 `LICENSE`）。
- 感谢 LloydAsp、xykt 和 ibsgss 的原版项目。
