/**
 * XLerp 单机版：IndexedDB 数据层
 *
 * 严格对应 server.js 里 SQLite 的那 8 个 prepared statement：
 *   S.list      SELECT data FROM docs WHERE col = ? ORDER BY rowid DESC
 *   S.get       SELECT data FROM docs WHERE col = ? AND id = ?
 *   S.put       INSERT ... ON CONFLICT DO UPDATE
 *   S.del       DELETE FROM docs WHERE col = ? AND id = ?
 *   S.noExists  SELECT 1 FROM docs WHERE col = ? AND json_extract(data,'$.no') = ?
 *   S.metaGet   SELECT value FROM meta WHERE key = ?
 *   S.metaSet   INSERT INTO meta ... ON CONFLICT DO UPDATE
 *   S.audit     INSERT INTO audit
 * 以及 cost_layers 那 5 个（成本层，移动加权成本要用）
 *
 * 设计要点：
 *   - docs 表用 objectStore('docs')，keyPath = ['col','id']，另加自增 rowid 模拟 SQLite 的 rowid 排序
 *   - 订单列表「ORDER BY rowid DESC」= 按插入顺序倒序，这里用 rowid 反序实现
 *   - 所有方法同步返回（server.js 的业务代码是同步写的），
 *     所以在启动时把整个库**预加载进内存**，写操作先改内存再异步落盘。
 *     单机数据量小（几千条单据），内存完全放得下，且保证业务逻辑零改动。
 */

class LocalDB {
  constructor() {
    this.name = 'xerp-local';
    // v2：sqlTables 从「kv 一条记录」改成「一张表一个 objectStore」，必须升版本才会触发 onupgradeneeded
    this.ver = 2;
    this.idb = null;
    /** @type {Map<string, Map<string, object>>} col -> (id -> {rowid, data}) */
    this.mem = new Map();
    /** @type {Map<string, string>} meta key -> json */
    this.meta = new Map();
    /** @type {Array<object>} 成本层 */
    this.layers = [];
    this.auditLog = [];
    this.rowidSeq = 1;
    this.dirty = false;
    this.flushTimer = null;
    /** SQL 兼容层用的表：users / sessions / roles / images / audit */
    this.sqlTables = { users: [], sessions: [], roles: [], images: [], audit: [] };
    /**
     * SqlDb 实例。必须**在构造时就建好**——server.js 里有模块级语句
     * （如 db.exec('CREATE TABLE ... roles')）在加载阶段就执行，
     * 那时 open() 还没跑。SqlDb 直接持有 this.sqlTables 引用，后面的 load() 填充数据即可。
     */
    this.sql = window.XerpSql ? new window.XerpSql.SqlDb(this) : null;
  }

  /* ---------- 打开 / 预加载 ---------- */
  async open() {
    // 幂等：已经打开且连接还活着就直接返回。
    // 反复 indexedDB.open() 会建多条连接，旧连接上的事务会静默失败（put 不生效）。
    if (this.idb) {
      try {
        // 用一个只读事务探活；连接已关会抛 InvalidStateError
        this.idb.transaction('kv', 'readonly');
        return this;
      } catch (e) {
        this.idb = null;
      }
    }
    this.idb = await new Promise((resolve, reject) => {
      const req = indexedDB.open(this.name, this.ver);
      req.onupgradeneeded = e => {
        const db = e.target.result;
        if (!db.objectStoreNames.contains('docs')) {
          const st = db.createObjectStore('docs', { keyPath: ['col', 'id'] });
          st.createIndex('col', 'col');
        }
        if (!db.objectStoreNames.contains('meta')) db.createObjectStore('meta', { keyPath: 'k' });
        if (!db.objectStoreNames.contains('layers')) db.createObjectStore('layers', { keyPath: 'id' });
        if (!db.objectStoreNames.contains('audit')) db.createObjectStore('audit', { keyPath: 'seq', autoIncrement: true });
        if (!db.objectStoreNames.contains('images')) db.createObjectStore('images', { keyPath: 'id' });
        if (!db.objectStoreNames.contains('kv')) db.createObjectStore('kv', { keyPath: 'k' });
        // SQL 兼容层的表：一张表一个 objectStore，逐条 put/getAll。
        // 之前把 5 张表塞进 kv 的一条记录里，put 整个对象快照时会出现「事务成功但读到空数组」，
        // 改成按表存储就没有这个时序问题了。
        // users/roles/images 用 id；sessions 用 token 当主键
        if (!db.objectStoreNames.contains('t_users')) db.createObjectStore('t_users', { keyPath: 'id' });
        if (!db.objectStoreNames.contains('t_sessions')) db.createObjectStore('t_sessions', { keyPath: 'token' });
        if (!db.objectStoreNames.contains('t_roles')) db.createObjectStore('t_roles', { keyPath: 'id' });
        if (!db.objectStoreNames.contains('t_images')) db.createObjectStore('t_images', { keyPath: 'id' });
      };
      req.onsuccess = e => resolve(e.target.result);
      req.onerror = () => reject(req.error);
      req.onblocked = () => reject(new Error('IndexedDB 被其他窗口占用'));
    });
    this.idb.onversionchange = () => { try { this.idb.close(); } catch (e) {} this.idb = null; };
    await this.load();
    return this;
  }

