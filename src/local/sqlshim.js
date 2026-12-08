/**
 * XLerp 单机版：SQL 兼容层
 *
 * server.js 的业务代码里有 40 多种 db.prepare(...) 的 SQL 语句。
 * 与其把 202 个业务函数全部重写成 IndexedDB 风格（极容易算错），
 * 不如反过来：提供一个「认识这些 SQL」的 db.prepare 兼容层。
 *
 * 支持的语法范围（就是 server.js 实际用到的那 40 条，不多不少）：
 *   SELECT ... FROM <table> [WHERE ...] [ORDER BY ...] [GROUP BY ...] [LIMIT ?]
 *   INSERT INTO <table> (...) VALUES (...)
 *   INSERT OR REPLACE INTO <table> (...)
 *   UPDATE <table> SET ... [WHERE ...]
 *   DELETE FROM <table> [WHERE ...]
 *
 * 表达式支持：= ? / = 'literal' / <> / < / > / IS NULL / IS NOT NULL / AND / OR / LIKE
 * 聚合支持：COUNT(*) AS n / GROUP BY 单列
 *
 * 表结构（内存存储，用 LocalDB 的 meta 区域持久化）：
 *   users    { id, username, name, role, role_id, perms, salt, hash, created_at, last_login, disabled }
 *   sessions { token, user_id, expires }
 *   roles    { id, name, descr, perms, builtin, sort, created_at }
 *   images   { id, mime, data(base64), updated_at }
 *   audit    { seq(自增), id, time, username, action, detail, ip }
 */

class SqlDb {
  constructor(store) {
    this.store = store;                 // LocalDB 实例
    this.tables = store.sqlTables;      // { users: [], sessions: [], roles: [], images: [], audit: [] }
  }

  /**
   * 表不存在就建。
   *
   * ⚠ `docs` 是特例：服务器版里所有业务数据（商品/单据/客户…）都存在 SQLite 的
   *   docs 表（col + id + data 三列），单机版则是存在 LocalDB.mem 里，
   *   sqlTables 没有 docs 这张表。直接 this.t('docs') 会建出一个空数组，
   *   于是 `select data from docs where col=? and id=?` 永远查不到东西 ——
   *   表现就是「单据不存在」「上传票据影像失败」（2026-12-08 真机反馈）。
   *
   *   这里把 docs 做成 mem 的只读投影：每次访问时按当前 mem 内容重新生成一份
   *   { col, id, data } 行。写入（UPDATE docs ...）也会被同步回 mem ——
   *   见 run() 里对 docs 的特殊处理。
   */
  t(name) {
    if (name === 'docs') return this._docsView();
    if (!this.tables[name]) this.tables[name] = [];
    return this.tables[name];
  }

  /** 把 LocalDB.mem（col -> Map(id -> {data})）投影成 docs 行数组 */
  _docsView() {
    const mem = this.store && this.store.mem;
    const rows = [];
    if (mem && typeof mem.forEach === 'function') {
      mem.forEach((colMap, col) => {
        if (!colMap || typeof colMap.forEach !== 'function') return;
        colMap.forEach(rec => {
          rows.push({ col, id: rec.id, data: rec.data, updated_at: rec.updated_at || '' });
        });
      });
    }
    // 写入端（UPDATE docs SET data=? ...）需要能读回改后的对象，
    // 但投影是只读快照。为了让「改完再查」拿到新值，写操作直接落到 mem（见 run）。
    return rows;
  }

  /** 把 docs 的一行写回 LocalDB.mem */
  _writeDocRow(row) {
    const mem = this.store && this.store.mem;
    if (!mem || !row || !row.col || !row.id) return false;
    let colMap = mem.get(row.col);
    if (!colMap) { colMap = new Map(); mem.set(row.col, colMap); }
    const old = colMap.get(String(row.id));
    colMap.set(String(row.id), { col: row.col, id: String(row.id), rowid: old ? old.rowid : (this.store.rowidSeq++), data: row.data });
    this.store.markDirty && this.store.markDirty();
    return true;
  }

  changed() { this.store.changed(); }

  /* ================= 查询执行入口 ================= */
  prepare(sql) {
    const self = this;
    const s = String(sql).replace(/\s+/g, ' ').trim();
    return {
      run(...params) { return self.run(s, params); },
      get(...params) { return self.get(s, params); },
      all(...params) { return self.all(s, params); },
    };
  }

