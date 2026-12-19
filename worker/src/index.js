// NodeQuality 报告服务
// 脚本把测试结果打包成 ZIP 上传到这里，报告页按需把 ANSI 日志渲染成 SVG。
// 复制时只是拼一段文字，不用在浏览器里截图，也不用传第三方图床。

export const SECTIONS = [
  { key: "hardware", title: "基本信息", icon: "💻", logs: ["header_info.log", "hardware_quality.log"] },
  { key: "ip", title: "IP 质量", icon: "🎬", logs: ["ip_quality.log"] },
  { key: "network", title: "网络质量", icon: "🌐", logs: ["net_quality.log"] },
  { key: "routes", title: "回程路由", icon: "📍", logs: ["backroute_trace.log"] },
];

const ALLOWED_ENTRIES = new Set([
  "header_info.log",
  "hardware_quality.log",
  "ip_quality.log",
  "net_quality.log",
  "backroute_trace.log",
  "hardware_quality.json",
  "ip_quality.json",
  "net_quality.json",
  "backroute_trace.json",
]);

const MAX_ZIP_BYTES = 3 * 1024 * 1024;
const MAX_UNCOMPRESSED_BYTES = 16 * 1024 * 1024;
const ID_PATTERN = /^[0-9a-f]{32}$/;

// ---------- ZIP 解析（只支持 stored 和 deflate） ----------

function findEndOfCentralDirectory(bytes) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  // EOCD 至少 22 字节，注释最长 65535 字节，从尾部往前找签名
  const minPos = Math.max(0, bytes.length - 22 - 65535);
  for (let i = bytes.length - 22; i >= minPos; i--) {
    if (view.getUint32(i, true) === 0x06054b50) return i;
  }
  return -1;
}

async function inflateRaw(data) {
  const stream = new DecompressionStream("deflate-raw");
  const decompressed = new Response(
    new Blob([data]).stream().pipeThrough(stream),
  );
  return new Uint8Array(await decompressed.arrayBuffer());
}