  async load() {
    // ⚠ 每读一张表都必须能单独失败，绝不能让一次 getAll 报错把整个 load() 打断。
    //
    // 2026-12-08 真机事故（用户发来的存储诊断）：
    //     内存里的图片 3 张 / 磁盘上的图片 3 张 / 一致：是
    //     上次启动各表读到的条数 {"users":1,"sessions":10,"roles":10,"images":0}
    //   图片明明写进磁盘了（_readFresh 用新连接能读到 3 条），
    //   但 App 每次启动读到的 images 都是 0 —— 所以一重开就没图。
    //
    //   原因就是这里：all() 的 onerror 直接 reject，而 await all(*) 没有 catch。
    //   docs 表有几千条单据（每条是一整段 JSON），getAll 在低内存机器上很容易
    //   抛 DataError / QuotaExceededError / UnknownError，一旦抛了，
    //   load() 就从这里中断，后面 t_users / t_sessions / t_roles / t_images
    //   一个都没轮到 —— 而 loadedFrom 里这些表是 undefined，
    //   下次 flush 还会被当成「读到 0 条」，数据就是这样一轮轮丢干净的。
    //
    //   现在：all() 自己吞掉错误返回空数组并记下原因；docs 读失败时
    //   再用 _readFresh（新连接分页读）兜一次。
    const loadErr = {};
    const all = (store) => new Promise(resolve => {
      let tx;
      try { tx = this.idb.transaction(store, 'readonly'); } catch (e) { loadErr[store] = '打开事务失败：' + e.message; return resolve([]); }
      let r;
      try { r = tx.objectStore(store).getAll(); } catch (e) { loadErr[store] = 'getAll 失败：' + e.message; return resolve([]); }
      r.onsuccess = () => resolve(r.result || []);
      r.onerror = () => { loadErr[store] = '读取失败：' + String((r.error && r.error.name) || r.error); resolve([]); };
      tx.onabort = () => { loadErr[store] = '事务被中止：' + String((tx.error && tx.error.name) || ''); resolve([]); };
    });
    this.loadErrors = loadErr;
    let docs = await all('docs');
    if (!docs.length) {
      // docs 读空：可能是真空库，也可能是这次读失败。用新连接确认一次。
      const fresh = await this._readFresh('docs');
      if (fresh && fresh.length) { docs = fresh; delete loadErr.docs; }
    }
    // ⚠ 致命保护：docs 一条都没读到、又没有任何初始化标记 —— 说明这次是「读失败」，
    //   不是「空库」。此时绝不能把 mem 当成真相：后面任何一次 flush 都会
    //   用空内容覆盖磁盘，几千条单据一次性抹掉。
    //   标记 docsUnreliable，flush 时直接跳过 docs 的写入。
    this.docsUnreliable = false;
    if (!docs.length) {
      let initFlag = false;
      try { initFlag = this.meta.get('initialized') != null; } catch (e) { }
      if (!initFlag) {
        // 连 meta 都没读到，看磁盘上到底有没有东西
        const metaFresh = await this._readFresh('meta');
        initFlag = !!(metaFresh && metaFresh.length);
      }
      if (!initFlag) {
        this.docsUnreliable = true;
        loadErr.docs = loadErr.docs || '读不到任何业务数据，本次不覆盖磁盘';
      }
    }
    this.mem.clear();
    for (const d of docs) {
      if (!this.mem.has(d.col)) this.mem.set(d.col, new Map());
      this.mem.get(d.col).set(d.id, d);
      if (d.rowid >= this.rowidSeq) this.rowidSeq = d.rowid + 1;
    }
    this.meta.clear();
    for (const m of await all('meta')) this.meta.set(m.k, m.v);
    this.layers = await all('layers');
    this.auditLog = await all('audit');
    // 让 SQL 兼容层的 audit 表跟 auditLog 对齐。
    // 真正的持久化走 auditLog ↔ 'audit' objectStore；而 /api/audit 查的是
    // `SELECT * FROM audit ORDER BY id DESC LIMIT ?`（走 sqlTables.audit）。
    // 这两份以前各走各的、从不互通，于是单机版「操作日志」页永远 0 条 ——
    // 改了什么、谁改的都查不到（2026-12-07 全功能排查发现）。
    if (this.sqlTables && Array.isArray(this.sqlTables.audit)) {
      this.sqlTables.audit.length = 0;
      this.auditLog.forEach((a, i) => this.sqlTables.audit.push({
        id: i + 1, time: a.time, username: a.username, action: a.action, detail: a.detail, ip: a.ip,
      }));
    }
    // SQL 兼容层的表：一张表一个 store，直接 getAll
    //
    // ⚠ 真机（Android 11 / MI 9 WebView）上的数据丢失事故：
    //   open() 的 onsuccess 里链式 load()，偶尔从 t_users 读到空数组
    //   （同一时刻用新连接 getAll 却能读到数据 —— 首帧连接的读取可见性有问题）。
    //   读到空之后，后续任何一次 flush() 都会把「空」写回 IndexedDB，
    //   于是账号被真的抹掉，页面跳「创建管理员」，我一度以为是导入代码的锅。
    //   对策：
    //     1) 空结果重试（隔 30ms，最多 5 次）
    //     2) 仍然为空时，标记该表「本次启动读取失败」，flush 时跳过它，
    //        绝不把空数据写回去 —— 宁可这次不落盘，也不能抹掉用户账号。
    this.loadedFrom = {};
    this.failedStores = this.failedStores || new Set();
    for (const t of ['users', 'sessions', 'roles', 'images']) {
      const key = 't_' + t;
      let rows = await all(key);
      // 读不到就用新连接再读一次。
      //
      // 真机上 `this.idb` 这条连接在读完 docs（几千条）之后偶发不可用，
      // 后续 getAll 一律返空。而 _readFresh 开的是全新连接，总能读到。
      // 图片表尤其要兜这一层：读成空 → 界面报「这个商品没有图片」，
      // 用户看到的就是「导入有图、重开全没」（2026-12-08 反复反馈）。
      if (!rows.length) {
        const fresh = await this._readFresh(key);
        if (fresh && fresh.length) { rows = fresh; delete loadErr[key]; }
      }
      for (let i = 0; i < 5 && rows.length === 0 && this.loadedFrom[t] === undefined; i++) {
        await new Promise(r => setTimeout(r, 30));
        rows = await all(key);
      }
      // 再兜底：读不到时用 localStorage 里的快照补回来。
      // 真机（MI 9 / Android 11 WebView）上出现过 t_users 读成空的诡异时序问题，
      // 一旦读成空就会被后续 flush 写回磁盘，账号彻底消失。
      // 所以每次真正写入时同步存一份到 localStorage（小数据，几 KB），
      // 读不到时用它兜底，绝不把「空」当成事实。
      //
      // ⚠ sessions 也必须兜底（2026-12-05 补）：
      //   v2.22.3 只给 users / roles 做了兜底，漏了 sessions。
      //   真机上 t_sessions 读成空 → boot() 里 localTokenValid() 返回 false
      //   → 每次关掉 App 重开都要求重新登录（用户反馈的正是这个）。
      //   会话丢了不是致命数据（大不了重登），但体验上是「记不住登录」。
      if (rows.length === 0 && (t === 'users' || t === 'roles' || t === 'sessions')) {
        const bak = this._readBackup(t);
        if (bak && bak.length) rows = bak;
      }
      if (rows.length === 0 && (this.loadedFrom[t] === undefined)) {
        this.failedStores.add(t);
      } else {
        this.failedStores.delete(t);
      }
      const arr = this.sqlTables[t];
      if (Array.isArray(arr)) {
        arr.length = 0;
        for (const r of rows) arr.push(r);
      } else {
        this.sqlTables[t] = rows;
      }
      this.loadedFrom[t] = rows.length;
    }
  }

