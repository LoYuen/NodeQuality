// NodeQuality 报告服务
// 脚本把测试结果打包成 ZIP 上传到这里，报告页按需把 ANSI 日志渲染成 SVG。
// 复制时只是拼一段文字，不用在浏览器里截图，也不用传第三方图床。
//
// 报告不设过期时间：用户把链接发到论坛后要长期能打开。防滥用靠上传限速、
// 相同内容去重和大小上限，而不是靠删旧报告。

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
// base64 文本比 ZIP 本身大 4/3，脚本还会每 76 字符换行，多留一点余量
const MAX_BODY_BYTES = Math.ceil((MAX_ZIP_BYTES * 4) / 3) + 64 * 1024;
const MAX_UNCOMPRESSED_BYTES = 8 * 1024 * 1024;
const MAX_ENTRIES = 32;
// 渲染上限：真实报告每个章节几百行、每行约 120 格，超出部分截断防止恶意日志拖垮渲染
const MAX_RENDER_LINES = 5000;
const MAX_RENDER_CELLS = 500;

// ---------- ZIP 解析（只支持 stored 和 deflate） ----------

const CRC_TABLE = (() => {
  const table = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c;
  }
  return table;
})();

function crc32(bytes) {
  let crc = -1;
  for (let i = 0; i < bytes.length; i++) {
    crc = (crc >>> 8) ^ CRC_TABLE[(crc ^ bytes[i]) & 0xff];
  }
  return (crc ^ -1) >>> 0;
}

function findEndOfCentralDirectory(bytes) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  // EOCD 至少 22 字节，注释最长 65535 字节，从尾部往前找签名；
  // 注释长度必须正好对上文件尾，避免把注释里伪造的签名当成真 EOCD
  const minPos = Math.max(0, bytes.length - 22 - 65535);
  for (let i = bytes.length - 22; i >= minPos; i--) {
    if (view.getUint32(i, true) !== 0x06054b50) continue;
    if (i + 22 + view.getUint16(i + 20, true) === bytes.length) return i;
  }
  return -1;
}

// 流式解压并限长：头部声明的解压大小可以造假，不能先全解出来再检查
async function inflateRawCapped(data, limit) {
  const stream = new DecompressionStream("deflate-raw");
  const reader = new Blob([data]).stream().pipeThrough(stream).getReader();
  const chunks = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.length;
    if (total > limit) {
      await reader.cancel().catch(() => {});
      throw new Error("ZIP 解压后过大");
    }
    chunks.push(value);
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.length;
  }
  return out;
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
  const centralSize = view.getUint32(eocd + 12, true);
  const centralOffset = view.getUint32(eocd + 16, true);
  if (entryCount > MAX_ENTRIES) throw new Error("ZIP 文件条目过多");
  if (centralOffset + centralSize !== eocd) throw new Error("ZIP 中央目录损坏");

  let pos = centralOffset;
  const decoder = new TextDecoder();
  const files = new Map();
  let totalSize = 0;

  for (let n = 0; n < entryCount; n++) {
    if (pos + 46 > eocd || view.getUint32(pos, true) !== 0x02014b50) {
      throw new Error("ZIP 中央目录损坏");
    }
    const flags = view.getUint16(pos + 8, true);
    const method = view.getUint16(pos + 10, true);
    const expectedCrc = view.getUint32(pos + 16, true);
    const compressedSize = view.getUint32(pos + 20, true);
    const uncompressedSize = view.getUint32(pos + 24, true);
    const nameLength = view.getUint16(pos + 28, true);
    const extraLength = view.getUint16(pos + 30, true);
    const commentLength = view.getUint16(pos + 32, true);
    const localOffset = view.getUint32(pos + 42, true);
    const name = decoder.decode(bytes.subarray(pos + 46, pos + 46 + nameLength));
    pos += 46 + nameLength + extraLength + commentLength;
    if (pos > eocd) throw new Error("ZIP 中央目录损坏");
    if (flags & 0x1) throw new Error("不支持加密的 ZIP");
    if (files.has(name)) throw new Error(`ZIP 里有重名文件：${name}`);

    totalSize += uncompressedSize;
    if (totalSize > MAX_UNCOMPRESSED_BYTES) {
      throw new Error("ZIP 解压后过大");
    }

    // 本地文件头：30 字节 + 文件名 + 扩展字段，之后才是数据
    if (localOffset + 30 > centralOffset || view.getUint32(localOffset, true) !== 0x04034b50) {
      throw new Error("ZIP 本地文件头损坏");
    }
    const localNameLength = view.getUint16(localOffset + 26, true);
    const localExtraLength = view.getUint16(localOffset + 28, true);
    const localName = decoder.decode(
      bytes.subarray(localOffset + 30, localOffset + 30 + localNameLength),
    );
    if (localName !== name) throw new Error("ZIP 文件名不一致");
    const dataStart = localOffset + 30 + localNameLength + localExtraLength;
    if (dataStart + compressedSize > centralOffset) throw new Error("ZIP 数据不完整");
    const data = bytes.subarray(dataStart, dataStart + compressedSize);

    let content;
    if (method === 0) {
      content = new Uint8Array(data);
    } else if (method === 8) {
      content = await inflateRawCapped(data, MAX_UNCOMPRESSED_BYTES);
    } else {
      throw new Error(`不支持的 ZIP 压缩方式：${method}`);
    }
    if (content.length !== uncompressedSize) {
      throw new Error("ZIP 解压大小不一致");
    }
    if (crc32(content) !== expectedCrc) {
      throw new Error("ZIP 数据校验失败");
    }
    files.set(name, content);
  }
  return files;
}

