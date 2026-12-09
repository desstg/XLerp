// 把 src/server.js 改造成浏览器可运行的 server-local.js
//
// 思路：不重写业务逻辑，只做「外科手术」：
//   保留 —— 通用工具、业务常量、模块/权限、业务逻辑、初始化、路由
//   替换 —— 顶部的 require 区（换成 shim）、数据库段（换成 IndexedDB 版 LocalDB）
//   删除 —— 目录/日志/配置、演示数据、物流运费、快递鸟、远程访问、消息通知、HTTP 服务
//
// 输出：src/local/server-local.js（运行时由 index.html 加载）
//
// 用法：node tools/build-local.mjs
const { createRequire } = require('node:module');
const fs = require('node:fs');
const path = require('node:path');
const ROOT = path.resolve(__dirname, '..');
const SRC = path.join(ROOT, 'src', 'server.js');
const OUT = path.join(ROOT, 'src', 'local', 'server-local.js');

const raw = fs.readFileSync(SRC, 'utf8').replace(/^\uFEFF/, '');
const lines = raw.split(/\r?\n/);

/** 找到某段注释标题所在行（1-based） */
function mark(re) {
  const i = lines.findIndex(l => re.test(l));
  if (i < 0) throw new Error('找不到标记：' + re);
  return i;   // 0-based
}

const seg = {
  top:        mark(/^\/\* =+ 目录 \/ 日志 \/ 配置/),   // 从这里开始是「要替换的头」
  dbStart:    mark(/^\/\* =+ 数据库/),
  commonStart: mark(/^\/\* =+ 通用工具/),
  demoStart:  mark(/^\/\* =+ 演示数据/),
  userStart:  mark(/^\/\* =+ 用户 \/ 会话/),
  bizStart:   mark(/^\/\* =+ 业务逻辑/),
  shipStart:  mark(/^\/\* =+ 物流运费/),
  kdnStart:   mark(/^\/\* =+ 快递鸟/),
  remoteStart: mark(/^\/\* =+ 远程访问/),
  initStart:  mark(/^\/\* =+ 初始化/),
  routeStart: mark(/^\/\* =+ 路由/),
  notifyStart: mark(/^\/\* =+ 消息通知/),
  httpStart:  mark(/^\/\* =+ HTTP 服务/),
};

const slice = (a, b) => lines.slice(a, b).join('\n');

// ---------- 1. 头部：常量 + shim require ----------
// server.js 前 seg.top 行包含 'use strict'、require、VERSION、DATA_DIR 等。
// 我们只保留 VERSION 之前的部分，其余重写。
const headEnd = lines.findIndex(l => /^const VERSION = /.test(l));
if (headEnd < 0) throw new Error('找不到 VERSION 行');
const versionLine = lines[headEnd];
const argvLine = lines[headEnd + 1] || '';

const header = `'use strict';
/**
 * XLerp 单机版（浏览器内运行）—— 由 tools/build-local.mjs 从 src/server.js 自动生成
 * 不要手动改这个文件，改 server.js 后重新构建。
 *
 * 与服务器版的唯一区别：
 *   - require() / Buffer / process / fs / crypto 由 src/local/shim.js 提供
 *   - 数据层由 SQLite 换成 IndexedDB（src/local/db.js + src/local/sqlshim.js）
 *   - 不含 HTTP 服务、日志文件、远程访问、快递鸟、消息推送、演示数据
 * 业务规则（库存、批次、成本、单据状态机、权限）与服务器版完全一致。
 */
${versionLine}
const argv = [];
const arg = (name, def) => def;

/* ---- WebDAV 底层传输（浏览器 fetch 发不了 PROPFIND，单机模式下由原生代发） ----
 * boot.js 会在安卓环境里调用 XerpLocal.setDavTransport(nativeFetch) 注入实现；
 * 没注入时就是 null，davReq 直接走普通 fetch（电脑浏览器里也能用）。 */
let __davTransport = null;

/* ---- 日期与日志工具（原 server.js「目录/日志/配置」段里的纯函数，日志部分去掉） ---- */
function pad(n) { return String(n).padStart(2, '0'); }
function fmtDate(d) { const x = new Date(d); return x.getFullYear() + '-' + pad(x.getMonth() + 1) + '-' + pad(x.getDate()); }
function today() { return fmtDate(new Date()); }
function daysBetween(a, b) { return Math.round((new Date(b) - new Date(a)) / 864e5); }
function log() {}   // 单机版不写日志文件

/* ---- 运行时配置（原 server.js 从 config.json 读，单机版用固定值） ---- */
const config = { port: 0, host: '', sessionDays: 30 };
/* ---- 路径常量（单机版没有真实文件系统，给显示用的虚拟路径） ---- */
const DATA_DIR = '/local';
const LOG_DIR = '/local/logs';
const BACKUP_DIR = '/local/backups';
/* ---- 被切掉的段里、路由仍会引用的少量函数：给桩 ---- */
const fbUnread = () => 0;              // 未读反馈数（单机版没有反馈系统）
const PLAT = 'local';                  // 平台标识
const STATS = null;                    // 匿名统计（单机版关闭）
`;

