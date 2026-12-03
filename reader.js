/* Abletts 리더 — Abletts에서 내보낸 음성·싱크 대본을 폰에서 듣고 읽는 읽기 전용 앱.
   서버 없이 동작: 가져온 파일은 이 기기의 IndexedDB 에만 저장된다. */
"use strict";
const $ = (s, el = document) => el.querySelector(s);
const h = (tag, attrs = {}, ...kids) => {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (k.startsWith("on")) el.addEventListener(k.slice(2), v);
    else if (k === "class") el.className = v;
    else if (v !== undefined && v !== null && v !== false) el.setAttribute(k, v);
  }
  for (const c of kids.flat()) if (c != null) el.append(c);
  return el;
};
const store = {
  get(k, d) { try { const v = localStorage.getItem("ttsr." + k); return v == null ? d : JSON.parse(v); } catch { return d; } },
  set(k, v) { try { localStorage.setItem("ttsr." + k, JSON.stringify(v)); } catch { /* 저장 불가 환경 */ } },
};
let toastT;
function toast(msg, err = false, ms = 3500) {
  const t = $("#toast");
  t.textContent = msg; t.className = "toast" + (err ? " err" : "");
  clearTimeout(toastT); toastT = setTimeout(() => t.classList.add("hidden"), ms);
}
const fmt = (t) => { t = Math.max(0, t || 0); return `${Math.floor(t / 60)}:${String(Math.floor(t % 60)).padStart(2, "0")}`; };
const fmtMB = (b) => b > 1048576 ? (b / 1048576).toFixed(1) + " MB" : Math.max(1, Math.round(b / 1024)) + " KB";
const natural = (a, b) => a.localeCompare(b, undefined, { numeric: true, sensitivity: "base" });
const MANIFEST = "tts-reader.json";

/* ================= IndexedDB ================= */
let dbp;
function db() {
  return dbp ||= new Promise((res, rej) => {
    const r = indexedDB.open("tts-reader", 1);
    r.onupgradeneeded = () => {
      r.result.createObjectStore("projects", { keyPath: "id" });
      r.result.createObjectStore("audio");
    };
    r.onsuccess = () => res(r.result);
    r.onerror = () => rej(r.error);
  });
}
async function tx(stores, mode, fn) {
  const d = await db();
  return new Promise((res, rej) => {
    const t = d.transaction(stores, mode);
    let out;
    Promise.resolve(fn(t)).then((v) => { out = v; });
    t.oncomplete = () => res(out);
    t.onerror = () => rej(t.error);
    t.onabort = () => rej(t.error || new Error("저장 실패 (저장 공간 부족?)"));
  });
}
const req = (r) => new Promise((res, rej) => { r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); });
const listProjects = () => tx(["projects"], "readonly", (t) => req(t.objectStore("projects").getAll()));
const getProject = (id) => tx(["projects"], "readonly", (t) => req(t.objectStore("projects").get(id)));
const getAudio = (key) => tx(["audio"], "readonly", (t) => req(t.objectStore("audio").get(key)));
async function deleteProject(id) {
  await tx(["projects", "audio"], "readwrite", (t) => {
    t.objectStore("projects").delete(id);
    t.objectStore("audio").delete(IDBKeyRange.bound(id + "/", id + "/￿"));
  });
}

