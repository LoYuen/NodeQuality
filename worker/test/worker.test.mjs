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

function crc32(buf) {
  let crc = -1;
  for (const byte of buf) {
    crc ^= byte;
    for (let k = 0; k < 8; k++) crc = crc & 1 ? (crc >>> 1) ^ 0xedb88320 : crc >>> 1;
  }
  return (crc ^ -1) >>> 0;
}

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
    local.writeUInt32LE(crc32(entry.data), 14);
    local.writeUInt32LE(stored.length, 18);
    local.writeUInt32LE(entry.data.length, 22);
    local.writeUInt16LE(name.length, 26);
    locals.push(local, name, stored);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(method, 10);
    central.writeUInt32LE(crc32(entry.data), 16);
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
  const env = {
    putCount: 0,
    REPORTS: {
      async get(key) {
        return store.get(key) ?? null;
      },
      async put(key, value) {
        env.putCount++;
        store.set(key, value);
      },
    },
  };
  return env;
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

test("parseZip 拒绝 CRC 不符和重名条目", async () => {
  const zip = buildZip([{ name: "ip_quality.log", data: Buffer.from("hello") }]);
  const corrupted = new Uint8Array(zip);
  corrupted[44] ^= 0xff; // 改掉本地数据区一个字节
  await assert.rejects(() => parseZip(corrupted), /校验失败/);

  const dup = buildZip([
    { name: "ip_quality.log", data: Buffer.from("a") },
    { name: "ip_quality.log", data: Buffer.from("b") },
  ]);
  await assert.rejects(() => parseZip(dup), /重名/);
});

test("validateEntries 要求至少一份非空日志", () => {
  const onlyJson = new Map([["ip_quality.json", new TextEncoder().encode("{}")]]);
  assert.throws(() => validateEntries(onlyJson), /没有日志/);
  const emptyLog = new Map([["ip_quality.log", new TextEncoder().encode("  \n")]]);
  assert.throws(() => validateEntries(emptyLog), /没有日志/);
});

test("ansiToSvg 处理冒号真彩色、制表符和无效 XML 字符", () => {
  const svg = ansiToSvg("\x1b[38:2::255:0:0m红\x1b[0m a\tb \uFFFE\u0007完");
  assert.ok(svg.includes('fill="rgb(255,0,0)"'));
  assert.ok(!svg.includes("[38:2"));
  assert.ok(!svg.includes("\uFFFE"));
  // "红 a" 后制表符补到 8 格：红=2、空格=1、a=1，补 4 个空格
  assert.ok(svg.includes("a    b"));
});

test("ansiToSvg 超长日志截断而不是无限渲染", () => {
  const many = Array.from({ length: 6000 }, (_, i) => `line ${i}`).join("\n");
  const svg = ansiToSvg(many);
  assert.ok(svg.includes("已截断"));
  assert.ok(!svg.includes("line 5999"));
  const height = Number(/height="(\d+)"/.exec(svg)[1]);
  assert.ok(height < 5010 * 20 + 100);
});

test("ANSI 复制围栏不被日志里的反引号冲破", () => {
  const logs = new Map([["ip_quality.log", "before\n```\ninside\n```\nafter"]]);
  const md = buildAnsiMarkdown(ORIGIN, ID, logs);
  assert.ok(md.includes("````ansi"));
  assert.ok(md.includes("\n````\n"));
});

async function uploadSample(env, logText = "IP 质量\n") {
  const zip = buildZip([
    { name: "header_info.log", data: Buffer.from("基本信息\n") },
    { name: "ip_quality.log", data: Buffer.from(logText) },
  ]);
  const res = await worker.fetch(
    new Request(`${ORIGIN}/api/v1/record`, {
      method: "POST",
      body: Buffer.from(zip).toString("base64"),
    }),
    env,
  );
  assert.equal(res.status, 200);
  return res.text();
}

test("相同报告重复上传返回同一链接且只写一次 KV", async () => {
  const env = fakeEnv();
  const first = await uploadSample(env);
  const second = await uploadSample(env);
  assert.equal(first, second);
  assert.equal(env.putCount, 1);
  const other = await uploadSample(env, "另一份 IP 质量\n");
  assert.notEqual(other, first);
  assert.equal(env.putCount, 2);
});

