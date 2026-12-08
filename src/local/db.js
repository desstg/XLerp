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
    const all = (store) => new Promise((resolve, reject) => {
      let tx;
      try { tx = this.idb.transaction(store, 'readonly'); } catch (e) { return resolve([]); }
      const r = tx.objectStore(store).getAll();
      r.onsuccess = () => resolve(r.result || []);
      r.onerror = () => reject(r.error);
    });
    const docs = await all('docs');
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
      req.onsuccess = () => {
        const d = req.result;
        let rows = null;
        try {
          const tx = d.transaction(storeName, 'readonly');
          const g = tx.objectStore(storeName).getAll();
          g.onsuccess = () => { rows = g.result || []; };
          g.onerror = () => { rows = null; };
          tx.oncomplete = () => { try { d.close(); } catch (e) {} resolve(rows); };
        } catch (e) {
          try { d.close(); } catch (e2) {}
          return resolve(null);
        }
        setTimeout(() => { try { d.close(); } catch (e) {} resolve(rows); }, 2000);
      };
      req.onerror = () => resolve(null);
      setTimeout(() => resolve(null), 3000);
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

  flush() {
    if (!this.idb) return Promise.resolve(false);
    this.dirty = false;
    const stores = ['docs', 'meta', 'layers', 'audit', 't_users', 't_sessions', 't_roles', 't_images'];
    let tx;
    try {
      tx = this.idb.transaction(stores, 'readwrite');
    } catch (e) {
      this.lastFlushError = 'transaction 创建失败：' + e.message;
      return Promise.resolve(false);
    }
    try {
      const ds = tx.objectStore('docs');
      for (const colMap of this.mem.values()) for (const rec of colMap.values()) ds.put(rec);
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
      for (const t of ['users', 'sessions', 'roles', 'images']) {
        // 只在「内存里是空的」时候才跳过。
        //
        // 原来的条件是 `failedStores.has(t) && (sqlTables[t]||[]).length === 0`，
        // 本意是「这次启动读失败、内存也没有，就别拿空去覆盖磁盘」。
        // 但反过来说：**只要内存里有内容，就一定要写下去** ——
        // 2026-12-08「还原后图片全没、重开 App 更没」就是这条踩的：
        //   1) App 启动时 t_images 读到空（首帧连接可见性问题），标记 failedStores.add('images')
        //   2) 用户导入备份，importData 往 sqlTables.images 塞了 2 条
        //   3) flush 时因为 failedStores.has('images') 直接 continue ——
        //      内存里好好的 2 张图一张没落盘，热的时候能看，一重开就没了
        //   failedStores 的语义是「别用空覆盖」，不是「这张表永远别写」。
        //   所以条件收紧成：只有在**没东西可写**时才跳过。
        const n = (this.sqlTables[t] || []).length;
        if (this.failedStores && this.failedStores.has(t) && n === 0) continue;
        // 写成功了就说明磁盘能接受这张表，撤销「读取失败」的标记，
        // 免得下次启动又被无谓地跳过一整轮。
        if (this.failedStores && n > 0) this.failedStores.delete(t);
        const st = tx.objectStore('t_' + t);
        st.clear();
        for (const row of this.sqlTables[t] || []) {
          st.put(row);
        }
        // 账号/角色/会话额外存一份到 localStorage 兜底（IndexedDB 读取异常的保险）
        // sessions 一并存：漏了它会导致「每次开 App 都要重新登录」
        if (t === 'users' || t === 'roles' || t === 'sessions') this._writeBackup(t, this.sqlTables[t]);
      }
    } catch (e) {
      this.lastFlushError = '写入失败：' + e.message;
      return Promise.resolve(false);
    }
    return new Promise(res => {
      tx.oncomplete = () => { this.lastFlushError = null; res(true); };
      tx.onerror = () => { this.lastFlushError = String(tx.error && tx.error.message || tx.error); res(false); };
      tx.onabort = () => { this.lastFlushError = 'aborted: ' + String(tx.error && tx.error.message); res(false); };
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

window.__xerpDB = new LocalDB();
