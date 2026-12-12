"use strict";
// Send-only: entries are locked the moment they are saved and cannot be read back on the phone.
const UNITS = ["Number", "Kg", "Gram", "Quintal", "Ton", "Bags", "Sq.ft", "Sq.m", "Sq.yard", "CFT", "CUM", "Brass", "RFT", "Feet", "Metre", "Litre", "Coil", "Rods", "Trip", "Days", "Hours", "LS"];
const PAID = ["Not paid yet", "Cash", "UPI", "NEFT/RTGS", "Cheque"];
const SLOTS = ["bill_photo", "item_photo", "extra_photo"];
const $ = id => document.getElementById(id);
let kind = "expense", photos = {}, waiting = [];

const store = {
  get() { try { return JSON.parse(localStorage.getItem("setup")); } catch { return null; } },
  set(v) { localStorage.setItem("setup", JSON.stringify(v)); },
};

function database() {
  return new Promise((ok, no) => {
    const open = indexedDB.open("dariyav", 2);
    open.onupgradeneeded = () => {
      if (!open.result.objectStoreNames.contains("out")) open.result.createObjectStore("out", { keyPath: "id" });
      if (!open.result.objectStoreNames.contains("keep")) open.result.createObjectStore("keep");  // main phone: locked summary
    };
    open.onsuccess = () => ok(open.result);
    open.onerror = () => no(open.error);
  });
}
async function out(mode, action) {
  const db = await database();
  return new Promise((ok, no) => {
    const tx = db.transaction("out", mode);
    const request = action(tx.objectStore("out"));
    tx.oncomplete = () => { db.close(); ok(request && request.result); };
    tx.onerror = tx.onabort = () => { db.close(); no(tx.error); };
  });
}

const toB64 = buffer => {
  const bytes = new Uint8Array(buffer);
  let text = "";
  for (let i = 0; i < bytes.length; i += 32768) text += String.fromCharCode(...bytes.subarray(i, i + 32768));
  return btoa(text);
};
const fromB64 = text => Uint8Array.from(atob(text), c => c.charCodeAt(0));

function readCode(code) {
  const clean = code.replace(/\s+/g, "");
  if (!clean.startsWith("DSL1.")) throw new Error("bad code");
  const bytes = fromB64(clean.slice(5).replace(/-/g, "+").replace(/_/g, "/"));
  const info = JSON.parse(new TextDecoder().decode(bytes));
  if (!info.k || !info.f || !Array.isArray(info.s)) throw new Error("bad code");
  return info;
}

async function lock(entry, info) {
  const id = Array.from(crypto.getRandomValues(new Uint8Array(16)), b => b.toString(16).padStart(2, "0")).join("");
  const publicKey = await crypto.subtle.importKey("spki", fromB64(info.k), { name: "RSA-OAEP", hash: "SHA-256" }, false, ["encrypt"]);
  const raw = crypto.getRandomValues(new Uint8Array(32));
  const key = await crypto.subtle.importKey("raw", raw, "AES-GCM", false, ["encrypt"]);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const data = await crypto.subtle.encrypt({ name: "AES-GCM", iv, additionalData: new TextEncoder().encode(id) },
    key, new TextEncoder().encode(JSON.stringify(entry)));
  const wrapped = await crypto.subtle.encrypt({ name: "RSA-OAEP" }, publicKey, raw);
  return { id, text: JSON.stringify({ v: 1, id, f: info.f, k: toB64(wrapped), n: toB64(iv), d: toB64(data) }) };
}

// This phone's own number: a code stays with the first phone that uses it.
function device() {
  let id = localStorage.getItem("device");
  if (!id) {
    id = Array.from(crypto.getRandomValues(new Uint8Array(16)), b => b.toString(16).padStart(2, "0")).join("");
    localStorage.setItem("device", id);
  }
  return id;
}

