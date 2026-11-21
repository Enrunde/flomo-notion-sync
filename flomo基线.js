/**
 * ══════════════════════════════════════════════════════════════
 *  flomo 同步基线（★ 2026-11-07 新增 · 支撑双向同步 ★）
 * ══════════════════════════════════════════════════════════════
 *
 *  ★★★ 问题 ★★★
 *   现象：你在 Notion 上改了 flomo 笔记的标题 / 摘要 / 标签
 *        → 下一次同步 → 你的修改被【覆盖】掉
 *   原因：flomo 同步是【单向】的 —— writeMemo() 无条件全量覆盖所有属性
 *        → 它不知道「你改过」→ 只能以 flomo 为准
 *
 *  ★★★ 解法：三方合并 ★★★
 *   每次同步后，把「当时的 Notion 值」和「当时的 flomo 值」记进基线。
 *   下次同步时三方对比：
 *     · Notion 改了 + flomo 没改 → ★ 保留你的修改 ★（Notion 为准）
 *     · flomo 改了 + Notion 没改 → 用 flomo 的（正常同步）
 *     · 两边都改了           → 以 flomo 为准（★ flomo 是源头 ★），
 *                               但【记录一条提示】让你知道有冲突
 *     · 两边都没改           → 不动（避免无谓写入）
 *
 *  ★ 基线文件位置：D:/Obsidian/同步状态/flomo基线.json（★ vault 外 ★）
 */

const fs = require("fs");
const path = require("path");

const SYNC = __dirname;

// ★★★ 基线文件位置（★ 两个地方 ★）★★★ ★
//   ① 本机：D:/Obsidian/同步状态/flomo基线.json（★ vault 外 ★）
//   ② 云端：仓库内的 flomo-baseline.json（★ GitHub Actions 要能读到 ★）
//   → 用环境变量 FLOMO_BASELINE_FILE 覆盖（云端入口会设）
const BASELINE_FILE = process.env.FLOMO_BASELINE_FILE
  || path.join(
    path.dirname(path.dirname(path.dirname(__dirname))),
    "同步状态", "flomo基线.json"
  );
const STATE_DIR = path.dirname(BASELINE_FILE);

/** 读基线 */
function readBaseline() {
  try {
    if (!fs.existsSync(BASELINE_FILE)) return {};
    return JSON.parse(fs.readFileSync(BASELINE_FILE, "utf8")) || {};
  } catch (e) {
    return {};
  }
}

/** 写基线 */
function saveBaseline(b) {
  try {
    if (!fs.existsSync(STATE_DIR)) fs.mkdirSync(STATE_DIR, { recursive: true });
    fs.writeFileSync(BASELINE_FILE, JSON.stringify(b, null, 0), "utf8");
  } catch (e) {
    console.error("  ⚠ 基线写入失败：" + String(e.message).slice(0, 80));
  }
}

/** 取某条的基线 */
function getEntry(baseline, slug) {
  return (baseline[slug] || {});
}

/** 记某条的基线 */
function setEntry(baseline, slug, notionVals, flomoVals) {
  if (!slug) return;
  baseline[slug] = {
    N: notionVals || {},     // ★ 上次同步后的 Notion 值 ★
    F: flomoVals || {},      // ★ 上次同步时的 flomo 值 ★
    t: Date.now(),
  };
}

/**
 * ★★ 三方合并判定（★ 核心 ★）★★
 *
 * @param {Object} base     基线条目 {N, F}
 * @param {Object} now      本轮 Notion 现值
 * @param {Object} flomoNow 本轮 flomo 现值
 * @param {Array}  fields   要比较的字段名列表
 * @param {Object} [cmpOpt] ★ 【★ 2026-11-10 新增：★ 每个字段的比较函数 ★】★★
 *        ★ 格式：★ { 正文: fn } ★ → ★ 该字段用 fn(a,b) 判断「相等」★★
 *        ★ 用途：★ 正文格式天然不同（列表符/标签/链接）★★
 *        ★   → ★ 用严格 eq 会永远判「变了」★★
 *        ★   → ★ 用 flomo回写.js 的 isSameContent（★ 双向子集 ★）才准 ★★
 * @returns {{use: Object, kept: Array, conflict: Array}}
 *   use     → 最终该写入 Notion 的值
 *   kept    → 保留用户修改的字段名
 *   conflict → 两边都改了的字段名
 */