// ---------- 2. 数据库段：换成 LocalDB 适配 ----------
// 注意：uid / sum / str / round2 / audit / fail / HttpError 都在「通用工具」段里，
// 那段是原样保留的，所以这里**不能**再声明一遍（否则 Identifier already declared）。
const dbShim = `
/* ================= 数据层（IndexedDB，替代 SQLite） ================= */
// 严格对应 server.js 原 SQLite 版的 S.* 与 list/get/put/del 语义，
// 实现在 src/local/db.js。这里只做转发，签名保持一致。
// uid / sum / str / audit 等工具函数在下面的「通用工具」段里（原样保留）。
const LDB = window.__xerpDB;
const list = col => LDB.list(col).map(r => JSON.parse(r.data));
const get = (col, id) => { const r = LDB.get(col, String(id)); return r ? JSON.parse(r.data) : null; };
const put = (col, obj) => LDB.put(col, obj);
const del = (col, id) => LDB.del(col, id);
const getMeta = (k, d) => LDB.metaGet(k, d);
const setMeta = (k, v) => LDB.metaSet(k, v);
function tx(fn) { return fn(); }

// SQL 兼容层：server.js 里 40 多种 db.prepare(...) 语句由它翻译成内存表操作，
// 这样「用户/会话」「角色/权限」「图片」「审计」这些段落一个字都不用改。
// 表数据跟着 LocalDB 一起落到 IndexedDB（见 db.js 的 tables 字段）。
const db = LDB.sql;

// 成本层：对应原 SQLite 的 cost_layers 五个语句（由 LocalDB 实现）
// 用户查询：server.js 里有 S.userById / S.userByName / S.adminCount 三处，
// 它们是 prepared statement 形状（.get()），这里用 SQL 兼容层转一次。
const S = {
  // 注意这里必须是 { run(...) } 形状：通用工具段里的 audit() 写的是 S.audit.run(...)
  audit: { run: (t, u, a, d, ip) => LDB.audit(t, u, a, d, ip) },
  layerAll: { all: (pid, wh) => LDB.layerAll(pid, wh) },
  layerSum: { get: pid => LDB.layerSum(pid) },
  // ⚠ 这里必须把 SQL 的「位置参数」还原成对象再交给 LDB。
  //   server.js 里写的是 S.layerIns.run(uid(), p.id, wh, date, qty, unit, ref, created_at)；
  //   早期这里只写了 run: rec => LDB.layerIns(rec)，只收了第一个参数（一个 uid 字符串），
  //   LDB.layerIns 又对参数赋 rowid，于是报 "Cannot create property 'rowid' on string"。
  //   移动加权成本口径不走这条路径，只有 FIFO 才会踩到（2026-12-07 真机反馈）。
  layerIns: { run: (id, productId, wh, date, qty, unit, ref, createdAt) => LDB.layerIns({
    id, product_id: productId, wh, date, qty, unit, ref, created_at: createdAt,
  }) },
  layerUpd: { run: (rowid, qty) => LDB.layerUpd(rowid, qty) },
  layerDel: { run: rowid => LDB.layerDel(rowid) },
  layerClear: { run: pid => LDB.layerClear(pid) },
  userById: { get: id => db.prepare('SELECT * FROM users WHERE id = ? AND disabled = 0').get(String(id)) },
  userByName: { get: n => db.prepare('SELECT * FROM users WHERE username = ? AND disabled = 0').get(String(n)) },
  adminCount: { get: () => db.prepare("SELECT COUNT(*) AS n FROM users WHERE role = 'admin' AND disabled = 0").get() },
  // 单号去重：server.js 里写的是 S.noExists.get(col, no)
  noExists: { get: (col, no) => LDB.noExists(col, no) },
};
`;