async function ask(info, body) {
  const stop = new AbortController();
  const timer = setTimeout(() => stop.abort(), 90000);
  try {
    // a plain text body: Google's script cannot answer a "preflight" request
    const response = await fetch(info.m, { method: "POST", signal: stop.signal,
      body: JSON.stringify({ k: info.t, device: device(), ...body }) });
    return await response.json();
  } finally { clearTimeout(timer); }
}

const REFUSED = {
  key: "Not sent: this phone code is not known. Ask the office for your code.",
  used: "Not sent: this code is already used on another phone. Ask the office for your own.",
  blocked: "Not sent: the office has blocked this phone.",
};

// The Google mailbox, when the phone code has one. An entry leaves the phone only after
// the mailbox answers with its id.
const online = () => Boolean(store.get()?.m);
let sending = null;

function upload() {
  if (!sending) sending = uploadAll().finally(() => { sending = null; });
  return sending;
}

async function uploadAll() {
  const info = store.get();
  if (!info?.m) return "";
  for (;;) {
    const list = await out("readonly", s => s.getAll()) || [];
    if (!list.length) return "ok";
    for (const item of list) {
      let answer;
      try { answer = await ask(info, { op: "add", id: item.id, text: item.text }); }
      catch { return "offline"; }
      if (!answer.ok || answer.id !== item.id) return REFUSED[answer.error] ? answer.error : "refused";
      await out("readwrite", s => { s.delete(item.id); });
      await refresh();
    }
  }
}

async function uploadAndTell() {
  if (!online()) return;
  say("Sending…");
  const result = await upload();
  await refresh();
  say({ ok: "✅ Sent to the office.",
        offline: "Saved on this phone. It will be sent when you have internet and open this app.",
        ...REFUSED,
        refused: "Not sent. The entry is safe on this phone. Tell the office." }[result] || "");
}

async function shrink(file) {
  const url = URL.createObjectURL(file);
  try {
    const image = new Image();
    image.src = url;
    await image.decode();
    const scale = Math.min(1, 1600 / Math.max(image.naturalWidth, image.naturalHeight));
    const canvas = document.createElement("canvas");
    canvas.width = Math.round(image.naturalWidth * scale);
    canvas.height = Math.round(image.naturalHeight * scale);
    canvas.getContext("2d").drawImage(image, 0, 0, canvas.width, canvas.height);
    return canvas.toDataURL("image/jpeg", 0.78).split(",")[1];
  } finally { URL.revokeObjectURL(url); }
}

function say(text) {
  $("message").textContent = text;
  $("message").hidden = !text;
  if (text) window.scrollTo(0, 0);
}

function options(select, list, first) {
  select.replaceChildren();
  if (first !== undefined) select.add(new Option(first, ""));
  for (const item of list) select.add(Array.isArray(item) ? new Option(item[1], item[0]) : new Option(item, item));
}

function today() {
  const now = new Date();
  return new Date(now - now.getTimezoneOffset() * 60000).toISOString().slice(0, 10);
}

// ---------- the kinds of entry ----------
const KINDS = {
  maal: { title: "Maal aaya", item: "What came (name)", photos: ["Challan / bill", "Maal photo", "Kacchi parchi"],
          hint: "No price needed. The owner adds it from the supplier's monthly bill.", money: false, buy: true, site: true },
  expense: { title: "Kharcha", item: "What did you buy", photos: ["Bill", "Maal photo", "Kacchi parchi"],
             hint: "", money: true, buy: true, site: true },
  personal: { title: "Personal kharcha", item: "What was it for", photos: ["Bill", "Photo", "Extra"],
              hint: "", money: true, buy: false },
  payment: { title: "Supplier payment", who: "Paid to (supplier)", photos: ["Payment proof"],
             hint: "Money you gave a supplier for maal.", money: true, site: true, ref: true },
  thekedar: { title: "Thekedar payment", who: "Paid to (thekedar)", photos: ["Receipt / slip"],
              hint: "Money you gave a contractor or mistri.", money: true, site: true, ref: true },
  funds: { title: "Paisa aaya", who: "From (e.g. Dad)", photos: ["Screenshot / slip"],
           hint: "Money you received.", money: true, ref: true, mainOnly: true },
};
const MATERIALS = [["Sariya", "Kg"], ["Cement", "Bags"], ["Bajri", "Ton"], ["Reti", "Ton"], ["Gitti", "Ton"],
                   ["Eent", "Number"], ["Other", ""]];