  /** localStorage 账号快照（IndexedDB 读取异常的兜底） */
  _readBackup(t) {
    try {
      const raw = localStorage.getItem('__xerp_bak_' + t);
      if (!raw) return null;
      const arr = JSON.parse(raw);
      return Array.isArray(arr) ? arr : null;
    } catch (e) { return null; }
  }

  _writeBackup(t, rows) {
    try {
      if (Array.isArray(rows) && rows.length) {
        localStorage.setItem('__xerp_bak_' + t, JSON.stringify(rows));
      }
      // 空数组不写入：宁可保留上一份好的，也不把空当事实存下来
    } catch (e) { /* 配额满了就算了，IndexedDB 才是主存储 */ }
  }

  /** 用一条全新连接读整个 store（绕过本实例 idb 连接的可见性问题） */
  _readFresh(storeName) {
    return new Promise(resolve => {
      let req;
      try { req = indexedDB.open(this.name); } catch (e) { return resolve(null); }
      let done = false;
      const finish = (v) => { if (done) return; done = true; resolve(v); };
      req.onsuccess = () => {
        const d = req.result;
        let rows = null;
        try {
          const tx = d.transaction(storeName, 'readonly');
          const g = tx.objectStore(storeName).getAll();
          g.onsuccess = () => { rows = g.result || []; };
          g.onerror = () => { rows = null; };
          tx.oncomplete = () => { try { d.close(); } catch (e) { } finish(rows); };
        } catch (e) {
          try { d.close(); } catch (e2) { }
          return finish(null);
        }
        // 兜底超时：超时就把「已经读到的那部分」返回，而不是当成读不到。
        // 原来这里直接 resolve(null)，docs 表几千条时 2 秒经常不够，
        // 调用方拿到 null 就当成「库里没有」，接着 flush 把磁盘写空。
        setTimeout(() => { try { d.close(); } catch (e) { } finish(rows); }, 6000);
      };
      req.onerror = () => finish(null);
      setTimeout(() => finish(null), 8000);
    });
  }