// ---------- 3. 拼装 ----------
// 保留段：通用工具 → 演示数据前（去掉演示数据）
//        用户/会话 → 物流运费前（保留业务逻辑）
//        初始化 → 路由结束（保留路由）
// 注意 server.js 里 通用工具 段含 sum/str/fail/audit/HttpError，业务逻辑段含 ORD 等常量
const parts = [];
// 整体包一层 IIFE：server-local.js 里的业务常量（ORD / COLS / AUTO_CATS / METHODS…）
// 和 index.html 主脚本里的同名常量会撞车（SyntaxError: Identifier already declared），
// 所以整个文件必须在独立作用域里跑，只往外暴露 window.XerpLocal。
parts.push('(function () {');
parts.push(header);
parts.push(dbShim);

// 业务常量段（117行那种）在「模块/权限」之前，先看它在哪
// 这里用「通用工具」到「演示数据」之间：包含通用工具 + 业务常量 + 模块/权限
parts.push('/* ---- 通用工具 / 业务常量 / 模块权限（原样保留） ---- */');
parts.push(slice(seg.commonStart, seg.demoStart));

// 「演示数据」段里只有 seed()（生成随机演示数据）是浏览器用不到的，
// 后面紧跟着的 writeAll / ensureWh / ensureAccounts / 图片处理 / 账户处理
// 全是业务函数，必须保留。所以：跳过 seed() 函数体，保留该段其余部分。
const seedStart = lines.findIndex((l, i) => i >= seg.demoStart && /^function seed\(\)/.test(l));
if (seedStart < 0) throw new Error('找不到 seed()');
// seed() 到 writeAll 之前
const writeAllStart = lines.findIndex((l, i) => i > seedStart && /^function writeAll\(/.test(l));
if (writeAllStart < 0) throw new Error('找不到 writeAll()');
parts.push('/* ---- 账套工具 / 图片 / 账户（原样保留，跳过 seed 演示数据） ---- */');
parts.push(slice(writeAllStart, seg.userStart));

// 用户/会话 + 业务逻辑（保留到「远程访问」前）
// 注意：物流运费、快递鸟这两段里有 visibleData / publicUser 等被路由依赖的函数，
// 不能因为「单机版用不到快递鸟」就把整段切掉——切了会 ReferenceError。
parts.push('/* ---- 用户会话 / 业务逻辑（原样保留，含物流与快递鸟的工具函数） ---- */');
parts.push(slice(seg.userStart, seg.remoteStart));

// 初始化 + 路由（保留到「消息通知」前）
// 注意：原初始化段会调 seed()（演示数据，已被切掉）和 process.env（浏览器没有），
// 所以这里不用原文，改成单机版自己的初始化，见下面的 xerpInit。
parts.push('/* ---- 路由（原样保留） ---- */');
parts.push(slice(seg.routeStart, seg.notifyStart));

// ---------- 3.5 WebDAV 传输层替换 ----------
// 原 davReq 直接用 fetch()，在 WebView 里发不出 PROPFIND（CORS + 预检）。
// 这里重新定义同名函数，把真正的请求交给 __davTransport（安卓原生 HttpURLConnection）。
// 业务逻辑（davList / davPutJson / davPrune / davRestore…）一行都不用改。
parts.push(`
/* ================= WebDAV 传输层（单机模式走原生） ================= */
// 覆盖前面那份基于 fetch 的实现：同名函数声明在后面，调用时以这份为准。
async function davReq(c, method, url, body, headers = {}) {
  if (!c.url) fail('还没有填写 WebDAV 地址');
  // 三项齐全才连：地址 + 用户名 + 密码。缺账号密码立即报错，
  // 否则没凭据的 PROPFIND 会一直挂到 90 秒超时（手机端表现为页面卡死）。
  // 备份目录为空不算缺——davJoin 会用默认值。
  if (!String(c.user || '').trim()) fail('请先填写 WebDAV 用户名', 400);
  if (!String(c.pass || '')) fail('请先填写 WebDAV 密码', 400);
  const opts = {
    method,
    body: body == null ? null : body,
    headers: { Authorization: davAuth(c), ...headers },
  };
  if (__davTransport) {
    // 单机模式：交给安卓原生（支持任意方法、不受 CORS 限制、信任自签证书）
    try {
      return await __davTransport(url, opts);
    } catch (e) {
      fail('连不上 WebDAV 服务器：' + (e && e.message || e), 502);
    }
  }
  let r;
  try {
    r = await fetch(url, { ...opts, signal: AbortSignal.timeout(90000) });
  } catch (e) {
    fail('连不上 WebDAV 服务器：' + (e.cause && e.cause.code || e.message), 502);
  }
  return r;
}
`);

// ---------- 4. 单机版初始化（替代原初始化段） ----------
// 原段依赖 seed()（演示数据）和 process.env，浏览器里都没有。
// 单机版首次启动：空账套 + 一个管理员账号（密码由用户设置）。
parts.push(`
/* ================= 单机版初始化 ================= */
/**
 * 首次启动时建空账套和管理员账号。可重复调用（已初始化就跳过）。
 * @param {object} opt { company, username, password, name }
 */
function xerpInit(opt = {}) {
  const company = String(opt.company || '我的公司');
  // 角色播种必须在这里补一次：seedRoles() 在模块顶层就跑过了，但那时 LDB.open()
  // 还没执行，内存表是空的；随后 open() 从 IndexedDB 读回数据时会把 sqlTables 整个
  // 替换掉（db.js: this.sqlTables[t] = rows），顶层播下的 9 个内置角色被空表盖掉。
  // 结果就是建完账套 roles = 0，用户管理里没有角色可选。seedRoles 内部有 COUNT 判断，
  // 重复调用安全。
  try { if (typeof seedRoles === 'function') seedRoles(); } catch (e) {}
  if (!getMeta('initialized', false)) {
    tx(() => {
      // 单机版首次启动是空账套，不需要 writeAll（那是给演示数据/备份恢复用的）
      setMeta('settings', { company });
      setMeta('counters', {});
      setMeta('initialized', true);
    });
  }
  tx(ensureWh);
  tx(ensureAccounts);
  const n = db.prepare('SELECT COUNT(*) AS n FROM users').get().n;
  if (!n) {
    createUser({
      username: String(opt.username || 'admin'),
      name: String(opt.name || '管理员'),
      roleId: 'admin',
      password: String(opt.password || 'admin123'),
    });
  }
  return { initialized: true, users: db.prepare('SELECT COUNT(*) AS n FROM users').get().n };
}

/** 有没有初始化过（用来决定登录页显示「首次设置」还是「登录」） */
function xerpIsInitialized() {
  return !!getMeta('initialized', false) && db.prepare('SELECT COUNT(*) AS n FROM users').get().n > 0;
}

`);

// ---------- 5. 导出：给浏览器调用的 dispatch ----------
parts.push(`
/* ================= 对外接口（替代 HTTP 服务） ================= */
/**
 * 浏览器里直接调用路由表，替代 fetch。
 * @param {string} method GET/POST/PUT/DELETE
 * @param {string} url    /api/xxx（可带 query）
 * @param {object} body   请求体
 * @param {string} token  登录令牌
 * @returns {Promise<object>} 响应 JSON
 */
async function xerpDispatch(method, url, body, token) {
  const u = String(url);
  const qi = u.indexOf('?');
  const pathPart = qi >= 0 ? u.slice(0, qi) : u;
  const search = qi >= 0 ? u.slice(qi) : '';
  // 必须和服务器版一致，用 URLSearchParams（server.js 里是 url.searchParams）。
  // 原来这里是个普通对象 {k:v}，路由里写 ctx.query.get('xxx') 会报
  // 「ctx.query.get is not a function」，参数根本取不到（2026-12-06 踩过，
  // /api/audit 的 limit、/api/webdav/status 的 light 都受影响）。
  const query = new URLSearchParams(search);

  // 找匹配的路由
  let hit = null, params = {};
  for (const r of routes) {
    if (r.method !== method) continue;
    const m = pathPart.match(r.re);
    if (m) { hit = r; params = m.groups || {}; break; }
  }
  if (!hit) { const e = new Error('接口不存在'); e.status = 404; throw e; }

  // 会话：用 server.js 原来的 authUser（它按 token 查 sessions 表并取用户）
  // 注意 ctx.perms 必须是 Set：业务代码里到处是 P.has(...)，不是数组
  let user = null, perms = new Set();
  if (token) {
    const u = authUser({ headers: { authorization: 'Bearer ' + token } });
    if (u) {
      user = u;
      perms = effectivePerms(u);
    }
  }
  if (hit.auth && !user) { const e = new Error('登录已失效，请重新登录'); e.status = 401; throw e; }
  if (hit.admin && !(user && user.role === 'admin')) { const e = new Error('只有管理员能操作'); e.status = 403; throw e; }

  const ctx = { method, url: pathPart, params, query, body: body || {}, user, perms, ip: '' };

  // —— 功能权限检查 ——
  // 必须和服务器版 handleApi 里那段一致：
  //     const need = typeof r.perm === 'function' ? r.perm(ctx) : r.perm;
  //     if (need && !ctx.perms.has(need)) fail('没有权限：…', 403);
  // 单机版以前完全没有这一步（只查了 admin），等于任何登录用户都能调任何接口 ——
  // 业务员能改设置、能看成本价（2026-12-07 全功能排查发现）。
  if (hit.perm) {
    const need = typeof hit.perm === 'function' ? hit.perm(ctx) : hit.perm;
    if (need && !perms.has(need)) {
      const e = new Error('没有权限：' + (PERM_LABEL[need] || need));
      e.status = 403;
      throw e;
    }
  }

  // —— 试看模式（readonly_lock）写库拦截 ——
  // 服务器版在 HTTP 层拦，单机版走不到那层，所以以前试看角色能随便写库。
  // 白名单和服务器版保持一致：只放不写业务数据的接口。
  // ⚠ 正则里用 [/] 而不是 \\/ —— 这段是模板字符串，写 \\/ 会被转义掉，
  //   生成出 /^/api/(login|…)/ 这种残缺正则，整个文件直接跑不起来
  //   （2026-12-07 踩过：window.XerpLocal 变成 undefined）。
  if (hit.auth && user && user.role !== 'admin'
    && perms.has('readonly_lock')
    && /^(POST|PUT|DELETE|PATCH)$/.test(method)
    && !/^[/]api[/](login|logout|webdav)([/]|$)/.test(pathPart)
    && !/^[/]api[/]portal[/]/.test(pathPart)) {
    const e = new Error('当前账号是试看模式，只能查看，不能保存。需要修改请让管理员调整角色权限。');
    e.status = 403;
    throw e;
  }

  try {
    // ⚠ 必须 await：不少 handler 是 async 的，不 await 的话下面那段实时备份
    //   会在数据写完之前就排程，备份包里还是旧数据。
    const out = await hit.handler(ctx);
    // ⚠ 实时备份的唯一触发点。
    //
    // 服务器版在 HTTP 层统一触发（server.js 里 davTouched 那一行的 davLiveNotify），
    // 单机版没有 HTTP 层，xerpDispatch 就是全部入口 —— 以前这里漏了这一段，
    // 结果「实时备份」在手机上勾了也永远不生效：davTouched()/davLiveNotify() 都定义了却没人调用
    // （2026-12-09 小米9 实测确认：开单/改商品都不会触发备份，只有改 WebDAV 设置时才排一次）。
    if (davTouched(method, pathPart)) {
      try { davLiveNotify(); } catch (e) { }
    }
    // 二进制响应（商品图 / 单据影像 / 报销附件 / 运单标签）：路由返回
    //   { [RAW]: { type, body } }
    // 服务器版由 send() 直接写 socket，单机版没有 HTTP 层，必须在这里转成
    //   { __raw: { type, body: Blob } }
    // 交给前端去 URL.createObjectURL。
    // 少这一步的话，返回值是「只有 Symbol 键的对象」，JS 里 Object.keys() 为空，
    // 前端拿到 {}，图片就永远显示不出来（2026-12-08 真机反馈）。
    if (out && typeof out === 'object' && out[RAW]) {
      const raw = out[RAW];
      const bytes = raw.body;
      const arr = bytes && bytes.__bytes ? new Uint8Array(bytes.__bytes)
        : (bytes instanceof Uint8Array ? bytes
          : (ArrayBuffer.isView(bytes) ? new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength) : new Uint8Array(bytes || [])));
      return { __raw: { type: raw.type || 'application/octet-stream', body: new Blob([arr], { type: raw.type || 'application/octet-stream' }) } };
    }
    return out === undefined ? {} : out;
  } catch (e) {
    if (!e.status) e.status = 400;
    throw e;
  }
}

window.XerpLocal = {
  dispatch: xerpDispatch,
  db: LDB,
  init: xerpInit,
  isInitialized: xerpIsInitialized,
  ready: () => LDB.open(),
  // 替换 WebDAV 的底层传输：单机模式下 fetch 发不了 PROPFIND（CORS/预检），
  // 由 boot.js 注入安卓原生的实现；服务器模式不调用它，走原生 fetch。
  setDavTransport: fn => { __davTransport = fn || null; },
  // 定时任务的「心跳」。
  // 服务器版靠 server.js 尾部的 setInterval 驱动，单机版的构建把那一段启动代码切掉了，
  // 结果是这些函数定义了却没人调，单机版上对应功能等于没开（2026-12-06 ~ 12-07 陆续反馈）：
  //   davAutoTick      → WebDAV 定时备份不补跑（v2.22.9 已修）
  //   tickPendingShip  → 「销售单自动发货」的延迟发货永远不触发
  //   tickAutoComplete → 「销售单自动完成」永远不自动完成
  // 统一导出，交给 boot.js 按和服务器版一样的节奏启动。
  autoTick: () => davAutoTick().catch(() => {}),
  tickShip: () => tickPendingShip(null),
  tickComplete: () => tickAutoComplete(null),
  // 实时备份的启动补排：关机期间没有写请求，没人触发 dawLiveNotify，
  // 重启后也不会自己补。启动时排一次，让「关机前没来得及传的改动」能补上。
  davLiveKick: () => { try { if (davCfg().mode === 'live') davLiveNotify(); } catch (e) {} },
  // 重启后把「待发货 + 有计划时间」的单恢复到内存队列。
  // 服务器版在启动时调用；单机版不调的话，设了延迟发货再关掉 App，
  // 队列就永久丢了，那张单再也不会自动发货。
  restoreShipQueue: () => restoreShipQueue(),
  davCfgNow: () => davCfg(),
};
})();   // IIFE 结束
`);

const out = parts.join('\n');
fs.writeFileSync(OUT, out, 'utf8');
console.log(`生成 ${path.relative(ROOT, OUT)}`);
console.log(`  行数: ${out.split('\n').length}`);
console.log(`  大小: ${(out.length / 1024).toFixed(1)} KB`);
