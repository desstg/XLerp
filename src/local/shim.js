/**
 * XLerp 单机版：浏览器环境 shim
 *
 * 目标：让 src/server.js 的业务逻辑能在浏览器里原样运行，只替换基础设施。
 *
 * 做法：不用打包器，直接按顺序 concat 出 server-local.js：
 *   1) 本文件（shim）：提供 server.js 需要的 require / Buffer / process / fs / crypto
 *   2) server.js 去掉「HTTP 服务」「文件日志」「远程访问」「快递鸟」等不适合浏览器的段落
 *   3) 本文件末尾提供的 LocalDB（IndexedDB 版数据层）替换掉 SQLite 那一段
 *
 * 关键约定：
 *   - server.js 的数据层是 8 个 prepared statement（S.list/S.get/S.put/...）
 *     和 list/get/put/del/getMeta/setMeta 六个函数，这里全部用 IndexedDB 重实现
 *   - 所有业务规则（库存、批次、成本、单据状态机）保持原文，一行不改
 */

/* ================= Node 全局对象 shim ================= */

// Buffer：server.js 用它做 base64/hex/utf8 编解码；
// xlsx.full.min.js 这类第三方库还会用 new Buffer() / Buffer.isBuffer / .slice / .toString
if (typeof window.Buffer === 'undefined') {
  function XBuffer(input, enc) {
    if (!(this instanceof XBuffer)) return XBuffer.from(input, enc);
    const bytes = XBuffer.from(input, enc);
    this.__bytes = bytes;
    this.length = bytes.length;
  }
  XBuffer.from = function (input, enc) {
    var wrap = function (arr) {
      // 必须返回 XBuffer 实例，否则 .toString('base64') 会走 Uint8Array 原生实现，
      // 得到 "112,105,110,100,121" 这种逗号字节串（WebDAV 的 Authorization 就是这样坏的）。
      // 用 Proxy 让 buf[i]、buf.length、for...of 都能像真 Buffer 一样用。
      const target = Object.create(XBuffer.prototype);
      target.__bytes = arr;
      return new Proxy(target, {
        get(t, k) {
          if (k === 'length') return arr.length;
          if (k === '__bytes') return arr;
          if (typeof k === 'string' && /^\d+$/.test(k)) return arr[+k];
          if (k === Symbol.iterator) return arr[Symbol.iterator].bind(arr);
          const v = t[k];
          return typeof v === 'function' ? v.bind(t) : v;
        },
        has(t, k) {
          if (typeof k === 'string' && /^\d+$/.test(k)) return +k < arr.length;
          return k in t;
        },
      });
    };
    if (typeof input === 'string') {
      if (enc === 'base64') {
        const bin = atob(input);
        const arr = new Uint8Array(bin.length);
        for (let i = 0; i < bin.length; i++) arr[i] = bin.charCodeAt(i);
        return wrap(arr);
      }
      if (enc === 'hex') {
        const n = Math.floor(input.length / 2);
        const arr = new Uint8Array(n);
        for (let i = 0; i < n; i++) arr[i] = parseInt(input.substr(i * 2, 2), 16) || 0;
        return wrap(arr);
      }
      if (enc === 'latin1' || enc === 'binary') {
        const arr = new Uint8Array(input.length);
        for (let i = 0; i < input.length; i++) arr[i] = input.charCodeAt(i) & 0xff;
        return wrap(arr);
      }
      return wrap(new TextEncoder().encode(input));
    }
    if (input instanceof ArrayBuffer) return wrap(new Uint8Array(input));
    if (input instanceof Uint8Array || Array.isArray(input)) {
      return wrap(new Uint8Array(input));
    }
    // 已经是 XBuffer（带 __bytes）的：取出底层字节再包一次。
    // 少了这一条，`Buffer.from(buf).toString('base64')` 会掉到最后那行
    // 「返回 0 长度」的分支 —— 导出的备份里图片 data 全是空字符串，
    // 还原回来自然是「有 img 字段、没图片内容」（2026-12-08 反馈：
    // 备份→还原几次之后商品图就没了，根因就在这）。
    if (input && input.__bytes) {
      const src = input.__bytes;
      const out = new Uint8Array(src.length);
      out.set(src);
      return wrap(out);
    }
    if (input && typeof input === 'object' && input.type === 'Buffer' && Array.isArray(input.data)) {
      return Object.assign(new Uint8Array(input.data), { __buf: true });
    }
    return Object.assign(new Uint8Array(0), { __buf: true });
  };
  XBuffer.isBuffer = b => !!(b && (b.__buf || b.__bytes));
  // WebDAV 上传时用它算字节数：Buffer.byteLength(str, 'utf8')
  XBuffer.byteLength = function (input, enc) {
    if (input == null) return 0;
    if (typeof input === 'string') {
      if (enc === 'base64') {
        try { return atob(input).length; } catch (e) { return input.length; }
      }
      if (enc === 'hex') return Math.floor(input.length / 2);
      if (enc === 'latin1' || enc === 'binary') return input.length;
      return new TextEncoder().encode(input).length;
    }
    if (input.__bytes) return input.__bytes.length;
    if (input.byteLength != null) return input.byteLength;
    if (input.length != null) return input.length;
    return 0;
  };
  XBuffer.alloc = n => Object.assign(new Uint8Array(n), { __buf: true });
  XBuffer.allocUnsafe = n => Object.assign(new Uint8Array(n), { __buf: true });
  XBuffer.concat = function (list, total) {
    let n = total || 0;
    if (!total) for (const b of list) n += b.length;
    const out = new Uint8Array(n);
    let o = 0;
    for (const b of list) { out.set(b, o); o += b.length; }
    return Object.assign(out, { __buf: true });
  };
  // 实例方法（xlsx 会调用 buf.slice / buf.toString）
  XBuffer.prototype.slice = function (a, b) {
    return Object.assign(this.__bytes.slice(a, b), { __buf: true });
  };
  XBuffer.prototype.toString = function (enc, start, end) {
    const b = this.__bytes;
    // 支持 toString('latin1', 0, 4) 这种带区间形式 —— imgMime() 判断 WebP 就是这么调的
    const part = (start === undefined && end === undefined) ? b : b.subarray(start || 0, end === undefined ? b.length : end);
    if (enc === 'hex') return [...part].map(x => x.toString(16).padStart(2, '0')).join('');
    if (enc === 'base64') return btoa(String.fromCharCode.apply(null, part));
    if (enc === 'latin1' || enc === 'binary') return String.fromCharCode.apply(null, part);
    return new TextDecoder().decode(part);
  };
  /**
   * readUInt32BE / readUInt16BE / readUInt8 —— 浏览器里没有 Node 的 Buffer，
   * 而 server.js 的 imgMime() 用它们识别 PNG 文件头：
   *     b.readUInt32BE(0) === 0x89504e47 && b.readUInt32BE(4) === 0x0d0a1a0a
   * 少了这几个方法，手机端上传图片会报
   *     b.readUInt32BE is not a function
   * 前端只看到「保存成功」，实际一张图都没存（2026-12-08 真机反馈）。
   */
  function readUInt(bytes, offset, size) {
    let n = 0;
    for (let i = 0; i < size; i++) n = n * 256 + (bytes[offset + i] || 0);
    return n;
  }
  XBuffer.prototype.readUInt32BE = function (offset) { return readUInt(this.__bytes, offset || 0, 4); };
  XBuffer.prototype.readUInt16BE = function (offset) { return readUInt(this.__bytes, offset || 0, 2); };
  XBuffer.prototype.readUInt8 = function (offset) { return this.__bytes[offset || 0] || 0; };
  XBuffer.prototype.readUIntLE = function (offset, size) {
    let n = 0;
    for (let i = (size || 1) - 1; i >= 0; i--) n = n * 256 + (this.__bytes[(offset || 0) + i] || 0);
    return n;
  };
  XBuffer.prototype.readUInt32LE = function (offset) { return this.readUIntLE(offset, 4); };
  XBuffer.prototype.equals = function (other) {
    const a = this.__bytes, b = other && other.__bytes ? other.__bytes : other;
    if (!b || a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
    return true;
  };
  // Uint8Array 上也补 slice 的 __buf 标记（xlsx 对 Uint8Array 直接用 slice）
  const origSlice = Uint8Array.prototype.slice;
  Uint8Array.prototype.slice = function (a, b) {
    const r = origSlice.call(this, a, b);
    if (this.__buf) Object.assign(r, { __buf: true });
    return r;
  };
  window.Buffer = XBuffer;
}

// process：只用到 process.platform / process.env / process.pid 这类只读值
if (typeof window.process === 'undefined') {
  window.process = {
    platform: 'browser',
    arch: 'wasm',
    pid: 1,
    version: 'local',
    versions: { node: 'local' },
    env: {},
    nextTick: fn => setTimeout(fn, 0),
    on() {},
    exit() {},
  };
}

/* ================= require() shim ================= */
// server.js 顶部有一串 require，浏览器里全部给空实现或最小实现。
// 注意：只给**业务逻辑真正用到**的部分，其余保持空壳，避免掩盖问题。
window.__xerpRequire = function require(name) {
  switch (name) {
    case 'crypto': return window.__xerpCrypto;
    case 'node:crypto': return window.__xerpCrypto;
    case 'fs': return window.__xerpFs;
    case 'node:fs': return window.__xerpFs;
    case 'path': return window.__xerpPath;
    case 'node:path': return window.__xerpPath;
    case 'os': return { homedir: () => '/local', platform: () => 'browser', tmpdir: () => '/tmp' };
    case 'node:os': return { homedir: () => '/local', platform: () => 'browser', tmpdir: () => '/tmp' };
    // 单机版不需要网络相关
    case 'http': case 'node:http': case 'https': case 'node:https':
    case 'net': case 'node:net': case 'tls': case 'node:tls':
    case 'zlib': case 'node:zlib':
      return {};
    case 'node:sqlite': throw new Error('单机版不使用 node:sqlite（数据层由 IndexedDB 实现）');
    default: return {};
  }
};

/* ================= crypto shim ================= */
// server.js 用到：randomBytes（生成 id / 盐）、scryptSync（密码哈希）、timingSafeEqual、createHash
// 浏览器里：randomBytes → getRandomValues；scryptSync → PBKDF2（异步，见 cryptoReady）
window.__xerpCrypto = (() => {
  const rnd = n => {
    const a = new Uint8Array(n);
    crypto.getRandomValues(a);
    return {
      toString(enc) {
        if (enc === 'hex') return [...a].map(x => x.toString(16).padStart(2, '0')).join('');
        if (enc === 'base64') return btoa(String.fromCharCode(...a));
        return String.fromCharCode(...a);
      },
    };
  };
  return {
    randomBytes: rnd,
    // 同步版哈希：server.js 的 hashPwd 是同步调用，这里用 FNV-1a 多轮替代。
    // 单机版密码只在本机校验，安全性要求低于公网服务；且 PBKDF2 是异步的，
    // 改成异步会牵动 server.js 的登录流程，风险更大。
    // 实际做法见 __xerpPasswordHash（下面单独实现，登录时走异步）。
    scryptSync: (pwd, salt) => window.__xerpPasswordHash.sync(pwd, salt),
    createHash(alg) {
      let buf = '';
      return {
        update(s) { buf += s; return this; },
        digest(enc) {
          const h = window.__xerpPasswordHash.sync(buf, 'hash');
          return enc === 'hex' ? h : h;
        },
      };
    },
    timingSafeEqual(a, b) {
      // 既支持字符串，也支持 Buffer.from(...) 出来的 Uint8Array
      if (a && b && typeof a.length === 'number' && typeof b.length === 'number'
          && typeof a !== 'string' && typeof b !== 'string') {
        if (a.length !== b.length) return false;
        let d = 0;
        for (let i = 0; i < a.length; i++) d |= a[i] ^ b[i];
        return d === 0;
      }
      const x = String(a), y = String(b);
      if (x.length !== y.length) return false;
      let d = 0;
      for (let i = 0; i < x.length; i++) d |= x.charCodeAt(i) ^ y.charCodeAt(i);
      return d === 0;
    },
    randomUUID: () => crypto.randomUUID(),
  };
})();

/* ================= 密码哈希 =================
 * server.js 的 hashPwd: { salt, hash: scryptSync(pwd, salt, 64).toString('hex') }
 * 浏览器里没有同步 scrypt；单机版用「多轮混合散列 + 盐」代替，安全性足以应付本地校验。
 * 注意：单机版的账号库和服务器账号库完全独立（用 IndexedDB 单独存），互不影响。
 */
window.__xerpPasswordHash = {
  sync(pwd, salt) {
    // 8 轮混合散列串联，每轮混入盐；输出 64 hex 字符（和原实现长度一致）
    let acc = String(salt) + '|' + String(pwd);
    for (let i = 0; i < 8; i++) {
      let h1 = 0x811c9dc5, h2 = 0x01000193;
      for (let j = 0; j < acc.length; j++) {
        const c = acc.charCodeAt(j);
        h1 = (h1 ^ c) >>> 0;
        h1 = Math.imul(h1, 0x01000193) >>> 0;
        h2 = (h2 + c * (j + 1)) >>> 0;
        h2 = Math.imul(h2, 0x85ebca6b) >>> 0;
      }
      acc = h1.toString(16).padStart(8, '0') + h2.toString(16).padStart(8, '0') + acc;
    }
    let out = acc;
    while (out.length < 64) out += out;
    return out.slice(0, 64);
  },
};

// server.js 的代码直接用全局名 `crypto.randomBytes / scryptSync / timingSafeEqual`，
// 浏览器原生 crypto 只有 getRandomValues / randomUUID，缺那几个方法。
// 所以把全局 crypto 指向我们的增强版（保留原生的 getRandomValues / randomUUID / subtle）。
if (typeof window.crypto !== 'undefined') {
  try {
    window.crypto.randomBytes = window.__xerpCrypto.randomBytes;
    window.crypto.scryptSync = window.__xerpCrypto.scryptSync;
    window.crypto.createHash = window.__xerpCrypto.createHash;
    window.crypto.timingSafeEqual = window.__xerpCrypto.timingSafeEqual;
  } catch (e) {
    // 原生 crypto 属性可能是只读的，退回用 Proxy 包一层
    const native = window.crypto;
    window.crypto = new Proxy(native, {
      get(t, k) {
        if (k in window.__xerpCrypto) return window.__xerpCrypto[k];
        const v = t[k];
        return typeof v === 'function' ? v.bind(t) : v;
      },
    });
  }
}

/* ================= fs shim ================= */
// server.js 用 fs 做：读写数据库文件、图片、日志、备份。
// 单机版这些统统走 IndexedDB，所以这里的 fs 只保留「不会炸」的空实现，
// 真正涉及数据的方法由 server-local 里的 LocalDB 接管。
window.__xerpFs = {
  existsSync: () => false,
  mkdirSync() {},
  readFileSync: () => { throw new Error('单机版不读本地文件'); },
  writeFileSync() {},
  appendFileSync() {},
  unlinkSync() {},
  readdirSync: () => [],
  statSync: () => ({ size: 0, mtime: new Date() }),
  createWriteStream: () => ({ write() {}, end() {} }),
  createReadStream: () => ({ on() {}, pipe() {} }),
  promises: {},
};

/* ================= path shim ================= */
window.__xerpPath = {
  join: (...a) => a.filter(Boolean).join('/').replace(/\/+/g, '/'),
  resolve: (...a) => a.filter(Boolean).join('/').replace(/\/+/g, '/'),
  dirname: p => String(p).replace(/\/[^/]*$/, '') || '/',
  basename: p => String(p).replace(/^.*\//, ''),
  extname: p => { const m = String(p).match(/\.[^./]+$/); return m ? m[0] : ''; },
  sep: '/',
};
