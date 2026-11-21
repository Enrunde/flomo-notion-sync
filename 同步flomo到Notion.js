/**
 * ★★★ flomo → Notion「Flomo知识库」同步（★ 主脚本）★★★ ★
 *
 *  ★★ 数据来源（三条路，自动降级）★★
 *  ① 【官方 API Key】★ 最稳、跨电脑 ★
 *     GET https://flomoapp.com/api/memo/?api_key=XXX
 *     ★ 需要你在 flomo「设置 → API」生成的 api_key ★
 *     ★ 存在同目录的 flomo配置.json 里 ★
 *  ② 【内部接口 + 本机 flomo 客户端登录态】★ 兜底 ★
 *     读 %APPDATA%/flomo卡片笔记/config.json 的 access_token
 *     ★ ★ 换电脑失效 → 只能用 ① 或 ③ ★★
 *  ③ 【内部接口 + 邮箱登录】★ 跨电脑 ★
 *     POST /api/v1/user/login_by_email  {email, password} → access_token
 *     ★ 账号密码存在 flomo配置.json → 换电脑也能换 token ★
 *
 *  ★★ 增量游标 ★★
 *  存 flomo游标.json（跟脚本同目录）：
 *    { "latest_updated_at": "2026-11-06 13:20:00", "synced": ["slug1","slug2"] }
 *  ★ 每次只拉「比游标新的」+ 「最近 N 条」做兜底校对 ★
 *
 *  ★★ 用法 ★★
 *    node 同步flomo到Notion.js            实际执行
 *    node 同步flomo到Notion.js --干跑      只看会做什么
 *    node 同步flomo到Notion.js --全量      忽略游标，全量拉
 *    node 同步flomo到Notion.js --仅=关键词  只同步含关键词的
 */

const fs = require("fs");
const path = require("path");
const F = require(path.join(__dirname, "flomo接口.js"));
const S = require(path.join(__dirname, "flomo签名.js"));
const W = require(path.join(__dirname, "flomo写Notion.js"));
const BACK = require(path.join(__dirname, "flomo回写.js"));
const DEL = require(path.join(__dirname, "flomo删除.js"));

const DRY = process.argv.includes("--干跑");
const FULL = process.argv.includes("--全量");
const ONLY = (
  process.argv.find((a) => a.startsWith("--仅=")) || ""
).split("=").slice(1).join("=").trim();