  /* ---------- 落盘（异步、合并写入） ---------- */
  markDirty() {
    this.dirty = true;
    if (this.flushTimer) return;
    this.flushTimer = setTimeout(() => {
      this.flushTimer = null;
      if (this.dirty) this.flush();
    }, 300);
  }

  flush(opts) {
    // opts.exact = true：整库还原用，磁盘上多出来的记录会被清掉，保证和包里一致。
    // 普通保存不传，走「只增不删」——读不到的时候绝不删数据。
    // ⚠ 没开库时不能静默返回 false，也不能只记个错就完事。
    //
    // 2026-12-08 真机丢图事故（用户反馈「导入后有图，关掉 App 重开就没了」）：
    //   冷启动 / 从后台恢复时，会在 open() 完成之前就有人 markDirty()，
    //   300ms 后 flush() 跑起来发现 idb 是空的，直接 resolve(false) ——
    //   调用方不看返回值，于是这次改动悄悄丢了；
    //   更糟的是接下来任何一次 flush 都用「内存快照」覆盖磁盘，
    //   而那时内存可能是从磁盘读到的不完整状态。
    //
    // 现在的做法：没开库就**先开**（open() 是幂等的），开完了继续写。
    // 开不了才报错，并且错误信息会一路冒到导入界面。
    if (!this.idb) {
      const self = this;
      this.lastFlushError = '数据库未打开，正在尝试重新连接…';
      return this.open().then(() => {
        if (!self.idb) {
          self.lastFlushError = '数据库打开失败，这次改动没有落盘';
          return false;
        }
        return self._flushInner(opts);
      }).catch(e => {
        self.lastFlushError = '数据库打开失败：' + (e && e.message ? e.message : e);
        return false;
      });
    }
    return this._flushInner(opts);
  }

