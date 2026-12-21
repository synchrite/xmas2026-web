/* XMAS 2026 for the web: the worker that runs the program.
 *
 * xmas.wasm is the DOS program's own C, built for WebAssembly (web/build.sh).  It runs here as
 * one long call to main(), with its own loops, exactly as under DOS.  This file gives it the
 * little operating system it expects (WASI): files in memory, a clock, sleeping, exit.  Its
 * memory is shared with the page, which draws the screen and feeds the keyboard and mouse
 * straight through it; the audio worklet plays its sound ring the same way.
 */
"use strict";

let mem, u8, dv;
const enc = new TextEncoder(), dec = new TextDecoder();
const sleeper = new Int32Array(new SharedArrayBuffer(4));
let wakeIdx = -1;                    // index of WebShared.wake in an Int32Array over memory

function refresh() { if (u8.buffer !== mem.buffer) { u8 = new Uint8Array(mem.buffer); dv = new DataView(mem.buffer); } }
function str(p, n) { refresh(); return dec.decode(u8.slice(p, p + n)); }
function cstr(p) { refresh(); let e = p; while (u8[e]) e++; return dec.decode(u8.slice(p, e)); }

/* ------------------------------------------------------------------ files ---- */
// One flat directory, names in capitals as DOS would have them.  Every drive the program names
// (A:, B:, C:, the current one) is this directory.
const files = new Map();
function norm(p) {
  p = p.replace(/\\/g, "/").replace(/^[A-Za-z]:/, "").replace(/^\.?\/+/, "").replace(/^\.$/, "").replace(/\/+$/, "");
  const parts = p.split("/").filter((s) => s && s !== ".");
  return parts.length ? parts[parts.length - 1].toUpperCase() : "";
}
const fds = new Map();
let nextFd = 4;
const E = { OK: 0, BADF: 8, EXIST: 20, INVAL: 28, ISDIR: 31, NOENT: 44, NOSYS: 52, NOTDIR: 54 };

function statInto(p, type, size) {
  refresh();
  dv.setBigUint64(p, 0n, true); dv.setBigUint64(p + 8, 0n, true);
  u8[p + 16] = type; for (let i = 17; i < 24; i++) u8[i] = 0;
  dv.setBigUint64(p + 24, 1n, true); dv.setBigUint64(p + 32, BigInt(size), true);
  const t = BigInt(Date.now()) * 1000000n;
  dv.setBigUint64(p + 40, t, true); dv.setBigUint64(p + 48, t, true); dv.setBigUint64(p + 56, t, true);
}

function fileClosed(name, data) {
  // the program's way of handing something out: the letter to print, a screenshot, its settings
  postMessage({ type: "file", name, data: data.slice() });
}

