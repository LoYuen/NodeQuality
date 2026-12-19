import { test } from "node:test";
import assert from "node:assert/strict";
import { deflateRawSync } from "node:zlib";
import worker, {
  parseZip,
  validateEntries,
  decodeBase64,
  ansiToSvg,
  renderSectionSvg,
  buildNodeSeekMarkdown,
  buildGenericMarkdown,
  buildAnsiMarkdown,
} from "../src/index.js";

// 在测试里手工拼一个 ZIP，entries: [{ name, data: Buffer, deflate?: boolean }]
function buildZip(entries) {
  const locals = [];
  const centrals = [];
  let offset = 0;
  for (const entry of entries) {
    const name = Buffer.from(entry.name);
    const stored = entry.deflate ? deflateRawSync(entry.data) : entry.data;
    const method = entry.deflate ? 8 : 0;

    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(method, 8);
    local.writeUInt32LE(stored.length, 18);
    local.writeUInt32LE(entry.data.length, 22);
    local.writeUInt16LE(name.length, 26);
    locals.push(local, name, stored);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(method, 10);
    central.writeUInt32LE(stored.length, 20);
    central.writeUInt32LE(entry.data.length, 24);
    central.writeUInt16LE(name.length, 28);
    central.writeUInt32LE(offset, 42);
    centrals.push(central, name);

    offset += local.length + name.length + stored.length;
  }
  const centralSize = centrals.reduce((sum, b) => sum + b.length, 0);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralSize, 12);
  eocd.writeUInt32LE(offset, 16);
  return new Uint8Array(Buffer.concat([...locals, ...centrals, eocd]));
}

const ID = "0123456789abcdef0123456789abcdef";
const ORIGIN = "https://nq-report.example.workers.dev";

test("parseZip 解析 stored 条目", async () => {
  const zip = buildZip([
    { name: "header_info.log", data: Buffer.from("hello\n") },
    { name: "ip_quality.log", data: Buffer.from("world\n") },
  ]);
  const files = await parseZip(zip);
  assert.equal(files.size, 2);
  assert.equal(Buffer.from(files.get("header_info.log")).toString(), "hello\n");
  assert.equal(Buffer.from(files.get("ip_quality.log")).toString(), "world\n");
});

test("parseZip 解析 deflate 条目", async () => {
  const data = Buffer.from("网络质量报告\n".repeat(50));
  const zip = buildZip([{ name: "net_quality.log", data, deflate: true }]);
  const files = await parseZip(zip);
  assert.equal(Buffer.from(files.get("net_quality.log")).toString(), data.toString());
});

test("parseZip 拒绝无效数据", async () => {
  await assert.rejects(() => parseZip(new Uint8Array([1, 2, 3])));
  await assert.rejects(() => parseZip(new TextEncoder().encode("x".repeat(100))));
});

test("validateEntries 只放行白名单纯文件名", () => {
  validateEntries(["header_info.log", "ip_quality.json"]);
  assert.throws(() => validateEntries(["../evil.log"]));
  assert.throws(() => validateEntries(["sub/ip_quality.log"]));
  assert.throws(() => validateEntries(["evil.sh"]));
});

test("decodeBase64 容忍换行", () => {
  const bytes = decodeBase64("aGVs\nbG8=\n");
  assert.equal(Buffer.from(bytes).toString(), "hello");
  assert.throws(() => decodeBase64("!!!"));
});

test("ansiToSvg 转义 XML 并应用颜色", () => {
  const svg = ansiToSvg("\x1b[36m标题 <b> & \"x\"\x1b[0m 普通\n\x1b[1;42m 解锁 \x1b[0m");
  assert.ok(svg.startsWith("<svg"));
  assert.ok(svg.includes("&lt;b&gt; &amp; &quot;x&quot;"));
  assert.ok(!svg.includes("<b>"));
  assert.ok(svg.includes('fill="#12a594"')); // 36 青色
  assert.ok(svg.includes('fill="#46a758"')); // 42 绿色背景
  assert.ok(svg.includes('font-weight="700"'));
});

test("ansiToSvg 中文按双宽计算", () => {
  const widthOf = (svg) => Number(/width="(\d+)"/.exec(svg)[1]);
  const ascii = widthOf(ansiToSvg("abcdabcd"));
  const cjk = widthOf(ansiToSvg("中文中文中文"));
  assert.ok(cjk > ascii, `中文宽度 ${cjk} 应大于英文 ${ascii}`);
  // 6 个汉字 = 12 格，12 个字母也是 12 格，宽度应相同
  assert.equal(widthOf(ansiToSvg("中文中文中文")), widthOf(ansiToSvg("abcdefghijkl")));
});

test("ansiToSvg 处理进度条覆盖行和空内容", () => {
  const svg = ansiToSvg("进度 10%\r进度 100%\n完成");
  assert.ok(svg.includes("进度 100%"));
  assert.ok(!svg.includes("进度 10%"));
  assert.ok(ansiToSvg("").includes("暂无数据"));
  assert.ok(ansiToSvg(null).includes("暂无数据"));
});

