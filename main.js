"use strict";
// The owner's main phone: sees the Mac's summary, opens and approves entries from site phones.
// The keys arrive once, locked with a code shown on the Mac, and are kept locked with a PIN.
// Nothing here is ever saved unlocked: the keys live only in memory while the app is open.

const ROUNDS = 310000;
let keys = null;          // {fingerprint: CryptoKey} while unlocked
let snap = null;          // the Mac's summary, unlocked
let entries = [];         // site-phone entries waiting for approval, unlocked
let mainView = "home", lastHidden = 0, pin = "";
const enc = new TextEncoder(), dec = new TextDecoder();
window.mainMode = () => Boolean(store.get()?.main);

const rupees = n => "₹" + Math.round(Number(n) || 0).toLocaleString("en-IN");
const shortDate = d => d ? new Date(d + "T00:00").toLocaleDateString("en-IN", { day: "numeric", month: "short" }) : "";
function h(tag, props, ...kids) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(props || {})) {
    if (k === "class") el.className = v;
    else if (k.startsWith("on")) el[k] = v;
    else if (k === "style") el.style.cssText = v;
    else el.setAttribute(k, v);
  }
  for (const kid of kids.flat()) if (kid !== null && kid !== undefined && kid !== false) el.append(kid);
  return el;
}
const chipFor = status => h("span", { class: "chip " + ({ Paid: "c-ok", "All settled": "c-ok", Unpaid: "c-bad",
  "Part paid": "c-wait", "Price later": "c-wait" }[status] || "c-wait") }, status || "—");

// ---------- locking ----------
async function stretch(secret, salt, rounds) {
  const base = await crypto.subtle.importKey("raw", enc.encode(secret), "PBKDF2", false, ["deriveKey"]);
  return crypto.subtle.deriveKey({ name: "PBKDF2", hash: "SHA-256", salt, iterations: rounds },
    base, { name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]);
}
async function openWith(secret, box, label) {
  const key = await stretch(secret, fromB64(box.s), box.i || ROUNDS);
  const plain = await crypto.subtle.decrypt({ name: "AES-GCM", iv: fromB64(box.n), additionalData: enc.encode(label) },
    key, fromB64(box.d));
  return JSON.parse(dec.decode(plain));
}
async function lockWith(secret, value, label) {
  const salt = crypto.getRandomValues(new Uint8Array(16)), iv = crypto.getRandomValues(new Uint8Array(12));
  const key = await stretch(secret, salt, ROUNDS);
  const data = await crypto.subtle.encrypt({ name: "AES-GCM", iv, additionalData: enc.encode(label) },
    key, enc.encode(JSON.stringify(value)));
  return { v: 1, s: toB64(salt), i: ROUNDS, n: toB64(iv), d: toB64(data) };
}
async function loadKeys(pems) {
  const found = {};
  for (const pem of pems) {
    const der = fromB64(pem.replace(/-----[^-]+-----/g, "").replace(/\s+/g, ""));
    const key = await crypto.subtle.importKey("pkcs8", der, { name: "RSA-OAEP", hash: "SHA-256" }, true, ["decrypt"]);
    const jwk = await crypto.subtle.exportKey("jwk", key);
    const pub = await crypto.subtle.importKey("jwk", { kty: "RSA", n: jwk.n, e: jwk.e, alg: "RSA-OAEP-256", ext: true },
      { name: "RSA-OAEP", hash: "SHA-256" }, true, ["encrypt"]);
    const spki = await crypto.subtle.exportKey("spki", pub);
    const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", spki));
    found[Array.from(hash.slice(0, 8), b => b.toString(16).padStart(2, "0")).join("")] =
      await crypto.subtle.importKey("pkcs8", der, { name: "RSA-OAEP", hash: "SHA-256" }, false, ["decrypt"]);
  }
  return found;
}
async function unlockBox(text, label) {
  const box = JSON.parse(text);
  const key = keys[box.f];
  if (!key) throw new Error("other key");
  const raw = await crypto.subtle.decrypt({ name: "RSA-OAEP" }, key, fromB64(box.k));
  const aes = await crypto.subtle.importKey("raw", raw, "AES-GCM", false, ["decrypt"]);
  const plain = await crypto.subtle.decrypt({ name: "AES-GCM", iv: fromB64(box.n),
    additionalData: enc.encode(label || box.id) }, aes, fromB64(box.d));
  return JSON.parse(dec.decode(plain));
}

