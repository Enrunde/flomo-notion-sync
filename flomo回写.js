#!/usr/bin/env node
/**
 * ══════════════════════════════════════════════════════════════
 *  flomo 反向同步（★ Notion → flomo ★）★★★ 2026-11-08 新增 ★★★
 * ══════════════════════════════════════════════════════════════
 *
 *  ★★★ 为什么需要 ★★★
 *   现状：三方合并只【保护 Notion 侧】（★ 你在 Notion 改的不会被 flomo 覆盖 ★）
 *         但【从不写回 flomo】→ ★ 你在 Notion 改的内容，flomo 侧还是老的 ★
 *   ★ 用户原话：「在 Notion 改了内容，flomo 还是和原来一样」★★
 *
 *  ★★★ 怎么做 ★★★
 *   ① 读回 Notion 每条笔记的【正文】+【属性】★★
 *   ② 跟基线比：★ Notion 变了 + flomo 没变 → ★ 判定为「你改过」★★
 *   ③ 把 Notion 的内容组装成 flomo 格式（★ 正文 + 内联 #标签 ★）★★
 *   ④ 调 flomo MCP 的 memo_update 写回 ★
 *
 *  ★★★ 关键约束 ★★★
 *   ★ memo_update 的 id 是 flomo 的【memo id】（★ 不是 slug ★）★★
 *   ★ 正文超 500 字会 content_truncated → ★ 写回前必须用 memo_batch_get 取完整正文 ★
 *   ★ 只写回「正文」和「标签」：★ flomo 没有独立的标题/摘要字段 ★
 *   ★   → ★ 标题写回 = 改内容第一行（★ flomo 的标题就是第一行 ★）★★
 */

const path = require("path");
const fs = require("fs");

const SYNC = __dirname;

/** ★ flomo 支持的 Markdown 子集（★ 从 get_format_guide 得知 ★）★★
 *  ★ 只支持：加粗、高亮、下划线、有序/无序列表 ★
 *  ★ 不支持：标题、引用、代码块、链接 ★
 *  → ★ 所以 Notion 的标题不能直接写成 # 标题 → ★ 要写成普通文字 ★★
 */
const FLOMO_STRIP = [
  { re: /^#{1,6}\s+/gm, to: "" },        // ★ 去掉 Markdown 标题标记 ★
  { re: /^>\s?/gm, to: "" },              // ★ 去掉引用标记 ★
  { re: /```[\s\S]*?```/g, to: "" },      // ★ 去掉代码块 ★
  { re: /\[([^\]]*)\]\(([^)]+)\)/g, to: "$1" },  // ★ 链接只留文字 ★
];



/**
 * ★ 正文是否【只差结构、不差文字】★（★ 判定「用户有没有改内容」★）
 *
 * ★★★ 场景 ★★★
 *   flomo 原文：★ 「#标签行」★ + 正文 + 「🖼 图片」★
 *   Notion 侧：★ 正文（★ 标签被拆成属性 ★ 图片变成文件块 ★）★★
 *   → ★ 两侧文字【完全一样】★ → ★ 用户没改内容 ★
 *
 * ★ 做法：★ 逐段比对（★ 按行 ★）★★
 *   ★ flomo 每一行 → ★ 要么在 Notion 侧找到（★ 忽略格式差异 ★）★★
 *   ★   要么它是【纯标签行】或【附件行】→ ★ 跳过 ★★
 *   ★ 都满足 → ★ 用户没改 ★
 */