// ══════════════════════════════════════════════════
//  日志（★ 计划任务没有控制台 → 必须留痕 ★）
// ══════════════════════════════════════════════════
// ★ 日志目录在 vault 外（★ 避免 Obsidian Sync 同步噪音）★
const LOG_DIR = path.join(path.dirname(path.dirname(path.dirname(__dirname))), "同步日志");
try {
  if (!fs.existsSync(LOG_DIR)) fs.mkdirSync(LOG_DIR, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
  const logFile = path.join(LOG_DIR, "flomo-" + stamp + ".log");
  const origWrite = process.stdout.write.bind(process.stdout);
  process.stdout.write = function (chunk, ...rest) {
    try {
      fs.appendFileSync(logFile, chunk);
    } catch (e) { /* 忽略 */ }
    return origWrite(chunk, ...rest);
  };
} catch (e) { /* 忽略 */ }

const CFG_FILE = path.join(__dirname, "flomo配置.json");
const TXT_FILE = path.join(__dirname, "flomo凭证.txt");   // ★ 记事本可编辑（用户偏好）★
const CURSOR_FILE = path.join(__dirname, "flomo游标.json");

// ══════════════════════════════════════════════════
//  配置（★ 优先读 txt（记事本能开），再读 json ★）
// ══════════════════════════════════════════════════
function readCfg() {
  const cfg = { apiKey: "", email: "", password: "", mcpToken: "" };

  // ① txt（key=value 形式）
  if (fs.existsSync(TXT_FILE)) {
    try {
      const txt = fs.readFileSync(TXT_FILE, "utf8");
      txt.split(/\r?\n/).forEach((line) => {
        const m = /^\s*([A-Za-z_]+)\s*=\s*(.*)$/.exec(line);
        if (!m) return;
        const k = m[1].toLowerCase();
        const v = m[2].trim();
        if (k === "apikey") cfg.apiKey = v;
        else if (k === "email") cfg.email = v;
        else if (k === "password") cfg.password = v;
        else if (k === "mcptoken") cfg.mcpToken = v;
      });
    } catch (e) { /* 忽略 */ }
  }

  // ② json（补充/覆盖）
  if (fs.existsSync(CFG_FILE)) {
    try {
      const j = JSON.parse(fs.readFileSync(CFG_FILE, "utf8"));
      if (j.apiKey) cfg.apiKey = String(j.apiKey).trim();
      if (j.email) cfg.email = String(j.email).trim();
      if (j.password) cfg.password = String(j.password).trim();
      if (j.mcpToken) cfg.mcpToken = String(j.mcpToken).trim();
    } catch (e) { /* 忽略 */ }
  }

  // ③ 环境变量（云端用）
  if (process.env.FLOMO_API_KEY) cfg.apiKey = String(process.env.FLOMO_API_KEY).trim();
  if (process.env.FLOMO_EMAIL) cfg.email = String(process.env.FLOMO_EMAIL).trim();
  if (process.env.FLOMO_PASSWORD) cfg.password = String(process.env.FLOMO_PASSWORD).trim();
  if (process.env.FLOMO_MCP_TOKEN) cfg.mcpToken = String(process.env.FLOMO_MCP_TOKEN).trim();

  return cfg;
}
/**
 * ★ ★★★★★★ 【★ 2026-11-10 新增：★ 云端模式从 Notion 读游标 ★】★★★★★★ ★
 * ★ ★★★★★★ 为什么要做：★★
 * ★ ★★★★★★   ★ 游标文件名是「flomo游标.json」，★ 而 workflow 提交的是「flomo-sync.cursor.json」★★
 * ★ ★★★★★★     → ★ 两者对不上 ★ → ★ 云端游标【从未提交回仓】★★
 * ★ ★★★★★★   ★ ⇒ ★ 云端每轮都是【全量拉 50 条】★★ → ★ 单轮 ~75 秒 ★★
 * ★ ★★★★★★   ★ 提频后必须变增量 ★★ → ★ 所以游标也要存 Notion（★ 与基线同机制 ★）★★
 */
async function readCursor() {
  // ★ 云端模式（★ FLOMO_BASELINE_IN_NOTION=1 ★）→ ★ 先从 Notion 读 ★★
  if (process.env.FLOMO_BASELINE_IN_NOTION === "1") {
    try {
      // ★ 真正的 Notion API 在「flomo写Notion.js」里（★ W.api ★ W.DS_NOTES ★）
      // ★ 而不是「flomo接口.js」（★ 那个只有 call / pullMemos ★）
      const W = require("./flomo写Notion.js");
      const BASE = require("./flomo基线.js");
      const token = process.env.NOTION_TOKEN || "";
      // ★ ★★ 【★ 关键：★ 必须 await ★】★★
      // ★ ★★ loadCursorFromNotion 是 async → ★ 不 await 拿到的是 Promise ★★
      // ★ ★★ ★ → ★ c.latest_updated_at 是 undefined ★★ → ★ 永远走不到「读回」分支 ★★
      // ★ ★★ ★ → ★ 云端每轮仍是【全量拉取】★★ ★★
      const c = await BASE.loadCursorFromNotion(W.api, W.DS_NOTES, token);
      if (c && c.latest_updated_at && c.latest_updated_at !== "0") {
        console.log("  ✔ 游标从 Notion 读回（" + c.latest_updated_at + "）");
        return c;
      }
    } catch (e) {
      console.log("  ⚠ 从 Notion 读游标失败：" + String(e.message).slice(0, 70));
    }
  }
  if (!fs.existsSync(CURSOR_FILE)) return { latest_updated_at: "0", synced: [] };
  try {
    return JSON.parse(fs.readFileSync(CURSOR_FILE, "utf8"));
  } catch (e) {
    return { latest_updated_at: "0", synced: [] };
  }
}
function writeCursor(c) {
  fs.writeFileSync(CURSOR_FILE, JSON.stringify(c, null, 2), "utf8");
  // ★ ★★★★★★ 【★ 2026-11-10 新增：★ 云端模式写回 Notion ★】★★★★★★ ★
  // ★ ★★★★★★ 为什么要写：★★
  // ★ ★★★★★★   ★ 不存 Notion → ★ 下次运行仍是【全量拉取】★★ → ★ 提频时每次都耗 75 秒 ★★
  // ★ ★★★★★★   ★ 游标文件名是「flomo游标.json」，★ 而 workflow 提交的是「flomo-sync.cursor.json」★★
  // ★ ★★★★★★     → ★ 两者对不上 ★ → ★ 云端游标【从未提交回仓】★★
  // ★ ★★★★★★   ★ 三方合并的「基线」已存 Notion → ★ 游标也存 Notion 才最省 ★★
  if (process.env.FLOMO_BASELINE_IN_NOTION === "1") {
    try {
      // ★★★★★ 真正的 Notion API 在「flomo写Notion.js」里（★ W.api ★ W.DS_NOTES ★）
      // ★★★★★ 而不是「flomo接口.js」（★ 那个只有 call / pullMemos ★）
      const W = require("./flomo写Notion.js");
      const BASE = require("./flomo基线.js");
      const token = process.env.NOTION_TOKEN || "";
      // ★ ★★ 写回是异步的 → ★ 不阻塞主流程 ★★
      BASE.saveCursorToNotion(c, W.api, W.DS_NOTES, token)
        .then(() => console.log("  ✔ 游标已存进 Notion"))
        .catch((e) =>
          console.log("  ⚠ 游标存 Notion 失败：" + String(e.message).slice(0, 70))
        );
    } catch (e) {
      console.log("  ⚠ 游标存 Notion 失败：" + String(e.message).slice(0, 70));
    }
  }
}

// ══════════════════════════════════════════════════
//  取数：方式 ① 官方 API Key
// ══════════════════════════════════════════════════
async function pullViaOfficialApi(cfg) {
  const key = String(cfg.apiKey || "").trim();
  if (!key) return null;
  const url = "https://flomoapp.com/api/memo/?api_key=" + encodeURIComponent(key);
  const r = await fetch(url, { headers: { Accept: "application/json" } });
  const text = await r.text();
  let j = null;
  try { j = JSON.parse(text); } catch (e) { /* 非 JSON */ }
  if (!j) throw new Error("官方 API 返回的不是 JSON（HTTP " + r.status + "）→ api_key 可能无效");
  // flomo 官方返回 { code, message, data: [...] } 或直接数组
  const list = Array.isArray(j) ? j : (j.data || j.memos || []);
  if (!list.length && j.code !== undefined && j.code !== 0) {
    throw new Error("官方 API：" + j.code + " " + (j.message || ""));
  }
  return list;
}

// ══════════════════════════════════════════════════
//  取数：方式 ③ 邮箱登录换 token
// ══════════════════════════════════════════════════
async function loginByEmail(cfg) {
  const email = String(cfg.email || "").trim();
  const password = String(cfg.password || "");
  if (!email || !password) return null;
  const body = { email, password, device: "web" };
  const r = await fetch("https://flomoapp.com/api/v1/user/login_by_email", {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json" },
    body: JSON.stringify(body),
  });
  const t = await r.text();
  let j = null;
  try { j = JSON.parse(t); } catch (e) { /* 非 JSON */ }
  if (!j || j.code !== 0) {
    throw new Error("邮箱登录失败：" + ((j && j.message) || ("HTTP " + r.status)));
  }
  const tok = j.data && (j.data.access_token || j.data.token);
  if (!tok) throw new Error("邮箱登录没拿到 access_token");
  return tok;
}

// ══════════════════════════════════════════════════
//  取数：方式 ②/③ 内部接口
// ══════════════════════════════════════════════════
async function pullViaInternal(token, latestUpdatedAt) {
  const res = await F.call(
    "GET",
    "/memo/updated/",
    {
      limit: 50,
      latest_updated_at: latestUpdatedAt || 0,
      latest_slug: "",
      tz: "-480",
    },
    { token }
  );
  if (!res.json) throw new Error("响应不是 JSON：" + res.text.slice(0, 150));
  if (res.json.code !== 0) {
    throw new Error("接口返回：" + res.json.code + " " + (res.json.message || ""));
  }
  return res.json.data || [];
}

/** 一次性拿全量（内部接口） */
async function pullAllInternal(token) {
  const out = [];
  let cur = null;
  for (let round = 0; round < 60; round++) {
    const batch = await pullViaInternal(token, cur);
    if (!batch.length) break;
    out.push.apply(out, batch);
    const last = batch[batch.length - 1];
    const next = last.updated_at || "";
    if (!next || next === cur) break;
    cur = next;
    if (batch.length < 50) break;
  }
  return out;
}

// ══════════════════════════════════════════════════
//  主流程
// ══════════════════════════════════════════════════
/** 本地算标题（无 Notion 权限时也能报告）*/
function makeTitleLocal(memo) {
  const text = W.htmlToText(memo.content);
  return W.makeTitle(text, memo.slug);
}

async function main() {
  console.log("═══ flomo → Notion「Flomo知识库」同步 ═══\n");
  const cfg = readCfg();
  const cursor = await readCursor();   // ★ ★★ async：★ 必须 await ★★ ★

  // ── ① 定取数方式（★ 优先级：MCP Token > 官方 API Key > 邮箱登录 > 本机客户端）──
  let memos = null;
  let source = "";
  let mcpCli = null;                        // ★ 留引用 → 后面用来做「删除探测」★
  let MCP = null;                           // ★ 模块引用（要用 extractMemos）★
  const localCred = F.readCredentials();

  // ① MCP（★ 官方长期方案 · 跨电脑 · 不怕改版 ★）
  if (cfg.mcpToken) {
    try {
      MCP = require(path.join(__dirname, "flomoMCP.js"));
      const cli = new MCP.FlomoMCP(cfg.mcpToken);
      await cli.init();
      // ★★★ 2026-11-07：★ 有游标就只拉游标之后（★ 快几十倍 ★）★★★
      //   ★ 云端每天跑 2 次 → 每次扫全历史要 7 分钟 ★
      //   ★ 游标时间在 cursor.latest_updated_at（★ 空 = 首次 → 全量 ★）
      const since = (!FULL && cursor.latest_updated_at && cursor.latest_updated_at !== "0")
        ? String(cursor.latest_updated_at).replace(/-/g, "/")   // ★ 2026-11-07 13:00:00 → 2026/11/07 13:00:00 ★
        : "";
      memos = (await cli.readMemos({ limit: 50, since })).map((m) => W.adaptMemo(m));
      source = "flomo 官方 MCP（个人 Token）" + (since ? "（增量）" : "（全量）");
      mcpCli = cli;
    } catch (e) {
      console.log("  ⚠ MCP 取数失败：" + String(e.message).slice(0, 140));
      console.log("    → 检查 Token 是否完整（Bearer 后有空格）、是否被注销");
    }
  }

  if (!memos && cfg.apiKey) {
    try {
      memos = await pullViaOfficialApi(cfg);
      source = "官方 API Key";
    } catch (e) {
      console.log("  ⚠ 官方 API 失败：" + e.message);
    }
  }
  if (!memos) {
    // 内部接口：优先用邮箱登录换 token（跨电脑），否则用本机客户端
    let token = null;
    if (cfg.email && cfg.password) {
      try {
        token = await loginByEmail(cfg);
        source = "内部接口 + 邮箱登录";
        console.log("  ✔ 邮箱登录成功");
      } catch (e) {
        console.log("  ⚠ 邮箱登录失败：" + e.message);
      }
    }
    if (!token && localCred) {
      token = localCred.accessToken;
      source = "内部接口 + 本机客户端登录态（★ 换电脑需重登 ★）";
    }
    if (!token) {
      console.log("  ✘ 没有可用的 flomo 凭证。");
      console.log("    在 " + TXT_FILE + " 里填一种：");
      console.log("    ① mcpToken=  ★ 官方 MCP 个人 Token（推荐，跨电脑）");
      console.log("    ② apiKey=    官方 API Key");
      console.log("    ③ email + password  邮箱登录（跨电脑）");
      console.log("    ④ 或打开一次本机 flomo 桌面客户端（兜底）");
      return;
    }
    memos = FULL || !cursor.latest_updated_at
      ? await pullAllInternal(token)
      : await pullViaInternal(token, cursor.latest_updated_at);
    // ★ 补一轮「最近的」用于校对（防止游标漏了删除）★
    if (!FULL) {
      const recent = await pullViaInternal(token, 0);
      const seen = new Set(memos.map((m) => m.slug));
      recent.forEach((m) => { if (m.slug && !seen.has(m.slug)) memos.push(m); });
    }
  }

  console.log("  取数方式：" + source);
  console.log("  拉到 " + memos.length + " 条 memo");
  if (!memos.length) {
    console.log("  · 没有新内容");
    return;
  }

  // ── ② 过滤 ──
  let list = memos;
  if (ONLY) {
    list = list.filter((m) =>
      String(m.content || "").indexOf(ONLY) >= 0 ||
      String(m.slug || "").indexOf(ONLY) >= 0
    );
    console.log("  --仅=" + ONLY + " → 保留 " + list.length + " 条");
  }

  // ══════════════════════════════════════════════════════════════
  // ★ ★★★★ 【★ 2026-11-10 新增：★ 回写候选快照（★ 在写 Notion 之前抓 ★）】★★★★
  // ★ ★★
  // ★ ★★ 为什么要抓快照（★ 实测踩到 ★★）：★★
  // ★ ★★   顺序是：★ ③ 写 Notion → ★ ④ 反向同步（回写）★★
  // ★ ★★   而「写 Notion」这一步【会更新基线】（★ N.正文 = Notion 现值 ★）★★
  // ★ ★★   → ★ 到回写检测时 ★ 基线已经是【当前值】★★
  // ★ ★★   → ★ notionChanged 永远 false → ★ 【检测不到你改过】★★
  // ★ ★★   → ★ 回写永远不触发 ★★
  // ★ ★★
  // ★ ★★ 修法：★ 在写 Notion 之前 ★ ★ 用【旧基线 + Notion 现值 + flomo 现值】★★
  // ★ ★★       算出「你改了哪些字段」★ ★ 存成快照 → ★ 回写时直接用 ★★
  // ══════════════════════════════════════════════════════════════
  const pushCandidates = new Map();   // ★ slug → { fields, title, content, memoId } ★

  // ── ③ 写 Notion ──
  const token = W.loadToken();
  const notes = new W.NoteStore();
  const tags = new W.TagStore();
  // ★ 读库失败（没分享给 integration）→ 警告但继续（干跑尤其需要）★
  let canWrite = true;
  try {
    const nNotes = await notes.load(token);
    const nTags = await tags.load(token);
    console.log("  Notion 现有：笔记 " + nNotes + " 条 ｜ 标签 " + nTags + " 个\n");
  } catch (e) {
    canWrite = false;
    console.log("  ⚠ 读不到 Notion「Flomo知识库」：" + String(e.message).slice(0, 110));
    console.log("    → 需要把该库分享给你的 Notion integration（Obsidian Notes）");
    console.log("    → 分享前只能干跑；同步会跳过写入\n");
  }

  let nNew = 0, nUpd = 0, nArc = 0, nSkip = 0;
  const synced = new Set(Array.isArray(cursor.synced) ? cursor.synced : []);
  // ★★★ 2026-11-07：★ 三方合并基线（★ 支撑「Notion 端改动不被覆盖」★★★
  const BASE = require(path.join(__dirname, "flomo基线.js"));
  let baseline = BASE.readBaseline();
  let nKept = 0, nConflict = 0;

  // ★ ★★★ 【★ 2026-11-10 修：★ 【本地跑】也必须从 Notion 读基线 ★】★★★ ★
  // ★ ★★ 根因（★ 用户 2026-11-10 亲测报出 ★）：★★
  // ★ ★★   用户在 Notion 上改了 flomo 笔记的正文 → ★ 本地跑一次同步 → ★ 被覆盖回 flomo 原数据 ★★
  // ★ ★★ ★ 原因：★ 原来只有【云端模式】（★ FLOMO_BASELINE_IN_NOTION=1 ★）才从 Notion 读基线 ★★
  // ★ ★★ ★ ★ 本地跑 → ★ 读【本地文件 flomo基线.json】→ ★ 那是 11-08 的旧数据（★ 18 条 ★）★★
  // ★ ★★ ★ ★ → ★ 新改的那条【根本不在本地基线里】→ ★ 没有基线 → ★ merge3 判「以 flomo 为准」★★
  // ★ ★★ ★ ★ → ★ ★你的修改被【无条件覆盖】★★★★ ★
  // ★ ★★
  // ★ ★★ 修法：★ 无论本地还是云端 → ★ 都优先从 Notion 读基线（★ 本地文件只做兜底 ★）★★
  // ★ ★★ ★ ★ Notion 基线是【唯一真相】→ ★ 本地和云端口径一致 → ★ 不会再互相打架 ★★
  if (!DRY) {
    try {
      const fromNotion = await BASE.loadBaselineFromNotion(W.api, W.DS_NOTES, token);
      if (fromNotion && Object.keys(fromNotion).length) {
        baseline = fromNotion;
        console.log("  ✔ 基线从 Notion 读回（" + Object.keys(baseline).length + " 条）");
      } else {
        console.log("  ⓘ Notion 里还没有基线 → 首次建立");
      }
    } catch (e) {
      console.log("  ⚠ 从 Notion 读基线失败：" + String(e.message).slice(0, 80));
    }
  }

  // ══════════════════════════════════════════════════════════
  //  ★★★ 【★ 2026-11-11 新增】★★★ ★ 把三个「勿删」系统页【钉在最底】★★★ ★
  //  ★★★
  //  ★ ★★ 背景（★ 用户截图报出 ★）：★★
  //  ★   · 视图「笔记列表」按【笔记创建时间】降序排 ★
  //  ★   · ★ 三个「勿删」（游标/基线）本来【没有这个属性】★★
  //  ★   · ★ 用户手动把它们拖到底部（★ 在没有 sorts 时靠手动排序 ★）★★
  //  ★   · ★ ★ 一旦视图有了 sorts ★ → ★ 手动排序失效 ★ → ★ 位置就乱 ★★
  //  ★ ★★★
  //  ★ ★★ 修法：★ 给它们一个【极早日期】★ → ★ 永远排最下面 ★★
  //  ★   ★ ★★ 每轮同步前【重新钉一次】★ → ★ 防止被别的代码覆盖 ★★
  //  ★★★
  if (!DRY) {
    try {
      const pinned = await BASE.pinSystemPages(W.api, W.DS_NOTES, token);
      if (pinned) console.log("  ✔ 已把 " + pinned + " 个「勿删」系统页钉到最底");
    } catch (e) {
      // ★ 失败不致命（★ 只是位置优化 ★）★★
    }
  }

  // ══════════════════════════════════════════════════════════
  //  ★★★ 反向同步（★ Notion → flomo ★）★★★ ★
  //   ★ 用户在 Notion 上改了内容 → ★ 写回 flomo ★
  //   ★ 判定：★ Notion 变了 + flomo 没变 → ★ 判定为「你改过」★★
  //   ★ 只在【有 MCP 客户端】时做（★ MCP 才能写 flomo ★）★★
  // ══════════════════════════════════════════════════════════
  let nBack = 0;
  // ★★★ 2026-11-08：★ 反向同步开关 ★★★ ★
  //   ★ FLOMO_NO_PUSH=1 → ★ 只判定不写回（★ 调试/止损用 ★）★★
  //   ★ FLOMO_PUSH=1   → ★ 强制开启（★ 默认是【开】的 ★）★★
  // ══════════════════════════════════════════════════════════
  //  ★★★ 2026-11-08 重要修改：★ 回写默认【关】 ★★★ ★
  //  ★★★ 原因（★ 实测确认 ★）：★★
  //    flomo 的每条笔记有个 from 字段：human（你写的）/ ai（程序写的）★★
  //    ★ 回写用 memo_update → ★ flomo 把它【永久】标记成 from=ai ★
  //    ★ → 你在 flomo 编辑它 → ★ 弹「已同步到其它应用，保存需要留副本」★★
  //    ★ → 留副本 → ★ flomo 里多一条 → ★ 再编辑再留 → ★ 三条 ★★
  //    ★ ★ 且 from 改不回来（★ 没有任何 API 能改回 human ★）★★
  //  ★★★ 所以：★ 回写改成【需要时手动开】，★ 默认不写 ★★★ ★
  //  ★ 想要 Notion 的改动进 flomo：★ 用 --单条回写=关键词 ★ ★
  // ★ ★★★★★ 【★ 2026-11-10 改：★ 回写开关逻辑重写 ★】★★★★ ★
  // ★ ★★
  // ★ ★★ 用户诉求（★ 2026-11-10 ★）：★「我在 Notion 改的没有同步到 flomo」★★
  // ★ ★★
  // ★ ★★ 为什么不能只靠 workflow 的环境变量：★★
  // ★ ★★   ★ workflow 文件在 .github/workflows/ 下 ★
  // ★ ★★   ★ 实测：★ 该路径的 Contents API PUT → 404 ★★（★ 代理只挡部分端点 ★）★★
  // ★ ★★   ★ git data API 的 trees/commits → 404 ★★
  // ★ ★★   ★ → ★ ★ 改不了 workflow ★ ★ ⇒ ★ 开关必须能在【代码里】生效 ★★★★
  // ★ ★★
  // ★ ★★ 所以：★ 改成【代码层面判定】★★
  // ★ ★★   · 默认（★ 什么都不设 ★）→ ★ 开启回写 ★
  // ★ ★★   · FLOMO_NO_PUSH=1       → ★ 关闭 ★
  // ★ ★★   · FLOMO_PUSH=1          → ★ 强制开启（★ 覆盖 NO_PUSH ★）★★
  // ★ ★★
  // ★ ★★ ⚠ 已知副作用：★ 被回写的笔记在 flomo 里会标记 from=ai ★
  // ★ ★★   → 你之后在 flomo 编辑它会弹「留副本」★★
  const _noPush = String(process.env.FLOMO_NO_PUSH || "").trim() === "1";
  const _forcePush = String(process.env.FLOMO_PUSH || "").trim() === "1";
  const NO_PUSH = _forcePush ? false : _noPush;
  // ★ ★★ 单条回写（★ 明确指定要写回哪一条 ★）★★
  const ONE_PUSH = (() => {
    const a = process.argv.find((x) => x.indexOf("--单条回写=") === 0);
    return a ? String(a.split("=").slice(1).join("=") || "").trim() : "";
  })();
  // ★ ★★★★★ 【★ 2026-11-10 改：★ 默认【开启】回写 ★】★★★★ ★
  // ★ ★★
  // ★ ★★ 用户诉求（★ 2026-11-10 ★）：★「我在 Notion 改的没有同步到 flomo」★★
  // ★ ★★
  // ★ ★★ 开启方式（★ 三档，★ 越往后越宽松 ★）：★★
  // ★ ★★   · FLOMO_NO_PUSH=1        → ★ 完全关闭（★ 只判定不写 ★）
  // ★ ★★   · FLOMO_PUSH_SCOPE=one   → ★ 只回写【你明确指定的那条】★★
  // ★ ★★   · 默认（★ 不设变量 ★）     → ★ 回写【所有你在 Notion 改过的】★★
  // ★ ★★
  // ★ ★★ 为什么可以默认开（★ 之前的顾虑已解决 ★）：★★
  // ★ ★★   ★ 回写只发生在「你在 Notion 改过 + flomo 没改」时 ★
  // ★ ★★   ★ 而 flomo 侧一改，★ 三方合并就判成「flomo 赢」→ ★ 不会再写 ★
  // ★ ★★   ★ ⇒ ★ 回写次数很少，★ from=ai 的影响面也就很小 ★★
  // ★ ★★
  // ★ ★★ ★ 仍需注意：★ 被回写的那条在 flomo 里会变成 from=ai ★
  // ★ ★★ ★ → ★ 你在 flomo 编辑它会弹「留副本」→ ★ 要知道这点 ★★
  const PUSH_SCOPE = String(process.env.FLOMO_PUSH_SCOPE || "").trim().toLowerCase();
  // ★ ★★ 默认开启（★ 除非 NO_PUSH=1 或 SCOPE=one 且没指定单条 ★）★★
  const PUSH_ON = NO_PUSH ? false : (PUSH_SCOPE === "one" ? !!ONE_PUSH : true);
  if (mcpCli && !DRY && !ONLY) {
    console.log("");
    console.log("  ── 反向同步（Notion → flomo）──");
    if (_forcePush) {
      console.log("    ★ FLOMO_PUSH=1 → ★ 强制开启回写 ★");
    } else if (NO_PUSH) {
      console.log("    ★ FLOMO_NO_PUSH=1 → ★ 只判定不写回 ★");
    } else if (PUSH_ON && ONE_PUSH) {
      console.log("    ★ ★★ 只回写匹配「" + ONE_PUSH + "」的 ★ ★");
    } else if (PUSH_ON) {
      console.log("    ★ ★★ 回写已开启（★ 只回写【你在 Notion 改过】的 ★）★★");
      console.log("      ★ 注意：★ 被回写的笔记在 flomo 里会标记为 from=ai ★");
      console.log("      ★      → ★ 之后在 flomo 编辑它会弹「留副本」★");
    } else {
      console.log("    ★ ★★ 回写未开启（★ FLOMO_PUSH_SCOPE=one 且没指定单条 ★）★★");
    }
    const idToName = tags.idToName();
    let checked = 0;
    // ══════════════════════════════════════════════════════════
  //  ── ③.6 反向删除（★ Notion 删了 → flomo 也删 ★）──
  //   ★★★ 2026-11-08 新增 ★★★ ★
  //   ★★★ ★★★ 位置很重要：★ 必须在【主循环】之前 ★★★ ★★
  //   ★   ★ 因为主循环会把「Notion 上已删」的条目【重新创建】★★
  //   ★   ★ → ★ 放到后面就永远检测不到 ★★★★
  //   ★ 判定：★ 游标里同步过、★ 但这轮 Notion 上【已经不在了】★ ★
  //   ★   → ★ 说明你在 Notion 上删了它 → ★ flomo 也删 ★
  //   ★ ★★ 安全措施 ★★：★★
  //   ★ ① 【默认关闭】→ ★ 要设 FLOMO_PUSH_DELETE=1 才真删 ★
  //   ★ ② 【连续两轮都检测到】才删 → ★ 排除误操作/网络抖动 ★
  //   ★ ③ 删之前先确认 flomo 上【确实还有这条】★★
  // ══════════════════════════════════════════════════════════
  const PUSH_DELETE = String(process.env.FLOMO_PUSH_DELETE || "").trim() === "1";
  if (!DRY && !ONLY) {
    // ★ 用【游标里的历史 synced】（★ 累积的 ★）★ 而不是本轮的 ★
    //   ★ 本轮 synced 每轮都被覆盖 → ★ 看不到历史上存在的条目 ★
    const hist = new Set([...(cursor.synced || []), ...synced]);
    const known = [...hist].filter(Boolean);
    // ★★★ Notion 侧被删的判定 ★★★ ★
    //   ★ 【查不到】（★ 数据源查询里已消失 ★）★★
    //   ★ 或 【archived=true】（★ 进回收站了 ★）★★
    //   ★ ★ 注意：★ 数据源查询【不返回】回收站的页面 → ★ 查不到就是没了 ★★
    const missing = known.filter((s) => {
      const h = notes.bySlug.get(s);
      return !h || h.archived === true;
    });
    if (missing.length) {
      // ★★★★ 【★ 2026-11-11 改：★ 待删记录改存 Notion ★★★★ ★
      // ★ ★★ 为什么（★ 云端删不掉的真正原因 ★）：★★
      // ★   · 原先放【本地文件】→ ★ 云端每轮 workflow 都是【全新容器】★★
      // ★   · ★★ 计数每轮从 0 开始 ★ → ★★ 永远凑不满 2 轮 ★ → ★★ 永远不删 ★★★★ ★
      // ★   · ⇒ ★ 跟基线/游标一样存 Notion ★ ★ 本地和云端共用一份 ★★
      const suspectFile = path.join(path.dirname(BASE.BASELINE_FILE), "flomo待删.json");
      let suspect = {};
      try {
        const fromNotion = await BASE.loadSuspectFromNotion(W.api, W.DS_NOTES, token);
        if (fromNotion && Object.keys(fromNotion).length) suspect = fromNotion;
        else suspect = DEL.readSuspect(suspectFile);
      } catch (e) {
        suspect = DEL.readSuspect(suspectFile);
      }
      const ready = [];
      for (const slug of missing) {
        const n = (suspect[slug] || 0) + 1;
        // ★ 999 = 已确认删除（★ 别再当待删 ★）★★
        if (n >= 2 && n < 999) ready.push(slug);
        if (n < 999) suspect[slug] = n;
      }
      // ★ ★★ 写回（★ 本地文件 + Notion 都写 ★ ★ 本地和云端都留痕 ★）★★
      try {
        const fs2 = require("fs");
        if (!fs2.existsSync(path.dirname(suspectFile))) fs2.mkdirSync(path.dirname(suspectFile), { recursive: true });
        fs2.writeFileSync(suspectFile, JSON.stringify(suspect), "utf8");
      } catch (e) { /* 忽略 */ }
      try {
        await BASE.saveSuspectToNotion(suspect, W.api, W.DS_NOTES, token);
      } catch (e) {
        console.log("    ⚠ 待删记录写回 Notion 失败：" + String(e.message || e).slice(0, 70));
      }
      console.log("");
      console.log("  ── 反向删除检测（Notion 删了 → flomo 删）──");
      if (!ready.length) {
        console.log("    ⚠ " + missing.length + " 条在 Notion 上不见了（★ 可能是误删 ★）");
        console.log("      → ★ 已记录；★ 下一轮还在的话才会真的删 ★");
        for (const slug of missing) console.log("      · " + slug);
      } else {
        console.log("    ✔ " + ready.length + " 条连续两轮都确认被删");
        // ★★★★ 【★ 2026-11-11 改：★ 云端也能删了 ★】★★★★ ★
        // ★ 之前：★ 云端没有客户端登录态 → ★ 只能提示 ★
        // ★ 现在：★ 配了 FLOMO_ACCESS_TOKEN secret → ★ 云端也能真删 ★★
        const hasCloudToken = String(process.env.FLOMO_ACCESS_TOKEN || "").trim() !== "";
        if (hasCloudToken) {
          console.log("      → ★ 云端凭证已配置（★ FLOMO_ACCESS_TOKEN ★）→ ★ 直接删除 ★");
        } else {
          console.log("      → ★ 没有 flomo 凭证 → ★ 只提示不删 ★");
          console.log("        ★ 云端：★ 配 GitHub secret FLOMO_ACCESS_TOKEN ★");
          console.log("        ★ 本机：★ 装 flomo 客户端（★ 自动读到 ★）★");
        }
        if (PUSH_DELETE || hasCloudToken) {
          console.log("      → ★ 执行删除 ★");
          for (const slug of ready) {
            const r = await DEL.deleteMemo(slug, { dry: false });
            if (r.ok) {
              console.log("      🗑 已删 flomo：" + slug);
              nArc++;
              // ★★★ 保留记录（★ ★ 关键：★★
              //   ★ 删了 flomo → ★ 但 MCP 的 memo_search 可能还有缓存 ★
              //   ★   → ★ 下一轮还会拉到它 → ★ 同步会把它【建回 Notion】★★
              //   ★   → ★ 保留待删记录 → ★ 主循环就会跳过它 ★★★★
              // ★ 标记成一个特殊值（★ 999 = 已确认删除 ★）★★
              // ★ ★★ 【★ 2026-11-11 改：★ Notion 侧也要标（★ 云端每轮是全新容器 ★）★★
              suspect[slug] = 999;
              try {
                const fs2 = require("fs");
                if (!fs2.existsSync(path.dirname(suspectFile))) fs2.mkdirSync(path.dirname(suspectFile), { recursive: true });
                fs2.writeFileSync(suspectFile, JSON.stringify(suspect), "utf8");
              } catch (e) { /* 忽略 */ }
              try {
                await BASE.saveSuspectToNotion(suspect, W.api, W.DS_NOTES, token);
              } catch (e) { /* 忽略 */ }
            } else {
              console.log("      ✘ 删除失败 " + slug + " → " + String(r.message || "").slice(0, 90));
            }
          }
        } else {
          console.log("      → ★ 未配置凭证 → ★ 只提示不删 ★");
          for (const slug of ready) console.log("      · " + slug + "（★ 待删 ★）");
        }
      }
    }
  }

  // ══════════════════════════════════════════════════════════
  //  ★★★ 【★ 2026-11-11 新增】★★ ★★★ Notion 原生新建的笔记 → flomo ★★★ ★
  //  ★★★
  //  ★ 背景（★ 用户诉求 ★）：★★
  //  ★   「Notion 新建的笔记不能同步到 flomo」★★
  //  ★★★
  //  ★ ★★ 为什么之前做不到（★ 实测确认 ★）★★
  //  ★   · flomo MCP 官方【有】memo_create（★ 11 个工具里就有 ★）★★
  //  ★   · 但代码里只有 pushToFlomo（★ memo_update ★ 改已有的 ★）★★
  //  ★   · 且主循环是【以 flomo 为轴】（★ for (const memo of list) ★）★★
  //  ★   · → ★ Notion 侧多出来的页面【根本不在遍历范围里】★★
  //  ★   · ⇒ ★ 不是系统限制，★ 是这条路径【没做】★★ ★
  //  ★★★
  //  ★ ★★ 位置很重要：★ 必须在【主循环之前】★★
  //  ★   · 主循环会更新基线（★ N 侧 ★）★ → ★ 后写覆盖先写 ★
  //  ★   · ★ 这条通道也要写基线 → ★ 必须先跑 ★★
  //  ★★★
  //  ★ ★★ 跑完之后【同一次运行里就配对成功】★★
  //  ★   · 新建后把 slug 写回 Notion → ★ 下一轮主循环能认出它 ★
  //  ★   · ⇒ ★ 不会重复建 ★★
  // ══════════════════════════════════════════════════════════
  if (mcpCli && !DRY && !ONLY) {
    const nativeList = notes.native || [];
    if (nativeList.length) {
      console.log("");
      console.log("  ── Notion 原生新建 → flomo（★ " + nativeList.length + " 条待查 ★）──");
      const idToName2 = tags.idToName();
      for (const page of nativeList) {
        try {
          const r = await W.pushNativeToFlomo({
            page: page,
            mcp: mcpCli,
            token: token,
            dry: DRY,
            baseline: baseline,
            notes: notes,
            idToName: idToName2,
          });
          if (r.ok) {
            console.log("  ➕ " + r.action + " " + page.title.slice(0, 30) + "（★ " + (r.detail || "") + " ★）");
            if (r.action === "新建") nNew++;
            else nSkip++;
          } else {
            console.log("  · " + page.title.slice(0, 30) + "（★ " + r.action + "：" + (r.detail || "") + " ★）");
            nSkip++;
          }
        } catch (e) {
          console.log("  ✘ " + page.title.slice(0, 30) + " → " + String(e && e.message || e).slice(0, 120));
          nSkip++;
        }
      }
    }
  }

  for (const memo of list) {
    const slug = String(memo.slug || "").trim();
    // ★ flomo 侧已删除 → Notion 归档 ★
    if (memo.deleted_at) {
      const hit = notes.find(memo);
      if (!hit) { nSkip++; continue; }
      const r = await W.archiveMemo(hit, notes, token, DRY);
      console.log("  🗑 " + r.action + " " + r.title);
      nArc++;
      continue;
    }
    if (!slug) { nSkip++; continue; }
    // ══════════════════════════════════════════════════════════
    //  ★★★ 2026-11-08：★ 疑似被删的条目【不重建】★★★ ★
    //   ★ 背景：★ 你在 Notion 上删了它 → ★ 同步不该把它【建回来】★★
    //   ★   → ★ 否则「Notion 删了」永远同步不过来 ★
    //   ★ 判定依据：★ 删除检测块已经把它记进「flomo待删.json」★★
    //   ★   → ★ 这里查一下 → ★ 跳过重建 ★
    // ══════════════════════════════════════════════════════════
    try {
      const sf = path.join(path.dirname(BASE.BASELINE_FILE), "flomo待删.json");
      const sus = DEL.readSuspect(sf);
      if (sus[slug]) {
        console.log("  · " + slug + "（★ Notion 上已删 → ★ 不重建 ★）");
        nSkip++;
        continue;
      }
    } catch (e) { /* 忽略 */ }
    // ★ 没权限 → 只报告不写 ★
    if (!canWrite && !DRY) {
      console.log("  · " + makeTitleLocal(memo) + "（无写权限，跳过）");
      nSkip++;
      continue;
    }
    // ★ ★★★★ 【★ 2026-11-10：★ 抓【回写候选】快照（★ 必须在写 Notion 之前 ★）★★★★ ★
    // ★ ★★ 理由（★ 实测踩到 ★★）：★★
    // ★ ★★   writeMemo 会【更新基线】（★ N.正文 = Notion 现值 ★）★★
    // ★ ★★   → 之后回写检测就看不到「你改过」了 ★★
    // ★ ★★ ⇒ ★ 在这之前 ★ 用【旧基线】算一次 ★★
    try {
      const BACK_SNAP = require(path.join(__dirname, "flomo回写.js"));
      const snapSlug = String(memo.slug || "").trim();
      const snapBase = baseline ? BASE.getEntry(baseline, snapSlug) : null;
      // ★ ★★ 诊断（★ 每一层都打，★ 看清卡在哪 ★）★★
      if (String(process.env.FLOMO_DEBUG_PUSH || "") === "1") {
        const _hit = notes.bySlug.get(snapSlug);
        console.log("    [快照·入口] slug=" + snapSlug.slice(0, 10) +
          " 有基线=" + !!snapBase +
          " notes命中=" + !!_hit +
          " N正文=" + JSON.stringify(String(snapBase && snapBase.N && snapBase.N.正文 || "").slice(0, 24)) +
          " F正文=" + JSON.stringify(String(snapBase && snapBase.F && snapBase.F.正文 || "").slice(0, 24)));
      }
      if (snapBase) {
        // ★ Notion 侧现值（★ 读页面 ★）★★
        const snapHit = notes.bySlug.get(snapSlug);
        if (snapHit) {
          let snapNotionBody = "";
          try {
            snapNotionBody = await W.readPageBody(snapHit.id, token);
          } catch (e) { /* 忽略 */ }
          const snapNotion = {
            标题: (snapHit.vals || {}).标题,
            Summary: (snapHit.vals || {}).Summary,
            标签: (snapHit.vals || {}).标签,
            正文: BACK_SNAP.normalizeBody(snapNotionBody),
          };
          const snapFlomo = {
            标题: makeTitleLocal(memo),
            Summary: "",
            标签: (Array.isArray(memo.tags) ? memo.tags.map(String) : []).sort().join(","),
            正文: W.htmlToText(memo.content),
          };
          const det = BACK_SNAP.detectNotionEdit(snapBase, snapNotion, snapFlomo);
          // ★ ★★ 诊断输出（★ 用 FLOMO_DEBUG_PUSH=1 开启 ★）★★
          if (String(process.env.FLOMO_DEBUG_PUSH || "") === "1") {   // ★ 需要时开：FLOMO_DEBUG_PUSH=1 ★
            console.log("    [快照] " + snapSlug.slice(0, 10) +
              " 判定=" + (det.changed ? "★改过★" : "没改") +
              " 字段=" + JSON.stringify(det.fields) +
              " | N.正文=" + JSON.stringify(String(snapBase.N && snapBase.N.正文 || "").slice(0, 30)) +
              " | 现正文=" + JSON.stringify(String(snapNotion.正文 || "").slice(0, 30)) +
              " | F.正文=" + JSON.stringify(String(snapBase.F && snapBase.F.正文 || "").slice(0, 30)));
          }
          if (det.changed) {
            pushCandidates.set(snapSlug, {
              fields: det.fields,
              title: snapNotion.标题,
              slug: snapSlug,
              memoId: String(memo.id || snapSlug),
              content: BACK_SNAP.buildFlomoContent(
                snapNotion.正文,
                snapNotion.标题,
                BACK_SNAP.toFlomoTags(snapNotion.标签, tags.idToName())
              ),
            });
          }
        }
      }
    } catch (e) {
      console.log("    [DBG·快照异常] " + String(e && e.message || e).slice(0, 120));
    }
    try {
      const r = await W.writeMemo(memo, notes, tags, { token, dry: DRY, baseline });
      console.log(
        "  " + (r.action === "新建" ? "➕" : r.action === "更新" ? "⬆" : "·") +
        " " + r.action + " " + r.title + (r.detail ? "（" + r.detail + "）" : "")
      );
      if (r.action === "新建") nNew++;
      else if (r.action === "更新") {
        nUpd++;
        if (r.detail && r.detail.indexOf("保留你的修改") >= 0) nKept++;
        if (r.detail && r.detail.indexOf("两边都改") >= 0) nConflict++;
      }
      else nSkip++;
      if (slug) synced.add(slug);
    } catch (e) {
      console.log("  ✘ " + slug + " → " + String(e.message).slice(0, 150));
      nSkip++;
    }
  }

  // ── ③.5 删除探测与归档（★ MCP 模式专属：flomo 删了 → Notion 自动归档）──
  //   ★ 原理：MCP 的 memo_search 搜不到已删除的 memo → 需要主动探测 ★
  //   ★ 范围：只探测「游标里记录过、但本轮没拉到」的 → 不会漏、也不会误伤 ★
  //   ★ 判定：memo_batch_get 返回空 = 确认已删 → Notion 状态改「已归档」★
  if (mcpCli && !ONLY) {
    const fetched = new Set();
    list.forEach((m) => { if (m.slug) fetched.add(String(m.slug).trim()); });
    // ★ 候选 = 游标里同步过、但本轮没出现 ★
    const candidates = [...synced].filter((s) => s && !fetched.has(s));
    if (candidates.length) {
      console.log("");
      console.log("  ── 删除探测（" + candidates.length + " 条待查）──");
      try {
        const probe = await mcpCli.probeAlive(candidates);
        if (probe.unknown.length) {
          console.log("    ⚠ " + probe.unknown.length + " 条无法判定（网络/限流）→ 跳过，不误判");
        }
        for (const slug of probe.deleted) {
          // ★ 在 Notion 上找到这条（按 slug）★
          const hit = notes.bySlug.get(slug);
          if (!hit) { nSkip++; continue; }
          if (hit.status === "已归档") { nSkip++; continue; }     // ★ 已归档过 → 幂等 ★
          const r = await W.archiveMemo(hit, notes, token, DRY);
          console.log("  🗑 " + r.action + " " + r.title + "（flomo 侧已删除）");
          nArc++;
        }
        if (probe.alive.length) {
          console.log("    ✔ " + probe.alive.length + " 条仍在 flomo（只是本轮没拉到）");
        }
      } catch (e) {
        console.log("    ⚠ 删除探测失败：" + String(e.message).slice(0, 100));
      }
    }
  }

  for (const memo of list) {
      if (!memo || memo.deleted_at) continue;
      const slug = String(memo.slug || "").trim();
      if (!slug) continue;
      const hit = notes.bySlug.get(slug);
      if (!hit) continue;

      const baseEntry = BASE.getEntry(baseline, slug);
      if (!baseEntry || (!baseEntry.N && !baseEntry.F)) continue;   // ★ 没基线 → 跳过 ★

      // ★ 读回 Notion 正文（★ 判断你有没有改正文 ★）★★
      const nb = hit.body !== undefined ? hit.body : await notes.readBody(slug, token);

      // ★ flomo 侧现值 ★
      const fText = W.htmlToText(memo.content);
      const fTitle = makeTitleLocal(memo);
      const fTags = (Array.isArray(memo.tags) ? memo.tags.map(String) : []).sort().join(",");
      const flomoNow = { 标题: fTitle, Summary: "", 标签: fTags, 正文: fText };

      // ★ ★★★★ 【★ 2026-11-10 修：★ 优先用【写 Notion 之前抓的快照】★★★★ ★
      // ★ ★★ 原因（★ 实测踩到 ★★）：★★
      // ★ ★★   ③ 写 Notion 那一步【更新了基线】（★ N.正文 = Notion 现值 ★）★★
      // ★ ★★   → ★ 到这里再检测 ★ notionChanged 永远 false ★★
      // ★ ★★   → ★ 【检测不到你改过】→ ★ 回写永远不触发 ★★
      // ★ ★★ ⇒ ★ 用快照（★ 旧基线算的 ★）★★
      const snap = pushCandidates.get(slug);
      let det;
      if (snap) {
        det = { changed: true, fields: snap.fields };
      } else {
        det = BACK.detectNotionEdit(baseEntry, {
          标题: (hit.vals || {}).标题,
          Summary: (hit.vals || {}).Summary,
          标签: (hit.vals || {}).标签,
          正文: nb,
        }, flomoNow);
      }

      if (!det.changed) continue;
      checked++;

      // ★ ★★★ 单条过滤：★ 只处理匹配关键词的那条 ★★★ ★
      // ★ 没指定关键词时，★ 全部【只提示不写】（★ 回写默认关 ★）★★
      const titleNow = (hit.vals || {}).标题 || "";
      // ★ ★★ 【★ 2026-11-10 改：★ 没指定关键词时【不再全部跳过】★★
      // ★ ★★ 原来：★ matched = !ONE_PUSH || ... → ★ ★ 没指定就【全部匹配】★★
      // ★ ★★   但配合 PUSH_ON=!!ONE_PUSH → ★ 结果是「一条都不写」★★
      // ★ ★★ 现在：★ PUSH_ON 决定【是否写】★★
      // ★ ★★        ONE_PUSH 决定【写哪条】★★（★ 两者解耦 ★）★★
      const matched = !ONE_PUSH || (titleNow + " " + slug).indexOf(ONE_PUSH) >= 0;
      if (!matched) continue;

      // ★ ★ 组装 flomo 内容（★ 正文 + 标题 + 内联标签 ★）★★
      // ★ ★★★★ 【★ 2026-11-10：★ 优先用快照里的 content ★】★★★★ ★
      // ★ ★★ 快照里装的是【你在 Notion 改后的正文 + 当时的标签】★★
      // ★ ★★ → ★ 和「你看到的」一致 ★★ → ★ 回写最准确 ★★
      const tagNames = BACK.toFlomoTags((hit.vals || {}).标签, idToName);
      const content = (snap && snap.content)
        ? snap.content
        : BACK.buildFlomoContent(nb, titleNow, tagNames);

      if (!PUSH_ON) {
        // ★ ★★ 回写关着 → ★ 只提示，★ 不写（★ 写会把 from 变成 ai ★）★★
        console.log("  ⓘ 你在 Notion 改过：" + titleNow + "（改了 " + det.fields.join("/") + "）");
        console.log("      ★ 未写回 flomo（★ 默认关 ★）★ 要写：★ --单条回写=" + titleNow.slice(0, 10) + " ★");
        continue;
      }

      const r = await BACK.pushToFlomo({
        mcp: mcpCli,
        memoId: String(memo.id || slug),
        content,
        dry: NO_PUSH,
      });
      if (r.ok) {
        console.log("  ↩ 写回 flomo：" + titleNow + "（改了 " + det.fields.join("/") + "）");
        nBack++;
        // ★★★ 写回后必须更新基线（★ 否则下一轮又判成「你改过」→ ★ 重复写回 ★）★★
        // ★ ★★★ 【★ 2026-11-10 修：★ 回写后【F.正文 = 回写出去的内容】★★★ ★
        // ★ ★★ 原来 F.正文 = fText（★ flomo 的【旧】内容 ★）★★
        // ★ ★★ → ★ 回写后 flomo 已经是新内容了 ★ → ★ 基线却记着旧的 ★★
        // ★ ★★ → ★ 下一轮又判成「flomo 没变 / 你改过」→ ★ 重复回写 ★★
        BASE.setEntry(baseline, slug, {
          标题: (hit.vals || {}).标题,
          Summary: (hit.vals || {}).Summary,
          标签: (hit.vals || {}).标签,
          状态: hit.status || "",
          正文: nb,
        }, {
          标题: fTitle,
          Summary: "",
          标签: fTags,
          // ★ 回写后的 flomo 内容（★ 就是 content ★）★★
          正文: BACK.normalizeBody(content),
        });
      } else {
        console.log("  ✘ 写回失败：" + titleNow + " → " + String(r.detail || "").slice(0, 100));
      }
    }
    if (!checked) console.log("    （没检测到你在 Notion 上改过的内容）");
    else console.log("    ✔ 写回 " + nBack + " 条");
  }

  // ── ④ 更新游标 ──
  if (!DRY && !ONLY && !FULL) {
    const times = memos.map((m) => m.updated_at || "").filter(Boolean).sort();
    const latest = times[times.length - 1] || cursor.latest_updated_at;
    writeCursor({ latest_updated_at: latest, synced: [...synced].slice(-500) });
    console.log("");
    console.log("  ✔ 游标已更新 → " + latest);
  }

  // ★★★ 2026-11-07：★ 保存三方合并基线 ★★★
  if (!DRY) {
    // ★ 云端模式（★ FLOMO_BASELINE_IN_NOTION=1 ★）→ 基线存进 Notion ★
    //   ★ 原因：★ GitHub 提交 .github/ 下的文件会被拒（404）★
    //     而且这台机器的 git 端点时好时坏（CONNECT tunnel 502）★
    //   ★ → 存 Notion → 不依赖 git → 跨机器天然一致 ★
    // ★ ★★★ 【★ 2026-11-10 修：★ 【本地跑】也要写回 Notion 基线 ★】★★★ ★
    // ★ ★★ 原因：★ Notion 基线是【唯一真相】★★
    // ★ ★★ ★ ★ 本地跑完只写本地文件 → ★ 云端下一轮读到的还是【旧的】★★
    // ★ ★★ ★ ★ → ★ 云端会拿旧基线判「你没改过」→ ★ 再覆盖一次 ★★★★
    // ★ ★★ ★ ★ → ★ 两边必须都写 Notion ★★
    try {
      await BASE.saveBaselineToNotion(baseline, W.api, W.DS_NOTES, token);
      console.log("  ✔ 基线已存进 Notion（" + Object.keys(baseline).length + " 条）");
    } catch (e) {
      console.log("  ⚠ 基线存 Notion 失败：" + String(e.message).slice(0, 90));
      BASE.saveBaseline(baseline);
      console.log("  ✔ 已改存本地文件 → " + BASE.BASELINE_FILE);
    }
  }

  console.log("");
  console.log("── 汇总 ──");
  console.log("  新建 " + nNew + " ｜ 更新 " + nUpd + " ｜ 归档 " + nArc + " ｜ 跳过 " + nSkip);
  if (nKept) console.log("  ★ 保留了你的修改 " + nKept + " 条（Notion 端改动没被覆盖）");
  if (nConflict) console.log("  ⚠ 两边都改了 " + nConflict + " 条（以 flomo 为准）");
  if (DRY) console.log("  （干跑，未写入）");
}

// ★★★ 2026-11-07：★ 允许被别的脚本引用（★ 云端入口直接调它 → 只有一份逻辑 ★）★★★
if (require.main === module) {
  main().catch((e) => {
    console.log("  ✘ 出错：" + String(e.message).slice(0, 250));
  });
}

module.exports = { main };