/* ================= ZIP 읽기 (라이브러리 없이) ================= */
async function readZip(blob) {
  const u8 = async (a, b) => new Uint8Array(await blob.slice(a, b).arrayBuffer());
  const tailLen = Math.min(blob.size, 65557);
  const tail = await u8(blob.size - tailLen, blob.size);
  const tv = new DataView(tail.buffer);
  let e = -1;
  for (let i = tail.length - 22; i >= 0; i--) if (tv.getUint32(i, true) === 0x06054b50) { e = i; break; }
  if (e < 0) throw new Error("ZIP 파일이 아닙니다");
  let count = tv.getUint16(e + 10, true), cdSize = tv.getUint32(e + 12, true), cdOff = tv.getUint32(e + 16, true);
  if (cdOff === 0xffffffff || count === 0xffff) {           // ZIP64
    const locAt = blob.size - tailLen + e - 20;
    const loc = new DataView((await u8(locAt, locAt + 20)).buffer);
    if (loc.getUint32(0, true) !== 0x07064b50) throw new Error("ZIP64 정보를 찾을 수 없습니다");
    const z64 = Number(loc.getBigUint64(8, true));
    const zv = new DataView((await u8(z64, z64 + 56)).buffer);
    count = Number(zv.getBigUint64(32, true)); cdSize = Number(zv.getBigUint64(40, true)); cdOff = Number(zv.getBigUint64(48, true));
  }
  const cd = await u8(cdOff, cdOff + cdSize);
  const cv = new DataView(cd.buffer);
  const dec = new TextDecoder();
  const out = [];
  for (let p = 0, n = 0; n < count && p + 46 <= cd.length; n++) {
    if (cv.getUint32(p, true) !== 0x02014b50) break;
    const method = cv.getUint16(p + 10, true);
    let csize = cv.getUint32(p + 20, true), size = cv.getUint32(p + 24, true);
    const nl = cv.getUint16(p + 28, true), xl = cv.getUint16(p + 30, true), cl = cv.getUint16(p + 32, true);
    let off = cv.getUint32(p + 42, true);
    const name = dec.decode(cd.subarray(p + 46, p + 46 + nl)).replace(/\\/g, "/");
    for (let x = p + 46 + nl; x < p + 46 + nl + xl;) {          // ZIP64 확장 필드
      const id = cv.getUint16(x, true), len = cv.getUint16(x + 2, true);
      if (id === 1) {
        let q = x + 4;
        if (size === 0xffffffff) { size = Number(cv.getBigUint64(q, true)); q += 8; }
        if (csize === 0xffffffff) { csize = Number(cv.getBigUint64(q, true)); q += 8; }
        if (off === 0xffffffff) { off = Number(cv.getBigUint64(q, true)); }
      }
      x += 4 + len;
    }
    p += 46 + nl + xl + cl;
    if (name.endsWith("/")) continue;
    out.push({
      path: name, size,
      async get() {
        const lh = new DataView((await u8(off, off + 30)).buffer);
        const start = off + 30 + lh.getUint16(26, true) + lh.getUint16(28, true);
        const raw = blob.slice(start, start + csize);
        if (method === 0) return raw;
        if (method !== 8) throw new Error("지원하지 않는 압축 방식: " + method);
        if (typeof DecompressionStream === "undefined") throw new Error("이 브라우저는 압축 해제를 지원하지 않습니다. 압축 없는 폴더로 내보내 주세요.");
        return new Response(raw.stream().pipeThrough(new DecompressionStream("deflate-raw"))).blob();
      },
    });
  }
  return out;
}

/* ================= 가져오기 ================= */
const base = (p) => p.slice(p.lastIndexOf("/") + 1);
const dir = (p) => p.includes("/") ? p.slice(0, p.lastIndexOf("/")) : "";

async function importFiles(files) {
  if (!files.length) return;
  busy("파일 읽는 중…");
  try {
    const entries = [];
    for (const f of files) {
      const path = (f.webkitRelativePath || f.name).replace(/\\/g, "/");
      if (/\.zip$/i.test(f.name)) {
        const zipName = f.name.replace(/\.zip$/i, "");
        for (const e of await readZip(f)) entries.push({ ...e, zip: zipName });
      } else entries.push({ path, size: f.size, get: async () => f });
    }
    const manifests = entries.filter((e) => base(e.path) === MANIFEST);
    let made = 0;
    if (manifests.length) {
      for (const m of manifests) made += await importPack(m, entries);
    } else if (entries.some((e) => /\.ttsb$/i.test(e.path))) {
      made += await importTtsb(entries, files);
    } else {
      throw new Error(`${MANIFEST} 또는 .ttsb 파일이 없습니다. Abletts의 '모바일 리더기로 내보내기'로 만든 파일을 고르세요.`);
    }
    if (made) toast(`프로젝트 ${made}개를 가져왔습니다`);
  } catch (err) {
    console.error(err);
    toast(err.message || String(err), true, 6000);
  } finally {
    busy(null);
    renderHome();
  }
}