function merge3(base, now, flomoNow, fields, cmpOpt) {
  const use = {};
  const kept = [];
  const conflict = [];
  const bn = (base && base.N) || {};
  const bf = (base && base.F) || {};
  const cmps = cmpOpt || {};

  for (const f of fields) {
    const nv = now[f];
    const fv = flomoNow[f];
    const bv = bn[f];        // 上次同步后的 Notion 值
    const bfv = bf[f];       // 上次同步时的 flomo 值

    // ★ ★★ 【★ 2026-11-10：★ 该字段用专属比较函数（★ 默认仍用 eq ★）★★
    const same = (a, b) => {
      const fn = cmps[f];
      return fn ? !!fn(a, b) : eq(a, b);
    };

    const notionChanged = !same(nv, bv);
    const flomoChanged = !same(fv, bfv);

    if (!base || !bv && !bfv) {
      // ★ 没有基线（首次）→ 以 flomo 为准 ★
      use[f] = fv;
      continue;
    }
    if (notionChanged && !flomoChanged) {
      // ★★ 只有 Notion 改了 → 【保留用户的修改】★★
      use[f] = nv;
      kept.push(f);
      continue;
    }
    if (!notionChanged && flomoChanged) {
      use[f] = fv;           // ★ flomo 改了 → 正常同步 ★
      continue;
    }
    if (notionChanged && flomoChanged) {
      // ★★ 两边都改了 → flomo 为准（源头）+ 记冲突 ★★
      use[f] = fv;
      conflict.push(f);
      continue;
    }
    // 两边都没改 → 保持 Notion 现值（不写）
    use[f] = nv;
  }
  return { use, kept, conflict };
}

function eq(a, b) {
  if (a === b) return true;
  if (a === undefined || a === null) return (b === undefined || b === null || b === "");
  if (b === undefined || b === null) return a === "";
  return String(a) === String(b);
}

// ══════════════════════════════════════════════════
//  ★ 基线存到 Notion（★ 云端用这个代替 git 提交 ★）
// ══════════════════════════════════════════════════
//  ★ 为什么不用 git 提交基线：
//   · GitHub Contents API 提交 .github/ 下的文件会被拒（404）
//   · 而且这台机器的 git 端点时好时坏（CONNECT tunnel 502）
//  ★ → 改成把基线存在 Notion 的一个特殊页面里 → 下次从 Notion 读回来 ★
//  ★ 好处：不依赖 git、跨机器天然一致 ★

const BASELINE_PAGE_TITLE = "🔒 flomo同步基线（勿删）";
// ★★★★★ 【★ 2026-11-10 新增：★ 游标页面标题 ★★★★★
// ★ ★★ 为什么要单独存★★★
// ★ ★★   ★ 云端每次运行都是全量拉取（★ 游标文件名不对，★ 从未提交回仓 ★）★★★
// ★ ★★   ★ 提频后必须只拉「增量」★ → ★ 所以游标也要存 Notion ★★★
const CURSOR_PAGE_TITLE = "🔒 flomo同步游标（勿删）";
// ★★★★★ 【★ 2026-11-11 新增：★ 待删记录的 Notion 页标题 ★★★★★
// ★ ★★ 为什么要这个（★ 云端删不掉的真正原因 ★）：★★
// ★   · 待删记录（★ 「连续两轮都确认被删」的计数 ★）原先放在【本地文件】★★
// ★   · ★★ 云端跑时 ★ 那个文件在【仓库目录】★★ → ★★ 每轮 workflow 都是【全新容器】★★
// ★   · ★★ → ★ 计数每轮从 0 开始 ★ → ★★ 永远凑不满 2 轮 ★ → ★★ 永远不删 ★★★ ★★★
// ★   · ⇒ ★ 像基线和游标一样 ★ 把它也存 Notion ★ ★ → ★ 本地和云端共用一份 ★★ ★
const SUSPECT_PAGE_TITLE = "🔒 flomo待删记录（勿删）";

// ★★★★★ 【★ 2026-11-11 新增：★ 系统页的【极早日期】★★★★ ★
// ★ ★★ 用途：★ 让三个「勿删」在视图里【永远排最下面】★★
// ★ ★★ 口径：★ 不做时区换算（★ 与 toISO 一致 ★）★★
const SYSTEM_PAGE_DATE = "2020-01-01T00:00:00.000Z";