// ---------- start, setup and PIN ----------
// If the office turns this back into a site phone, forget the keys.
let checkedStill = false;
async function stillMain() {
  if (checkedStill) return;
  checkedStill = true;
  const info = store.get();
  try {
    const answer = await ask(info, { op: "join" });
    if (answer.ok && answer.main === false) {
      localStorage.removeItem("mainKeys"); await keep("snap", ""); keys = null;
      const { main, ...rest } = info; store.set(rest); show();
    }
  } catch { /* offline */ }
}
function only(id) {
  for (const s of ["setup", "home", "entry", "mainSetup", "lockView", "mainView"]) $(s).hidden = s !== id;
  $("mNav").hidden = id !== "mainView";
  document.body.classList.toggle("withNav", id === "mainView");
}

function mainStart() {
  stillMain();
  if (keys) return go(mainView);
  only(localStorage.getItem("mainKeys") ? "lockView" : "mainSetup");
  pin = ""; drawPin();
}

$("mJoin").onclick = async () => {
  const info = store.get();
  const code = $("mCode").value.toUpperCase().replace(/[^A-Z0-9]/g, "");
  const p1 = $("mPin1").value, p2 = $("mPin2").value;
  if (code.length !== 16) return say("Type all 16 letters of the code shown on the Mac.");
  if (!/^\d{4}$/.test(p1)) return say("Choose a 4-digit PIN.");
  if (p1 !== p2) return say("The two PINs are not the same.");
  $("mJoin").disabled = true;
  say("Opening… this takes a few seconds.");
  try {
    let answer;
    try { answer = await ask(info, { op: "mainkey" }); } catch { return say("No internet. Try again with internet on."); }
    if (!answer.ok) return say({ notmain: "This phone is not the main phone yet. On the Mac press “Make main phone”.",
      nocode: "No code waiting. On the Mac press “Show main-phone code” again.", ...REFUSED }[answer.error] || "The mailbox refused. Ask on the Mac.");
    let bundle;
    try { bundle = await openWith(code, JSON.parse(answer.text), "dariyav-main"); }
    catch { return say("That code is not right. Check the letters on the Mac screen."); }
    keys = await loadKeys(bundle.keys);
    localStorage.setItem("mainKeys", JSON.stringify(await lockWith(p1, bundle.keys, "dariyav-pin")));
    localStorage.removeItem("pinMiss");
    $("mCode").value = $("mPin1").value = $("mPin2").value = "";
    say("✅ This is now your main phone.");
    await loadAll();
    go("home");
  } finally { $("mJoin").disabled = false; }
};

function drawPin() {
  $("pinDots").replaceChildren(...[0, 1, 2, 3].map(i => h("span", { class: i < pin.length ? "on" : "" })));
}
for (const b of document.querySelectorAll("#pad button")) {
  b.onclick = async () => {
    if (b.dataset.key === "del") pin = pin.slice(0, -1);
    else if (pin.length < 4) pin += b.dataset.key;
    drawPin();
    if (pin.length === 4) await tryPin();
  };
}
async function tryPin() {
  const tried = pin;
  pin = "";
  $("pinNote").textContent = "Opening…";
  try {
    const pems = await openWith(tried, JSON.parse(localStorage.getItem("mainKeys")), "dariyav-pin");
    keys = await loadKeys(pems);
    localStorage.removeItem("pinMiss");
    $("pinNote").textContent = "";
    drawPin();
    go(mainView);
    loadAll();
  } catch {
    const miss = Number(localStorage.getItem("pinMiss") || 0) + 1;
    localStorage.setItem("pinMiss", miss);
    if (miss >= 10) {  // ten wrong PINs: the keys are wiped and the Mac must give a new code
      localStorage.removeItem("mainKeys");
      keep("snap", "");
      say("Too many wrong PINs. The keys were removed from this phone. Show a new main-phone code on the Mac.");
      return mainStart();
    }
    $("pinNote").textContent = `Wrong PIN. ${10 - miss} tries left.`;
    drawPin();
  }
}