async function confirmReplace(name) {
  const same = (await listProjects()).filter((p) => p.name === name);
  if (!same.length) return true;
  if (!confirm(`'${name}' 프로젝트가 이미 있습니다. 새 파일로 바꿀까요?\n(취소하면 따로 하나 더 만듭니다)`)) return false;
  for (const p of same) await deleteProject(p.id);
  return true;
}

async function importPack(m, entries) {
  const man = JSON.parse(await (await m.get()).text());
  if (man.format !== "tts-reader") throw new Error("알 수 없는 형식입니다");
  const d = dir(m.path);
  const byName = new Map();
  for (const e of entries) {
    if (e === m) continue;
    const k = base(e.path);
    if (dir(e.path) === d || !byName.has(k)) byName.set(k, e);     // 같은 폴더 우선, 없으면 파일 이름으로
  }
  const name = man.name || "프로젝트";
  const replace = await confirmReplace(name);
  const id = Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
  const blocks = [];
  const walk = (items) => { for (const it of items) it.type === "folder" ? walk(it.children) : blocks.push(it); };
  walk(man.tree);
  let bytes = 0, missing = 0, i = 0;
  for (const b of blocks) {
    busy(`'${name}' 저장 중… ${++i}/${blocks.length}`);
    if (!b.audio) continue;
    const e = byName.get(b.audio);
    if (!e) { missing++; b.audio = null; continue; }
    const blob = await e.get();
    const typed = blob.type ? blob : new Blob([blob], { type: /\.wav$/i.test(b.audio) ? "audio/wav" : "audio/mpeg" });
    await tx(["audio"], "readwrite", (t) => t.objectStore("audio").put(typed, `${id}/${b.audio}`));
    bytes += blob.size;
  }
  await tx(["projects"], "readwrite", (t) => t.objectStore("projects").put({
    id, name: replace ? name : `${name} (${new Date().toLocaleDateString()})`, tree: man.tree,
    blocks: blocks.length, bytes, exported: man.exported, imported: Date.now(),
  }));
  if (missing) toast(`음성 파일 ${missing}개를 찾지 못했습니다 (폴더 안의 파일을 전부 골랐는지 확인하세요)`, true, 6000);
  return 1;
}

/* Abletts(데스크톱) 라이브러리 폴더(.ttsb 블럭)를 그대로 가져오기 */
async function importTtsb(entries, files) {
  const tts = entries.filter((e) => /\.ttsb$/i.test(e.path));
  const parts = tts.map((e) => e.path.split("/"));
  let common = parts[0].slice(0, -1);
  for (const p of parts) { let k = 0; while (k < common.length && k < p.length - 1 && common[k] === p[k]) k++; common = common.slice(0, k); }
  const name = common.at(-1) || tts[0].zip || (files.length === 1 ? files[0].name.replace(/\.\w+$/, "") : "가져온 블럭");
  const replace = await confirmReplace(name);
  const id = Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
  const root = [];
  let bytes = 0, n = 0;
  for (const e of tts) {
    busy(`'${name}' 저장 중… ${++n}/${tts.length}`);
    const rel = e.path.split("/").slice(common.length);
    let level = root;
    for (const seg of rel.slice(0, -1)) {
      let f = level.find((x) => x.type === "folder" && x.name === seg);
      if (!f) level.push(f = { type: "folder", name: seg, children: [] });
      level = f.children;
    }
    const inner = await readZip(await e.get());
    const meta = JSON.parse(await (await (inner.find((x) => x.path === "block.json")).get()).text());
    const node = { type: "block", name: base(e.path).replace(/\.ttsb$/i, ""), text: meta.text || "",
      lang: meta.settings?.language || "en", sync: meta.sync || null, audio: null };
    const wav = inner.find((x) => x.path === "audio.wav");
    if (wav && meta.sync) {
      node.audio = `b${String(n).padStart(4, "0")}.wav`;
      const blob = new Blob([await wav.get()], { type: "audio/wav" });
      await tx(["audio"], "readwrite", (t) => t.objectStore("audio").put(blob, `${id}/${node.audio}`));
      bytes += blob.size;
    }
    level.push(node);
  }
  const sortTree = (items) => {
    items.sort((a, b) => (a.type === "block") - (b.type === "block") || natural(a.name, b.name));
    items.forEach((i) => i.children && sortTree(i.children));
  };
  sortTree(root);
  await tx(["projects"], "readwrite", (t) => t.objectStore("projects").put({
    id, name: replace ? name : `${name} (${new Date().toLocaleDateString()})`, tree: root,
    blocks: tts.length, bytes, imported: Date.now(),
  }));
  return 1;
}

