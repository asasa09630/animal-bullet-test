// 檢查更新：讀 version.json（不用快取），版本和遊戲內建的不同就由遊戲顯示「有新版本」
// 按更新時記下新版本號，重新載入後 index.pck / index.wasm 會帶 ?v= 避開舊快取
(function () {
  const bust = sessionStorage.getItem("abBust");
  if (bust) {
    const of = window.fetch.bind(window);
    window.fetch = function (u, o) {
      if (typeof u === "string" && /index\.(pck|wasm)$/.test(u)) u += "?v=" + bust;
      return of(u, o);
    };
  }
  window.ABVer = {
    latest: "",
    check() {
      fetch("version.json?t=" + Date.now(), { cache: "no-store" })
        .then((r) => r.json()).then((j) => { if (j && j.v) window.ABVer.latest = String(j.v); }).catch(() => {});
    },
    update() {
      const v = window.ABVer.latest || String(Date.now());
      sessionStorage.setItem("abBust", v);
      location.replace(location.pathname + "?v=" + v);
    },
  };
  window.ABVer.check();
  document.addEventListener("visibilitychange", () => { if (document.visibilityState === "visible") window.ABVer.check(); });
  setInterval(() => window.ABVer.check(), 5 * 60 * 1000);
})();

// 動物彈幕 連線橋接（Godot 透過 JavaScriptBridge 呼叫 window.ABNet）
// local：BroadcastChannel，同一個瀏覽器的分頁互連（測試用）
// online：Firebase Realtime Database（狀態用 set 覆蓋，事件用 push）
window.ABNet = (function () {
  let q = [];
  let me = null, room = null, mode = null, bc = null, fb = null, st = "idle";
  let offset = 0; // 本機時鐘和伺服器的差（Firebase 提供），用來算訊息有多舊
  const now = () => Date.now() + offset;
  // 每則事件帶 ts（送出時間），收到時算 age（毫秒），讓遊戲丟掉太舊的放招訊息
  const withAge = (v) => { if (v && typeof v === "object") v.age = Math.max(0, now() - (v.ts || now())); return v; };
  const FB_VER = "13.4.0";

  function start(m, r, id, cfgJson, host) {
    leave();
    mode = m; room = r; me = id; q = [];
    if (m === "local") {
      bc = new BroadcastChannel("abnet_" + r);
      bc.onmessage = (e) => { q.push(e.data); };
      st = "ok";
    } else if (m === "online") {
      st = "connecting";
      let cfg = {};
      try { cfg = JSON.parse(cfgJson || "{}"); } catch (e) {}
      startFirebase(cfg, host).catch((e) => { st = "error:" + (e && e.message ? e.message : e); });
    }
  }

  async function startFirebase(cfg, host) {
    if (!cfg.apiKey || !cfg.databaseURL) { st = "error:還沒設定 Firebase"; return; }
    const base = "https://www.gstatic.com/firebasejs/" + FB_VER + "/";
    const appM = await import(base + "firebase-app.js");
    const authM = await import(base + "firebase-auth.js");
    const db = await import(base + "firebase-database.js");
    const app = appM.getApps().find((a) => a.name === "abnet") || appM.initializeApp(cfg, "abnet");
    try { await authM.signInAnonymously(authM.getAuth(app)); } catch (e) { console.warn("匿名登入失敗", e); }
    const d = db.getDatabase(app);
    db.onValue(db.ref(d, ".info/serverTimeOffset"), (s) => { offset = s.val() || 0; });
    const path = "rooms/" + room;
    if (host) { await db.remove(db.ref(d, path)); }
    const sref = db.ref(d, path + "/s");
    const eref = db.ref(d, path + "/e");
    const mine = db.ref(d, path + "/s/" + me);
    db.onDisconnect(mine).remove();
    const unsub = [];
    unsub.push(db.onChildAdded(sref, (s) => q.push({ k: "s", id: s.key, data: s.val() })));
    unsub.push(db.onChildChanged(sref, (s) => q.push({ k: "s", id: s.key, data: s.val() })));
    unsub.push(db.onChildRemoved(sref, (s) => q.push({ k: "s", id: s.key, data: null })));
    unsub.push(db.onChildAdded(eref, (s) => {
      const v = s.val();
      if (v && v.from !== me) q.push({ k: "e", data: v });
    }));
    fb = { db, mine, eref, unsub };
    st = "ok";
  }

  function setState(json) {
    let v; try { v = JSON.parse(json); } catch (e) { return; }
    if (bc) bc.postMessage({ k: "s", id: me, data: v });
    else if (fb) fb.db.set(fb.mine, v);
  }

  function push(json) {
    let v; try { v = JSON.parse(json); } catch (e) { return; }
    v.ts = now();
    if (bc) bc.postMessage({ k: "e", data: v });
    else if (fb) fb.db.push(fb.eref, v);
  }

  function poll() {
    if (!q.length) return "";
    for (const m of q) if (m && m.k === "e") withAge(m.data); // 遊戲讀取時才算訊息多舊
    const s = JSON.stringify(q);
    q = [];
    return s;
  }

  function leave() {
    if (bc) { try { bc.postMessage({ k: "s", id: me, data: null }); } catch (e) {} bc.close(); bc = null; }
    if (fb) {
      try { fb.unsub.forEach((u) => u()); } catch (e) {}
      try { fb.db.remove(fb.mine); } catch (e) {}
      fb = null;
    }
    st = "idle";
  }

  function status() { return st; }

  window.addEventListener("pagehide", () => {
    if (bc) { try { bc.postMessage({ k: "s", id: me, data: null }); } catch (e) {} }
  });

  return { start, setState, push, poll, leave, status };
})();