test("HEAD、OPTIONS、405 与尾斜杠重定向", async () => {
  const env = fakeEnv();
  const reportUrl = await uploadSample(env);

  const head = await worker.fetch(new Request(reportUrl, { method: "HEAD" }), env);
  assert.equal(head.status, 200);
  assert.equal(await head.text(), "");

  const headSvg = await worker.fetch(
    new Request(`${reportUrl}/svg/ip.svg`, { method: "HEAD" }),
    env,
  );
  assert.equal(headSvg.status, 200);
  assert.match(headSvg.headers.get("content-type"), /image\/svg\+xml/);

  const options = await worker.fetch(new Request(reportUrl, { method: "OPTIONS" }), env);
  assert.equal(options.status, 204);

  const post = await worker.fetch(new Request(reportUrl, { method: "POST" }), env);
  assert.equal(post.status, 405);
  assert.match(post.headers.get("allow"), /GET/);

  const slash = await worker.fetch(new Request(`${reportUrl}/`), env);
  assert.equal(slash.status, 308);
  assert.equal(slash.headers.get("location"), new URL(reportUrl).pathname);
});

test("SVG 带 ETag 与安全头，If-None-Match 返回 304", async () => {
  const env = fakeEnv();
  const reportUrl = await uploadSample(env);
  const svg = await worker.fetch(new Request(`${reportUrl}/svg/ip.svg`), env);
  const etag = svg.headers.get("etag");
  assert.ok(etag);
  assert.match(svg.headers.get("content-security-policy"), /sandbox/);
  assert.equal(svg.headers.get("x-content-type-options"), "nosniff");
  assert.match(svg.headers.get("x-robots-tag"), /noindex/);

  const cached = await worker.fetch(
    new Request(`${reportUrl}/svg/ip.svg`, { headers: { "if-none-match": etag } }),
    env,
  );
  assert.equal(cached.status, 304);
});

test("报告页带 CSP，日志里的脚本标签不会逃逸", async () => {
  const env = fakeEnv();
  const reportUrl = await uploadSample(env, "</script><script>alert(1)</script>\n");
  const page = await worker.fetch(new Request(reportUrl), env);
  assert.match(page.headers.get("content-security-policy"), /default-src 'none'/);
  const html = await page.text();
  assert.ok(!html.includes("</script><script>alert(1)"));
  assert.ok(html.includes("\\u003c/script>"));
});

test("不存在的报告按 Accept 返回 HTML 或纯文本 404", async () => {
  const env = fakeEnv();
  const missing = `${ORIGIN}/r/${"e".repeat(32)}`;
  const html = await worker.fetch(
    new Request(missing, { headers: { accept: "text/html" } }),
    env,
  );
  assert.equal(html.status, 404);
  assert.match(html.headers.get("content-type"), /text\/html/);
  assert.ok((await html.text()).includes("报告不存在"));

  const plain = await worker.fetch(new Request(missing), env);
  assert.equal(plain.status, 404);
  assert.match(plain.headers.get("content-type"), /text\/plain/);
});

test("超大请求体在解码前被拒绝", async () => {
  const env = fakeEnv();
  const res = await worker.fetch(
    new Request(`${ORIGIN}/api/v1/record`, {
      method: "POST",
      body: "A".repeat(5 * 1024 * 1024),
    }),
    env,
  );
  assert.equal(res.status, 413);
});

test("健康检查在 KV 未绑定时返回 503", async () => {
  const res = await worker.fetch(new Request(`${ORIGIN}/health`), {});
  assert.equal(res.status, 503);
  assert.deepEqual(await res.json(), { ok: false });
});

test("上传限速：同一 IP 一小时超过 30 次返回 429", async () => {
  const store = new Map();
  globalThis.caches = {
    default: {
      async match(req) {
        const value = store.get(req.url);
        return value === undefined ? undefined : new Response(value);
      },
      async put(req, res) {
        store.set(req.url, await res.text());
      },
    },
  };
  try {
    const env = fakeEnv();
    const zip = buildZip([{ name: "ip_quality.log", data: Buffer.from("x\n") }]);
    const body = Buffer.from(zip).toString("base64");
    let lastStatus = 0;
    for (let i = 0; i < 31; i++) {
      const res = await worker.fetch(
        new Request(`${ORIGIN}/api/v1/record`, {
          method: "POST",
          body,
          headers: { "cf-connecting-ip": "203.0.113.9" },
        }),
        env,
      );
      lastStatus = res.status;
    }
    assert.equal(lastStatus, 429);
    // 换一个 IP 不受影响
    const other = await worker.fetch(
      new Request(`${ORIGIN}/api/v1/record`, {
        method: "POST",
        body,
        headers: { "cf-connecting-ip": "203.0.113.10" },
      }),
      env,
    );
    assert.equal(other.status, 200);
  } finally {
    delete globalThis.caches;
  }
});