// Lock again after 5 minutes away.
document.addEventListener("visibilitychange", () => {
  if (!mainMode()) return;
  if (document.hidden) lastHidden = Date.now();
  else if (keys && lastHidden && Date.now() - lastHidden > 300000) { keys = null; snap = null; entries = []; mainStart(); }
  else if (keys) loadAll();
});

// ---------- data ----------
// The locked summary can be a few MB, so it goes in the phone's database, not localStorage.
async function keep(name, value) {
  const db = await database();
  return new Promise(ok => {
    const tx = db.transaction("keep", value === undefined ? "readonly" : "readwrite");
    const s = tx.objectStore("keep");
    const req = value === undefined ? s.get(name) : value ? s.put(value, name) : s.delete(name);
    tx.oncomplete = () => { db.close(); ok(value === undefined ? req.result : undefined); };
    tx.onerror = tx.onabort = () => { db.close(); ok(undefined); };
  });
}
async function loadAll() {
  await Promise.all([loadSnap(), loadEntries()]);
  go(mainView, true);
}
async function loadSnap() {
  const info = store.get();
  try {
    const answer = await ask(info, { op: "snap" });
    if (answer.ok && answer.text) await keep("snap", answer.text);
    else if (!answer.ok && answer.error) $("mNote").textContent = answer.error === "op"
      ? "Update the Google script to version 3 (see the Mac)." : "";
  } catch { /* offline: the last summary is used */ }
  const text = await keep("snap");
  if (text) { try { snap = await unlockBox(text, "snapshot"); } catch { snap = null; } }
}
const decided = {
  get() { try { return JSON.parse(localStorage.getItem("decided")) || {}; } catch { return {}; } },
  set(id, action) { const d = this.get(); d[id] = { action, at: Date.now() }; localStorage.setItem("decided", JSON.stringify(d)); },
};
const openCache = {};
async function loadEntries() {
  const info = store.get();
  let ids;
  try { const a = await ask(info, { op: "list" }); if (!a.ok) return; ids = a.ids; } catch { return; }
  const done = new Set((snap?.done || []).map(d => d.id));
  const list = [];
  for (const id of ids) {
    if (!/^[0-9a-f]{32}$/.test(id) || done.has(id)) continue;
    if (!openCache[id]) {
      try {
        const a = await ask(info, { op: "get", id });
        if (!a.ok) continue;
        const e = await unlockBox(a.text);
        openCache[id] = { ...e, id, from: a.from };
      } catch { continue; }
    }
    if (openCache[id].from !== info.t) list.push(openCache[id]);  // my own entries need no approval
  }
  entries = list;
  // forget decisions the Mac has already saved
  const d = decided.get();
  for (const id of Object.keys(d)) if (done.has(id) || !ids.includes(id)) delete d[id];
  localStorage.setItem("decided", JSON.stringify(d));
}