  /** 真正的落盘逻辑（调用前必须保证 this.idb 可用）
   *  opts.exact = true 时做「精确覆盖」：磁盘上内存里没有的记录会被删掉。
   *  只有整库还原（WebDAV 还原 / 导入备份）才该用，普通保存一律用默认的只增不删。 */
  _flushInner(opts) {
    const exact = !!(opts && opts.exact);
    this.dirty = false;
    // ⚠ images 从主事务里拎出来单独写。
    //
    // 2026-12-08 真机丢图事故的根本原因：
    //   主事务一次写 8 个 store（docs / meta / layers / audit / t_users /
    //   t_sessions / t_roles / t_images）。用户手机上有 4863 张销售单 + 162 个商品，
    //   docs 那一批 put 已经很大；再加上图片（base64 后单张几十上百 KB），
    //   整个事务容易撞上配额/超时，**IndexedDB 会把整个事务 abort** ——
    //   这时候 onerror / onabort 里记录的错误，用户根本看不到，
    //   表现就是「导入成功、图片能看，杀进程重开全没了」。
    //
    // 拆开之后：业务数据写失败不影响图片，图片写失败也能单独报出来。
    const stores = ['docs', 'meta', 'layers', 'audit', 't_users', 't_sessions', 't_roles'];
    let tx;
    try {
      tx = this.idb.transaction(stores, 'readwrite');
    } catch (e) {
      this.lastFlushError = 'transaction 创建失败：' + e.message;
      return Promise.resolve(false);
    }
    try {
      const ds = tx.objectStore('docs');
      // ⚠ 读失败时绝不写 docs —— 但「精确覆盖」模式例外。
      //
      // 「启动时读不到 → 内存当成空的 → flush 把磁盘写空」是所有丢数据事故的共同形态。
      // docsUnreliable 在 load() 里设：docs 一条没读到、连 initialized 标记都没有，
      // 说明是读取失败而不是空库。普通保存遇到这种情况必须跳过，否则会把用户
      // 几千条单据抹掉。
      //
      // 但整库还原（exact）完全不同：我们**就是**要用备份内容把库整个换掉，
      // 不存在「怕覆盖」。而且 2026-12-08 实测发现，用户「清空应用数据 →
      // 重配 WebDAV → 第一次还原」时正好踩中这里：
      //   1) 清空后首次启动，load() 读到空 docs + 空 meta → docsUnreliable = true
      //   2) 这个标记之后不会自动重置
      //   3) 第一次还原：writeAll 写好内存，flush 看到 docsUnreliable 就跳过写盘
      //      → 界面显示「还原成功」，但刷新一下数据全没了
      //   4) 用户再点一次还原：页面已经 reload 过，meta 里有 initialized 了，
      //      docsUnreliable 变回 false → 这次才真正落盘
      //   用户的原话就是「第一次还原提示成功但什么数据都没有，第二次再还原就有了」。
      //
      //   所以 exact 模式下必须无视这个标记。
      if (exact || !this.docsUnreliable) {
        // 精确覆盖模式（整库还原）：先把这支 store 清空，再按内存重建。
        //
        // 2026-12-08 实测：还原「20:48 全量包」后，内存里是 162 个商品（和包一致），
        // 但杀掉 App 重开又变回 165 个 —— 因为这里只会 put，磁盘上多出来的
        // 3 条旧记录永远删不掉，load() 又把它们读回内存。
        // 也就是说：还原以前其实是「合并」，删掉的商品/单据还原后会复活。
        //
        // 为什么这时候敢 clear：clear() 和 put() 在**同一个 IndexedDB 事务**里，
        // 只有 tx.oncomplete 才真正提交；进程中途被杀，事务整体回滚，
        // 磁盘保持原样 —— 不会出现「清空了但没写入」的中间态。
        // （之前去掉 clear 是怕这个中间态，其实 IndexedDB 事务本身就保证了原子性。）
        if (exact) {
          ds.clear();
          for (const colMap of this.mem.values()) for (const rec of colMap.values()) ds.put(rec);
        } else {
          for (const colMap of this.mem.values()) for (const rec of colMap.values()) ds.put(rec);
        }
      } else {
        this.lastFlushError = '业务数据这次没读到，已跳过写入以免覆盖（重启一次通常就好）';
      }
      const ms = tx.objectStore('meta');
      for (const [k, v] of this.meta) ms.put({ k, v });
      const ls = tx.objectStore('layers');
      ls.clear();
      for (const l of this.layers) ls.put(l);
      const as = tx.objectStore('audit');
      as.clear();
      for (const a of this.auditLog.slice(-2000)) as.put(a);
      // SQL 表：逐条 put（先清空该表再写，保证和内存一致）
      // ⚠ 跳过「本次启动读取失败」的表：内存里那份是空的，真写下去就把磁盘上的账号抹了。
      //   宁可这次不落盘（下次启动重读），也不能销毁用户数据。
      for (const t of ['users', 'sessions', 'roles']) {
        // 只在「内存里是空的」时候才跳过。
        //
        // 原来的条件是 `failedStores.has(t) && (sqlTables[t]||[]).length === 0`，
        // 本意是「这次启动读失败、内存也没有，就别拿空去覆盖磁盘」。
        // 但反过来说：**只要内存里有内容，就一定要写下去** ——
        // 2026-12-08「还原后图片全没、重开 App 更没」就是这条踩的：
        //   1) App 启动时读到空（首帧连接可见性问题），标记 failedStores.add(t)
        //   2) 用户导入备份，数据塞进了内存
        //   3) flush 时因为 failedStores.has(t) 直接 continue ——
        //      内存里好好的数据一条没落盘，热的时候能用，一重开就没了
        //   failedStores 的语义是「别用空覆盖」，不是「这张表永远别写」。
        //   所以条件收紧成：只有在**没东西可写**时才跳过。
        const n = (this.sqlTables[t] || []).length;
        if (this.failedStores && this.failedStores.has(t) && n === 0) continue;
        // 写成功了就说明磁盘能接受这张表，撤销「读取失败」的标记，
        // 免得下次启动又被无谓地跳过一整轮。
        if (this.failedStores && n > 0) this.failedStores.delete(t);
        const st = tx.objectStore('t_' + t);
        // ⚠ 同样不 clear：改成「有则覆盖、多则删除」的增量对齐。
        //   理由和 _flushImages() 一样 —— clear() 一执行，磁盘就空了，
        //   万一进程此时被杀（装 APK、系统回收），put 没提交，数据就永远没了。
        //   账号表尤其致命：用户名下所有密码哈希都在这里。
        const rows = this.sqlTables[t] || [];
        for (const row of rows) st.put(row);
        // 同上：不在这里删除磁盘记录。
        // 「读不到就当没有、然后删掉」是这一轮所有数据丢失事故的共同形态。
        // 账号的真删除走 DELETE FROM users（SqlDb.run 的 delete 分支）。
        // 账号/角色/会话额外存一份到 localStorage 兜底（IndexedDB 读取异常的保险）
        // sessions 一并存：漏了它会导致「每次开 App 都要重新登录」
        if (t === 'users' || t === 'roles' || t === 'sessions') this._writeBackup(t, this.sqlTables[t]);
      }
    } catch (e) {
      this.lastFlushError = '写入失败：' + e.message;
      return Promise.resolve(false);
    }
    return new Promise(res => {
      tx.oncomplete = () => {
        this.lastFlushError = null;
        // 主事务写完了，再来写图片（单独一个事务，见上面的说明）
        this._flushImages(opts).then(imgOk => res(imgOk));
      };
      tx.onerror = () => { this.lastFlushError = String(tx.error && tx.error.message || tx.error); res(false); };
      tx.onabort = () => { this.lastFlushError = 'aborted: ' + String(tx.error && tx.error.message); res(false); };
    });
  }