let stdoutLine = "";
let program;                          // the wasm exports
const wasi = {
  args_sizes_get(cp, sp) { refresh(); const a = args(); dv.setUint32(cp, a.length, true); dv.setUint32(sp, a.reduce((n, s) => n + enc.encode(s).length + 1, 0), true); return 0; },
  args_get(argv, buf) {
    refresh(); let o = buf;
    args().forEach((s, i) => { const b = enc.encode(s); dv.setUint32(argv + i * 4, o, true); u8.set(b, o); u8[o + b.length] = 0; o += b.length + 1; });
    return 0;
  },
  environ_sizes_get(cp, sp) { refresh(); dv.setUint32(cp, 0, true); dv.setUint32(sp, 0, true); return 0; },
  environ_get() { return 0; },
  clock_res_get(id, p) { refresh(); dv.setBigUint64(p, 1000n, true); return 0; },
  clock_time_get(id, prec, p) {
    refresh();
    const ns = id === 0 ? BigInt(Date.now()) * 1000000n : BigInt(Math.round(performance.now() * 1e6));
    dv.setBigUint64(p, ns, true); return 0;
  },
  fd_prestat_get(fd, p) { if (fd !== 3) return E.BADF; refresh(); dv.setUint32(p, 0, true); dv.setUint32(p + 4, 1, true); return 0; },
  fd_prestat_dir_name(fd, p, n) { if (fd !== 3) return E.BADF; refresh(); u8[p] = 47; return 0; },
  fd_fdstat_get(fd, p) {
    refresh();
    const f = fds.get(fd);
    let type = fd <= 2 ? 2 : fd === 3 || (f && f.dir) ? 3 : f ? 4 : -1;
    if (type < 0) return E.BADF;
    u8[p] = type; u8[p + 1] = 0; dv.setUint16(p + 2, 0, true); dv.setUint32(p + 4, 0, true);
    dv.setBigUint64(p + 8, 0xFFFFFFFFFFFFFFFFn, true); dv.setBigUint64(p + 16, 0xFFFFFFFFFFFFFFFFn, true);
    return 0;
  },
  fd_fdstat_set_flags() { return 0; },
  fd_filestat_get(fd, p) {
    if (fd <= 2) { statInto(p, 2, 0); return 0; }
    if (fd === 3) { statInto(p, 3, 0); return 0; }
    const f = fds.get(fd); if (!f) return E.BADF;
    statInto(p, f.dir ? 3 : 4, f.dir ? 0 : f.size); return 0;
  },
  path_filestat_get(dirfd, flags, pp, pn, p) {
    const n = norm(str(pp, pn));
    if (n === "") { statInto(p, 3, 0); return 0; }
    const d = files.get(n); if (!d) return E.NOENT;
    statInto(p, 4, d.length); return 0;
  },
  path_open(dirfd, dirflags, pp, pn, oflags, rb, ri, fdflags, fdp) {
    const raw = str(pp, pn), n = norm(raw);
    const write = (rb & 64n) !== 0n || (oflags & 9) !== 0;
    let f;
    if (n === "") f = { dir: true, list: [...files.keys()].sort(), cookie: 0 };
    else {
      if (oflags & 2) return E.NOTDIR;
      let d = files.get(n);
      if (!d) { if (!(oflags & 1)) return E.NOENT; d = new Uint8Array(0); files.set(n, d); }
      else if (oflags & 4) return E.EXIST;
      f = { name: n, data: d, size: d.length, pos: 0, write };
      if (oflags & 8) { f.data = new Uint8Array(0); f.size = 0; }
      if (fdflags & 1) f.append = true;
    }
    const fd = nextFd++; fds.set(fd, f);
    refresh(); dv.setUint32(fdp, fd, true); return 0;
  },
  fd_close(fd) {
    const f = fds.get(fd); if (!f) return E.BADF;
    fds.delete(fd);
    if (f.write) { const d = f.data.subarray(0, f.size); files.set(f.name, d); fileClosed(f.name, d); }
    return 0;
  },
  fd_read(fd, iovs, n, np) {
    const f = fds.get(fd); if (!f || f.dir) return E.BADF;
    refresh(); let total = 0;
    for (let i = 0; i < n; i++) {
      const p = dv.getUint32(iovs + i * 8, true), l = dv.getUint32(iovs + i * 8 + 4, true);
      const k = Math.max(0, Math.min(l, f.size - f.pos));
      u8.set(f.data.subarray(f.pos, f.pos + k), p); f.pos += k; total += k;
      if (k < l) break;
    }
    dv.setUint32(np, total, true); return 0;
  },
  fd_pread(fd, iovs, n, off, np) {
    const f = fds.get(fd); if (!f || f.dir) return E.BADF;
    const save = f.pos; f.pos = Number(off); const r = wasi.fd_read(fd, iovs, n, np); f.pos = save; return r;
  },
  fd_write(fd, iovs, n, np) {
    refresh(); let total = 0;
    const f = fds.get(fd);
    for (let i = 0; i < n; i++) {
      const p = dv.getUint32(iovs + i * 8, true), l = dv.getUint32(iovs + i * 8 + 4, true);
      const b = u8.slice(p, p + l);
      if (fd === 1 || fd === 2) {
        stdoutLine += dec.decode(b);
        let k; while ((k = stdoutLine.indexOf("\n")) >= 0) { const line = stdoutLine.slice(0, k); stdoutLine = stdoutLine.slice(k + 1); console.log("[xmas] " + line); postMessage({ type: "log", line }); }
      } else {
        if (!f || f.dir) return E.BADF;
        if (f.append) f.pos = f.size;
        const end = f.pos + l;
        if (end > f.data.length) { const g = new Uint8Array(Math.max(end, f.data.length * 2, 4096)); g.set(f.data.subarray(0, f.size)); f.data = g; }
        f.data.set(b, f.pos); f.pos = end; if (end > f.size) f.size = end;
      }
      total += l;
    }
    dv.setUint32(np, total, true); return 0;
  },
  fd_seek(fd, off, whence, np) {
    const f = fds.get(fd); if (!f || f.dir) return E.BADF;
    let p = Number(off) + (whence === 1 ? f.pos : whence === 2 ? f.size : 0);
    if (p < 0) return E.INVAL;
    f.pos = p; refresh(); dv.setBigUint64(np, BigInt(p), true); return 0;
  },
  fd_tell(fd, np) { const f = fds.get(fd); if (!f) return E.BADF; refresh(); dv.setBigUint64(np, BigInt(f.pos), true); return 0; },
  fd_readdir(fd, buf, len, cookie, np) {
    const f = fds.get(fd); if (!f || !f.dir) return E.BADF;
    refresh(); let o = 0, i = Number(cookie);
    const list = [".", ".."].concat(f.list);
    for (; i < list.length; i++) {
      const name = enc.encode(list[i]);
      const need = 24 + name.length;
      const tmp = new Uint8Array(need), tv = new DataView(tmp.buffer);
      tv.setBigUint64(0, BigInt(i + 1), true); tv.setBigUint64(8, BigInt(i + 1), true);
      tv.setUint32(16, name.length, true); tmp[20] = i < 2 ? 3 : 4; tmp.set(name, 24);
      const k = Math.min(need, len - o);
      u8.set(tmp.subarray(0, k), buf + o); o += k;
      if (o >= len) break;
    }
    dv.setUint32(np, o, true); return 0;
  },
  fd_sync() { return 0; }, fd_datasync() { return 0; }, fd_advise() { return 0; }, fd_allocate() { return 0; },
  fd_filestat_set_size(fd, size) { const f = fds.get(fd); if (!f) return E.BADF; f.size = Math.min(f.size, Number(size)); return 0; },
  fd_filestat_set_times() { return 0; },
  path_create_directory() { return 0; },
  path_remove_directory() { return E.NOENT; },
  path_unlink_file(dirfd, pp, pn) { const n = norm(str(pp, pn)); if (!files.has(n)) return E.NOENT; files.delete(n); postMessage({ type: "unlink", name: n }); return 0; },
  path_rename(fd1, p1, n1, fd2, p2, n2) {
    const a = norm(str(p1, n1)), b = norm(str(p2, n2));
    if (!files.has(a)) return E.NOENT; files.set(b, files.get(a)); files.delete(a); return 0;
  },
  path_filestat_set_times() { return 0; }, path_link() { return E.NOSYS; }, path_readlink() { return E.NOSYS; }, path_symlink() { return E.NOSYS; },
  poll_oneoff(inp, out, n, np) {
    // only ever a sleep
    refresh();
    let ms = 0;
    for (let i = 0; i < n; i++) { const s = inp + i * 48; if (u8[s + 8] === 0) ms = Math.max(ms, Number(dv.getBigUint64(s + 24, true)) / 1e6); }
    if (ms > 0) Atomics.wait(sleeper, 0, 0, ms);
    dv.setUint32(np, 0, true); return 0;
  },
  proc_exit(code) { throw { exit: code }; },
  proc_raise() { return E.NOSYS; },
  sched_yield() { return 0; },
  random_get(p, n) { refresh(); const b = new Uint8Array(n); crypto.getRandomValues(b); u8.set(b, p); return 0; },
  sock_accept() { return E.NOSYS; }, sock_recv() { return E.NOSYS; }, sock_send() { return E.NOSYS; }, sock_shutdown() { return E.NOSYS; },
};