// ---------- screens ----------
function go(view, keep) {
  if (!keep && view !== mainView) say("");
  mainView = view;
  only("mainView");
  for (const v of document.querySelectorAll("#mainView > [data-view]")) v.hidden = v.dataset.view !== view;
  for (const a of document.querySelectorAll("#mNav [data-go]")) a.classList.toggle("on", a.dataset.go === view);
  const waitingCount = entries.filter(e => !decided.get()[e.id]).length;
  $("navBadge").textContent = waitingCount;
  $("navBadge").hidden = !waitingCount;
  ({ home: drawHome, kharcha: drawKharcha, approve: drawApprove, suppliers: drawSuppliers }[view] || (() => {}))();
  if (!keep) window.scrollTo(0, 0);
}
function mainBack() { go(mainView === "detail" || mainView === "supplier" ? "home" : mainView); }
for (const a of document.querySelectorAll("#mNav [data-go]")) a.onclick = () => a.dataset.go === "guide" ? openGuide() : go(a.dataset.go);
$("mPlus").onclick = () => { $("mAdd").hidden = false; };
$("mAdd").onclick = e => { if (e.target === $("mAdd")) $("mAdd").hidden = true; };
for (const b of document.querySelectorAll("#mAdd [data-kind]")) b.onclick = () => { $("mAdd").hidden = true; $("mainView").hidden = true; $("mNav").hidden = true; openForm(b.dataset.kind); };

function ago() {
  if (!snap?.at) return "Not updated from the Mac yet";
  const mins = Math.round((Date.now() - new Date(snap.at)) / 60000);
  return "Updated from Mac " + (mins < 2 ? "just now" : mins < 60 ? `${mins} min ago` : mins < 1440 ? `${Math.round(mins / 60)} hours ago` : `${Math.round(mins / 1440)} days ago`);
}

function kharchaRow(e) {
  const pic = e.pics?.bill_photo || e.pics?.item_photo;
  return h("button", { class: "krow", onclick: () => drawDetail(e) },
    pic ? h("img", { class: "thumb", src: "data:image/jpeg;base64," + pic, alt: "" }) : h("span", { class: "thumb none" }),
    h("span", { class: "kmid" }, h("b", {}, e.item || "—"), h("small", {}, [shortDate(e.date), e.vendor].filter(Boolean).join(" · "))),
    h("span", { class: "kend" }, h("b", {}, e.status === "Price later" ? "Price later" : rupees(e.amount)), chipFor(e.status)));
}

function drawHome() {
  const info = store.get();
  $("mWho").textContent = info.who || "Dariyav";
  $("mAgo").textContent = ago();
  $("mPay").textContent = rupees(snap?.to_pay);
  const owing = snap ? snap.suppliers.filter(s => s.owe > 0).length : 0;
  $("mPaySub").textContent = snap ? `${owing} supplier${owing === 1 ? "" : "s"}` : "Open the Mac app once";
  $("mMonth").textContent = rupees(snap?.month?.kharcha);
  $("mMonthName").textContent = `Kharcha in ${snap?.month?.name || "this month"}`;
  $("mGot").textContent = rupees(snap?.month?.received);
  const waitingCount = entries.filter(e => !decided.get()[e.id]).length;
  $("mApproveBig").hidden = !waitingCount;
  $("mApproveText").textContent = `${waitingCount} entr${waitingCount === 1 ? "y" : "ies"} to approve`;
  const names = [...new Set(entries.map(e => snap?.people?.[e.from] || e.by).filter(Boolean))].slice(0, 3);
  $("mApproveFrom").textContent = names.length ? "From " + names.join(", ") : "";
  $("mLatest").replaceChildren(...(snap?.kharcha || []).slice(0, 3).map(kharchaRow));
}

let filter = "all";
function drawKharcha() {
  const q = $("mSearch").value.trim().toLowerCase();
  const rows = (snap?.kharcha || []).filter(e =>
    (filter === "all" || (filter === "unpaid" && ["Unpaid", "Part paid"].includes(e.status)) || (filter === "later" && e.status === "Price later")) &&
    (!q || `${e.item} ${e.vendor} ${e.site}`.toLowerCase().includes(q)));
  $("mKList").replaceChildren(...(rows.length ? rows.slice(0, 200).map(kharchaRow) : [h("p", { class: "empty" }, snap ? "Nothing here." : "Open the Mac app once so this phone gets your hisaab.")]));
  for (const b of document.querySelectorAll("#mSeg button")) b.classList.toggle("on", b.dataset.f === filter);
}
$("mSearch").oninput = drawKharcha;
for (const b of document.querySelectorAll("#mSeg button")) b.onclick = () => { filter = b.dataset.f; drawKharcha(); };