  /** 单独写 t_images。
   *  拆出来是为了不让图片的失败连累整库（反之亦然）。
   *  IndexedDB 的事务是「全有或全无」，一个 store 里某条 put 失败
   *  （配额满、记录太大、结构化克隆失败）会让整个事务 abort ——
   *  以前图片和业务数据在同一个事务里，图片写不进去时连单据也一起没落盘，
   *  用户只看到「导入成功」，杀进程重开才发现全丢。 */
  _flushImages(opts) {
    const exact = !!(opts && opts.exact);
    return new Promise(resolve => {
      const t = 'images';
      const mem = this.sqlTables[t] || [];
      const n = mem.length;
      // 内存里没有图、而且这次启动也没读到过（说明确实是空库）—— 什么都不用做。
      // ⚠ 关键：只有「内存空 + 标记失败」时才跳过；内存有图就必须往下走。
      // 精确覆盖模式例外：还原时包里没有图，就是要让磁盘上也变空，不能跳过。
      if (!exact && this.failedStores && this.failedStores.has(t) && n === 0) { resolve(true); return; }
      const memIds = new Set(mem.map(r => r && r.id).filter(Boolean));
      let tx2;
      try {
        tx2 = this.idb.transaction(['t_images'], 'readwrite');
      } catch (e) {
        this.lastFlushError = '图片存储事务创建失败：' + e.message;
        resolve(false);
        return;
      }
      // ⚠ 绝不再「先 clear 再 put」。
      //
      // 2026-12-08 事故复盘：
      //   导入备份后 n=3，事务里先 st.clear() 把磁盘清空，再逐条 put。
      //   用户装新版 APK 时系统杀了进程 —— 事务可能已经落下 clear、
      //   而 put 还没提交完（或者事务被 abort），结果磁盘上 0 张图，
      //   内存里那 3 张随进程一起没了。
      //   下次启动读到 0 条 → 标记 failedStores → 之后每次 flush 都跳过，
      //   于是「图片表永远是空的」，界面全部报「这个商品没有图片」。
      //
      // 现在的做法是「增量对齐」：
      //   · 内存里有的 → put（覆盖写，幂等）
      //   · 磁盘上有、内存里没有的 → delete
      // 任何一步失败都不会经过「全空」的中间状态：
      // 进程被杀最多是「少写几条」，绝不会比原来更少。
      try {
        const st = tx2.objectStore('t_images');
        // 精确覆盖模式（整库还原）：先清空再写，保证磁盘和包里完全一致。
        // 依据同上——clear 和 put 在同一个事务里，原子提交，不会出现中间态。
        if (exact) st.clear();
        // put 之前必须做纯对象化 —— 见本文件末尾 plainImgRow() 的说明。
        // 这里再加一道，是因为图片不只从「导入备份」进来：用户主动上传、
        // WebDAV 还原、报销附件……每条路径都可能把 Buffer/Proxy 留在行里。
        for (const row of mem) {
          const p = plainImgRow(row);
          if (p) st.put(p);
        }
        // ⚠⚠ 绝对不在落盘时删除磁盘上的图片。
        //
        // 2026-12-08 最后一版事故（用户第三张诊断图）：
        //     内存 0 张 / 磁盘 0 张 / 标记为读取失败的存储表: images
        //   上一张诊断图还是「磁盘 3 张、一致：是」，只是重开了一次 App 就变 0。
        //
        //   原因就在原来这里有一个游标 delete：
        //     for 内存里没有的磁盘记录 → c.delete()
        //   而 load() 在某些情况下读不到 t_images（这条连接偶发不可用），
        //   于是「内存 0 条」被当成事实，flush 把磁盘上 3 张全删了。
        //   图片不是业务单据，没有「用户删掉」以外的理由需要同步删除；
        //   而真正的删除请求（商品删图、单据删影像）是直接 DELETE FROM images，
        //   走的是 SqlDb.run 的 delete 分支，根本不依赖这里。
        //
        //   所以这里只增不删：宁可磁盘上留一张孤儿图（几十 KB），
        //   也绝不能在「读不到」的时候把用户所有图片清空。
      } catch (e) {
        this.lastFlushError = '图片写入失败：' + e.message;
        resolve(false);
        return;
      }
      tx2.oncomplete = () => {
        if (this.failedStores && n > 0) this.failedStores.delete(t);
        resolve(true);
      };
      tx2.onerror = () => {
        this.lastFlushError = '图片写入失败：' + String((tx2.error && tx2.error.name) || tx2.error);
        resolve(false);
      };
      tx2.onabort = () => {
        this.lastFlushError = '图片事务被中止（多半是存储空间不足）：' + String((tx2.error && tx2.error.name) || '');
        resolve(false);
      };
    });
  }