  exec(sql) {
    // CREATE TABLE / PRAGMA / ALTER / BEGIN / COMMIT 这些初始化语句直接忽略。
    // 但 DELETE FROM xxx（不带 WHERE）必须真执行——还原备份时要先清空 users / sessions
    // 再灌新数据，以前一律 return true 会让旧账号残留（还原后本机的 tmp 账号还在）。
    const s = String(sql || '').trim();
    const m = /^DELETE\s+FROM\s+([a-z_][a-z0-9_]*)\s*;?$/i.exec(s);
    if (m) {
      const t = m[1];
      // ⚠ docs 是特例，必须真的清空 LocalDB.mem。
      //
      // 2026-12-08 实测发现的严重问题：
      //   writeAll() 开头是 db.exec('DELETE FROM docs')，本意是「清空所有业务表，
      //   然后按备份内容重建」。但 docs 在这里是 mem 的**只读投影**（见 t()），
      //   this.tables['docs'] 根本不存在 —— 上面这句只是临时建了个空数组、
      //   再把它清空，**mem 里的旧数据一条都没动**。
      //
      //   后果：还原时只是用 put() 覆盖了备份里有的记录，
      //   备份里**没有**的记录全部留在库里。
      //   用户的真实表现：
      //     备份包里 162 个商品，还原后列表里 165 个（多出 3 个早该消失的）
      //     删掉的单据还原后又活了、改过的名字没变回去。
      //   单机版以前一直这样，「还原」其实是「合并」。
      if (t === 'docs') {
        const mem = this.store && this.store.mem;
        let n = 0;
        if (mem && typeof mem.forEach === 'function') {
          mem.forEach(colMap => { n += colMap.size; });
          mem.clear();
        }
        this.changed();
        if (n) return true;
        return true;
      }
      if (!this.tables[t]) this.tables[t] = [];
      const n = this.tables[t].length;
      // 用 length=0 原地清空，不换数组引用（别处可能持有同一份引用）
      this.tables[t].length = 0;
      if (n) this.changed();
    }
    return true;
  }