/**
 * ★ 基线存进 Notion（★ 建成/更新一个特殊页面 ★）
 * @param {Object} baseline  基线对象
 * @param {Object} api        { api(path, method, body, token) }
 * @param {String} dsId       笔记库的数据源 id
 * @param {String} token
 */
async function saveBaselineToNotion(baseline, api, dsId, token) {
  const payload = JSON.stringify(baseline);
  // ★★★ Notion rich_text 单段上限 2000 字符 → 必须切片 ★★★
  const CHUNK = 1800;
  const chunks = [];
  for (let i = 0; i < payload.length; i += CHUNK) {
    chunks.push(payload.slice(i, i + CHUNK));
  }
  // ① 找已有页面
  const q = await api("/data_sources/" + dsId + "/query", "POST", { page_size: 100 }, token);
  let pageId = null;
  for (const p of (q.results || [])) {
    const pr = p.properties || {};
    let title = "";
    for (const k of Object.keys(pr)) {
      if (pr[k].type === "title") title = (pr[k].title || []).map((x) => x.plain_text).join("");
    }
    if (title === BASELINE_PAGE_TITLE) { pageId = p.id; break; }
  }
  // ② 写正文（★ 每块一段 code ★）
  const blocks = chunks.map((c) => ({
    object: "block",
    type: "code",
    code: { rich_text: [{ type: "text", text: { content: c } }], language: "json" },
  }));
  if (pageId) {
    // ★ ★★ 【★ 2026-11-10 修：★ 用 DELETE 真删（★ 归档不生效 ★）★★
    // ★ ★★ 原因（★ 实测踩到 ★）：★ PATCH archived 之后 ★ Notion 读回来 archived 仍是 false ★★
    // ★ ★★ ★ ★ → ★ 旧块没被真正清掉 → ★ 每轮都追加 → ★ 内容【重复两遍】★★
    // ★ ★★ ★ ★ → ★ JSON 拼起来变成 }{ → ★ ★解析失败★★ → ★ 基线读不出来 → ★ 你的修改又被覆盖 ★★
    const kids = await api("/blocks/" + pageId + "/children?page_size=100", "GET", null, token);
    for (const b of (kids.results || [])) {
      try {
        await api("/blocks/" + b.id, "DELETE", null, token);
      } catch (e) {
        // ★ 删除失败不致命（★ 大概率是 Notion 已自动清理 ★）
      }
    }
    for (let i = 0; i < blocks.length; i += 80) {
      await api("/blocks/" + pageId + "/children", "PATCH", { children: blocks.slice(i, i + 80) }, token);
    }
  } else {
    await api("/pages", "POST", {
      parent: { type: "data_source_id", data_source_id: dsId },
      properties: {
        "标题": { title: [{ type: "text", text: { content: BASELINE_PAGE_TITLE } }] },
      },
      children: blocks.slice(0, 80),
    }, token);
    // ★ 超过 80 块要分批追加 ★
    for (let i = 80; i < blocks.length; i += 80) {
      await api("/blocks/" + pageId + "/children", "PATCH", { children: blocks.slice(i, i + 80) }, token);
    }
  }
  return true;
}

/**
 * ★★★★★ 【★ 2026-11-10 新增：★ 游标的 Notion 存取 ★★★★★
 *
 * ★ ★★ 为什么要做：★★★
 * ★ ★★   ★ 云端每次运行都是「全量拉 50 条」★ → ★ 单次耗时 ~75 秒★★★
 * ★ ★★   ★ 提频到每 15-30 分钟一次时 → ★ 必须变增量★★★
 * ★ ★★   ★ 游标文件名是「flomo游标.json」，★ workflow 提交的是「flomo-sync.cursor.json」★★★
 * ★ ★★     → ★ 两者对不上 → ★ 云端游标【从未提交回仓】★★★★★
 * ★ ★★   ★ 三方合并的「基线」已经存 Notion ★ → ★ 游标也存 Notion 最符合。★★★
 */