const COMMON_UNITS = ["Bags", "Kg", "Ton", "Quintal", "Number", "Trip", "CFT", "Brass", "Litre", "Sq.ft", "RFT", "Feet"];

// What this phone sent: a short list for the person (item and date only), never the money.
const history = {
  get() { try { return JSON.parse(localStorage.getItem("sentLog")) || []; } catch { return []; } },
  add(item) { localStorage.setItem("sentLog", JSON.stringify([item, ...this.get()].slice(0, 15))); },
};

function fillChips() {
  const box = $("chips");
  box.replaceChildren();
  for (const [name, unit] of MATERIALS) {
    const b = document.createElement("button");
    b.type = "button";
    b.textContent = name;
    b.onclick = () => {
      for (const other of box.children) other.classList.toggle("on", other === b);
      if (name !== "Other") $("item").value = name;
      else { $("item").value = ""; $("item").focus(); }
      if (unit) $("unit").value = unit;
    };
    box.append(b);
  }
}

function clearForm() {
  const site = $("site").value || $("homeSite").value;
  $("form").reset();
  $("site").value = site;
  $("date").value = today();
  photos = {};
  for (const input of document.querySelectorAll(".photo input")) {
    const label = input.parentElement;
    label.querySelector("img")?.remove();
    label.classList.remove("has");
  }
  for (const b of $("chips").children) b.classList.remove("on");
}

function openForm(next) {
  kind = next;
  const k = KINDS[kind];
  $("title").textContent = k.title;
  $("itemLabel").textContent = k.item || "";
  $("itemBox").hidden = !k.item;
  $("hint").textContent = k.hint;
  $("hint").hidden = !k.hint;
  ["ph1", "ph2", "ph3"].forEach((id, i) => {
    $(id).querySelector("span").textContent = k.photos[i] || "";
    $(id).dataset.name = k.photos[i] || "";
    $(id).hidden = !k.photos[i];
  });
  $("photoLabel").textContent = k.photos.length > 1 ? "Photos (up to 3)" : "Photo";
  for (const part of document.querySelectorAll(".buy")) part.hidden = !k.buy;
  for (const part of document.querySelectorAll(".money")) part.hidden = !k.money;
  $("whoBox").hidden = !k.who;
  $("whoLabel").textContent = k.who || "";
  $("siteBox").hidden = !k.site;
  $("refBox").hidden = !k.ref;
  options($("paid_by"), kind === "funds" || k.who ? PAID.slice(1) : PAID);
  $("chips").parentElement.hidden = kind !== "maal";
  clearForm();
  $("home").hidden = true;
  $("entry").hidden = false;
  say("");
  window.scrollTo(0, 0);
}

function home() {
  $("entry").hidden = true;
  if (window.mainMode?.()) return mainBack();
  $("home").hidden = false;
  drawSent();
}

function drawSent() {
  const list = history.get();
  const waitingIds = new Set(waiting.map(w => w.id));
  $("sentCard").hidden = !list.length;
  $("sentList").replaceChildren(...list.map(e => {
    const row = document.createElement("div");
    row.className = "sent";
    const text = document.createElement("span");
    const b = document.createElement("b");
    b.textContent = e.what;
    const s = document.createElement("small");
    s.textContent = `${e.day} · ${KINDS[e.kind]?.title || ""}`;
    text.append(b, s);
    const chip = document.createElement("span");
    const queued = waitingIds.has(e.id);
    chip.className = "chip " + (queued ? "c-wait" : "c-ok");
    chip.textContent = queued ? "Not sent yet" : "Sent";
    row.append(text, chip);
    return row;
  }));
}