// 雲端存檔：saves/{存檔碼} = {rev: 第幾版, at: 時間, d: 存檔 JSON 字串}
// 遊戲呼叫 load／save 後，用 poll() 拿結果（JSON 字串，沒有就空字串）
window.ABCloud = (function () {
  const FB_VER = "13.4.0";
  let fbp = null, out = [];
  function fb(cfgJson) {
    if (fbp) return fbp;
    fbp = (async () => {
      const cfg = JSON.parse(cfgJson || "{}");
      if (!cfg.apiKey || !cfg.databaseURL) throw new Error("還沒設定 Firebase");
      const base = "https://www.gstatic.com/firebasejs/" + FB_VER + "/";
      const appM = await import(base + "firebase-app.js");
      const authM = await import(base + "firebase-auth.js");
      const db = await import(base + "firebase-database.js");
      const app = appM.getApps().find((a) => a.name === "abnet") || appM.initializeApp(cfg, "abnet");
      const auth = authM.getAuth(app);
      if (!auth.currentUser) await authM.signInAnonymously(auth);
      return { db, d: db.getDatabase(app) };
    })();
    fbp.catch(() => { fbp = null; });
    return fbp;
  }
  // 讀：結果 {k:"load", tag, ok, rev, d}（雲端沒有這個存檔碼 → ok:true, rev:-1）
  function load(cfgJson, code, tag) {
    fb(cfgJson).then(async (f) => {
      const snap = await f.db.get(f.db.ref(f.d, "saves/" + code));
      const v = snap.val();
      out.push({ k: "load", tag, ok: true, rev: v ? v.rev : -1, d: v ? v.d : "" });
    }).catch((e) => out.push({ k: "load", tag, ok: false, err: String(e && e.message || e) }));
  }
  function save(cfgJson, code, rev, data) {
    fb(cfgJson).then(async (f) => {
      await f.db.set(f.db.ref(f.d, "saves/" + code), { rev: rev, at: Date.now(), d: data });
      out.push({ k: "save", ok: true, rev });
    }).catch((e) => out.push({ k: "save", ok: false, rev, err: String(e && e.message || e) }));
  }
  // 好友碼：owners/{好友碼} = {s: 存檔碼, uid}（不能讀，用來證明是本人）；profiles/{好友碼} = 公開資料
  // 先認領好友碼（第一次、或換手機後用同一組存檔碼），再寫公開資料。結果 {k:"claim", ok, fc}
  function claim(cfgJson, fc, secret, profileJson) {
    fb(cfgJson).then(async (f) => {
      const { getAuth } = await import("https://www.gstatic.com/firebasejs/" + FB_VER + "/firebase-auth.js");
      const uid = getAuth(f.d.app).currentUser.uid;
      await f.db.set(f.db.ref(f.d, "owners/" + fc), { s: secret, uid: uid });
      const p = JSON.parse(profileJson);
      p.at = f.db.serverTimestamp();
      await f.db.set(f.db.ref(f.d, "profiles/" + fc), p);
      out.push({ k: "claim", ok: true, fc });
    }).catch((e) => out.push({ k: "claim", ok: false, fc, err: String(e && e.message || e) }));
  }
  // 讀好幾個好友的公開資料。結果 {k:"profiles", tag, ok, data:{好友碼: 資料或 null}, now: 伺服器時間}
  function profiles(cfgJson, fcsJson, tag) {
    fb(cfgJson).then(async (f) => {
      const fcs = JSON.parse(fcsJson);
      const data = {};
      await Promise.all(fcs.map(async (fc) => {
        const snap = await f.db.get(f.db.ref(f.d, "profiles/" + fc));
        data[fc] = snap.val();
      }));
      out.push({ k: "profiles", tag, ok: true, data, now: Date.now() });
    }).catch((e) => out.push({ k: "profiles", tag, ok: false, err: String(e && e.message || e) }));
  }
  // 通用：讀／寫／刪一個路徑。結果 {k:"db", tag, ok, v, now, err}
  // 寫入的 JSON 裡 {".sv":"timestamp"} 會變成伺服器時間
  function dbDo(cfgJson, op, path, valJson, tag) {
    fb(cfgJson).then(async (f) => {
      const r = f.db.ref(f.d, path);
      let v = null;
      if (op === "get") v = (await f.db.get(r)).val();
      else if (op === "set") await f.db.set(r, JSON.parse(valJson));
      else if (op === "del") await f.db.remove(r);
      out.push({ k: "db", tag, ok: true, v, now: Date.now() });
    }).catch((e) => out.push({ k: "db", tag, ok: false, now: Date.now(), err: String(e && e.message || e) }));
  }
  // 複製文字到剪貼簿；都不行就跳出輸入框讓玩家自己長按複製。回傳 true＝應該有複製到
  function copy(text) {
    try {
      const ta = document.createElement("textarea");
      ta.value = text;
      ta.setAttribute("readonly", "");
      ta.style.cssText = "position:fixed;left:0;top:0;opacity:0;font-size:16px";
      document.body.appendChild(ta);
      ta.select();
      ta.setSelectionRange(0, text.length);
      const ok = document.execCommand("copy");
      ta.remove();
      if (ok) return true;
    } catch (e) {}
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(text).catch(() => window.prompt("長按下面的字複製", text));
      return true;
    }
    window.prompt("長按下面的字複製", text);
    return false;
  }
  function poll() {
    if (!out.length) return "";
    const s = JSON.stringify(out);
    out = [];
    return s;
  }
  // def：輸入框預設文字；按取消也回傳 def（＝不改）
  function ask(msg, def) {
    def = def == null ? "" : String(def);
    const r = window.prompt(msg, def);
    return r == null ? def : String(r);
  }
  return { load, save, claim, profiles, dbDo, copy, poll, ask };
})();

// iPhone 轉橫向時，Safari 有時先送出 resize、畫面還沒轉完，遊戲就用錯的大小（上面變黑一條）。
// 做法：頁面固定不能捲動；轉向或可視範圍改變後，分幾次重新通知遊戲調整大小。
(function () {
  const st = document.createElement("style");
  st.textContent = "html,body{position:fixed;top:0;left:0;right:0;bottom:0;width:100%;height:100%;overflow:hidden}";
  document.head.appendChild(st);
  function fix() {
    window.scrollTo(0, 0);
    window.dispatchEvent(new Event("resize"));
  }
  function later() {
    [60, 250, 600, 1200].forEach(function (t) { setTimeout(fix, t); });
  }
  window.addEventListener("orientationchange", later);
  if (window.screen && screen.orientation) screen.orientation.addEventListener("change", later);
  if (window.visualViewport) window.visualViewport.addEventListener("resize", later);
  window.addEventListener("pageshow", later);
})();