function kv(k, v) { return v ? h("div", { class: "kv" }, h("span", {}, k), h("b", {}, v)) : null; }
function drawDetail(e) {
  go("detail");
  const pics = ["bill_photo", "item_photo", "extra_photo"].map((s, i) => {
    const p = e.pics?.[s];
    return h("figure", {}, p ? h("img", { src: "data:image/jpeg;base64," + p, alt: "" }) : h("span", { class: "nopic" }),
      h("figcaption", {}, ["Bill", "Maal photo", "Parchi"][i]));
  });
  const pct = e.amount ? Math.min(100, Math.round(100 * e.paid / e.amount)) : 0;
  $("mDetailBody").replaceChildren(
    h("div", { class: "dhead" }, h("div", {}, h("h1", {}, e.item || "—"), h("p", {}, [shortDate(e.date), e.site].filter(Boolean).join(" · "))),
      h("b", { class: "damt" }, e.status === "Price later" ? "Price later" : rupees(e.amount))),
    h("div", { class: "pics" }, pics),
    h("p", { class: "hint", style: "margin:-6px 0 0" }, "Small copies. The full photos are on the Mac."),
    h("div", { class: "card", style: "padding:6px 18px" }, kv("Supplier", e.vendor), kv("Quantity", [e.qty, e.unit].filter(Boolean).join(" ")),
      kv("Rate", e.rate ? rupees(e.rate) + (e.unit ? " / " + e.unit : "") : ""), kv("Site", e.site), kv("Remarks", e.notes)),
    e.status === "Price later" ? null : h("div", { class: "card" },
      h("div", { class: "split" }, h("span", { class: "okc" }, "Paid " + rupees(e.paid)), h("span", { class: "badc" }, "Left " + rupees(e.left))),
      h("div", { class: "bar" }, h("i", { style: `width:${pct}%` }))),
    e.left > 0 && e.vendor ? h("button", { class: "go gold", onclick: () => payTo(e.vendor, e.left) }, "Record payment") : null,
    h("p", { class: "foot" }, "Edit and delete stay on the Mac."));
}
function payTo(vendor, amount) {
  $("mainView").hidden = true; $("mNav").hidden = true;
  openForm("payment");
  $("payee").value = vendor;
  $("amount").value = Math.round(amount);
}