// 只接受白名单里的纯文件名，带路径的一律拒绝；且至少要有一份非空日志
export function validateEntries(files) {
  const names = files instanceof Map ? [...files.keys()] : files;
  for (const name of names) {
    if (name.includes("/") || name.includes("\\") || name.includes("..")) {
      throw new Error(`不允许的路径：${name}`);
    }
    if (!ALLOWED_ENTRIES.has(name)) {
      throw new Error(`不允许的文件：${name}`);
    }
  }
  if (files instanceof Map) {
    const decoder = new TextDecoder();
    const hasLog = [...files].some(
      ([name, content]) => name.endsWith(".log") && decoder.decode(content).trim() !== "",
    );
    if (!hasLog) throw new Error("报告里没有日志内容");
  }
}

export function decodeBase64(text) {
  const compact = String(text).replace(/\s+/g, "");
  if (!compact || compact.length % 4 === 1 || !/^[A-Za-z0-9+/]+={0,2}$/.test(compact)) {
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

function clampByte(n) {
  return Math.max(0, Math.min(255, Math.trunc(Number(n) || 0)));
}

function color256(n) {
  n = clampByte(n);
  if (n < 16) return PALETTE[n];
  if (n >= 232) {
    const v = 8 + (n - 232) * 10;
    return `rgb(${v},${v},${v})`;
  }
  const c = n - 16;
  const channel = (v) => (v === 0 ? 0 : 55 + v * 40);
  return `rgb(${channel(Math.floor(c / 36))},${channel(Math.floor((c % 36) / 6))},${channel(c % 6)})`;
}

// 东亚宽字符按 2 格算，组合符/变体选择符/零宽字符 0 格，其余 1 格
export function charCells(ch) {
  const cp = ch.codePointAt(0);
  if (
    (cp >= 0x0300 && cp <= 0x036f) || // 组合变音符
    (cp >= 0x1ab0 && cp <= 0x1aff) ||
    (cp >= 0x1dc0 && cp <= 0x1dff) ||
    (cp >= 0x200b && cp <= 0x200f) || // 零宽空格/连接符
    (cp >= 0xfe00 && cp <= 0xfe0f) || // 变体选择符
    (cp >= 0xfe20 && cp <= 0xfe2f) ||
    cp === 0xfeff
  ) {
    return 0;
  }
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

// XML 1.0 不允许的字符（控制符、U+FFFE/U+FFFF 等）直接去掉，
// 否则整张 SVG 在浏览器里会解析失败、显示为坏图
function stripInvalidXmlChars(text) {
  let out = "";
  for (const ch of text) {
    const cp = ch.codePointAt(0);
    if (
      cp === 0x9 || cp === 0xa || cp === 0xd ||
      (cp >= 0x20 && cp <= 0xd7ff) ||
      (cp >= 0xe000 && cp <= 0xfffd) ||
      (cp >= 0x10000 && cp <= 0x10ffff)
    ) {
      out += ch;
    }
  }
  return out;
}

function escapeXml(text) {
  return stripInvalidXmlChars(text)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function defaultStyle() {
  return { fg: null, bg: null, bold: false, dim: false, italic: false, underline: false };
}

function applySgr(style, params) {
  // 兼容分号和冒号两种参数写法，如 38;2;r;g;b 与 38:2::r:g:b
  const codes = params === ""
    ? [0]
    : params.split(/[;:]/).map((s) => (s === "" ? 0 : Number(s)));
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
    else if (code === 38 || code === 48) {
      const mode = codes[i + 1];
      let color = null;
      if (mode === 5) {
        color = color256(codes[i + 2]);
        i += 2;
      } else if (mode === 2) {
        // 冒号写法中间可能带一个空的颜色空间参数，拆分后是 0
        let j = i + 2;
        if (params.includes(":") && codes.length - j >= 4) j += 1;
        color = `rgb(${clampByte(codes[j])},${clampByte(codes[j + 1])},${clampByte(codes[j + 2])})`;
        i = j + 2;
      }
      if (color) {
        if (code === 38) style.fg = color; else style.bg = color;
      }
    }
  }
}

// 把一行 ANSI 文本拆成带样式的片段：[{ text, cells, style }]
function parseAnsiLine(line, style) {
  const spans = [];
  let current = "";
  let column = 0;
  const flush = () => {
    if (current) {
      spans.push({ text: current, cells: textCells(current), style: { ...style } });
      current = "";
    }
  };
  let i = 0;
  while (i < line.length) {
    const ch = line[i];
    if (ch === "\x1b") {
      const rest = line.slice(i);
      // CSI：ESC [ 参数 中间字符 终止符
      let match = /^\x1b\[[\x30-\x3f]*[\x20-\x2f]*[\x40-\x7e]/.exec(rest);
      if (match) {
        if (match[0].endsWith("m")) {
          flush();
          applySgr(style, match[0].slice(2, -1));
        }
        i += match[0].length;
        continue;
      }
      // OSC / DCS / APC / PM / SOS：跳到 BEL 或 ST（ESC \）
      match = /^\x1b[\]PX^_][\s\S]*?(?:\x07|\x1b\\)/.exec(rest);
      if (match) {
        i += match[0].length;
        continue;
      }
      // 其余 ESC 序列（字符集切换等）：跳过 ESC 和后一个字符
      i += 2;
      continue;
    }
    if (ch === "\t") {
      const spaces = 8 - (column % 8);
      current += " ".repeat(spaces);
      column += spaces;
      i++;
      continue;
    }
    if (ch >= " " || ch === "\u00a0") {
      // 按码点取字符，避免把代理对拆开
      const full = String.fromCodePoint(line.codePointAt(i));
      current += full;
      column += charCells(full);
      i += full.length;
      continue;
    }
    i++;
  }
  flush();
  return spans;
}

export function ansiToSvg(text) {
  const raw = String(text ?? "").replace(/\r\n/g, "\n");
  // 进度条用 \r 覆盖同一行，只保留最后一次写入的内容
  let lines = raw.split("\n").map((line) => {
    const idx = line.lastIndexOf("\r");
    return idx === -1 ? line : line.slice(idx + 1);
  });
  while (lines.length && lines[lines.length - 1] === "") lines.pop();
  const hasData = lines.some((line) => line.replace(/\x1b\[[0-9;:?]*[A-Za-z]/g, "").trim() !== "");
  let displayLines = hasData ? lines : ["暂无数据"];
  let truncated = false;
  if (displayLines.length > MAX_RENDER_LINES) {
    displayLines = displayLines.slice(0, MAX_RENDER_LINES);
    truncated = true;
  }

  const fontSize = 14;
  const charWidth = 8.4;
  const lineHeight = 20;
  const padding = 16;

  const style = defaultStyle();
  const parsed = displayLines.map((line) => {
    const spans = parseAnsiLine(line, style);
    // 单行过长截断，避免一张图宽到无法打开
    let cells = 0;
    const kept = [];
    for (const span of spans) {
      if (cells + span.cells <= MAX_RENDER_CELLS) {
        kept.push(span);
        cells += span.cells;
      } else {
        truncated = true;
        break;
      }
    }
    return kept;
  });
  if (truncated) {
    parsed.push([{ text: "…（内容过长，已截断）", cells: 22, style: defaultStyle() }]);
  }
  const maxCells = Math.max(10, ...parsed.map((spans) => spans.reduce((sum, s) => sum + s.cells, 0)));
  const width = Math.ceil(padding * 2 + maxCells * charWidth);
  const height = padding * 2 + parsed.length * lineHeight;

  const parts = [
    `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}" role="img">`,
    `<title>NodeQuality 报告</title>`,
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
  return section.logs
    .map(get)
    .map((t) => t.replace(/^\uFEFF/, ""))
    .filter((t) => t.trim() !== "")
    .join("\n");
}

export function renderSectionSvg(logs, sectionKey) {
  const section = SECTIONS.find((s) => s.key === sectionKey);
  if (!section) return ansiToSvg("");
  const get = (name) => (logs instanceof Map ? logs.get(name) : logs[name]) || "";
  // 两份日志拼在一起时中间重置样式，避免上一份没关的颜色串到下一份
  const text = section.logs
    .map(get)
    .map((t) => t.replace(/^\uFEFF/, ""))
    .filter((t) => t.trim() !== "")
    .join("\n\x1b[0m");
  return ansiToSvg(text);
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
    const text = sectionText(logs, section.key) || "暂无数据";
    // 日志里若含有 ```，围栏要比最长的反引号串再长一截，否则会被提前截断
    const longestRun = Math.max(0, ...(text.match(/`+/g) || []).map((s) => s.length));
    const fence = "`".repeat(Math.max(3, longestRun + 1));
    lines.push(`${section.icon} ${section.title}`);
    lines.push(`${fence}ansi`);
    lines.push(text.replace(/\n*$/, ""));
    lines.push(fence);
    lines.push("");
  }
  lines.push(`报告链接：${origin}/r/${id}`);
  return lines.join("\n");
}

// ---------- HTTP ----------

const SECURITY_HEADERS = {
  "x-content-type-options": "nosniff",
  "referrer-policy": "no-referrer",
  "x-robots-tag": "noindex, nofollow",
};

function textResponse(body, status = 200, extraHeaders = {}) {
  return new Response(body, {
    status,
    headers: {
      "content-type": "text/plain; charset=utf-8",
      "cache-control": "no-store",
      ...SECURITY_HEADERS,
      ...extraHeaders,
    },
  });
}

// 报告 ID 用内容哈希：同一份报告重复上传得到同一个链接，不重复占 KV
async function reportIdFor(bytes) {
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return [...new Uint8Array(digest).subarray(0, 16)]
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

// 软限速：用 Cache API 按时间桶计数。免费计划没有 WAF 限速规则，
// 这个计数按机房独立、并发下不精确，但足以挡住脚本刷上传；
// 正常用户一小时跑几次测试远碰不到上限。
async function overRateLimit(key, limit, ttlSeconds) {
  try {
    if (typeof caches === "undefined" || !caches.default) return false;
    const cacheKey = new Request(`https://rate-limit.invalid/${key}`);
    const cached = await caches.default.match(cacheKey);
    const count = cached ? Number(await cached.text()) || 0 : 0;
    if (count >= limit) return true;
    await caches.default.put(
      cacheKey,
      new Response(String(count + 1), {
        headers: { "cache-control": `public, max-age=${ttlSeconds}` },
      }),
    );
    return false;
  } catch {
    return false;
  }
}

async function checkUploadRateLimit(request) {
  const ip =
    request.headers.get("cf-connecting-ip") ||
    (request.headers.get("x-forwarded-for") || "").split(",")[0].trim() ||
    "unknown";
  const hourBucket = Math.floor(Date.now() / 3600000);
  if (await overRateLimit(`upload-ip/${ip}/${hourBucket}`, 30, 3600)) return true;
  const dayBucket = Math.floor(Date.now() / 86400000);
  // KV 免费额度每天 1000 次写入，全局上限留出余量，避免一天被刷满后正常报告传不上
  if (await overRateLimit(`upload-all/${dayBucket}`, 800, 86400)) return true;
  return false;
}

// 限长读取请求体，避免超大 body 先把内存吃满再被拒绝
async function readBodyCapped(request, limit) {
  const declared = Number(request.headers.get("content-length") || 0);
  if (declared > limit) return null;
  if (!request.body) {
    const text = await request.text();
    return text.length > limit ? null : text;
  }
  const reader = request.body.getReader();
  const decoder = new TextDecoder();
  let total = 0;
  let text = "";
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.length;
    if (total > limit) {
      await reader.cancel().catch(() => {});
      return null;
    }
    text += decoder.decode(value, { stream: true });
  }
  text += decoder.decode();
  return text;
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
<meta name="robots" content="noindex, nofollow">
<title>NodeQuality 报告</title>
<style>
  * { box-sizing: border-box; }
  body { margin: 0; background: #09090b; color: #e4e4e7; font-family: system-ui, -apple-system, "PingFang SC", "Microsoft YaHei", sans-serif; }
  main { max-width: 980px; margin: 0 auto; padding: 20px 14px 40px; }
  h1 { font-size: 20px; margin: 4px 0 16px; }
  .tabs { display: flex; gap: 8px; flex-wrap: wrap; margin-bottom: 12px; }
  .tab { background: #18181b; color: #a1a1aa; border: 1px solid #27272a; border-radius: 999px; padding: 10px 16px; min-height: 44px; font-size: 15px; cursor: pointer; }
  .tab.active { background: #e4e4e7; color: #09090b; border-color: #e4e4e7; font-weight: 600; }
  .panel { display: none; overflow-x: auto; -webkit-overflow-scrolling: touch; border: 1px solid #27272a; border-radius: 12px; background: #0c0c0e; }
  .panel.active { display: block; }
  .panel img { display: block; max-width: none; height: auto; }
  .copy { display: flex; gap: 8px; flex-wrap: wrap; margin-top: 16px; }
  .copy button { flex: 1 1 160px; min-height: 48px; background: #2563eb; color: #fff; border: 0; border-radius: 10px; padding: 13px 10px; font-size: 15px; cursor: pointer; }
  .copy button:active { background: #1d4ed8; }
  #toast { position: fixed; left: 50%; bottom: 28px; transform: translateX(-50%); max-width: calc(100vw - 32px); background: #e4e4e7; color: #09090b; padding: 10px 20px; border-radius: 999px; font-size: 15px; opacity: 0; pointer-events: none; transition: opacity .2s; }
  #toast.show { opacity: 1; }
  footer { margin-top: 20px; color: #71717a; font-size: 13px; line-height: 1.7; }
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
  <footer>图片由报告数据实时渲染，复制后不会失效。点图片可查看原图，手机上可左右滑动查看。</footer>
</main>
<div id="toast">已复制</div>
<script>
  const texts = ${JSON.stringify(copyTexts).replace(/</g, "\\u003c").replace(/\u2028/g, "\\u2028").replace(/\u2029/g, "\\u2029")};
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
        area.style.position = "fixed";
        area.style.opacity = "0";
        document.body.appendChild(area);
        area.select();
        let ok = false;
        try { ok = document.execCommand("copy"); } catch { ok = false; }
        area.remove();
        showToast(ok ? "已复制" : "复制失败，请长按手动复制");
      }
    });
  });
</script>
</body>
</html>`;
}

function notFoundPage() {
  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex, nofollow">
<title>报告不存在</title>
<style>
  body { margin: 0; background: #09090b; color: #e4e4e7; font-family: system-ui, -apple-system, "PingFang SC", "Microsoft YaHei", sans-serif; }
  main { max-width: 560px; margin: 0 auto; padding: 64px 20px; text-align: center; }
  h1 { font-size: 22px; }
  p { color: #a1a1aa; line-height: 1.8; }
</style>
</head>
<body>
<main>
  <h1>报告不存在</h1>
  <p>链接可能抄错了，或者这份报告从未上传成功。<br>重新运行一次测试脚本即可生成新报告。</p>
</main>
</body>
</html>`;
}

const PAGE_CSP =
  "default-src 'none'; img-src 'self'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; base-uri 'none'; form-action 'none'";
const SVG_CSP = "default-src 'none'; sandbox";

async function handleUpload(request, env, origin) {
  if (!env.REPORTS) return textResponse("KV 未绑定", 500);
  if (await checkUploadRateLimit(request)) {
    return textResponse("上传太频繁，请稍后再试", 429, { "retry-after": "3600" });
  }
  const body = await readBodyCapped(request, MAX_BODY_BYTES);
  if (body === null) return textResponse("报告过大", 413);
  let bytes;
  try {
    bytes = decodeBase64(body);
  } catch {
    return textResponse("数据格式不正确", 400);
  }
  if (bytes.length > MAX_ZIP_BYTES) {
    return textResponse("报告过大", 413);
  }
  try {
    const files = await parseZip(bytes);
    validateEntries(files);
  } catch (err) {
    return textResponse(err.message, 400);
  }
  const id = await reportIdFor(bytes);
  // 已存在就不再写，省 KV 写入额度，也让重复上传返回同一个链接
  const existing = await env.REPORTS.get(id, "arrayBuffer");
  if (!existing) {
    await env.REPORTS.put(
      id,
      bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength),
    );
  }
  return textResponse(`${origin}/r/${id}`);
}

async function handleRequest(request, env) {
  const url = new URL(request.url);
  const origin = url.origin;
  const method = request.method.toUpperCase();
  const isRead = method === "GET" || method === "HEAD";

  const finish = (response) =>
    method === "HEAD"
      ? new Response(null, { status: response.status, headers: response.headers })
      : response;

  if (method === "OPTIONS") {
    return new Response(null, {
      status: 204,
      headers: { allow: "GET, HEAD, POST, OPTIONS", ...SECURITY_HEADERS },
    });
  }

  if (url.pathname === "/health") {
    if (!isRead) return finish(textResponse("方法不允许", 405, { allow: "GET, HEAD" }));
    const ok = Boolean(env.REPORTS);
    return finish(
      new Response(JSON.stringify({ ok }), {
        status: ok ? 200 : 503,
        headers: {
          "content-type": "application/json; charset=utf-8",
          "cache-control": "no-store",
          ...SECURITY_HEADERS,
        },
      }),
    );
  }

  if (url.pathname === "/api/v1/record") {
    if (method !== "POST") {
      return textResponse("方法不允许", 405, { allow: "POST" });
    }
    return handleUpload(request, env, origin);
  }

  // 尾斜杠或大写 ID 统一跳到规范链接
  const looseMatch = /^\/r\/([0-9a-fA-F]{32})(\/svg\/(hardware|ip|network|routes)\.svg)?\/?$/.exec(
    url.pathname,
  );
  if (looseMatch && isRead) {
    const canonical = `/r/${looseMatch[1].toLowerCase()}${looseMatch[2] || ""}`;
    if (canonical !== url.pathname) {
      return new Response(null, {
        status: 308,
        headers: { location: canonical, "cache-control": "public, max-age=86400" },
      });
    }
  }

  const svgMatch = /^\/r\/([0-9a-f]{32})\/svg\/(hardware|ip|network|routes)\.svg$/.exec(url.pathname);
  if (svgMatch) {
    if (!isRead) return textResponse("方法不允许", 405, { allow: "GET, HEAD" });
    if (!env.REPORTS) return finish(textResponse("KV 未绑定", 500));
    const etag = `"${svgMatch[1]}-${svgMatch[2]}"`;
    const svgHeaders = {
      "content-type": "image/svg+xml; charset=utf-8",
      "cache-control": "public, max-age=31536000, immutable",
      etag,
      "content-security-policy": SVG_CSP,
      ...SECURITY_HEADERS,
    };
    // 报告内容不可变，ETag 对上就可以不读 KV 直接 304
    const ifNoneMatch = request.headers.get("if-none-match");
    if (ifNoneMatch && ifNoneMatch.split(",").map((s) => s.trim()).includes(etag)) {
      return new Response(null, { status: 304, headers: svgHeaders });
    }
    let logs;
    try {
      logs = await loadLogs(env, svgMatch[1]);
    } catch {
      return finish(textResponse("报告数据损坏", 500));
    }
    if (!logs) return finish(textResponse("报告不存在", 404));
    return finish(new Response(renderSectionSvg(logs, svgMatch[2]), { headers: svgHeaders }));
  }

  const pageMatch = /^\/r\/([0-9a-f]{32})$/.exec(url.pathname);
  if (pageMatch) {
    if (!isRead) return textResponse("方法不允许", 405, { allow: "GET, HEAD" });
    if (!env.REPORTS) return finish(textResponse("KV 未绑定", 500));
    let logs;
    try {
      logs = await loadLogs(env, pageMatch[1]);
    } catch {
      return finish(textResponse("报告数据损坏", 500));
    }
    if (!logs) {
      const wantsHtml = (request.headers.get("accept") || "").includes("text/html");
      if (wantsHtml) {
        return finish(
          new Response(notFoundPage(), {
            status: 404,
            headers: {
              "content-type": "text/html; charset=utf-8",
              "cache-control": "no-store",
              "content-security-policy": PAGE_CSP,
              ...SECURITY_HEADERS,
            },
          }),
        );
      }
      return finish(textResponse("报告不存在", 404));
    }
    return finish(
      new Response(reportPage(origin, pageMatch[1], logs), {
        headers: {
          "content-type": "text/html; charset=utf-8",
          "cache-control": "public, max-age=3600, stale-while-revalidate=86400",
          "content-security-policy": PAGE_CSP,
          ...SECURITY_HEADERS,
        },
      }),
    );
  }

  if (url.pathname === "/") {
    if (!isRead) return textResponse("方法不允许", 405, { allow: "GET, HEAD" });
    return finish(
      textResponse("NodeQuality 报告服务运行中", 200, {
        "cache-control": "public, max-age=300",
      }),
    );
  }

  return finish(textResponse("不存在", 404));
}

export default {
  async fetch(request, env) {
    try {
      return await handleRequest(request, env);
    } catch {
      return textResponse("服务暂时出错，请稍后再试", 500);
    }
  },
};