function isSameContent(notionBody, flomoBody) {
  const nLines = normalizeBody(notionBody).split(" ").filter(Boolean);
  const nStr = normalizeBody(notionBody);
  const fStr = normalizeBody(flomoBody);
  if (nStr === fStr) return true;
  // ★ 逐行检查：★ flomo 的每一行（★ 去掉纯标签行和附件行 ★）★★
  const fLines = String(flomoBody || "")
    .split("\n").map((l) => l.trim()).filter(Boolean);
  for (const raw of fLines) {
    const l = raw.trim();
    // ★ 纯标签行 → 跳过（★ Notion 侧把它拆成属性了 ★）★★
    if (/^#[^\s#]+$/.test(l)) continue;
    // ★ 附件行（★ 🖼 / 🎙 / 📎 ★）→ 跳过 ★
    if (/^[🖼🎙📎]/.test(l)) continue;
    // ★ 其他行 → 必须能在 Notion 侧找到（★ 归一化后 ★）★★
    const nl = normalizeBody(l);
    if (!nl) continue;
    if (nStr.indexOf(nl) < 0) return false;   // ★ 有实质内容在 Notion 侧消失了 → ★ 用户改过 ★
  }
  return true;
}

/**
 * ★ 正文归一化（★ 用于比较「用户改没改」★）
 *
 * ★★★ 为什么必须有：★★★ ★
 *   ★ flomo 原文（★ HTML / Markdown ★）★★
 *   ★   → ★ Notion 存储（★ 经 htmlToText + buildBlocks ★）★★
 *   ★   → ★ 读回来（★ 段落块拼接 ★）★★
 *   ★ 三者【格式天然不同】：★★
 *   ★   ★ 列表符 `- ` 没了 ★
 *   ★   ★ 链接 `<url>` 变成 `[url](url)` ★
 *   ★   ★ 行内 #标签 变成独立属性 ★
 *   ★   ★ 空行数量不同 ★
 *   ★ → ★ 直接比较【永远不相等】→ ★ 永远误判成「你改过」→ ★ 误写回 ★★★★
 *
 * ★ 做法：★ 抹掉所有【纯格式差异】，只留【实际文字内容】★★
 */
function normalizeBody(text) {
  let s = String(text || "");
  // ★ 链接 → 只留 URL（★ <> 和 []() 都归一 ★）★★
  s = s.replace(/\[([^\]]*)\]\(([^)]+)\)/g, "$2");
  s = s.replace(/<((?:https?|mailto):[^>]+)>/g, "$1");
  // ★ 列表符 / 引用符 / 标题井号 → 全去掉 ★
  s = s.replace(/^\s*[-*+]\s+/gm, "");
  s = s.replace(/^\s*\d+\.\s+/gm, "");
  s = s.replace(/^\s*>\s?/gm, "");
  s = s.replace(/^\s*#{1,6}\s+/gm, "");
  // ★ 行内 #标签 → 去掉（★ 标签单独比 ★）★★
  s = s.replace(/(^|\s)#[^\s#，。！？、；：,.;!?:"\'()（）【】\[\]]+/g, "$1");
  // ★ 所有空白 → 单空格 ★
  s = s.replace(/\s+/g, " ").trim();
  return s;
}

/**
 * ★ 把 Notion 的正文转成 flomo 能吃的格式 ★
 * @param {String} text
 * @returns {String}
 */
function toFlomoText(text) {
  let s = String(text || "");
  for (const r of FLOMO_STRIP) s = s.replace(r.re, r.to);
  return s.trim();
}

/**
 * ★ 把 Notion 的标签（relation id 列表）转成 flomo 的内联标签 ★
 * ★ 需要 id → 名字的映射（★ Notion 的 relation 只给 id ★）★★
 * @param {Array} tagIds
 * @param {Map} idToName
 * @returns {Array<String>}
 */
function toFlomoTags(tagIds, idToName) {
  const out = [];
  const ids = String(tagIds || "").split(",").map((s) => s.trim()).filter(Boolean);
  for (const id of ids) {
    const name = idToName && idToName.get(id);
    if (name) out.push(name);
  }
  return out;
}

/**
 * ★ 组装 flomo 的 content（★ 正文 + 内联标签 ★）★★
 * ★ flomo 的标签是【正文里的 #标签】★ → ★ 追加到正文末尾 ★
 * @param {String} body      Notion 正文
 * @param {String} title     Notion 标题（★ 可选 ★）
 * @param {Array} tags       flomo 标签名
 * @returns {String}
 */
function buildFlomoContent(body, title, tags) {
  let s = toFlomoText(body);
  // ══════════════════════════════════════════════════════════
  //  ★★★ 标题【绝不重复加】★★★ ★
  //   ★ Notion 的标题是从 flomo 正文第一行【提取】出来的 ★
  //   ★   → ★ 正文里已经包含了 ★
  //   ★   → ★ 再加一次 → ★ 内容重复 ★（★ 实测踩过 ★）★★
  //   ★ 唯一例外：★ 正文完全为空（★ 只有标题 ★）★★
  // ══════════════════════════════════════════════════════════
  const t = String(title || "").trim();
  if (t && !s.trim()) {
    s = t;
  }
  // ★ 标签：★ 追加为内联 #标签（★ 但只在正文里没有时才加 ★）★★
  const tg = (tags || []).map((x) => "#" + String(x).replace(/\s+/g, "")).filter(Boolean);
  if (tg.length) {
    const has = tg.every((x) => s.indexOf(x) >= 0);
    if (!has) s = s + "\n\n" + tg.join(" ");
  }
  return s;
}

/**
 * ★★ 写回 flomo ★★
 *
 * @param {Object} o
 *   mcp        FlomoMCP 实例
 *   memoId     flomo memo 的 id（★ 不是 slug ★）
 *   content    要写入的正文
 *   dry        ★ true = 只试不写 ★
 * @returns {Object} { ok, action, detail }
 */
async function pushToFlomo(o) {
  const mcp = o.mcp;
  const memoId = String(o.memoId || "").trim();
  const content = String(o.content || "");
  if (!mcp) return { ok: false, detail: "没有 MCP 客户端" };
  if (!memoId) return { ok: false, detail: "没有 memo id" };
  if (!content.trim()) return { ok: false, detail: "内容为空，不写" };

  if (o.dry) {
    return { ok: true, action: "待写回", detail: content.length + " 字符" };
  }

  // ★★★ 重要：★ 先用 memo_batch_get 取完整正文 ★★★
  //   ★ memo_update 的文档明确说：含 content_truncated 时必须先取完整 ★
  //   ★ 否则会用【截断的正文】覆盖原笔记 → ★ 内容丢失 ★★★
  let full = content;
  try {
    const got = await mcp.call("memo_batch_get", { ids: [memoId] });
    const arr = Array.isArray(got) ? got : (got && got.memos) || [];
    const m = arr[0];
    if (m && m.content && !m.content_truncated) {
      // ★ 原笔记完整 → ★ 保留它的标签 ★
      const origTags = Array.isArray(m.tags) ? m.tags.map(String) : [];
      if (origTags.length) {
        // ★ content 里已经有标签了 → ★ 去掉重复的尾部标签 ★
        const lines = content.split("\n");
        const last = lines[lines.length - 1].trim();
        const hasTailTag = /^(\s*#\S+)+\s*$/.test(last);
        if (!hasTailTag) {
          full = content + "\n\n" + origTags.map((x) => "#" + x.replace(/\s+/g, "")).join(" ");
        }
      }
    }
  } catch (e) {
    // ★ 取不到完整正文 → ★ 仍然写（★ 但要记录 ★）★★
    return {
      ok: false,
      detail: "取完整正文失败（" + String(e.message || e).slice(0, 60) + "）→ 放弃写回（★ 防内容丢失 ★）",
    };
  }

  try {
    const res = await mcp.call("memo_update", { id: memoId, content: full });
    const wc = res && res.word_count;
    return { ok: true, action: "写回 flomo", detail: wc ? (wc + " 字符") : undefined };
  } catch (e) {
    return { ok: false, detail: String(e.message || e).slice(0, 120) };
  }
}

/**
 * ★★★ 判定一条笔记「是不是你（用户）在 Notion 上改过」★★★ ★
 *
 * @param {Object} baseEntry  基线条目 {N, F}
 * @param {Object} notionNow  Notion 现值 { 标题, Summary, 标签, 正文 }
 * @param {Object} flomoNow   flomo 现值 { 标题, Summary, 标签, 正文 }
 * @returns {Object} { changed: Boolean, fields: Array }
 */
function detectNotionEdit(baseEntry, notionNow, flomoNow) {
  const bn = (baseEntry && baseEntry.N) || {};
  const bf = (baseEntry && baseEntry.F) || {};
  const eq = require(path.join(SYNC, "flomo基线.js")).eq;
  const fields = [];
  // ══════════════════════════════════════════════════════════
  //  ★★★ 2026-11-08：★ 【标题不参与判定】★★★ ★
  //   ★ Notion 的标题是从 flomo 正文第一行【提取 + 截断 + 去壳】出来的 ★
  //   ★   → ★ flomo 那行是「✅Flowo笔记...」★★
  //   ★   → ★ Notion 存的是「Flowo笔记...」（★ 去了 ✅、被截断 ★）★★
  //   ★   → ★ 两边【本来就不相等】→ ★ 永远判成「你改过」→ ★ 误写回 ★★★★
  //   ★ 而且 flomo 没有独立标题字段 → ★ 写回也没意义 ★★
  //   ★ → ★ 标题从判定里去掉 ★★ ★
  //   ★ ★ 只判【正文】和【标签】★（★ 这两个是真正能写回 flomo 的 ★）★★
  // ══════════════════════════════════════════════════════════
  for (const f of ["标签", "正文"]) {
    const nv = notionNow[f];
    const fv = flomoNow[f];
    const bv = bn[f];
    const bfv = bf[f];
    // ══════════════════════════════════════════════════════════
    //  ★★★ 2026-11-08：★ 基线缺一侧 → ★ 【不判这个字段】★★★ ★
    //   ★ 之前：★ `if (bv === undefined && bfv === undefined) continue` ★
    //   ★   → ★ 只在【两侧都缺】时才跳过 ★
    //   ★   → ★ 旧基线只有 N.正文（★ F.正文 = undefined ★）★
    //   ★   → ★ flomoChanged = true（★ undefined ≠ 实际正文 ★）★★
    //   ★   → ★ 永远判成「两边都改」→ ★ 误写回 ★★
    //   ★ 现在：★ 任一侧缺 → ★ 跳过该字段 ★（★ 宁可漏判也不错写 ★）★★
    // ══════════════════════════════════════════════════════════
    if (bv === undefined || bfv === undefined) continue;
    // ★★★ 两侧都【归一化】后再比（★ 抹掉格式差异 ★）★★★
    //   ★ 否则 → ★ flomo 原文 vs Notion 转换后文本 → ★ 永远不同 → ★ 永远误判 ★★★★
    // ★★ 正文：★ 双向检查（★ 两侧互为子集 → ★ 只是结构差异 ★ 没改 ★）★★
    //   ★ 只查一个方向 → ★ 会漏判（比如 Notion 侧多了字 ★）★★
    const cmp = (a, b) => (f === "正文"
      ? (isSameContent(a, b) && isSameContent(b, a))
      : eq(a, b));
    const notionChanged = !cmp(nv, bv);
    const flomoChanged = !cmp(fv, bfv);
    // ★★ 只有 Notion 改了 → ★ 判定为「你改过」★★
    if (notionChanged && !flomoChanged) fields.push(f);
  }
  return { changed: fields.length > 0, fields };
}

/**
 * ★★ 在 flomo 【新建】一条笔记 ★★
 *
 * ★★★ 2026-11-11 新增（★ 解决「Notion 新建的笔记同步不到 flomo」★★★
 * ★★★
 *  ★ 用途：★ 你在 Notion 里新建了一条笔记 → ★ 在 flomo 也建一条 ★★
 *  ★★★
 *  ★★★ 为什么之前做不了（★ 实测确认 ★）★★★
 *  ★   · flomo MCP 官方工具清单里【确实有 memo_create】★★ ★
 *  ★     （★ 实测：11 个工具 · memo_search/memo_batch_get/memo_create/memo_update/… ★）
 *  ★   · 但原代码只实现了 pushToFlomo（★ memo_update ★ 改已有的 ★）★★
 *  ★   · ⇒ ★ 不是系统限制，★ 是这条路径【没做】★★ ★
 *  ★★★
 *  ★ ★★ 关键约束 ★★
 *  ★   ① memo_create 的入参只有 content + format（★ 没有 id ★）
 *  ★   ② 标签必须【内联在正文里】（★ 写 #标签 ★）★★
 *  ★   ③ 返回值【不回显 content】，★ 只给 word_count ★
 *  ★      ⇒ ★ 拿不到新 memo 的 id ★ ⇒ ★ 必须再查一次才能拿到 id ★★
 *  ★★ ★★ 这是本函数最重要的细节 ★★
 *  ★★★★ 为什么要再查一次：★★
 *  ★   · Notion 侧要写回 slug（★ 用来配对 ★）★★
 *  ★   · 下次同步要靠 slug 找到这条 ★ ★ 不写就【会重复建】★★
 *  ★★★★ → ★ 所以创建后必须【按内容回查】拿到 id ★★
 */
async function createInFlomo(o) {
  const mcp = o.mcp;
  const content = String(o.content || "");
  if (!mcp) return { ok: false, detail: "没有 MCP 客户端" };
  if (!content.trim()) return { ok: false, detail: "内容为空，不建" };

  if (o.dry) {
    return { ok: true, action: "待新建", detail: content.length + " 字符" };
  }

  // ★ ① 先查一遍：★ 看这条是不是已经建过了（★ 幂等 ★）★★
  //   ★ 判据：★ 用【标题前若干字】做搜索 ★
  //   ★ ★ 为什么用搜索而不用 slug：★ 新建的还没 slug ★★
  const probe = String(o.probe || content.split("\n")[0] || content).slice(0, 20).trim();
  if (probe) {
    try {
      const found = await mcp.call("memo_search", { limit: 30 });
      const arr = Array.isArray(found) ? found : (found && found.memos) || [];
      for (const m of arr) {
        const c = String((m && m.content) || "");
        // ★ 内容前 20 字一致 → ★ 判定已存在（★ 幂等 ★）★★
        if (c.slice(0, 20) === String(content).slice(0, 20) && c.length >= String(content).slice(0, 20).length) {
          return {
            ok: true, action: "已存在", memoId: String(m.id || ""),
            detail: "flomo 上已有相同内容（★ 跳过新建 ★）",
          };
        }
      }
    } catch (e) {
      // ★ 查不到就往下走（★ 不因为查不到就放弃新建 ★）★★
    }
  }

  // ★ ② 新建 ★
  let res;
  try {
    res = await mcp.call("memo_create", { content });
  } catch (e) {
    return { ok: false, detail: "memo_create 失败：" + String(e.message || e).slice(0, 120) };
  }
  const wc = res && res.word_count;

  // ★ ③ ★★ 再查一次拿 id（★ memo_create 不回显 id ★）★★
  let memoId = "";
  try {
    const found = await mcp.call("memo_search", { limit: 30 });
    const arr = Array.isArray(found) ? found : (found && found.memos) || [];
    let best = null;
    for (const m of arr) {
      const c = String((m && m.content) || "");
      if (c.slice(0, 20) === String(content).slice(0, 20)) {
        // ★ 取【最新的那条】（★ 同内容可能有多条 ★）★★
        if (!best || String(m.created_at || "") > String(best.created_at || "")) best = m;
      }
    }
    if (best) memoId = String(best.id || "");
  } catch (e) {
    // ★ 拿不到 id 不致命（★ 但会记进详情里 ★）★★
  }

  return {
    ok: true, action: "新建", memoId,
    detail: (wc ? (wc + " 字符") : "") + (memoId ? "" : "（★ 未取到 id ★）"),
  };
}

module.exports = {
  toFlomoText, toFlomoTags, buildFlomoContent,
  pushToFlomo, createInFlomo, detectNotionEdit, normalizeBody, isSameContent,
};