// 返回 Map<文件名, Uint8Array>，格式不对直接抛错
export async function parseZip(bytes) {
  if (!(bytes instanceof Uint8Array) || bytes.length < 22) {
    throw new Error("不是有效的 ZIP 文件");
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const eocd = findEndOfCentralDirectory(bytes);
  if (eocd < 0) throw new Error("不是有效的 ZIP 文件");

  const entryCount = view.getUint16(eocd + 10, true);
  let pos = view.getUint32(eocd + 16, true);
  const decoder = new TextDecoder();
  const files = new Map();
  let totalSize = 0;

  for (let n = 0; n < entryCount; n++) {
    if (pos + 46 > bytes.length || view.getUint32(pos, true) !== 0x02014b50) {
      throw new Error("ZIP 中央目录损坏");
    }
    const method = view.getUint16(pos + 10, true);
    const compressedSize = view.getUint32(pos + 20, true);
    const uncompressedSize = view.getUint32(pos + 24, true);
    const nameLength = view.getUint16(pos + 28, true);
    const extraLength = view.getUint16(pos + 30, true);
    const commentLength = view.getUint16(pos + 32, true);
    const localOffset = view.getUint32(pos + 42, true);
    const name = decoder.decode(bytes.subarray(pos + 46, pos + 46 + nameLength));
    pos += 46 + nameLength + extraLength + commentLength;

    totalSize += uncompressedSize;
    if (totalSize > MAX_UNCOMPRESSED_BYTES) {
      throw new Error("ZIP 解压后过大");
    }

    // 本地文件头：30 字节 + 文件名 + 扩展字段，之后才是数据
    if (localOffset + 30 > bytes.length || view.getUint32(localOffset, true) !== 0x04034b50) {
      throw new Error("ZIP 本地文件头损坏");
    }
    const localNameLength = view.getUint16(localOffset + 26, true);
    const localExtraLength = view.getUint16(localOffset + 28, true);
    const dataStart = localOffset + 30 + localNameLength + localExtraLength;
    const data = bytes.subarray(dataStart, dataStart + compressedSize);
    if (data.length !== compressedSize) throw new Error("ZIP 数据不完整");

    let content;
    if (method === 0) {
      content = new Uint8Array(data);
    } else if (method === 8) {
      content = await inflateRaw(data);
    } else {
      throw new Error(`不支持的 ZIP 压缩方式：${method}`);
    }
    if (content.length !== uncompressedSize) {
      throw new Error("ZIP 解压大小不一致");
    }
    files.set(name, content);
  }
  return files;
}

// 只接受白名单里的纯文件名，带路径的一律拒绝
export function validateEntries(names) {
  for (const name of names) {
    if (name.includes("/") || name.includes("\\") || name.includes("..")) {
      throw new Error(`不允许的路径：${name}`);
    }
    if (!ALLOWED_ENTRIES.has(name)) {
      throw new Error(`不允许的文件：${name}`);
    }
  }
}

export function decodeBase64(text) {
  const compact = String(text).replace(/\s+/g, "");
  if (!compact || !/^[A-Za-z0-9+/]+={0,2}$/.test(compact)) {
    throw new Error("不是有效的 base64");
  }
  const binary = atob(compact);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

// ---------- ANSI 日志转 SVG ----------

const PALETTE = [
  "#3f3f46", "#e5484d", "#46a758", "#f5d90a",
  "#3e9bff", "#d6409f", "#12a594", "#e4e4e7",
  "#71717a", "#ff6369", "#53d769", "#ffe629",
  "#62b0ff", "#e93d82", "#2dd4bf", "#ffffff",
];
const DEFAULT_FG = "#d4d4d8";
const DEFAULT_BG = "#0c0c0e";

function color256(n) {
  if (n < 16) return PALETTE[n];
  if (n >= 232) {
    const v = 8 + (n - 232) * 10;
    return `rgb(${v},${v},${v})`;
  }
  const c = n - 16;
  const channel = (v) => (v === 0 ? 0 : 55 + v * 40);
  return `rgb(${channel(Math.floor(c / 36))},${channel(Math.floor((c % 36) / 6))},${channel(c % 6)})`;
}

// 东亚宽字符按 2 格算，其余 1 格
export function charCells(ch) {
  const cp = ch.codePointAt(0);
  if (
    (cp >= 0x1100 && cp <= 0x115f) ||
    (cp >= 0x2e80 && cp <= 0xa4cf && cp !== 0x303f) ||
    (cp >= 0xac00 && cp <= 0xd7a3) ||
    (cp >= 0xf900 && cp <= 0xfaff) ||
    (cp >= 0xfe30 && cp <= 0xfe4f) ||
    (cp >= 0xff00 && cp <= 0xff60) ||
    (cp >= 0xffe0 && cp <= 0xffe6) ||
    (cp >= 0x1f300 && cp <= 0x1f9ff) ||
    (cp >= 0x20000 && cp <= 0x2fffd) ||
    (cp >= 0x30000 && cp <= 0x3fffd)
  ) {
    return 2;
  }
  return 1;
}

export function textCells(text) {
  let cells = 0;
  for (const ch of text) cells += charCells(ch);
  return cells;
}

function escapeXml(text) {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function defaultStyle() {
  return { fg: null, bg: null, bold: false, dim: false, italic: false, underline: false };
}

function applySgr(style, params) {
  const codes = params === "" ? [0] : params.split(";").map((s) => (s === "" ? 0 : Number(s)));
  for (let i = 0; i < codes.length; i++) {
    const code = codes[i];
    if (code === 0) Object.assign(style, defaultStyle());
    else if (code === 1) style.bold = true;
    else if (code === 2) style.dim = true;
    else if (code === 3) style.italic = true;
    else if (code === 4) style.underline = true;
    else if (code === 22) { style.bold = false; style.dim = false; }
    else if (code === 23) style.italic = false;
    else if (code === 24) style.underline = false;
    else if (code >= 30 && code <= 37) style.fg = PALETTE[code - 30];
    else if (code === 39) style.fg = null;
    else if (code >= 40 && code <= 47) style.bg = PALETTE[code - 40];
    else if (code === 49) style.bg = null;
    else if (code >= 90 && code <= 97) style.fg = PALETTE[code - 90 + 8];
    else if (code >= 100 && code <= 107) style.bg = PALETTE[code - 100 + 8];
    else if ((code === 38 || code === 48) && codes[i + 1] === 5) {
      const color = color256(codes[i + 2] || 0);
      if (code === 38) style.fg = color; else style.bg = color;
      i += 2;
    } else if ((code === 38 || code === 48) && codes[i + 1] === 2) {
      const color = `rgb(${codes[i + 2] || 0},${codes[i + 3] || 0},${codes[i + 4] || 0})`;
      if (code === 38) style.fg = color; else style.bg = color;
      i += 4;
    }
  }
}

// 把一行 ANSI 文本拆成带样式的片段：[{ text, cells, style }]
function parseAnsiLine(line, style) {
  const spans = [];
  let current = "";
  const flush = () => {
    if (current) {
      spans.push({ text: current, cells: textCells(current), style: { ...style } });
      current = "";
    }
  };
  let i = 0;
  while (i < line.length) {
    const ch = line[i];
    if (ch === "\x1b" && line[i + 1] === "[") {
      const match = /^\x1b\[([0-9;?]*)([A-Za-z])/.exec(line.slice(i));
      if (match) {
        if (match[2] === "m") {
          flush();
          applySgr(style, match[1]);
        }
        i += match[0].length;
        continue;
      }
    }
    if (ch === "\x1b" && line[i + 1] === "]") {
      // OSC 序列，跳到 BEL 或 ST
      const end = line.indexOf("\x07", i);
      i = end === -1 ? line.length : end + 1;
      continue;
    }
    if (ch === "\t") {
      current += "    ";
      i++;
      continue;
    }
    if (ch >= " " || ch === "\u00a0") current += ch;
    i++;
  }
  flush();
  return spans;
}

export function ansiToSvg(text) {
  const raw = String(text ?? "").replace(/\r\n/g, "\n");
  // 进度条用 \r 覆盖同一行，只保留最后一次写入的内容
  const lines = raw.split("\n").map((line) => {
    const idx = line.lastIndexOf("\r");
    return idx === -1 ? line : line.slice(idx + 1);
  });
  while (lines.length && lines[lines.length - 1] === "") lines.pop();
  const hasData = lines.some((line) => line.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, "").trim() !== "");
  const displayLines = hasData ? lines : ["暂无数据"];

  const fontSize = 14;
  const charWidth = 8.4;
  const lineHeight = 20;
  const padding = 16;

  const style = defaultStyle();
  const parsed = displayLines.map((line) => parseAnsiLine(line, style));
  const maxCells = Math.max(10, ...parsed.map((spans) => spans.reduce((sum, s) => sum + s.cells, 0)));
  const width = Math.ceil(padding * 2 + maxCells * charWidth);
  const height = padding * 2 + parsed.length * lineHeight;

  const parts = [
    `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}">`,
    `<rect width="${width}" height="${height}" fill="${DEFAULT_BG}"/>`,
    `<g font-family="ui-monospace, SFMono-Regular, Menlo, Consolas, 'Noto Sans Mono CJK SC', 'Microsoft YaHei', monospace" font-size="${fontSize}">`,
  ];

  parsed.forEach((spans, row) => {
    const y = padding + row * lineHeight;
    const baseline = y + fontSize + 2;
    let cell = 0;
    for (const span of spans) {
      const x = padding + cell * charWidth;
      const spanWidth = span.cells * charWidth;
      if (span.style.bg) {
        parts.push(`<rect x="${x.toFixed(1)}" y="${y}" width="${spanWidth.toFixed(1)}" height="${lineHeight}" fill="${span.style.bg}"/>`);
      }
      if (span.text.trim() !== "" || span.style.underline) {
        const attrs = [
          `x="${x.toFixed(1)}"`,
          `y="${baseline}"`,
          `fill="${span.style.fg || DEFAULT_FG}"`,
          `textLength="${spanWidth.toFixed(1)}"`,
          `lengthAdjust="spacingAndGlyphs"`,
          `xml:space="preserve"`,
        ];
        if (span.style.bold) attrs.push(`font-weight="700"`);
        if (span.style.italic) attrs.push(`font-style="italic"`);
        if (span.style.underline) attrs.push(`text-decoration="underline"`);
        if (span.style.dim) attrs.push(`opacity="0.6"`);
        parts.push(`<text ${attrs.join(" ")}>${escapeXml(span.text)}</text>`);
      }
      cell += span.cells;
    }
  });

  parts.push("</g></svg>");
  return parts.join("\n");
}

// ---------- 报告内容与复制格式 ----------

// logs: Map<文件名, 文本> 或普通对象
export function sectionText(logs, sectionKey) {
  const section = SECTIONS.find((s) => s.key === sectionKey);
  if (!section) return "";
  const get = (name) => (logs instanceof Map ? logs.get(name) : logs[name]) || "";
  return section.logs.map(get).filter((t) => t.trim() !== "").join("\n");
}

export function renderSectionSvg(logs, sectionKey) {
  return ansiToSvg(sectionText(logs, sectionKey));
}

function svgUrl(origin, id, key) {
  return `${origin}/r/${id}/svg/${key}.svg`;
}

export function buildNodeSeekMarkdown(origin, id) {
  const lines = [":::: tabs"];
  for (const section of SECTIONS) {
    lines.push(`::: tab-item ${section.icon} ${section.title}`);
    lines.push(`![${section.title}](${svgUrl(origin, id, section.key)})`);
    lines.push(":::");
  }
  lines.push("::::");
  lines.push(`报告链接：${origin}/r/${id}`);
  return lines.join("\n");
}

export function buildGenericMarkdown(origin, id) {
  const lines = [];
  for (const section of SECTIONS) {
    lines.push(`### ${section.icon} ${section.title}`);
    lines.push(`![${section.title}](${svgUrl(origin, id, section.key)})`);
    lines.push("");
  }
  lines.push(`报告链接：${origin}/r/${id}`);
  return lines.join("\n");
}

export function buildAnsiMarkdown(origin, id, logs) {
  const lines = [];
  for (const section of SECTIONS) {
    lines.push(`${section.icon} ${section.title}`);
    lines.push("```ansi");
    lines.push(sectionText(logs, section.key) || "暂无数据");
    lines.push("```");
    lines.push("");
  }
  lines.push(`报告链接：${origin}/r/${id}`);
  return lines.join("\n");
}

// ---------- HTTP ----------

function randomId() {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  return [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("");
}

async function loadLogs(env, id) {
  const stored = await env.REPORTS.get(id, "arrayBuffer");
  if (!stored) return null;
  const files = await parseZip(new Uint8Array(stored));
  const decoder = new TextDecoder();
  const logs = new Map();
  for (const [name, content] of files) {
    if (name.endsWith(".log")) logs.set(name, decoder.decode(content));
  }
  return logs;
}

function reportPage(origin, id, logs) {
  const copyTexts = {
    nodeseek: buildNodeSeekMarkdown(origin, id),
    markdown: buildGenericMarkdown(origin, id),
    ansi: buildAnsiMarkdown(origin, id, logs),
  };
  const tabs = SECTIONS.map(
    (s, i) => `<button class="tab${i === 0 ? " active" : ""}" data-key="${s.key}">${s.icon} ${s.title}</button>`,
  ).join("");
  const panels = SECTIONS.map(
    (s, i) =>
      `<section class="panel${i === 0 ? " active" : ""}" id="panel-${s.key}">` +
      `<a href="/r/${id}/svg/${s.key}.svg" target="_blank" rel="noopener">` +
      `<img src="/r/${id}/svg/${s.key}.svg" alt="${s.title}" loading="${i === 0 ? "eager" : "lazy"}"></a></section>`,
  ).join("");

  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>NodeQuality 报告</title>
<style>
  * { box-sizing: border-box; }
  body { margin: 0; background: #09090b; color: #e4e4e7; font-family: system-ui, -apple-system, "PingFang SC", "Microsoft YaHei", sans-serif; }
  main { max-width: 980px; margin: 0 auto; padding: 20px 14px 40px; }
  h1 { font-size: 20px; margin: 4px 0 16px; }
  .tabs { display: flex; gap: 8px; flex-wrap: wrap; margin-bottom: 12px; }
  .tab { background: #18181b; color: #a1a1aa; border: 1px solid #27272a; border-radius: 999px; padding: 8px 16px; font-size: 15px; cursor: pointer; }
  .tab.active { background: #e4e4e7; color: #09090b; border-color: #e4e4e7; font-weight: 600; }
  .panel { display: none; overflow-x: auto; border: 1px solid #27272a; border-radius: 12px; background: #0c0c0e; }
  .panel.active { display: block; }
  .panel img { display: block; max-width: none; }
  .copy { display: flex; gap: 8px; flex-wrap: wrap; margin-top: 16px; }
  .copy button { flex: 1 1 160px; background: #2563eb; color: #fff; border: 0; border-radius: 10px; padding: 13px 10px; font-size: 15px; cursor: pointer; }
  .copy button:active { background: #1d4ed8; }
  #toast { position: fixed; left: 50%; bottom: 28px; transform: translateX(-50%); background: #e4e4e7; color: #09090b; padding: 10px 20px; border-radius: 999px; font-size: 15px; opacity: 0; pointer-events: none; transition: opacity .2s; }
  #toast.show { opacity: 1; }
  footer { margin-top: 20px; color: #71717a; font-size: 13px; }
  footer a { color: #a1a1aa; }
</style>
</head>
<body>
<main>
  <h1>NodeQuality 报告</h1>
  <nav class="tabs">${tabs}</nav>
  ${panels}
  <div class="copy">
    <button data-copy="nodeseek">复制 NodeSeek 格式</button>
    <button data-copy="markdown">复制 Markdown</button>
    <button data-copy="ansi">复制 ANSI 文本</button>
  </div>
  <footer>图片由报告数据实时渲染，复制后不会失效。点图片可查看原图。</footer>
</main>
<div id="toast">已复制</div>
<script>
  const texts = ${JSON.stringify(copyTexts).replace(/</g, "\\u003c")};
  document.querySelectorAll(".tab").forEach((btn) => {
    btn.addEventListener("click", () => {
      document.querySelectorAll(".tab").forEach((b) => b.classList.toggle("active", b === btn));
      document.querySelectorAll(".panel").forEach((p) => p.classList.toggle("active", p.id === "panel-" + btn.dataset.key));
    });
  });
  const toast = document.getElementById("toast");
  let toastTimer;
  function showToast(msg) {
    toast.textContent = msg;
    toast.classList.add("show");
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => toast.classList.remove("show"), 1600);
  }
  document.querySelectorAll("[data-copy]").forEach((btn) => {
    btn.addEventListener("click", async () => {
      const text = texts[btn.dataset.copy];
      try {
        await navigator.clipboard.writeText(text);
        showToast("已复制");
      } catch {
        const area = document.createElement("textarea");
        area.value = text;
        document.body.appendChild(area);
        area.select();
        document.execCommand("copy");
        area.remove();
        showToast("已复制");
      }
    });
  });
</script>
</body>
</html>`;
}

async function handleRequest(request, env) {
  const url = new URL(request.url);
  const origin = url.origin;

  if (url.pathname === "/health") {
    return Response.json({ ok: true });
  }

  if (url.pathname === "/api/v1/record" && request.method === "POST") {
    if (!env.REPORTS) return new Response("KV 未绑定", { status: 500 });
    let bytes;
    try {
      bytes = decodeBase64(await request.text());
    } catch {
      return new Response("数据格式不正确", { status: 400 });
    }
    if (bytes.length > MAX_ZIP_BYTES) {
      return new Response("报告过大", { status: 413 });
    }
    try {
      const files = await parseZip(bytes);
      validateEntries([...files.keys()]);
      if (files.size === 0) throw new Error("报告为空");
    } catch (err) {
      return new Response(err.message, { status: 400 });
    }
    const id = randomId();
    await env.REPORTS.put(id, bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength));
    return new Response(`${origin}/r/${id}`, {
      headers: { "content-type": "text/plain; charset=utf-8" },
    });
  }

  const svgMatch = /^\/r\/([0-9a-f]{32})\/svg\/(hardware|ip|network|routes)\.svg$/.exec(url.pathname);
  if (svgMatch && request.method === "GET") {
    const logs = await loadLogs(env, svgMatch[1]);
    if (!logs) return new Response("报告不存在", { status: 404 });
    return new Response(renderSectionSvg(logs, svgMatch[2]), {
      headers: {
        "content-type": "image/svg+xml; charset=utf-8",
        "cache-control": "public, max-age=31536000, immutable",
      },
    });
  }

  const pageMatch = /^\/r\/([0-9a-f]{32})$/.exec(url.pathname);
  if (pageMatch && request.method === "GET") {
    const logs = await loadLogs(env, pageMatch[1]);
    if (!logs) return new Response("报告不存在", { status: 404 });
    return new Response(reportPage(origin, pageMatch[1], logs), {
      headers: {
        "content-type": "text/html; charset=utf-8",
        "cache-control": "public, max-age=3600",
      },
    });
  }

  if (url.pathname === "/") {
    return new Response("NodeQuality 报告服务运行中", {
      headers: { "content-type": "text/plain; charset=utf-8" },
    });
  }

  return new Response("不存在", { status: 404 });
}

export default {
  fetch(request, env) {
    return handleRequest(request, env);
  },
};