  /** 给 SqlDb 用：数据变了就标脏（SqlDb 内部改的是 this.sqlTables） */
  changed() { this.markDirty(); }
  /* ---------- docs 操作（对应 S.*） ---------- */
  _col(col) {
    if (!this.mem.has(col)) this.mem.set(col, new Map());
    return this.mem.get(col);
  }

  /** S.list：该集合全部记录，按 rowid 倒序（最新在前） */
  list(col) {
    const m = this._col(col);
    return [...m.values()].sort((a, b) => b.rowid - a.rowid);
  }

  /** S.get：单条 */
  get(col, id) {
    return this._col(col).get(String(id)) || null;
  }

  /** S.put：有则更新，无则插入 */
  put(col, obj) {
    const m = this._col(col);
    const id = String(obj.id);
    const old = m.get(id);
    const rec = { col, id, rowid: old ? old.rowid : this.rowidSeq++, data: JSON.stringify(obj) };
    m.set(id, rec);
    this.markDirty();
  }

  /** S.del */
  del(col, id) {
    this._col(col).delete(String(id));
    this.markDirty();
  }

  /** S.noExists：查某个字段值是否已存在（server.js 用来生成不重复单号） */
  noExists(col, no) {
    for (const rec of this._col(col).values()) {
      try { if (JSON.parse(rec.data).no === no) return true; } catch (e) {}
    }
    return false;
  }

  /* ---------- meta ---------- */
  metaGet(k, d) {
    const v = this.meta.get(k);
    if (v === undefined) return d;
    try { return JSON.parse(v); } catch (e) { return d; }
  }
  metaSet(k, v) {
    this.meta.set(k, JSON.stringify(v));
    this.markDirty();
  }