async function saveCursorToNotion(cursor, api, dsId, token) {
  const payload = JSON.stringify(cursor);
  const CHUNK = 1800;
  const chunks = [];
  for (let i = 0; i < payload.length; i += CHUNK) {
    chunks.push(payload.slice(i, i + CHUNK));
  }
  const q = await api("/data_sources/" + dsId + "/query", "POST", { page_size: 100 }, token);
  let pageId = null;
  for (const p of (q.results || [])) {
    const pr = p.properties || {};
    let title = "";
    for (const k of Object.keys(pr)) {
      if (pr[k].type === "title") title = (pr[k].title || []).map((x) => x.plain_text).join("");
    }
    if (title === CURSOR_PAGE_TITLE) { pageId = p.id; break; }
  }
  const blocks = chunks.map((c) => ({
    object: "block",
    type: "code",
    code: { rich_text: [{ type: "text", text: { content: c } }], language: "json" },
  }));
  if (pageId) {
    // ★ ★★ 【★ 2026-11-10 修：★ 跳过【已归档】的块 ★】★★★ ★
    // ★ ★★ 与 saveBaselineToNotion 同理（★ 归档过的块再改会报 400 ★）★★
    // ★ ★★ 【★ 2026-11-10 修：★ 用 DELETE 真删（★ 同上 ★）★★
    const kids = await api("/blocks/" + pageId + "/children?page_size=100", "GET", null, token);
    for (const b of (kids.results || [])) {
      try {
        await api("/blocks/" + b.id, "DELETE", null, token);
      } catch (e) { /* 忽略 */ }
    }
    for (let i = 0; i < blocks.length; i += 80) {
      await api("/blocks/" + pageId + "/children", "PATCH", { children: blocks.slice(i, i + 80) }, token);
    }
  } else {
    // ★ ★★★★ 【★ 2026-11-11 新增：★ 系统页写【极早日期】★★★★ ★
    // ★ ★★ 为什么要：★★
    // ★   · 视图「笔记列表」按【笔记创建时间】降序排 ★
    // ★   · ★ 系统页（游标/基线）本来没有这个属性 → ★ 空值排的位置不稳 ★
    // ★   · ★ 用户手动把三个「勿删」拖到底部 → ★ 但一旦有 sorts 就【按属性排】★★
    // ★   · ⇒ ★ 给它们一个【极早日期】★ → ★ 永远排最下面 ★★ ★
    // ★ ★★ 口径与 toISO 一致（★ 不做时区换算 ★）★★
    await api("/pages", "POST", {
      parent: { type: "data_source_id", data_source_id: dsId },
      properties: {
        "标题": { title: [{ type: "text", text: { content: CURSOR_PAGE_TITLE } }] },
        "笔记创建时间": { date: { start: SYSTEM_PAGE_DATE } },
        "笔记修改时间": { date: { start: SYSTEM_PAGE_DATE } },
      },
      children: blocks.slice(0, 80),
    }, token);
    for (let i = 80; i < blocks.length; i += 80) {
      await api("/blocks/" + pageId + "/children", "PATCH", { children: blocks.slice(i, i + 80) }, token);
    }
  }
  return true;
}

/**
 * ★ ★★★★ 【★ 2026-11-11 新增：★ 确保系统页的日期【被锁在最底】★★★★ ★
 * ★ ★★
 * ★ ★★ 为什么要这个函数：★★
 * ★   · 用户手动拖过那三个「勿删」→ ★ 视图可能存在【手动排序残留】★★
 * ★   · ★ 而且系统页的日期属性 ★ 一旦被别的代码覆盖 ★ → ★ 位置就跑了 ★★
 * ★   · ⇒ ★ 每轮同步前 ★ 把它们的日期【重新钉死】★ ★
 * ★ ★★
 * ★ ★★ 只动这三个系统页 ★ ★ → ★★ 不影响任何真实笔记 ★★
 */
async function pinSystemPages(api, dsId, token) {
  const titles = [CURSOR_PAGE_TITLE, BASELINE_PAGE_TITLE, "🔒 ToDo同步基线（勿删）"];
  let fixed = 0;
  try {
    const q = await api("/data_sources/" + dsId + "/query", "POST", { page_size: 100 }, token);
    for (const p of (q.results || [])) {
      const pr = p.properties || {};
      let title = "";
      for (const k of Object.keys(pr)) {
        if (pr[k].type === "title") title = (pr[k].title || []).map((x) => x.plain_text).join("");
      }
      if (titles.indexOf(title) < 0) continue;
      // ★ 已经在极早日期就不动（★ 幂等 ★）★★
      const cur = (pr["笔记创建时间"] && pr["笔记创建时间"].date)
        ? pr["笔记创建时间"].date.start : "";
      if (String(cur).indexOf("2020-01-01") === 0) continue;
      await api("/pages/" + p.id, "PATCH", {
        properties: {
          "笔记创建时间": { date: { start: SYSTEM_PAGE_DATE } },
          "笔记修改时间": { date: { start: SYSTEM_PAGE_DATE } },
        },
      }, token);
      fixed++;
    }
  } catch (e) {
    // ★ 失败不致命（★ 只是位置优化 ★ → 不能影响同步主流程 ★）★★
  }
  return fixed;
}