function drawApprove() {
  const d = decided.get();
  $("mStale").hidden = !snap?.at || Date.now() - new Date(snap.at) < 86400000;
  $("mStale").textContent = ago() + ". Totals may be old.";
  $("mApproveCount").textContent = entries.length ? `${entries.filter(e => !d[e.id]).length} waiting · they count only after you approve` : "Nothing waiting.";
  $("mApproveList").replaceChildren(...entries.map(e => {
    const who = snap?.people?.[e.from] || e.by || "Site phone";
    const type = KINDS[e.type]?.title || "Kharcha";
    const pics = Object.values(e.photos || {}).slice(0, 3).map(p => h("img", { src: "data:image/jpeg;base64," + p, alt: "" }));
    const done = d[e.id];
    const money = e.type === "maal" ? `${e.quantity || ""} ${e.unit || ""} · price later` : rupees(e.amount);
    return h("section", { class: "card acard" + (done ? " decided" : "") },
      h("div", { class: "ahead" }, h("span", { class: "av" }, who.slice(0, 2).toUpperCase()),
        h("span", { class: "kmid" }, h("b", {}, who), h("small", {}, [shortDate(e.date), siteName(e.site)].filter(Boolean).join(" · "))),
        h("span", { class: "chip c-blue" }, type)),
      pics.length ? h("div", { class: "apics" }, pics) : null,
      h("div", {}, h("b", { class: "aitem" }, e.item || "—"), h("p", { class: "asub" }, [e.vendor || e.gadi_no, money].filter(Boolean).join(" · ")),
        e.notes ? h("p", { class: "asub" }, e.notes) : null),
      done ? h("p", { class: "astate " + (done.action === "accept" ? "okc" : "badc") },
        done.action === "accept" ? "✓ Approved · the Mac will save it next time it's on" : "✕ Rejected · the Mac will remove it")
        : h("div", { class: "row" }, h("div", {}, h("button", { class: "plain", onclick: () => decide(e, "reject") }, "Reject")),
          h("div", { style: "flex:2" }, h("button", { class: "go gold", style: "margin-top:12px;height:48px", onclick: () => decide(e, "accept") }, "Approve"))));
  }));
}
function siteName(uid) { return (store.get()?.s || []).find(s => s[0] === uid)?.[1] || ""; }
async function decide(e, action) {
  if (action === "reject" && !confirm(`Reject “${e.item}”? It will not be added.`)) return;
  try {
    const a = await ask(store.get(), { op: "decide", id: e.id, action });
    if (!a.ok) return say("The mailbox refused. Update the Google script (see the Mac).");
  } catch { return say("No internet. Try again."); }
  decided.set(e.id, action);
  go("approve", true);
}

function drawSuppliers() {
  const rows = snap?.suppliers || [];
  $("mSupList").replaceChildren(...(rows.length ? rows.map(s => h("button", { class: "krow", onclick: () => drawSupplier(s) },
    h("span", { class: "av" }, s.name.slice(0, 2).toUpperCase()),
    h("span", { class: "kmid" }, h("b", {}, s.name), h("small", {}, s.note)),
    h("span", { class: "kend" }, h("b", { class: s.owe > 0 ? "badc" : "" }, s.owe > 0 ? rupees(s.owe) : "₹0"), h("small", {}, s.owe > 0 ? "to pay" : "settled"))))
    : [h("p", { class: "empty" }, "No suppliers yet.")]));
}
function drawSupplier(s) {
  go("supplier");
  const bills = (snap?.kharcha || []).filter(e => (e.vendor || "").toLowerCase() === s.name.toLowerCase());
  $("mSupBody").replaceChildren(
    h("h1", {}, s.name), h("p", { class: "sub" }, s.note),
    h("div", { class: "card owe" }, h("span", {}, "You owe"), h("b", { class: s.owe > 0 ? "badc" : "okc" }, rupees(s.owe)),
      h("small", {}, `Bought ${rupees(s.total)} · paid ${rupees(s.paid)}`)),
    s.owe > 0 ? h("button", { class: "go gold", onclick: () => payTo(s.name, s.owe) }, "Record payment") : null,
    h("h2", { style: "margin-top:22px" }, "Bills"),
    h("div", { class: "card", style: "padding:4px 18px" }, bills.length ? bills.map(kharchaRow) : h("p", { class: "empty" }, "No bills in the last 6 months.")));
}

$("mAddGuide").onclick = () => { $("mAdd").hidden = true; openGuide(); };
$("mGuide").onclick = () => openGuide();
function openGuide() {
  try { sessionStorage.setItem("siteledger", JSON.stringify({ rates: snap?.rates || {}, bought: snap?.bought || {} })); } catch { }
  go("guide");
  const frame = $("mGuideFrame");
  if (!frame.src) frame.src = "guide.html?in=app";
  else frame.contentWindow?.location.reload();
}
$("mGuideBack").onclick = () => go("home");
$("mLock").onclick = () => { keys = null; snap = null; entries = []; mainStart(); };
$("mApproveBig").onclick = () => go("approve");
$("mSeeAll").onclick = () => go("kharcha");
$("mDetailBack").onclick = () => go("kharcha");
$("mSupBack").onclick = () => go("suppliers");