function busy(msg) {
  $("#busy").classList.toggle("hidden", !msg);
  if (msg) $("#busyMsg").textContent = msg;
}

/* ================= 화면 이동 (해시 라우팅 → 폰의 뒤로 가기 버튼 지원) ================= */
let P = null;         // 열린 프로젝트 {id,name,tree,...}
let FOLDERS = [];     // fid → {node, parent}
let BLOCKS = [];      // bi → {node, fid}
let cur = null;       // 열린 블럭 {bi, node}

function indexProject(p) {
  FOLDERS = [{ node: { name: p.name, children: p.tree }, parent: -1 }];
  BLOCKS = [];
  const walk = (items, fid) => {
    for (const it of items) {
      if (it.type === "folder") { FOLDERS.push({ node: it, parent: fid }); walk(it.children, FOLDERS.length - 1); }
      else BLOCKS.push({ node: it, fid });
    }
  };
  walk(p.tree, 0);
  for (const f of FOLDERS) f.count = 0;
  for (const b of BLOCKS) for (let f = b.fid; f >= 0; f = FOLDERS[f].parent) FOLDERS[f].count++;
}
const go = (hash) => { if (location.hash !== hash) location.hash = hash; else route(); };
const parseHash = () => Object.fromEntries(new URLSearchParams(location.hash.slice(1)));

async function route() {
  const r = parseHash();
  $("#fontPop").classList.add("hidden");
  if (!r.p) { P = null; return showHome(); }
  if (!P || P.id !== r.p) {
    P = await getProject(r.p);
    if (!P) { toast("프로젝트를 찾을 수 없습니다", true); return go(""); }
    indexProject(P);
  }
  document.body.classList.add("in-project");
  if (r.b != null && BLOCKS[+r.b]) {
    const bi = +r.b;
    showFolder(BLOCKS[bi].fid, bi);
    await showBlock(bi, r.play === "1");
  } else {
    showFolder(+(r.f || 0));
    if (innerWidth < 960 || !cur) { $("#vRead").classList.add("hidden"); }
    if (innerWidth < 960) $("#vLib").classList.remove("hidden");
  }
}

function setHeader(title, sub, back) {
  $("#title").textContent = title;
  $("#sub").textContent = sub || "";
  $("#btnBack").classList.toggle("hidden", !back);
  $("#btnBack").onclick = back || null;
  document.title = title === "Abletts 리더" ? title : `${title} · Abletts 리더`;
}

function crumbOf(fid, el, linkLast) {
  const chain = [];
  for (let f = fid; f >= 0; f = FOLDERS[f].parent) chain.unshift(f);
  el.innerHTML = "";
  chain.forEach((f, i) => {
    if (i) el.append(" / ");
    const last = i === chain.length - 1 && !linkLast;
    el.append(last ? h("span", {}, FOLDERS[f].node.name) : h("a", { onclick: () => go(`#p=${P.id}&f=${f}`) }, FOLDERS[f].node.name));
  });
}

