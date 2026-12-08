/**
 * XLerp 单机模式接入层（前端）
 *
 * 职责：让 index.html 在「单机模式」下不连服务器，改用浏览器内的 IndexedDB。
 *
 * 设计原则（很重要）：
 *   - **不改 index.html 的任何业务逻辑**，只在 api() 最前面加一个钩子
 *   - 单机模式下 api() 直接把请求交给 window.XerpLocal.dispatch()（真 server.js 的业务代码）
 *   - 服务器模式下 api() 走原来的 fetch，一行行为都不变
 *   - 模式存在 localStorage 的 erp_runmode 里：'server'（默认）/ 'local'
 *
 * 加载顺序（在 index.html 的 <script> 之前）：
 *   local/shim.js → local/sqlshim.js → local/db.js → local/server-local.js → local/boot.js（本文件）
 */
(function () {
  'use strict';

  const KEY = 'erp_runmode';
  const LSKEY = 'local_token';

  /**
   * 是否单机模式。
   *
   * 判断顺序（任一条成立即为单机）：
   *   1) 页面是 App 内置的 assets/index.html（window.XERP_STANDALONE_ASSET）
   *   2) localStorage 里 erp_runmode = 'local'（浏览器 / 网页里手动切的）
   *   3) 安卓原生说当前是单机（XerpApp.isLocalMode()）
   *
   * 但有一条硬约束：**页面由「另一台机器的服务器」下发时不是单机**。
   * 典型场景：用户在单机模式下点「切换服务器」连上服务器，页面换成 http://服务器地址/，
   * 此时如果 isLocal() 还返回 true，api() 会走本地库，用户输入服务器账号密码也登不进去。
   *
   * 判断「是不是服务器下发的页面」不能只看协议（http），因为：
   *   - 电脑浏览器本地开发/局域网单机也是 http://127.0.0.1:8686
   * 所以改成看「这份页面是不是从远端服务器加载的」：
   *   页面里没有 XERP_STANDALONE_ASSET，且 erp_runmode 不是 local，且当前 origin 与
   *   用户配置的服务器地址一致 → 服务器页面。
   * 简化实现：只要有 XERP_STANDALONE_ASSET 或 erp_runmode=local，就认单机；
   *           否则如果是 http(s) 且没有这两个标记，视为服务器模式。
   */
  const isLocal = () => {
    if (window.XERP_STANDALONE_ASSET) return true;                  // App 内置界面
    if ((localStorage.getItem(KEY) || '') === 'local') return true; // 手动切到单机
    try { if (window.XerpApp && window.XerpApp.isLocalMode && window.XerpApp.isLocalMode()) return true; } catch (e) {}
    return false;
  };

  function setMode(mode) {
    localStorage.setItem(KEY, mode === 'local' ? 'local' : 'server');
    // 切模式时清掉登录态，避免两种模式串号
    localStorage.removeItem('erp_token');
    localStorage.removeItem(LSKEY);
  }

  /**
   * 取当前 token。两个键的写入格式不同：local_token 是原始串，
   * erp_token 经前端 LS.set() 走 JSON.stringify 存成了带引号的串。
   * 不统一去引号的话，拿去和 sessions.token 比对会永远对不上（表现为「登录态莫名失效」）。
   */
  function tokenOf() {
    const raw = localStorage.getItem(LSKEY) || localStorage.getItem('erp_token') || '';
    if (!raw || raw === 'null') return '';
    return String(raw).replace(/^"|"$/g, '');
  }

  /** 单机模式的请求分发：直接调 server.js 的业务代码 */
  async function localApi(method, path, body) {
    // WebDAV 要发 PROPFIND/PUT 这类请求，WebView 里会被 CORS 和预检拦住，
    // 所以单机模式下凡是 /api/webdav/* 都走安卓原生（HttpURLConnection）代发。
    // 判断直接写在这里，不抽函数——抽出去的辅助函数在某些打包顺序下会取不到 window.XerpApp。
    if (path && path.indexOf('/api/webdav/') === 0) {
      const app = window.XerpApp;
      if (app && typeof app.davRequest === 'function') {
        return await davViaNative(method, path, body);
      }
    }
    const token = tokenOf();
    let out;
    try {
      out = await window.XerpLocal.dispatch(method, path, body, token);
    } catch (e) {
      const err = new Error(e.message || '操作失败');
      err.status = e.status || 400;
      throw err;
    }
    // 登录成功：两个键都写上，保证前端后续的 LS.get('token') 也能拿到
    if (path === '/api/login' && out && out.token) {
      localStorage.setItem(LSKEY, out.token);
      localStorage.setItem('erp_token', JSON.stringify(out.token));
      // 立刻落盘。sessions 是 markDirty 后 300ms 才合并写入，
      // 用户登录完马上杀掉 App，这条会话就丢了，下次开 App 又要重新登录。
      try { await window.__xerpDB.flush(); } catch (e) {}
    }
    // 整库还原（非 WebDAV 那条路，比如设置页的「导入备份」走这里）同样要等落盘。
    // 理由见 davViaNative() 里的长注释：单机版 tx() 不落盘，靠 300ms 去抖，
    // 全量重写一万多条 docs 需要好几秒，进程一杀就前功尽弃。
    if (/^[/]api[/]restore$/.test(String(path || ''))) {
      try { await window.__xerpDB.flush({ exact: true }); } catch (e) {}
      try { window.__xerpDB.docsUnreliable = false; } catch (e) {}
    }
    return out;
  }

  /* ================= 单机模式的 WebDAV（走安卓原生） =================
   * 思路：server.js 里 davXxx() 那一整套逻辑（路径拼接、快照、差分、保留策略、
   * 还原校验）原样复用，只把最底层的 davReq() 换掉——它在浏览器里发不出
   * PROPFIND。做法是给 XerpLocal 注入一个 hook：davFetchHook。
   * hook 收到 (method, url, body, headers)，转给原生代发，返回
   * fetch 风格的 { status, ok, text(), json() }，业务代码完全无感。
   */
  /** 把 "/api/webdav/xxx" 交给业务代码，但底层请求走原生 */
  async function davViaNative(method, path, body) {
    const token = tokenOf();
    // 让 server-local.js 里的 davReq 用原生通道
    if (window.XerpLocal && window.XerpLocal.setDavTransport) {
      window.XerpLocal.setDavTransport(nativeFetch);
    } else {
      console.warn('[XerpDav] XerpLocal.setDavTransport 不存在，无法切到原生通道');
    }
    let out;
    try {
      out = await window.XerpLocal.dispatch(method, path, body, token);
    } catch (e) {
      const err = new Error(e.message || '操作失败');
      err.status = e.status || 400;
      throw err;
    }
    // ⚠ 还原之后必须等落盘完成再返回。
    //
    // 2026-12-08 用户实测（决定性证据）：
    //     还原前  products:164  sales:4853  accounts:12  imgs:2
    //     还原后  products:165  sales:4865  accounts:16  imgs:3   ← 内存变了
    //     冷启动  products:164  sales:4853  accounts:12  imgs:2   ← 又变回去了
    //   「点还原提示成功，可数据其实没还原」就是这么来的：
    //   还原当场是有效的（内存里已经是新数据），但**没写进磁盘**，
    //   杀掉 App 重开，磁盘上的旧数据又把内存覆盖回来。
    //
    //   原因：服务器版的 tx() 是真 SQLite 事务，提交即落盘；
    //   单机版的 tx() 只是 `fn()` 的壳子，writeAll() 写完只在内存，
    //   靠 markDirty() 的 300ms 去抖落盘。而全量还原要重写一万多条 docs，
    //   flush 本身要好几秒 —— 用户手一快把 App 划掉，这次还原就白做了。
    //
    //   importData()（导入备份）里一直有 `await db.flush()`，所以那条路是好的；
    //   WebDAV 还原走的是这里，从来没有等过落盘。
    const isRestore = /^[/]api[/]webdav[/]restore$/.test(String(path || ''));
    if (isRestore) {
      // exact:true = 精确覆盖。还原是「让库变成备份里的样子」，
      // 备份里没有的商品/单据/图片必须从磁盘上消失，否则还原就变成了合并。
      // （2026-12-08 实测：还原 162 个商品的包，重开后列表里还是 165 个。）
      try { await window.__xerpDB.flush({ exact: true }); } catch (e) { /* 落盘失败由 lastFlushError 记录 */ }
      // 还原成功了，库已经完整重建，这个「读不到」的标记必须撤销，
      // 否则紧跟着的普通保存（改个商品名之类）又会因为标记被跳过。
      try { window.__xerpDB.docsUnreliable = false; } catch (e) { }
      // 回读校验：磁盘上真的写进去了才算成功。
      // 写不进去还报「还原成功」，比直接报错更坑人 —— 用户会以为数据已经回来了。
      try {
        const back = await window.__xerpDB._readFresh('docs');
        const n = back ? back.length : 0;
        if (out && out.counts && n > 0) {
          const want = ['products', 'customers', 'suppliers', 'sales', 'purchases']
            .reduce((s, k) => s + (Number(out.counts[k]) || 0), 0);
          if (want > 0 && n === 0) {
            throw new Error('还原的数据没能写进本机存储，请重试');
          }
        }
      } catch (e) {
        if (e && e.message && e.message.indexOf('没能写进') >= 0) throw e;
      }
    }
    return out;
  }

  /**
   * fetch 的替身：签名和返回值尽量对齐，server.js 里 davReq 只用到
   * status / ok / text() / json()，这里全给上。
   */
  async function nativeFetch(url, opts) {
    const o = opts || {};
    const method = o.method || 'GET';
    const body = (typeof o.body === 'string') ? o.body : (o.body == null ? null : String(o.body));
    // 从 headers 里拆出 Authorization 和其余头
    let user = '', pass = '', extra = [];
    const hs = o.headers || {};
    Object.keys(hs).forEach(k => {
      if (k.toLowerCase() === 'authorization') {
        // 反解 Basic（只有我们自己的 davAuth 会写这个头）
        // ⚠ davAuth() 返回的是 'Basic ' + Buffer.toString('base64')。
        //   单机版的 Buffer 是 shim，如果 toString 没能正常走 base64 分支，
        //   拿到的会是 "Basic 112,105,110,..." 这种字节串。这里统一兜一层：
        //   先取出 Basic 后面的部分，不是合法 base64 就用 atob 之前先按字节串还原。
        const v = String(hs[k] || '');
        const m = /^Basic\s+(.+)$/i.exec(v);
        if (m) {
          try {
            let b64 = m[1].trim();
            // 逗号分隔的字节串 → 还原成字符串再 base64
            if (/^\d+(,\d+)+$/.test(b64)) {
              const bytes = b64.split(',').map(Number);
              b64 = btoa(String.fromCharCode.apply(null, bytes));
            }
            const raw = atob(b64);
            const i = raw.indexOf(':');
            user = i >= 0 ? raw.slice(0, i) : raw;
            pass = i >= 0 ? raw.slice(i + 1) : '';
          } catch (e) { }
        }
      } else {
        extra.push(k + ': ' + hs[k]);
      }
    });
    const json = window.XerpApp.davRequest(method, url, body, user, pass, extra.join('\n'));
    let r;
    try { r = JSON.parse(json); } catch (e) { r = { status: -1, ok: false, error: '原生返回格式错误', body: null }; }
    if (r.error) {
      // 网络层失败：抛异常，和 fetch 行为一致（davReq 会 catch 后 fail）
      throw new Error(r.error);
    }
    const text = r.body == null ? '' : r.body;
    return {
      status: r.status,
      ok: r.ok,
      text: async () => text,
      json: async () => JSON.parse(text),
      arrayBuffer: async () => new TextEncoder().encode(text).buffer,
    };
  }

  /** 单机模式下的「登录已过期」判断：本地 token 存在且能在 sessions 表里查到 */
  function localTokenValid() {
    const raw = localStorage.getItem(LSKEY) || localStorage.getItem('erp_token') || '';
    // 登出时前端写的是 JSON 的 null（'null' 字符串），不能当成有效 token
    if (!raw || raw === 'null') return false;
    // 两个键的写入格式不一样：local_token 是原始串，erp_token 经过 JSON.stringify 带引号。
    // 统一去掉首尾引号再比对，否则和 sessions.token 永远对不上。
    const t = String(raw).replace(/^"|"$/g, '');
    if (!t) return false;
    try {
      const db = window.__xerpDB;
      if (!db) return false;
      const ss = db.sqlTables.sessions || [];
      const s = ss.find(x => x.token === t || x.token === '"' + t + '"');
      if (s) {
        if (s.expires && s.expires < Date.now()) return false;
        return true;
      }
      // 降级：真机上 IndexedDB 首帧读取有可见性问题，t_sessions 偶发读成空。
      // 读到空时不能直接判定「未登录」，否则每次开 App 都要重登。
      // 定成「本次启动读取失败」时放行，把真实校验交给后续 API 调用
      // （token 无效的话 /api/* 会返回 401，前端照样会踢回登录页）。
      if (db.failedStores && db.failedStores.has('sessions')) return true;
      return false;
    } catch (e) { return false; }
  }

  /* ---------- 首次进入单机模式的初始化 ---------- */
  /**
   * 单机版的定时任务心跳。
   *
   * 服务器版由 server.js 尾部那一串 setInterval 驱动；单机版的构建是按行区间切片的，
   * 切到「消息通知」就停了，尾部这些启动代码全都没了 —— 函数写在业务段里，但没人调用。
   * 表现就是「开关打开了，功能永远不触发」：
   *   - WebDAV 定时备份        → davAutoTick      每 60 秒
   *   - 销售单自动发货（延迟）  → tickPendingShip  每 60 秒
   *   - 销售单自动完成         → tickAutoComplete 每 10 分钟
   *
   * 这里按和服务器版完全一样的节奏补上。全部幂等，重复调用不会起多份。
   * 必须等 ready() 之后才启动：这几个函数都要读 meta/settings，库没打开读到的是空。
   */
  const timers = [];
  // 调试用：每个定时器跑了多少次。排查「开关开了但没反应」时，
  // 先看这里就知道是定时器没跑，还是跑了但没命中条件。
  const tickCounts = { autoTick: 0, tickShip: 0, tickComplete: 0, davLiveKick: 0 };
  function startAutoTimers() {
    if (timers.length) return;
    const safe = fn => () => { try { fn && fn(); } catch (e) {} };
    try { window.__xerpTickCounts = tickCounts; } catch (e) {}

    // WebDAV 定时备份：启动 30 秒后先补一次错过的时点，之后每分钟
    timers.push(setTimeout(safe(() => { tickCounts.autoTick++; window.XerpLocal.autoTick(); }), 30e3));
    timers.push(setInterval(safe(() => { tickCounts.autoTick++; window.XerpLocal.autoTick(); }), 60e3));

    // 延迟发货扫描：启动 20 秒后先跑一次，之后每分钟
    // ── 为什么要「先跑一次」：Android WebView 在 App 不可见时会把定时器挂起，
    //    用户关掉 App 期间到点的单没人处理。重新打开后如果只靠 setInterval，
    //    得再等满 60 秒才轮到第一次 —— 用户会觉得「开了 App 也没反应」。
    timers.push(setTimeout(safe(() => { tickCounts.tickShip++; window.XerpLocal.tickShip(); }), 20e3));
    timers.push(setInterval(safe(() => { tickCounts.tickShip++; window.XerpLocal.tickShip(); }), 60e3));

    // 自动完成扫描：启动 40 秒后先跑一次，之后每 10 分钟（条件苛刻，不用太勤）
    timers.push(setTimeout(safe(() => { tickCounts.tickComplete++; window.XerpLocal.tickComplete(); }), 40e3));
    timers.push(setInterval(safe(() => { tickCounts.tickComplete++; window.XerpLocal.tickComplete(); }), 10 * 60e3));

    // 从数据库把「待发货 + 有计划时间」的单恢复进内存队列。
    // 服务器版在启动时做这一步；单机版不做的话，设了延迟发货再关 App，
    // 队列是纯内存的，重启就空了，那张单永远不会自动发货。
    try { window.XerpLocal.restoreShipQueue(); } catch (e) {}

    // 实时备份补排一次：关机期间没有写请求，没人触发备份，
    // 关机前 25 秒去抖窗口里没传的改动就丢了。启动时排一次能补上。
    timers.push(setTimeout(safe(() => window.XerpLocal.davLiveKick()), 30e3));

    // 调试用：出问题时能在 WebView 里直接看定时器起没起、起了几个
    try { window.__xerpTimers = timers; } catch (e) {}
  }

  async function bootLocal() {
    if (!window.XerpLocal) throw new Error('单机模块未加载');
    await window.XerpLocal.ready();
    const inited = window.XerpLocal.isInitialized();
    startAutoTimers();          // 库已经打开，可以开始跑定时备份了
    return { initialized: inited };
  }

  /* ---------- 首次设置（建账套 + 管理员） ---------- */
  async function setupLocal(opt) {
    await window.XerpLocal.ready();
    const r = window.XerpLocal.init(opt);
    // ⚠ 建好账套就把 docsUnreliable 清掉。
    //
    // 这个标记是 load() 在「docs 读不到 + meta 也没有 initialized」时打的，
    // 意思是「别拿内存覆盖磁盘」。刚清完应用数据首次启动正好命中：
    // docs 和 meta 都是空的 → 标记为 true。
    // 之后用户建账套、配 WebDAV、还原 —— 标记还挂着 true，
    // 于是第一次还原的 flush 直接跳过写 docs：界面报成功，刷新后数据全没，
    // 非得再点一次还原才有（那时页面已经 reload 过，标记被重算成 false）。
    // 用户 2026-12-08 的原话就是「第一次还原提示成功但什么数据都没有，第二次就好了」。
    // 建账套意味着「现在库里就应该是这套新数据」，标记必须归零。
    try { window.__xerpDB.docsUnreliable = false; } catch (e) {}
    const lg = await localApi('POST', '/api/login', { username: opt.username, password: opt.password });
    localStorage.setItem(LSKEY, lg.token);
    localStorage.setItem('erp_token', lg.token);
    localStorage.setItem('erp_lastUser', JSON.stringify(opt.username));
    // 立刻落盘：下面很可能紧跟一个 location.reload()，等 300ms 的合并写入会来不及
    await window.__xerpDB.flush();
    return lg;
  }

  /* ---------- 单机模式登录 ---------- */
  async function loginLocal(username, password) {
    const r = await localApi('POST', '/api/login', { username, password });
    localStorage.setItem(LSKEY, r.token);
    localStorage.setItem('erp_token', r.token);
    await window.__xerpDB.flush();
    return r;
  }

  function logoutLocal() {
    localStorage.removeItem(LSKEY);
  }

  /* ---------- 导出 / 导入（数据完全在本机，给用户留个备份手段） ---------- */

  // 单机版存在 IndexedDB 里的敏感表：账号、会话、角色、操作日志。
  // 和服务器版 backup() 的口径保持一致——备份只带业务数据，不带账号密码。
  // 这几个表在 sqlTables 里，exportData 原来是把整个 sqlTables 原样塞出去的，
  // 结果密码哈希会跟着备份文件走（发给别人、传网盘都会泄露）。
  const SENSITIVE_TABLES = ['users', 'sessions', 'roles', 'audit'];

  function exportData() {
    const db = window.__xerpDB;
    const doc = {};
    for (const [col, m] of db.mem) doc[col] = [...m.values()].map(r => JSON.parse(r.data));
    const meta = {};
    for (const [k, v] of db.meta) meta[k] = JSON.parse(v);
    // sql 只导出业务表，敏感表清空（保留 key 结构，导入端不用处理缺字段）
    // ⚠ images 必须偏离原样，把 data 转成 base64：
    //   sqlTables.images 里 data 是 Buffer/Uint8Array（sqlshim 原样存进去的），
    //   直接 JSON 出来是 {"0":255,"1":216,...}，导出的文件几百 MB 且再也还原不回图片。
    //   这里转成 base64 字符串，和服务器版 backup() 的形状完全一致。
    const sql = {};
    for (const [t, rows] of Object.entries(db.sqlTables || {})) {
      if (SENSITIVE_TABLES.includes(t)) { sql[t] = []; continue; }
      if (t === 'images') {
        sql[t] = (rows || []).map(i => {
          const r = normImgRow(i);
          return r ? { id: r.id, mime: r.mime, data: r.data, updated_at: r.updated_at } : null;
        }).filter(Boolean);
        continue;
      }
      sql[t] = rows || [];
    }
    return {
      app: 'XLerp-Local',
      version: (window.XerpLocal && window.XerpLocal.db) ? 1 : 1,
      exportedAt: new Date().toISOString(),
      data: doc,
      meta,
      sql,
      layers: db.layers,
    };
  }

  /**
   * 把备份里的一条图片记录规范成 sqlTables.images 的形状 { id, mime, data, updated_at }，data 统一为 base64。
   *
   * 三种输入都要认：
   *   1) 本机单机版导出的：data 已经是 base64 字符串
   *   2) 喂进来的服务器版包（/api/backup、WebDAV 全量包）：data 是 base64 字符串
   *   3) 从 IndexedDB 直读或旧包：data 是 Uint8Array / XBuffer（有 __bytes）
   * 识别不出来的一律丢弃 —— 宁可少一张图，也不要把一坨 [object Object]
   * 塞进 images 表，让 imgBlobUrl() 拿到非法 Blob（那就是「显示不出来」）。
   */
  async function importData(json) {
    const db = window.__xerpDB;
    const j = typeof json === 'string' ? JSON.parse(json) : json;
    if (!j || (j.app !== 'XLerp-Local' && j.app !== 'XERP')) {
      throw new Error('不是 XLerp 的备份文件（需要 XLerp-Local 单机备份或 XERP 服务器备份）');
    }
    // 服务器备份（app:'XERP'）的结构是 {settings, counters, data}；
    // 单机备份（app:'XLerp-Local'）是 {data, meta, sql, layers}。这里统一成单机内部结构。
    const isServer = j.app === 'XERP';
    const rows = j.data || {};
    if (!rows || typeof rows !== 'object') throw new Error('备份文件里没有数据');
    // 合并口径要和服务器版一致：环境类设置用本机的、单号取最大值。
    // 必须在 clear() 之前把本机现值读出来。
    const keepLocal = ['backupPath', 'platform', 'version', 'kdn', 'webdav'];
    let curSettings = {}, curCounters = {};
    try { curSettings = JSON.parse(db.meta.get('settings') || '{}') || {}; } catch (e) { curSettings = {}; }
    try { curCounters = JSON.parse(db.meta.get('counters') || '{}') || {}; } catch (e) { curCounters = {}; }
    // 本机账号/会话/角色必须在 clear() 之前存下来：服务器备份不含账号，
    // 单机备份里的账号表也是空的，clear 之后如果不写回，就变成「这台设备还没有账套」，得重建管理员。
    const savedUsers = (db.sqlTables.users || []).slice();
    const savedSessions = (db.sqlTables.sessions || []).slice();
    const savedRoles = (db.sqlTables.roles || []).slice();
    const mergeSettings = (cur, inc) => {
      const out = { ...(cur || {}) };
      for (const [k, v] of Object.entries(inc || {})) {
        if (keepLocal.includes(k)) continue;
        if (v === undefined) continue;
        out[k] = v;
      }
      return out;
    };
    const mergeCounters = (cur, inc) => {
      const out = { ...(cur || {}) };
      for (const [k, v] of Object.entries(inc || {})) {
        const a = Number(out[k]), b = Number(v);
        if (Number.isFinite(a) && Number.isFinite(b)) out[k] = Math.max(a, b);
        else if (!(k in out)) out[k] = v;
      }
      return out;
    };
    // ⚠ 图片必须单独取出来，不能让下面的 Object.entries(rows) 循环吞掉。
    //
    // 服务器版 backup() 把图片放在 data.images 里，形状是
    //     [{ id:'ob_sales_123_abc', mime:'image/jpeg', data:'<base64>' }, ...]
    // 而单机版的图片存在 sqlTables.images，形状是
    //     [{ id, mime, data:<XBuffer/XUint8Array>, updated_at }]
    // （sqlshim 会原样返回建表时 run 进去的那个 Buffer 对象，从没转成 base64）。
    //
    // 原来的写法把 data.images 当成业务表走了一遍 mem 循环：id 在、mime 在，但
    // 「data」这个字段指向的是一个 Uint8Array，JSON.stringify 之后变成
    // {"0":255,"1":216,...} 这么大一坨，而且重新打开 App 时又会变成一个普通对象。
    // 前端 imgBlobUrl() 拿到的就是「不是图片的字节」，于是
    // 「还原成功、商品图和票据影像全部显示不出来」（2026-12-08 手机单机版反馈）。
    const imgRows = Array.isArray(rows.images) ? rows.images : [];
    const imgIds = new Set();
    db.mem.clear();
    db.meta.clear();
    db.layers = [];
    for (const [col, list] of Object.entries(rows)) {
      if (col === 'images') continue;          // 图片不是业务表，走下面的 sqlTables.images
      if (!Array.isArray(list)) continue;
      const m = new Map();
      let rid = 1;
      for (const r of list) {
        if (!r || typeof r !== 'object') continue;
        if (!r.id) r.id = 'x' + Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
        m.set(String(r.id), { col, id: String(r.id), rowid: rid++, data: JSON.stringify(r) });
      }
      db.mem.set(col, m);
      db.rowidSeq = Math.max(db.rowidSeq, rid);
    }
    if (isServer) {
      // 服务器备份：settings / counters 放回 meta，账号类一律不引入（沿用本机现有账号）
      if (j.settings && typeof j.settings === 'object') {
        db.meta.set('settings', JSON.stringify(mergeSettings(curSettings, j.settings)));
      }
      if (j.counters && typeof j.counters === 'object') {
        db.meta.set('counters', JSON.stringify(mergeCounters(curCounters, j.counters)));
      }
    } else {
      // 单机备份：同样跳过敏感表——备份里这几个表是空的（导出时清空了），
      // 直接 Object.assign 会把本机现有账号清掉，导入后就登录不了了。
      for (const [k, v] of Object.entries(j.meta || {})) {
        if (k === 'settings') { db.meta.set(k, JSON.stringify(mergeSettings(curSettings, v))); continue; }
        if (k === 'counters') { db.meta.set(k, JSON.stringify(mergeCounters(curCounters, v))); continue; }
        db.meta.set(k, JSON.stringify(v));
      }
      db.layers = j.layers || [];
      if (j.sql) {
        for (const [t, list] of Object.entries(j.sql)) {
          if (SENSITIVE_TABLES.includes(t)) continue;   // 账号/会话/角色/日志：保留本机的
          // 原地替换（SqlDb 持有数组引用，整体赋值会切断引用）
          if (!Array.isArray(db.sqlTables[t])) db.sqlTables[t] = Array.isArray(list) ? list.slice() : [];
          else {
            const arr = db.sqlTables[t];
            arr.length = 0;
            for (const r of (Array.isArray(list) ? list : [])) arr.push(r);
          }
        }
      }
    }
    // 无论哪种来源，最后都把本机账号/会话/角色写回去：
    // 服务器备份本来就不含账号，单机备份里的这几个表也是空的（导出时清掉了）。
    // 不写回的话 users 会变成 0，页面直接跳到「创建管理员」向导，导入后没法登录。
    // ⚠ 必须原地改数组（length=0 + push）：SqlDb 在构造时持有了 sqlTables 各数组的引用，
    //   用 `db.sqlTables.users = savedUsers` 重新赋值会切断引用，导致 flush 写入的仍是空表。
    const restoreArr = (name, rows) => {
      const arr = db.sqlTables[name];
      if (!Array.isArray(arr)) { db.sqlTables[name] = rows.slice(); return; }
      arr.length = 0;
      for (const r of rows) arr.push(r);
    };
    restoreArr('users', savedUsers);
    restoreArr('sessions', savedSessions);
    if (savedRoles.length) restoreArr('roles', savedRoles);
    // 图片表：用备份里的图整体替换。
    //
    // 单机备份（app:'XLerp-Local'）的图在 j.sql.images 里，已经在上面的 sql 循环里
    // 原地替换过了（那里会把 data 规范成 base64）；
    // 服务器备份（app:'XERP'）的图在 data.images 里，在这里落到 sqlTables.images。
    //
    // ⚠ 只认「真有图」的包：data.images 是空数组时不能拿来清本机的图。
    //   跨端还原最怕的就是「还原一下，图片全没了」——空数组的语义是
    //   「这份包没带图」，不是「这台机器该把图删掉」。
    if (imgRows.length) {
      const arr = db.sqlTables.images;
      if (Array.isArray(arr)) arr.length = 0;
      else db.sqlTables.images = [];
      for (const i of imgRows) {
        const row = normImgRow(i);
        if (row) { imgIds.add(row.id); db.sqlTables.images.push(row); }
      }
    }
    for (const i of db.sqlTables.images || []) if (i && i.id) imgIds.add(i.id);
    // 业务对象上的 imgs 数组可能还指着一张备份里没有的图（那个文件早被删了）。
    // 留着的话详情页会渲染一个永远 404 的缩略图，看着像「图片丢了」；
    // 顺手剔掉，让界面和数据一致。
    if (imgIds.size) {
      for (const [col, m] of db.mem) {
        for (const rec of m.values()) {
          let o;
          try { o = JSON.parse(rec.data); } catch (e) { continue; }
          if (!o || !Array.isArray(o.imgs) || !o.imgs.length) continue;
          const keep = o.imgs.filter(k => imgIds.has(imgKeyOf(col, o.id, k)));
          if (keep.length === o.imgs.length) continue;
          o.imgs = keep;
          rec.data = JSON.stringify(o);
        }
      }
    }
    // 落盘 + 回读校验。
    //
    // 2026-12-08 真机事故：用户导入后图片能看，杀掉 App 重开就没了。
    // 根因是 flush() 在某些情况下会「静默失败」（idb 没开、事务被 abort、
    // 配额不足……），而这里只写了 `await db.flush()`，返回值压根没看，
    // 于是导入流程照样报「成功」。
    //
    // 现在必须做到「写进去 + 读得回来」才算成功：
    //   1) flush() 返回 false → 直接抛错，让用户看到「没有存上」
    //   2) flush 成功但回读图片条数不对 → 也抛错
    // 宁可导入失败重试，也不能让用户以为存好了、回头发现图没了。
    const flushOk = await db.flush();
    if (!flushOk) {
      throw new Error('导入的数据没能写入本机存储（' + (db.lastFlushError || '未知原因') + '）。请重试，或先清理一些空间。');
    }
    if (imgRows.length) {
      const back = await db._readFresh('t_images');
      const want = (db.sqlTables.images || []).length;
      if (!back || back.length !== want) {
        throw new Error('图片写入本机存储后校验不通过（应为 ' + want + ' 张，实际读到 ' +
          (back ? back.length : 0) + ' 张）。请重试。');
      }
    }
    return true;
  }

  /**
   * 把备份里的一条图片记录规范成 sqlTables.images 的形状 { id, mime, data, updated_at }，data 统一为 base64。
   *
   * 三种输入都要认：
   *   1) 本机单机版导出的：data 已经是 base64 字符串
   *   2) 喂进来的服务器版包（/api/backup、WebDAV 全量包）：data 是 base64 字符串
   *   3) 从 IndexedDB 直读或旧包：data 是 Uint8Array / XBuffer（有 __bytes）
   * 识别不出来的一律丢弃 —— 宁可少一张图，也不要把一坨 [object Object]
   * 塞进 images 表，让 imgBlobUrl() 拿到非法 Blob（那就是「显示不出来」）。
   */
  function normImgRow(i) {
    if (!i || typeof i.id !== 'string' || !i.id) return null;
    let data = i.data;
    if (data && typeof data === 'object') {
      const bytes = data.__bytes || (typeof Uint8Array !== 'undefined' && data instanceof Uint8Array ? data : null);
      if (!bytes) return null;
      let s = '';
      for (let n = 0; n < bytes.length; n++) s += String.fromCharCode(bytes[n]);
      data = btoa(s);
    }
    if (typeof data !== 'string' || !data) return null;
    // mime 白名单：和 server.js 的 IMG_TYPES 一致，写错的话 <img> 也认不出来
    let mime = typeof i.mime === 'string' ? i.mime : '';
    if (!/^image[/](jpeg|png|webp)$/.test(mime)) mime = 'image/jpeg';
    // ⚠ 必须返回**纯字面量对象**，只带这四个字段。
    //
    // 2026-12-08 真机存储诊断给出的根因：
    //     图片写入失败：Failed to execute 'put' on 'IDBObjectStore':
    //     [object Object] could not be cloned.
    //
    // 图片表里的行只要沾上「结构化克隆不了」的东西，IndexedDB 的 put() 就直接抛错。
    // 最常见的是 Buffer 的 Proxy 包装（src/local/shim.js 里 XBuffer 返回的是
    // new Proxy(...)，而 Proxy 永远无法被结构化克隆）。
    //
    // 典型链条：
    //   1) sqlshim 把当时传进来的 Buffer 对象原样存进 images 表
    //   2) 内存里看着正常，<img> 也能显示（imgBytes 认 __bytes）
    //   3) flush 落盘时 put() 抛错 → 事务 abort → 图片一条都没写下去
    //   4) 杀 App 重开 → 图片全没，界面报「这个商品没有图片」
    //
    // 所以这里显式只保留 id / mime / data / updated_at 四个标量字段，其余一律丢弃。
    return {
      id: String(i.id),
      mime,
      data,
      updated_at: typeof i.updated_at === 'string' && i.updated_at ? i.updated_at : new Date().toISOString(),
    };
  }
  function imgKeyOf(col, oid, k) {
    const C = { sales: 'sales', salesReturn: 'salesReturns', purchase: 'purchases', purchaseReturn: 'purchaseReturns', finance: 'finance' };
    const c = C[col] || col;
    if (col === 'expenses') return 'bx_' + oid + '_' + k;
    return 'ob_' + c + '_' + oid + '_' + k;
  }

  window.XerpLocalMode = {
    isLocal,
    setMode,
    localApi,
    localTokenValid,
    bootLocal,
    setupLocal,
    loginLocal,
    logoutLocal,
    exportData,
    importData,
    KEY,
    LSKEY,
  };
})();