  /* ================= 解析 ================= */
  parse(sql) {
    let m;
    // ---------- SELECT ----------
    if ((m = /^SELECT (.+?) FROM ([a-z_]+)(?: (.*))?$/i.exec(sql))) {
      return { kind: 'select', cols: m[1], table: m[2], tail: m[3] || '' };
    }
    if ((m = /^select (.+?) from ([a-z_]+) where (.*)$/i.exec(sql))) {
      return { kind: 'select', cols: m[1], table: m[2], tail: 'where ' + m[3] };
    }
    // ---------- INSERT ----------
    if ((m = /^INSERT OR REPLACE INTO ([a-z_]+) \(([^)]+)\) VALUES \(([^)]+)\)$/i.exec(sql))) {
      return { kind: 'insert', table: m[1], cols: m[2], vals: m[3], replace: true };
    }
    if ((m = /^INSERT INTO ([a-z_]+) \(([^)]+)\) VALUES \(([^)]+)\)$/i.exec(sql))) {
      return { kind: 'insert', table: m[1], cols: m[2], vals: m[3], replace: false };
    }
    // ---------- UPDATE ----------
    if ((m = /^UPDATE ([a-z_]+) SET (.+?)(?: WHERE (.+))?$/i.exec(sql))) {
      return { kind: 'update', table: m[1], sets: m[2], where: m[3] || '' };
    }
    // ---------- DELETE ----------
    if ((m = /^DELETE FROM ([a-z_]+)(?: WHERE (.+))?$/i.exec(sql))) {
      return { kind: 'delete', table: m[1], where: m[2] || '' };
    }
    throw new Error('SQL 兼容层不支持：' + sql);
  }

  /* ---------- WHERE 求值 ---------- */
  /** 把 WHERE 子句编译成 (row, params) => boolean，参数按 ? 顺序消费 */
  compileWhere(where, params, offset = 0) {
    if (!where) return { fn: () => true, used: 0 };
    let i = offset;
    const parts = where.split(/\s+AND\s+/i);
    const fns = parts.map(p => {
      const t = p.trim();
      let m;
      if ((m = /^(\w+)\s+IS\s+NULL$/i.exec(t))) { const k = m[1]; return row => row[k] == null; }
      if ((m = /^(\w+)\s+IS\s+NOT\s+NULL$/i.exec(t))) { const k = m[1]; return row => row[k] != null; }
      if ((m = /^(\w+)\s*<>\s*\?$/i.exec(t))) { const k = m[1], v = params[i++]; return row => row[k] !== v; }
      if ((m = /^(\w+)\s*=\s*\?$/i.exec(t))) { const k = m[1], v = params[i++]; return row => row[k] === v; }
      if ((m = /^(\w+)\s*<\s*\?$/i.exec(t))) { const k = m[1], v = params[i++]; return row => row[k] < v; }
      if ((m = /^(\w+)\s*>\s*\?$/i.exec(t))) { const k = m[1], v = params[i++]; return row => row[k] > v; }
      if ((m = /^(\w+)\s*=\s*'([^']*)'$/i.exec(t))) { const k = m[1], v = m[2]; return row => row[k] === v; }
      if ((m = /^(\w+)\s*<>\s*'([^']*)'$/i.exec(t))) { const k = m[1], v = m[2]; return row => row[k] !== v; }
      // 列 = 数字字面量，如 disabled = 0 / builtin = 1
      if ((m = /^(\w+)\s*=\s*(-?\d+(?:\.\d+)?)$/i.exec(t))) { const k = m[1], v = Number(m[2]); return row => Number(row[k]) === v; }
      if ((m = /^(\w+)\s*<>\s*(-?\d+(?:\.\d+)?)$/i.exec(t))) { const k = m[1], v = Number(m[2]); return row => Number(row[k]) !== v; }
      // 形如 role <> 'admin' AND disabled = 0 已被 split 处理；这里兜不住就报错
      throw new Error('WHERE 条件不支持：' + t);
    });
    return { fn: row => fns.every(f => f(row)), used: i - offset };
  }

  /** 处理 ORDER BY / LIMIT / GROUP BY */
  applyTail(rows, tail, params, offset) {
    let out = rows.slice();
    if (!tail) return { rows: out, used: 0 };
    let used = 0;
    let m;
    if ((m = /ORDER BY (.+?)(?: LIMIT \?|$)/i.exec(tail))) {
      const spec = m[1].trim();
      const terms = spec.split(',').map(x => {
        const [col, dir] = x.trim().split(/\s+/);
        return { col, desc: /desc/i.test(dir || '') };
      });
      out.sort((a, b) => {
        for (const t of terms) {
          const x = a[t.col], y = b[t.col];
          if (x === y) continue;
          const r = x == null ? -1 : y == null ? 1 : (x < y ? -1 : 1);
          return t.desc ? -r : r;
        }
        return 0;
      });
    }
    if (/LIMIT \?/i.test(tail)) {
      const n = params[offset + used]; used++;
      out = out.slice(0, Number(n) || 0);
    }
    return { rows: out, used };
  }

  /* ---------- 投影 ---------- */
  project(row, cols) {
    const c = cols.trim();
    if (c === '*' || c === 'rowid, qty, unit') return { ...row };
    const out = {};
    for (const part of c.split(',').map(x => x.trim())) {
      const m = /^(\w+)(?:\s+AS\s+(\w+))?$/i.exec(part);
      if (m) out[m[2] || m[1]] = row[m[1]];
    }
    return out;
  }

  /* ================= 执行 ================= */
  get(sql, params) {
    const q = this.parse(sql);
    if (q.kind !== 'select') throw new Error('get() 只用于 SELECT');
    const table = this.t(q.table);

    // COUNT(*) AS n
    let m;
    if ((m = /^COUNT\(\*\) AS (\w+)$/i.exec(q.cols.trim()))) {
      const w = this.compileWhere(q.tail.replace(/^where /i, ''), params);
      return { [m[1]]: table.filter(w.fn).length };
    }
    // SELECT role_id, COUNT(*) AS n ... GROUP BY role_id
    if (/GROUP BY/i.test(q.tail)) {
      const wPart = q.tail.replace(/GROUP BY.*$/i, '').replace(/^where /i, '');
      const w = this.compileWhere(wPart, params);
      const rows = table.filter(w.fn);
      return rows[0] ? this.project(rows[0], q.cols) : null;
    }
    const wPart = q.tail.replace(/ORDER BY.*$/i, '').replace(/^where /i, '');
    const w = this.compileWhere(wPart, params);
    const rows = table.filter(w.fn);
    const sorted = this.applyTail(rows, q.tail, params, w.used).rows;
    if (!sorted.length) return undefined;
    return this.project(sorted[0], q.cols);
  }

  all(sql, params) {
    const q = this.parse(sql);
    if (q.kind !== 'select') throw new Error('all() 只用于 SELECT');
    const table = this.t(q.table);
    const wPart = q.tail.replace(/(ORDER BY|GROUP BY|LIMIT).*$/i, '').replace(/^where /i, '');
    const w = this.compileWhere(wPart, params);
    const rows = table.filter(w.fn);
    const sorted = this.applyTail(rows, q.tail, params, w.used).rows;
    return sorted.map(r => this.project(r, q.cols));
  }

  run(sql, params) {
    const q = this.parse(sql);
    const table = this.t(q.table);
    let n = 0;

    if (q.kind === 'insert') {
      const cols = q.cols.split(',').map(x => x.trim());
      const vals = q.vals.split(',').map(x => x.trim());
      const row = {};
      let pi = 0;
      for (let i = 0; i < cols.length; i++) {
        const v = vals[i];
        if (v === '?') row[cols[i]] = params[pi++];
        else if (/^'.*'$/.test(v)) row[cols[i]] = v.slice(1, -1);
        else row[cols[i]] = Number(v);
      }
      // 模拟 SQLite 的列默认值：建表时声明了 DEFAULT 0 而 INSERT 没给的列，要补上。
      // 关键的几处：users.disabled（0）、roles.builtin（0）、roles.sort（0）。
      const DEFAULTS = {
        users: { disabled: 0 },
        roles: { builtin: 0, sort: 0 },
        images: {},
        sessions: {},
        audit: {},
      };
      const def = DEFAULTS[q.table] || {};
      for (const k of Object.keys(def)) if (row[k] === undefined) row[k] = def[k];
      // ⚠ images.data 必须在这里就转成 base64 字符串。
      //
      // server.js 写进来的是 Buffer.from(base64, 'base64')，单机版的 Buffer 是
      // src/local/shim.js 用 new Proxy(...) 做出来的 —— Proxy 无法被结构化克隆，
      // 一路带到 IndexedDB 的 put() 就会抛
      //     [object Object] could not be cloned.
      // 事务一 abort，图片一条都写不下去，界面正常（内存里有），
      // 杀 App 重开全没（2026-12-08 真机存储诊断确认）。
      //
      // 在源头转成字符串，后面无论是 flush 落盘、导出备份还是 JSON 序列化都干净。
      if (q.table === 'images' && row.data && typeof row.data !== 'string') {
        const b = row.data;
        const bytes = b.__bytes || (typeof Uint8Array !== 'undefined' && b instanceof Uint8Array ? b : null);
        if (bytes) {
          let s = '';
          for (let i = 0; i < bytes.length; i++) s += String.fromCharCode(bytes[i]);
          try { row.data = btoa(s); } catch (e) { row.data = ''; }
        }
      }
      // docs 是 mem 的投影，INSERT 要直接落回 mem
      if (q.table === 'docs') {
        this._writeDocRow(row);
        this.changed();
        return { changes: 1 };
      }
      // 主键去重（INSERT OR REPLACE 语义）
      const key = cols.includes('id') ? 'id' : cols.includes('token') ? 'token' : null;
      if (key && q.replace) {
        const idx = table.findIndex(r => r[key] === row[key]);
        if (idx >= 0) table.splice(idx, 1);
      }
      table.push(row);
      this.changed();
      return { changes: 1 };
    }

    if (q.kind === 'update') {
      const w = this.compileWhere(q.where, params, countParams(q.sets));
      const sets = q.sets.split(',').map(x => x.trim()).map(x => {
        // 等号两边空格可选：server.js 里大量写法是 `set data=?`（无空格）
        const m = /^(\w+)\s*=\s*(\?|'([^']*)'|-?\d+(?:\.\d+)?)$/.exec(x);
        if (!m) throw new Error('SET 不支持：' + x);
        return { col: m[1], lit: m[3] !== undefined ? m[3] : (m[2] === '?' ? undefined : Number(m[2])) };
      });
      let pi = 0;
      // docs 是 mem 的投影（只读快照），改完后要写回 mem 才能「改完再查拿到新值」
      const isDocs = q.table === 'docs';
      for (const row of table) {
        if (!w.fn(row)) continue;
        for (const s of sets) row[s.col] = s.lit === undefined ? params[pi++] : s.lit;
        if (isDocs) this._writeDocRow(row);
        n++;
      }
      if (n) this.changed();
      return { changes: n };
    }

    if (q.kind === 'delete') {
      // docs 同理：删的是 mem 里的整条记录
      if (q.table === 'docs') {
        const w = this.compileWhere(q.where, params);
        const mem = this.store && this.store.mem;
        if (mem) {
          mem.forEach((colMap, col) => {
            colMap.forEach(rec => {
              if (w.fn({ col, id: rec.id, data: rec.data })) { colMap.delete(rec.id); n++; }
            });
          });
          if (n) this.store.markDirty && this.store.markDirty();
        }
        if (n) this.changed();
        return { changes: n };
      }
      const w = this.compileWhere(q.where, params);
      const keep = [];
      for (const row of table) { if (w.fn(row)) n++; else keep.push(row); }
      this.tables[q.table] = keep;
      if (n) this.changed();
      return { changes: n };
    }

    throw new Error('run() 不支持：' + sql);
  }
}

function countParams(clause) {
  return (clause.match(/\?/g) || []).length;
}

window.XerpSql = { SqlDb, countParams };