  /* ---------- audit ---------- */
  audit(time, username, action, detail, ip) {
    this.auditLog.push({ time, username, action, detail, ip });
    if (this.auditLog.length > 2000) this.auditLog.shift();
    // 同步写进 sqlTables.audit —— /api/audit 查的是这张表：
    //   route('GET','/api/audit', … db.prepare('SELECT * FROM audit ORDER BY id DESC …'))
    // 以前只 push 到 auditLog（内存数组），表里一直是空的，
    // 单机版的「操作日志」页面因此永远显示 0 条，改了什么、谁改的都查不到
    // （2026-12-07 全功能排查时发现）。
    const tbl = this.sqlTables && this.sqlTables.audit;
    if (Array.isArray(tbl)) {
      let nextId = 1;
      for (const r of tbl) if ((r.id || 0) >= nextId) nextId = r.id + 1;
      tbl.push({ id: nextId, time, username, action, detail, ip });
      if (tbl.length > 2000) tbl.splice(0, tbl.length - 2000);
    }
    this.markDirty();
  }
  auditList(limit = 200) {
    return this.auditLog.slice(-limit).reverse();
  }

  /* ---------- cost_layers（成本层，移动加权成本用） ---------- */
  layerAll(productId, wh) {
    return this.layers
      .filter(l => l.product_id === productId && l.wh === wh && l.qty > 0.0000001)
      .sort((a, b) => (a.date || '').localeCompare(b.date || '') || (a.rowid - b.rowid));
  }
  layerSum(productId) {
    const ls = this.layers.filter(l => l.product_id === productId);
    return {
      q: ls.reduce((s, l) => s + l.qty, 0),
      v: ls.reduce((s, l) => s + l.qty * l.unit, 0),
    };
  }
  layerIns(rec) {
    rec.rowid = this.rowidSeq++;
    this.layers.push(rec);
    this.markDirty();
  }
  layerUpd(rowid, qty) {
    const l = this.layers.find(x => x.rowid === rowid);
    if (l) { l.qty = qty; this.markDirty(); }
  }
  layerDel(rowid) {
    this.layers = this.layers.filter(x => x.rowid !== rowid);
    this.markDirty();
  }
  layerClear(productId) {
    this.layers = this.layers.filter(x => x.product_id !== productId);
    this.markDirty();
  }

  /* ---------- 清库（导出/重置用） ---------- */
  async wipe() {
    this.mem.clear();
    this.meta.clear();
    this.layers = [];
    this.auditLog = [];
    this.rowidSeq = 1;
    await this.flush();
  }
}

/**
 * 把一条图片记录压成「IndexedDB 一定能结构化克隆」的纯字面量对象。
 *
 * 2026-12-08 真机存储诊断里那句错误的根因：
 *     图片写入失败：Failed to execute 'put' on 'IDBObjectStore':
 *     [object Object] could not be cloned.
 *
 * 起因是 src/local/shim.js 里 XBuffer 用的是 new Proxy(...) 包装
 * （为了让 buf[i] / buf.length / for...of 都能像真 Buffer 一样用）。
 * Proxy 无法被结构化克隆，只要图片行里沾到一个，put() 就整条抛错、
 * 事务 abort，图片一张都写不下去 —— 界面上却显示得好好的（内存里有），
 * 一杀 App 就全没了。
 *
 * 所以写盘前一律走这里：只留 id / mime / data / updated_at 四个标量，
 * data 不是字符串就转成 base64 字符串。
 */
function plainImgRow(row) {
  if (!row || typeof row !== 'object') return null;
  let data = row.data;
  if (data && typeof data === 'object') {
    const bytes = data.__bytes
      || (typeof Uint8Array !== 'undefined' && data instanceof Uint8Array ? data : null)
      || (typeof ArrayBuffer !== 'undefined' && data instanceof ArrayBuffer ? new Uint8Array(data) : null);
    if (bytes) {
      let s = '';
      for (let i = 0; i < bytes.length; i++) s += String.fromCharCode(bytes[i]);
      try { data = btoa(s); } catch (e) { data = ''; }
    } else {
      data = '';
    }
  }
  if (typeof data !== 'string' || !data) return null;   // 认不出来的形态直接丢，宁可少一张也别让整表写不进去
  return {
    id: String(row.id),
    mime: typeof row.mime === 'string' && row.mime ? row.mime : 'image/jpeg',
    data,
    updated_at: typeof row.updated_at === 'string' && row.updated_at ? row.updated_at : new Date().toISOString(),
  };
}

window.__xerpDB = new LocalDB();