async function refresh() {
  waiting = await out("readonly", s => s.getAll()) || [];
  $("send").hidden = !waiting.length;
  $("send").textContent = `Send ${waiting.length} waiting entr${waiting.length === 1 ? "y" : "ies"}`;
  $("asFile").hidden = !(waiting.length && online());
  if (!waiting.length) $("sent").hidden = true;
  drawSent();
}

function show() {
  const info = store.get();
  $("setup").hidden = !!info;
  $("home").hidden = !info || !!info.main;
  $("entry").hidden = true;
  if (!info) return;
  for (const b of document.querySelectorAll("[data-mainonly]")) b.hidden = !info.main;
  $("me").textContent = info.who || "Dariyav";
  options($("site"), info.s, "— No site —");
  options($("homeSite"), info.s, "— Site —");
  const lastSite = localStorage.getItem("site") || "";
  $("homeSite").value = lastSite;
  options($("unit"), [...COMMON_UNITS, ...UNITS.filter(u => !COMMON_UNITS.includes(u))], "—");
  options($("paid_by"), PAID);
  fillChips();
  refresh().then(() => { if (waiting.length) uploadAndTell(); });
  if (info.main) mainStart();
  else checkMain(info);
}

// The office may make this phone the main phone after it was set up.
let checkedMain = false;
async function checkMain(info) {
  if (checkedMain || !info.m) return;
  checkedMain = true;
  try {
    const answer = await ask(info, { op: "join" });
    if (answer.ok && answer.main === true) { store.set({ ...info, main: 1 }); show(); }
  } catch { /* offline: try next time */ }
}

$("homeSite").onchange = () => localStorage.setItem("site", $("homeSite").value);
for (const b of document.querySelectorAll("[data-kind]")) b.onclick = () => openForm(b.dataset.kind);
$("back").onclick = home;

$("saveSetup").onclick = async () => {
  let info;
  try { info = readCode($("code").value); }
  catch { return say("That code is not complete. Copy it again from the computer."); }
  if (!info.t || !info.who) return say("This is an old code. Ask the office for your own code.");
  navigator.storage?.persist?.();
  let answer = null;
  try { answer = await ask(info, { op: "join" }); } catch { /* no internet: joins with the first entry */ }
  if (answer && !answer.ok && REFUSED[answer.error]) return say(REFUSED[answer.error].replace("Not sent: ", ""));
  store.set({ ...info, by: info.who, ...(answer?.main ? { main: 1 } : {}) });
  show();
  say(answer?.ok ? `✅ Joined as ${info.who}.` : "");
};

$("reset").onclick = () => {
  if (!confirm("Enter a new phone code? Waiting entries are kept.")) return;
  localStorage.removeItem("setup");
  show();
};

for (const input of document.querySelectorAll(".photo input")) {
  input.onchange = async () => {
    const file = input.files[0];
    if (!file) return;
    try {
      const data = await shrink(file);
      photos[input.dataset.slot] = data;
      const label = input.parentElement;
      label.querySelector("img")?.remove();
      const image = document.createElement("img");
      image.src = "data:image/jpeg;base64," + data;
      image.alt = "";
      label.append(image);
      label.classList.add("has");
    } catch { say("That photo could not be read. Take it again."); }
  };
}