/* ---------- 홈 ---------- */
async function showHome() {
  document.body.classList.remove("in-project");
  cur = null; stop(); $("#player").classList.add("hidden"); document.body.classList.remove("playing");
  $("#vHome").classList.remove("hidden"); $("#vLib").classList.add("hidden"); $("#vRead").classList.add("hidden");
  setHeader("Abletts 리더", "", null);
  await renderHome();
}
async function renderHome() {
  if (P) return;
  const ps = (await listProjects()).sort((a, b) => natural(a.name, b.name));
  const el = $("#projects");
  el.innerHTML = "";
  const last = store.get("last", {});
  for (const p of ps) {
    const resume = last[p.id];
    el.append(h("div", { class: "item", onclick: () => go(`#p=${p.id}`) },
      h("span", { class: "ic" }, "📚"),
      h("div", { class: "tx" },
        h("div", { class: "nm" }, p.name),
        h("div", { class: "meta" }, `블럭 ${p.blocks}개 · ${fmtMB(p.bytes)}` + (p.exported ? ` · ${p.exported.slice(0, 10)} 내보냄` : ""))),
      resume ? h("button", { class: "btn", onclick: (e) => { e.stopPropagation(); go(`#p=${p.id}&b=${resume.b}`); } }, "이어 듣기") : null,
      h("button", { class: "more", "aria-label": "삭제", onclick: async (e) => {
        e.stopPropagation();
        if (!confirm(`'${p.name}' 프로젝트를 이 기기에서 삭제할까요? (되돌릴 수 없습니다. 원본은 PC에 남아 있습니다)`)) return;
        await deleteProject(p.id);
        const l = store.get("last", {}); delete l[p.id]; store.set("last", l);
        renderHome();
      } }, "🗑")));
  }
  if (!ps.length) el.append(h("div", { class: "empty" }, "아직 가져온 프로젝트가 없습니다"));
  if (navigator.storage?.estimate) {
    const { usage, quota } = await navigator.storage.estimate();
    $("#storage").textContent = `이 기기 사용량 ${fmtMB(usage || 0)}` + (quota ? ` / 가능 ${fmtMB(quota)}` : "");
  }
}

/* ---------- 폴더 ---------- */
function showFolder(fid, selBi = null) {
  if (!FOLDERS[fid]) fid = 0;
  const f = FOLDERS[fid];
  $("#vHome").classList.add("hidden");
  const narrow = innerWidth < 960;
  if (!narrow || selBi == null) $("#vLib").classList.remove("hidden");
  if (narrow && selBi != null) $("#vLib").classList.add("hidden");
  crumbOf(fid, $("#crumb"), false);
  const el = $("#items");
  el.innerHTML = "";
  for (const it of f.node.children) {
    if (it.type === "folder") {
      const cf = FOLDERS.findIndex((x) => x.node === it);
      el.append(h("div", { class: "item", onclick: () => go(`#p=${P.id}&f=${cf}`) },
        h("span", { class: "ic" }, "📁"),
        h("div", { class: "tx" }, h("div", { class: "nm" }, it.name), h("div", { class: "meta" }, `블럭 ${FOLDERS[cf].count}개`)),
        h("span", { class: "go" }, "›")));
    } else {
      const bi = BLOCKS.findIndex((x) => x.node === it);
      el.append(h("div", { class: "item" + (bi === selBi ? " cur" : ""), "data-bi": bi, onclick: () => go(`#p=${P.id}&b=${bi}`) },
        h("span", { class: "ic" }, it.audio ? "🎵" : "📝"),
        h("div", { class: "tx" }, h("div", { class: "nm" }, it.name),
          h("div", { class: "meta" }, (it.text || "").replace(/\s+/g, " ").slice(0, 80))),
        it.sync?.duration ? h("span", { class: "meta" }, fmt(it.sync.duration)) : null));
    }
  }
  if (!f.node.children.length) el.append(h("div", { class: "empty" }, "(비어 있음)"));
  if (selBi == null) {
    const up = f.parent >= 0 ? () => go(`#p=${P.id}&f=${f.parent}`) : () => go("");
    setHeader(fid === 0 ? P.name : f.node.name, fid === 0 ? `블럭 ${BLOCKS.length}개` : P.name, up);
  }
}

/* ---------- 블럭 읽기 + 플레이어 ---------- */
const audio = $("#audio");
let words = [], curIdx = -1, raf = 0, audioURL = null;