let argList = ["C:\\XMAS.EXE"];
function args() { return argList; }

/* ------------------------------------------------------------------ the program's own calls ---- */
const env = {
  js_now: () => performance.now(),
  js_sleep(ms) {
    if (ms <= 0) return;
    // the page bumps "wake" on input, so a key or a tap is seen at once
    const w = new Int32Array(mem.buffer);
    const v = Atomics.load(w, wakeIdx);
    Atomics.wait(w, wakeIdx, v, ms);
  },
  js_event(kind, a, b) { postMessage({ type: "event", kind, a, b }); },
  js_talk_ready: () => (argList.includes("/talklist") ? 2 : talk.index ? 1 : 0),
  js_talk(tp, tn, dst, cap) { return talkFetch(str(tp, tn), dst, cap); },
};

/* ------------------------------------------------------------------ the voice ---- */
// SBTALKER cannot run here (it is a DOS program), so every line the program can say was spoken
// by the real one ahead of time (web/tools/talkdump.c, under DOSBox-X) and is fetched as needed.
const talk = { index: null, url: "" };
function talkFetch(text, dst, cap) {
  if (!talk.index) return -1;
  const e = talk.index.get(text);
  if (!e) { console.warn("[talk] not recorded: " + JSON.stringify(text)); return -1; }
  const [off, len] = e;
  if (len > cap) return -1;
  let bytes;
  try {
    const x = new XMLHttpRequest();
    x.open("GET", talk.url, false);
    x.setRequestHeader("Range", "bytes=" + off + "-" + (off + len - 1));
    x.responseType = "arraybuffer";
    x.send();
    if (x.status !== 206 && x.status !== 200) return -1;
    bytes = new Uint8Array(x.response);
    if (x.status === 200) bytes = bytes.subarray(off, off + len);
  } catch (err) { console.warn("[talk] fetch failed", err); return -1; }
  refresh(); u8.set(bytes.subarray(0, len), dst);
  return len;
}

/* ------------------------------------------------------------------ start ---- */
onmessage = async (ev) => {
  const m = ev.data;
  if (m.type !== "start") return;
  mem = m.memory; u8 = new Uint8Array(mem.buffer); dv = new DataView(mem.buffer);
  for (const [k, v] of Object.entries(m.files)) files.set(k.toUpperCase(), new Uint8Array(v));
  if (m.args) argList = argList.concat(m.args);
  if (m.talkIndex) {
    talk.url = m.talkUrl;
    talk.index = new Map(m.talkIndex.map((e) => [e[0], [e[1], e[2]]]));
  }
  const inst = await WebAssembly.instantiate(m.module, { env: Object.assign({ memory: mem }, env), wasi_snapshot_preview1: wasi });
  program = inst.exports;
  const sp = program.web_shared();
  wakeIdx = sp / 4 + 22;
  postMessage({ type: "ready", shared: sp });
  try {
    program._start();
    postMessage({ type: "exit", code: 0 });
  } catch (e) {
    if (e && e.exit !== undefined) postMessage({ type: "exit", code: e.exit });
    else { console.error(e); postMessage({ type: "crash", message: String(e && e.stack || e) }); }
  }
};
