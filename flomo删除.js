#!/usr/bin/env node
/**
 * ══════════════════════════════════════════════════════════════
 *  flomo 删除同步（★ Notion ↔ flomo 双向 ★）★★★ 2026-11-08 新增 ★★★
 * ══════════════════════════════════════════════════════════════
 *
 *  ★★★ 为什么需要 ★★★
 *   flomo MCP 的 11 个官方工具里【没有删除】（★ 实测确认 ★）
 *     get_daily_review / get_format_guide / get_tag_guide
 *     memo_batch_get / memo_create / memo_recommended / memo_search / memo_update
 *     tag_rename / tag_search / tag_tree
 *   ★ 但 flomo 客户端的内部接口【有】：DELETE /memo/{slug} ★★
 *     ★ 实测：★ 假 slug → code=-1「没有找到 memo」→ ★ 路由确实存在 ★★
 *
 *  ★★★ 双向删除的语义 ★★★
 *   ① flomo 删了 → Notion 状态改「已归档」（★ 已有逻辑 ★）
 *   ② Notion 删了 → flomo 也删（★ 本模块 ★）
 *   ★★ ② 要非常小心：★★
 *     ★ Notion 侧【删页】可能是误操作 → ★ 误删 flomo 就找不回来了 ★
 *     ★ → ★ 所以要【三重确认】：★★
 *        ★ ① flomo 上这条【确实存在】★★
 *        ★ ② 连续【两轮】都检测到 Notion 侧已删 → ★ 排除误删 ★
 *        ★ ③ 记录一条日志 → ★ 你能查 ★
 *
 *  ★★★ 删除是【不可逆】的 ★★★ → ★ 默认【关】→ ★ 要手动开 ★
 *     环境变量：FLOMO_PUSH_DELETE=1 → ★ 才真的删 ★
 */

const path = require("path");
const fs = require("fs");

const SYNC = __dirname;

/**
 * ★ 删除一条 flomo 笔记（★ 走内部接口 ★）
 *
 * ★★★ 【★ 2026-11-11 重大改动：★ 支持云端删除 ★】★★★
 * ★★★
 *  ★★★ 背景（★ 用户诉求：★ Notion 删了 → flomo 也要删 ★）★★★ ★★★
 *  ★ ★ 之前的限制（★ 实测确认 ★）：★★
 *  ★   · flomo MCP 的 11 个官方工具里【没有删除】★★
 *  ★   · 内部接口 DELETE /memo/{slug} 【客户端专属】★★
 *  ★   · → ★ 云端没有客户端登录态 → ★ 只能【提示】不能【真删】★★
 *  ★★★
 *  ★ ★★ 实测突破（★ 2026-11-11 ★）：★★
 *  ★   · access_token 格式 = 【用户ID|随机串】★★ → ★ 没有 exp 字段 → ★ 长效 ★★
 *  ★   · ★ 只要有 access_token ★ ★ 【不需要客户端】★★ ★ 就能调内部接口 ★★
 *  ★   · ★ 实测：★ 纯环境变量环境 → GET code=0 ★ DELETE 路由通 ★★
 *  ★   · ★★ ⇒ ★ 把 access_token 存进 GitHub secret ★ → ★ 云端就能自动删 ★★ ★
 *  ★★★
 *  ★ ★★ 两种取 token 的方式（★ 优先级 ★）：★★
 *  ★   ① FLOMO_ACCESS_TOKEN 环境变量（★ 云端 ★ ★ ★ 存 secret ★）★★
 *  ★   ② 本机 flomo 客户端的 config.json（★ 兜底 ★）★★
 *  ★★★
 * @param {String} slug  memo 的 id/slug
 * @param {Object} opt   { dry: Boolean }
 * @returns {Object} { ok, code, message }
 */
async function deleteMemo(slug, opt) {
  const o = opt || {};
  const id = String(slug || "").trim();
  if (!id) return { ok: false, message: "没有 id" };
  if (o.dry) return { ok: true, code: 0, message: "（试运行，没真删）" };

  try {
    const IF = require(path.join(SYNC, "flomo接口.js"));
    // ★ ★★ 优先用环境变量（★ 云端 secret ★）★★ ★
    const envToken = String(process.env.FLOMO_ACCESS_TOKEN || "").trim();
    let token = envToken;
    let source = "环境变量";
    if (!token) {
      const cred = IF.readCredentials() || {};
      token = cred.accessToken || "";
      source = "本机客户端";
    }
    if (!token) {
      // ★★★ 云端没有【本机 flomo 客户端】→ ★ 拿不到内部登录态 ★★★ ★
      // ★   ★ 现在云端可以配 FLOMO_ACCESS_TOKEN secret → ★ 走上面那条路 ★★
      // ★   ★ ⇒ ★ 这条只在【既没 secret 又没客户端】时才会走到 ★★
      return {
        ok: false,
        message: "没有 flomo 凭证（★ 云端：★ 配 FLOMO_ACCESS_TOKEN secret ★｜本机：★ 装 flomo 客户端 ★）",
      };
    }
    void source;

    // ★ DELETE /memo/{slug}（★ 已验证路由存在 ★）★★
    const r = await IF.call("DELETE", "/memo/" + encodeURIComponent(id), {}, { token });
    const j = (r && r.json) || {};
    const code = j.code;
    const msg = j.message || "";
    if (code === 0) {
      return { ok: true, code: 0, message: "已删除" };
    }
    if (code === -1 && /没有找到 memo/.test(String(msg))) {
      // ★ 已经不存在了 → ★ 视为删除成功（★ 幂等 ★）★★
      return { ok: true, code: -1, message: "本来就不存在（已幂等处理）" };
    }
    if (code === -10) {
      // ★★★ 【★ 新增识别：★ 登录态失效 ★】★★★ ★
      // ★ 实测：★ 无 token 或 token 不对 → ★ code=-10「请先登录」★★
      // ★ ⇒ ★ 说明 access_token 过期了（★ 或 secret 没配 ★）★★
      return {
        ok: false, code: code,
        message: "flomo 登录态失效（★ code=-10 ★）→ ★ 需要重新拿 access_token ★",
      };
    }
    return { ok: false, code, message: String(msg).slice(0, 120) };
  } catch (e) {
    return { ok: false, message: String(e.message || e).slice(0, 150) };
  }
}

/**
 * ★ 记「疑似删除」的 memo（★ 用于两轮确认 ★）★★
 * @param {String} file  状态文件路径
 * @param {String} slug
 * @param {Boolean} on   true=这轮看到它被删了
 */
function markSuspect(file, slug, on) {
  const id = String(slug || "").trim();
  if (!id) return;
  let st = {};
  try {
    if (fs.existsSync(file)) st = JSON.parse(fs.readFileSync(file, "utf8")) || {};
  } catch (e) { /* 忽略 */ }
  if (on) {
    st[id] = (st[id] || 0) + 1;
  } else {
    delete st[id];
  }
  try {
    fs.writeFileSync(file, JSON.stringify(st), "utf8");
  } catch (e) { /* 忽略 */ }
}

/**
 * ★ 读「疑似删除」状态 ★
 */
function readSuspect(file) {
  try {
    if (fs.existsSync(file)) return JSON.parse(fs.readFileSync(file, "utf8")) || {};
  } catch (e) { /* 忽略 */ }
  return {};
}

module.exports = { deleteMemo, markSuspect, readSuspect };