test("缺失章节返回占位 SVG 而不是报错", () => {
  const logs = new Map([["ip_quality.log", "IP 报告"]]);
  const svg = renderSectionSvg(logs, "routes");
  assert.ok(svg.startsWith("<svg"));
  assert.ok(svg.includes("暂无数据"));
});

test("NodeSeek 格式 tabs 闭合且包含四张图", () => {
  const md = buildNodeSeekMarkdown(ORIGIN, ID);
  assert.ok(md.startsWith(":::: tabs"));
  assert.equal(md.match(/^::: tab-item /gm).length, 4);
  assert.equal(md.match(/^:::$/gm).length, 4);
  assert.ok(md.includes("\n::::\n"));
  for (const key of ["hardware", "ip", "network", "routes"]) {
    assert.ok(md.includes(`${ORIGIN}/r/${ID}/svg/${key}.svg`), key);
  }
  assert.ok(md.includes(`报告链接：${ORIGIN}/r/${ID}`));
});

test("通用 Markdown 包含四张图和报告链接", () => {
  const md = buildGenericMarkdown(ORIGIN, ID);
  assert.equal(md.match(/^### /gm).length, 4);
  for (const key of ["hardware", "ip", "network", "routes"]) {
    assert.ok(md.includes(`![`), key);
    assert.ok(md.includes(`${ORIGIN}/r/${ID}/svg/${key}.svg`), key);
  }
  assert.ok(md.includes(`报告链接：${ORIGIN}/r/${ID}`));
});

test("ANSI 格式保留原始日志", () => {
  const logs = new Map([
    ["header_info.log", "头部"],
    ["hardware_quality.log", "\x1b[32m硬件\x1b[0m"],
    ["ip_quality.log", "IP"],
  ]);
  const md = buildAnsiMarkdown(ORIGIN, ID, logs);
  assert.equal(md.match(/```ansi/g).length, 4);
  assert.ok(md.includes("头部"));
  assert.ok(md.includes("\x1b[32m硬件\x1b[0m"));
  assert.ok(md.includes("暂无数据")); // 网络和回程缺失
});

// 用内存 KV 模拟完整请求流程
function fakeEnv() {
  const store = new Map();
  return {
    REPORTS: {
      async get(key) {
        return store.get(key) ?? null;
      },
      async put(key, value) {
        store.set(key, value);
      },
    },
  };
}

test("完整流程：上传、报告页、SVG、健康检查", async () => {
  const env = fakeEnv();

  const health = await worker.fetch(new Request(`${ORIGIN}/health`), env);
  assert.deepEqual(await health.json(), { ok: true });

  const zip = buildZip([
    { name: "header_info.log", data: Buffer.from("基本信息\n"), deflate: true },
    { name: "hardware_quality.log", data: Buffer.from("\x1b[36mCPU\x1b[0m AMD\n") },
    { name: "ip_quality.log", data: Buffer.from("IP 质量\n") },
  ]);
  const upload = await worker.fetch(
    new Request(`${ORIGIN}/api/v1/record`, {
      method: "POST",
      body: Buffer.from(zip).toString("base64"),
    }),
    env,
  );
  assert.equal(upload.status, 200);
  const reportUrl = await upload.text();
  assert.match(reportUrl, new RegExp(`^${ORIGIN}/r/[0-9a-f]{32}$`));

  const page = await worker.fetch(new Request(reportUrl), env);
  assert.equal(page.status, 200);
  const html = await page.text();
  assert.ok(html.includes("复制 NodeSeek 格式"));
  assert.ok(html.includes("/svg/hardware.svg"));

  const svg = await worker.fetch(new Request(`${reportUrl}/svg/hardware.svg`), env);
  assert.equal(svg.status, 200);
  assert.match(svg.headers.get("content-type"), /image\/svg\+xml/);
  assert.match(svg.headers.get("cache-control"), /immutable/);
  const svgText = await svg.text();
  assert.ok(svgText.includes("基本信息"));
  assert.ok(svgText.includes("CPU"));

  // 缺失的回程路由章节也返回占位图，不 404
  const missing = await worker.fetch(new Request(`${reportUrl}/svg/routes.svg`), env);
  assert.equal(missing.status, 200);
  assert.ok((await missing.text()).includes("暂无数据"));

  // 报告 id 本身不存在才 404
  const notFound = await worker.fetch(
    new Request(`${ORIGIN}/r/${"f".repeat(32)}/svg/ip.svg`),
    env,
  );
  assert.equal(notFound.status, 404);
});

test("上传拒绝白名单外的文件", async () => {
  const env = fakeEnv();
  const zip = buildZip([{ name: "evil.sh", data: Buffer.from("rm -rf /") }]);
  const res = await worker.fetch(
    new Request(`${ORIGIN}/api/v1/record`, {
      method: "POST",
      body: Buffer.from(zip).toString("base64"),
    }),
    env,
  );
  assert.equal(res.status, 400);
});