async function showBlock(bi, autoplay) {
  const { node, fid } = BLOCKS[bi];
  const same = cur && cur.bi === bi;
  cur = { bi, node };
  $("#vRead").classList.remove("hidden");
  setHeader(node.name, FOLDERS[fid].node.name, () => go(`#p=${P.id}&f=${fid}`));
  crumbOf(fid, $("#rCrumb"), true);
  $("#rName").textContent = node.name;
  if (same) { if (autoplay) audio.play().catch(() => {}); return; }
  stop();
  const sc = $("#script");
  sc.innerHTML = ""; words = []; curIdx = -1;
  if (node.sync?.tokens) {
    for (const t of node.sync.tokens) {
      if (!t.w) { sc.append(t.t); continue; }
      const i = words.length;
      const el = h("span", { class: "w" + (t.est ? " est" : ""), onclick: () => seekWord(i, true) }, t.t);
      words.push({ s: t.s, e: t.e, el });
      sc.append(el);
    }
  } else sc.textContent = node.text || "";
  const mr = node.sync ? Math.round((node.sync.match_rate ?? 1) * 100) : null;
  $("#rInfo").textContent = node.audio
    ? `단어를 누르면 그 위치부터 재생 · 싱크 ${mr}%` + (mr < 100 ? " (점선 밑줄은 추정 시간)" : "") + (node.stale ? " · ⚠ 본문이 음성과 다를 수 있음" : "")
    : "이 블럭에는 음성이 없습니다 (PC에서 변환 후 다시 내보내세요)";
  if (audioURL) { URL.revokeObjectURL(audioURL); audioURL = null; }
  audio.removeAttribute("src");
  const has = !!node.audio;
  $("#player").classList.toggle("hidden", !has);
  document.body.classList.toggle("playing", has);
  updateTime();
  window.scrollTo({ top: 0 });
  // 현재 블럭을 목록에서 표시
  document.querySelectorAll("#items .item").forEach((x) => x.classList.toggle("cur", +x.dataset.bi === bi));
  if (!has) return;
  const blob = await getAudio(`${P.id}/${node.audio}`);
  if (!cur || cur.bi !== bi) return;
  if (!blob) { toast("음성 데이터를 찾을 수 없습니다", true); return; }
  audioURL = URL.createObjectURL(blob);
  audio.src = audioURL;
  audio.playbackRate = +$("#pRate").value;
  const last = store.get("last", {});
  const resumeT = last[P.id]?.b === bi ? last[P.id].t : 0;
  if (resumeT && !autoplay) audio.addEventListener("loadedmetadata", () => { audio.currentTime = resumeT; tick(); }, { once: true });
  last[P.id] = { b: bi, t: resumeT || 0 };
  store.set("last", last);
  setMedia();
  if (autoplay) audio.play().catch(() => {});
}