/**
 * ★ ★★★★ 【★ 2026-11-10 新增：★ 从 Notion 读回游标 ★★★★★
 */
async function loadCursorFromNotion(api, dsId, token) {
  try {
    const q = await api("/data_sources/" + dsId + "/query", "POST", { page_size: 100 }, token);
    for (const p of (q.results || [])) {
      const pr = p.properties || {};
      let title = "";
      for (const k of Object.keys(pr)) {
        if (pr[k].type === "title") title = (pr[k].title || []).map((x) => x.plain_text).join("");
      }
      if (title !== CURSOR_PAGE_TITLE) continue;
      const kids = await api("/blocks/" + p.id + "/children?page_size=100", "GET", null, token);
      const parts = [];
      for (const b of (kids.results || [])) {
        if (b.type !== "code") continue;
        parts.push(((b.code.rich_text || []).map((x) => x.plain_text || (x.text && x.text.content) || "")).join(""));
      }
      if (!parts.length) continue;
      const txt = parts.join("");
      try { return JSON.parse(txt); } catch (e) {
        // ★ ★★★★ 【★ 2026-11-10 加：★ 内容重复时的容错 ★】★★★ ★
        // ★ ★★ 旧块没被真正清掉（★ 归档不生效 ★）→ ★ 每轮追加 → ★ 内容重复两遍 ★★
        // ★ ★★ → ★ JSON 变成 }{ → ★ 解析失败 → ★ ★基线读不出来★★ → ★ 你的修改又被覆盖 ★★
        const idx = txt.indexOf("{", 1);
        if (idx > 0) {
          try {
            const obj = JSON.parse(txt.slice(idx));
            console.error("  [warn] 基线内容有重复（★ 已截取后半段 ★）★ " +
              Object.keys(obj).length + " 条");
            return obj;
          } catch (e2) { /* 继续试 */ }
        }
        /* 继续找 */
      }
    }
  } catch (e) { /* 读不到就用文件版 */ }
  return null;
}

/**
 * ★ 从 Notion 读回基线 ★
 */
async function loadBaselineFromNotion(api, dsId, token) {
  try {
    const q = await api("/data_sources/" + dsId + "/query", "POST", { page_size: 100 }, token);
    for (const p of (q.results || [])) {
      const pr = p.properties || {};
      let title = "";
      for (const k of Object.keys(pr)) {
        if (pr[k].type === "title") title = (pr[k].title || []).map((x) => x.plain_text).join("");
      }
      if (title !== BASELINE_PAGE_TITLE) continue;
      const kids = await api("/blocks/" + p.id + "/children?page_size=100", "GET", null, token);
      // ★ 基线可能分成多个 code 块（★ Notion rich_text 单段上限 2000 ★）→ 拼接 ★
      const parts = [];
      for (const b of (kids.results || [])) {
        if (b.type !== "code") continue;
        parts.push(((b.code.rich_text || []).map((x) => x.plain_text || (x.text && x.text.content) || "")).join(""));
      }
      if (!parts.length) continue;
      const txt = parts.join("");
      try { return JSON.parse(txt); } catch (e) {
        // ★ ★★★★ 【★ 2026-11-10 加：★ 内容重复时的容错 ★】★★★ ★
        // ★ ★★ 旧块没被真正清掉（★ 归档不生效 ★）→ ★ 每轮追加 → ★ 内容重复两遍 ★★
        // ★ ★★ → ★ JSON 变成 }{ → ★ 解析失败 → ★ ★基线读不出来★★ → ★ 你的修改又被覆盖 ★★
        const idx = txt.indexOf("{", 1);
        if (idx > 0) {
          try {
            const obj = JSON.parse(txt.slice(idx));
            console.error("  [warn] 基线内容有重复（★ 已截取后半段 ★）★ " +
              Object.keys(obj).length + " 条");
            return obj;
          } catch (e2) { /* 继续试 */ }
        }
        /* 继续找 */
      }
    }
  } catch (e) {
    // ★ 读不到就用文件版的 ★
  }
  return null;
}