$("form").onsubmit = async event => {
  event.preventDefault();
  const info = store.get();
  const k = KINDS[kind];
  const value = id => $(id).value.trim();
  const amount = value("amount").replace(/[,₹\s]/g, "");
  if (k.item && !value("item")) return say(kind === "maal" ? "Choose or write what came." : "Write what it was.");
  if (k.who && !value("payee")) return say("Write who the money was " + (kind === "funds" ? "from." : "given to."));
  if (k.money && (!/^\d+(\.\d{1,2})?$/.test(amount) || Number(amount) <= 0)) return say("Write the amount in numbers.");
  if (kind === "maal" && !/^\d+(\.\d+)?$/.test(value("quantity").replace(/,/g, ""))) return say("Write how much came, in numbers.");
  // the computer refuses a purchase without one of these, so ask here
  if (k.buy && !value("vendor") && !value("gadi_no")) return say("Write the supplier's name or the gadi number.");
  if (!Object.keys(photos).length && !confirm("No photo added. Send without a photo?")) return;
  const entry = { type: kind, by: info.by, date: value("date") || today(), item: value("item"),
    notes: value("notes"), photos };
  if (k.money) { entry.amount = amount; entry.paid_by = value("paid_by"); }
  if (k.buy) for (const id of ["site", "size", "quantity", "unit", "vendor", "gadi_no"]) entry[id] = value(id);
  if (k.who) { entry.vendor = value("payee"); entry.item = `${k.title}: ${entry.vendor}`; }
  if (k.site) entry.site = value("site");
  if (k.ref) entry.reference = value("reference");
  if (kind === "maal") entry.quantity = entry.quantity.replace(/,/g, "");
  const button = $("save");
  button.disabled = true;
  try {
    const locked = await lock(entry, info);
    await out("readwrite", s => s.put({ ...locked, day: today() }));
    const qty = kind === "maal" ? ` · ${entry.quantity} ${entry.unit}`.trimEnd() : k.who ? ` · ₹${entry.amount}` : "";
    history.add({ id: locked.id, kind, what: entry.item + qty, day: new Date().toLocaleDateString("en-IN", { day: "numeric", month: "short" }) });
    home();
    await refresh();
    if (online()) uploadAndTell();  // not awaited: the next entry can be typed meanwhile
    else say("✅ Saved. Press Send when you have internet.");
  } catch { say("Could not save. Check the phone has free space."); }
  finally { button.disabled = false; }
};

// .txt so that both iPhone and Android allow it in the share menu
const filesToSend = () => waiting.map(w => new File([w.text], `dariyav_${w.day}_${w.id.slice(0, 8)}.txt`, { type: "text/plain" }));

async function sendFiles() {
  const files = filesToSend();
  if (navigator.canShare?.({ files })) {
    try {
      await navigator.share({ files });
    } catch (error) {
      if (error.name !== "AbortError") say("Sharing did not work. Try again.");
      return;
    }
  } else {
    for (const file of files) {
      const link = document.createElement("a");
      link.href = URL.createObjectURL(file);
      link.download = file.name;
      link.click();
    }
  }
  $("sent").hidden = false;
  say("Did the files reach the office? Only then press Yes.");
}

$("send").onclick = () => online() ? uploadAndTell() : sendFiles();
$("asFile").onclick = sendFiles;
const retry = () => { if (!document.hidden && waiting.length && online()) uploadAndTell(); };
addEventListener("online", retry);
document.addEventListener("visibilitychange", retry);

$("sent").onclick = async () => {
  const ids = waiting.map(w => w.id);
  await out("readwrite", s => { ids.forEach(id => s.delete(id)); });
  await refresh();
  say("Done.");
};

// Check for a new release on launch and when returning to this app.
if ("serviceWorker" in navigator) {
  let hadController = Boolean(navigator.serviceWorker.controller);
  navigator.serviceWorker.addEventListener("controllerchange", () => {
    if (hadController && $("updateNotice")) $("updateNotice").hidden = false;
    hadController = true;
  });
  navigator.serviceWorker.register("sw.js", { updateViaCache: "none" }).then(reg => {
    const check = () => reg.update().catch(() => {});
    check();
    addEventListener("online", check);
    document.addEventListener("visibilitychange", () => { if (!document.hidden) check(); });
  }).catch(() => {});
}
addEventListener("DOMContentLoaded", show);  // after main.js has loaded