function stop() { audio.pause(); cancelAnimationFrame(raf); }
function seekWord(i, play) {
  if (i < 0 || i >= words.length) return;
  audio.currentTime = Math.max(0, words[i].s - 0.02);
  highlight(i);
  if (play) audio.play().catch(() => {});
}
function wordAt(t) {
  let lo = 0, hi = words.length - 1, ans = -1;
  while (lo <= hi) { const m = (lo + hi) >> 1; if (words[m].s <= t + 0.01) { ans = m; lo = m + 1; } else hi = m - 1; }
  return ans;
}
function highlight(i) {
  if (i === curIdx) return;
  words.forEach((w, k) => { w.el.classList.toggle("played", k < i); w.el.classList.toggle("cur", k === i); });
  curIdx = i;
  if (i >= 0) {
    const r = words[i].el.getBoundingClientRect();
    const bottomLimit = innerHeight - ($("#player").offsetHeight || 0) - 40;
    if (r.top < 70 || r.bottom > bottomLimit) window.scrollBy({ top: r.top - innerHeight / 3, behavior: "smooth" });
  }
}
function updateTime() {
  const d = audio.duration || cur?.node.sync?.duration || 0;
  const t = audio.currentTime || 0;
  $("#pTime").textContent = fmt(t);
  $("#pDur").textContent = fmt(d);
  const pct = d ? Math.min(100, t / d * 100) : 0;
  $("#pFill").style.width = pct + "%";
  $("#pKnob").style.left = pct + "%";
}
let saveT = 0;
function tick() {
  highlight(wordAt(audio.currentTime));
  updateTime();
  if (P && cur && Date.now() - saveT > 2000) {
    saveT = Date.now();
    const last = store.get("last", {}); last[P.id] = { b: cur.bi, t: audio.currentTime }; store.set("last", last);
  }
  if (!audio.paused) raf = requestAnimationFrame(tick);
}
function nextBlock(dir, play) {
  if (!cur) return;
  for (let b = cur.bi + dir; b >= 0 && b < BLOCKS.length; b += dir) {
    if (BLOCKS[b].node.audio) return go(`#p=${P.id}&b=${b}` + (play ? "&play=1" : ""));
  }
  toast(dir > 0 ? "마지막 블럭입니다" : "첫 블럭입니다");
}
audio.addEventListener("play", () => { $("#pPlay").textContent = "⏸"; raf = requestAnimationFrame(tick); });
audio.addEventListener("pause", () => { $("#pPlay").textContent = "▶"; cancelAnimationFrame(raf); tick(); });
audio.addEventListener("seeked", tick);
audio.addEventListener("loadedmetadata", updateTime);
audio.addEventListener("ended", () => {
  if ($("#pLoop").checked) { audio.currentTime = 0; audio.play(); return; }
  highlight(-1); words.forEach((w) => w.el.classList.remove("played"));
  const last = store.get("last", {}); if (P && cur) { last[P.id] = { b: cur.bi, t: 0 }; store.set("last", last); }
  if ($("#pCont").checked) nextBlock(1, true);
});
$("#pPlay").addEventListener("click", () => audio.paused ? audio.play().catch(() => {}) : audio.pause());
$("#pBack").addEventListener("click", () => seekWord(Math.max(0, (curIdx < 0 ? 0 : curIdx) - 1), !audio.paused));
$("#pFwd").addEventListener("click", () => seekWord(Math.min(words.length - 1, curIdx + 1), !audio.paused));
$("#pPrevB").addEventListener("click", () => {
  if (audio.currentTime > 3) { audio.currentTime = 0; return; }
  nextBlock(-1, !audio.paused);
});
$("#pNextB").addEventListener("click", () => nextBlock(1, !audio.paused));
$("#pRate").value = String(store.get("rate", 1));
$("#pRate").addEventListener("change", (e) => { audio.playbackRate = +e.target.value; store.set("rate", +e.target.value); });
$("#pLoop").checked = store.get("loop", false);
$("#pCont").checked = store.get("cont", false);
$("#pLoop").addEventListener("change", (e) => { store.set("loop", e.target.checked); if (e.target.checked) { $("#pCont").checked = false; store.set("cont", false); } });
$("#pCont").addEventListener("change", (e) => { store.set("cont", e.target.checked); if (e.target.checked) { $("#pLoop").checked = false; store.set("loop", false); } });

// 진행 막대: 탭/드래그로 이동
const bar = $("#pBar");
let dragging = false;
function seekBar(e) {
  const r = bar.getBoundingClientRect();
  const d = audio.duration;
  if (d) { audio.currentTime = Math.min(1, Math.max(0, (e.clientX - r.left) / r.width)) * d; tick(); }
}
bar.addEventListener("pointerdown", (e) => { dragging = true; bar.setPointerCapture(e.pointerId); seekBar(e); });
bar.addEventListener("pointermove", (e) => { if (dragging) seekBar(e); });
bar.addEventListener("pointerup", () => { dragging = false; });
bar.addEventListener("pointercancel", () => { dragging = false; });

document.addEventListener("keydown", (e) => {
  if (e.target.matches("input, select") || $("#player").classList.contains("hidden")) return;
  if (e.code === "Space") { e.preventDefault(); $("#pPlay").click(); }
  if (e.code === "ArrowLeft") { e.preventDefault(); $("#pBack").click(); }
  if (e.code === "ArrowRight") { e.preventDefault(); $("#pFwd").click(); }
});