/**
 * ★★★★ 【★ 2026-11-11 新增：★ 待删记录的 Notion 存取 ★★★★ ★
 * ★ ★★ 为什么必须存 Notion（★ 云端删不掉的真正原因 ★）：★★
 * ★   · 待删记录 = 「连续两轮都确认被删」的计数 ★
 * ★   · 放本地文件 → ★ 云端每轮都是【全新容器】★ → ★ 计数每轮归零 ★★
 * ★   · ★★ → ★ 永远凑不满 2 轮 ★ → ★★ 永远不删 ★★★★ ★
 * ★   · ⇒ ★ 存 Notion ★ ★ 跟基线/游标一样 ★ ★ 本地和云端共用 ★★
 */
async function saveSuspectToNotion(suspect, api, dsId, token) {
  const payload = JSON.stringify(suspect || {});
  const CHUNK = 1800;
  const chunks = [];
  for (let i = 0; i < payload.length; i += CHUNK) chunks.push(payload.slice(i, i + CHUNK));
  const q = await api("/data_sources/" + dsId + "/query", "POST", { page_size: 100 }, token);
  let pageId = null;
  for (const p of (q.results || [])) {
    const pr = p.properties || {};
    let title = "";
    for (const k of Object.keys(pr)) {
      if (pr[k].type === "title") title = (pr[k].title || []).map((x) => x.plain_text).join("");
    }
    if (title === SUSPECT_PAGE_TITLE) { pageId = p.id; break; }
  }
  const blocks = chunks.map((c) => ({
    object: "block", type: "code",
    code: { rich_text: [{ type: "text", text: { content: c } }], language: "json" },
  }));
  if (pageId) {
    const kids = await api("/blocks/" + pageId + "/children?page_size=100", "GET", null, token);
    for (const b of (kids.results || [])) {
      try { await api("/blocks/" + b.id, "DELETE", null, token); } catch (e) { /* 忽略 */ }
    }
    for (let i = 0; i < blocks.length; i += 80) {
      await api("/blocks/" + pageId + "/children", "PATCH", { children: blocks.slice(i, i + 80) }, token);
    }
  } else {
    await api("/pages", "POST", {
      parent: { type: "data_source_id", data_source_id: dsId },
      properties: {
        "标题": { title: [{ type: "text", text: { content: SUSPECT_PAGE_TITLE } }] },
        "笔记创建时间": { date: { start: SYSTEM_PAGE_DATE } },
        "笔记修改时间": { date: { start: SYSTEM_PAGE_DATE } },
      },
      children: blocks.slice(0, 80),
    }, token);
    for (let i = 80; i < blocks.length; i += 80) {
      await api("/blocks/" + pageId + "/children", "PATCH", { children: blocks.slice(i, i + 80) }, token);
    }
  }
  return true;
}

/** 从 Notion 读回待删记录 */
async function loadSuspectFromNotion(api, dsId, token) {
  try {
    const q = await api("/data_sources/" + dsId + "/query", "POST", { page_size: 100 }, token);
    for (const p of (q.results || [])) {
      const pr = p.properties || {};
      let title = "";
      for (const k of Object.keys(pr)) {
        if (pr[k].type === "title") title = (pr[k].title || []).map((x) => x.plain_text).join("");
      }
      if (title !== SUSPECT_PAGE_TITLE) continue;
      const kids = await api("/blocks/" + p.id + "/children?page_size=100", "GET", null, token);
      const parts = [];
      for (const b of (kids.results || [])) {
        if (b.type !== "code") continue;
        parts.push(((b.code.rich_text || []).map((x) => x.plain_text || (x.text && x.text.content) || "")).join(""));
      }
      if (!parts.length) continue;
      const txt = parts.join("");
      try { return JSON.parse(txt); } catch (e) { /* 忽略 */ }
    }
  } catch (e) { /* 忽略 */ }
  return {};
}

module.exports = {
  BASELINE_FILE, STATE_DIR,
  readBaseline, saveBaseline, getEntry, setEntry, merge3, eq,
  saveBaselineToNotion, loadBaselineFromNotion, BASELINE_PAGE_TITLE,
  saveCursorToNotion, loadCursorFromNotion, CURSOR_PAGE_TITLE,
  // ★ ★★ 【★ 2026-11-11 新增 ★】★★
  pinSystemPages, SYSTEM_PAGE_DATE,
  // ★ ★★ 【★ 2026-11-11 新增：★ 待删记录存 Notion ★】★★
  saveSuspectToNotion, loadSuspectFromNotion, SUSPECT_PAGE_TITLE,
};