// 잠금 화면 / 이어폰 버튼
function setMedia() {
  if (!("mediaSession" in navigator) || !cur) return;
  navigator.mediaSession.metadata = new MediaMetadata({
    title: cur.node.name, artist: P.name, album: FOLDERS[BLOCKS[cur.bi].fid].node.name,
    artwork: [{ src: "icon-512.png", sizes: "512x512", type: "image/png" }],
  });
}
if ("mediaSession" in navigator) {
  const ms = navigator.mediaSession;
  ms.setActionHandler("play", () => audio.play());
  ms.setActionHandler("pause", () => audio.pause());
  ms.setActionHandler("previoustrack", () => nextBlock(-1, true));
  ms.setActionHandler("nexttrack", () => nextBlock(1, true));
  try {
    ms.setActionHandler("seekbackward", () => { audio.currentTime = Math.max(0, audio.currentTime - 5); });
    ms.setActionHandler("seekforward", () => { audio.currentTime = Math.min(audio.duration || 0, audio.currentTime + 5); });
  } catch { /* 일부 브라우저 미지원 */ }
}

/* ================= 글자 크기 ================= */
function applyFont(px) {
  px = Math.min(36, Math.max(14, px));
  document.documentElement.style.setProperty("--fs", px + "px");
  $("#fontVal").textContent = px;
  store.set("font", px);
}
applyFont(store.get("font", 20));
$("#btnFont").addEventListener("click", (e) => { e.stopPropagation(); $("#fontPop").classList.toggle("hidden"); });
document.querySelectorAll("[data-font]").forEach((b) => b.addEventListener("click", (e) => {
  e.stopPropagation(); applyFont(store.get("font", 20) + 2 * +b.dataset.font);
}));
document.addEventListener("click", (e) => { if (!e.target.closest("#fontPop")) $("#fontPop").classList.add("hidden"); });

/* ================= 가져오기 입력 ================= */
for (const id of ["inZip", "inDir", "inFiles"]) {
  $("#" + id).addEventListener("change", (e) => { const fs = [...e.target.files]; e.target.value = ""; importFiles(fs); });
}
// PC 브라우저: 끌어다 놓기 (폴더 포함)
const imp = $(".import");
document.addEventListener("dragover", (e) => { e.preventDefault(); imp.classList.add("drag"); });
document.addEventListener("dragleave", (e) => { if (!e.relatedTarget) imp.classList.remove("drag"); });
document.addEventListener("drop", async (e) => {
  e.preventDefault(); imp.classList.remove("drag");
  const items = [...(e.dataTransfer.items || [])].map((i) => i.webkitGetAsEntry?.()).filter(Boolean);
  if (!items.length) return importFiles([...e.dataTransfer.files]);
  const out = [];
  const walk = async (ent, path) => {
    if (ent.isFile) {
      const f = await new Promise((res, rej) => ent.file(res, rej));
      out.push(Object.defineProperty(f, "webkitRelativePath", { value: path + f.name }));
    } else {
      const rd = ent.createReader();
      let batch;
      do { batch = await new Promise((res, rej) => rd.readEntries(res, rej)); for (const c of batch) await walk(c, path + ent.name + "/"); } while (batch.length);
    }
  };
  for (const it of items) await walk(it, "");
  importFiles(out);
});

/* ================= 공유하기로 받은 파일 (안드로이드: 카톡·파일 앱 → 공유 → Abletts 리더) ================= */
async function takeShared() {
  if (!new URLSearchParams(location.search).has("share") || !("caches" in window)) return;
  history.replaceState(null, "", location.pathname + location.hash);
  const c = await caches.open("tts-reader-share");
  const files = [];
  for (const r of await c.keys()) {
    const resp = await c.match(r);
    files.push(new File([await resp.blob()], decodeURIComponent(resp.headers.get("x-name") || "shared.zip")));
    await c.delete(r);
  }
  if (files.length) importFiles(files);
}

/* ================= 시작 ================= */
window.addEventListener("hashchange", route);
let lastW = innerWidth;
window.addEventListener("resize", () => { if ((innerWidth < 960) !== (lastW < 960)) { lastW = innerWidth; route(); } });
if ("serviceWorker" in navigator) navigator.serviceWorker.register("sw.js").catch(() => {});
navigator.storage?.persist?.().catch(() => {});
route().then(takeShared);
