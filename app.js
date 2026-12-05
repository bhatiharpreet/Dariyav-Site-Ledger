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
    const open = indexedDB.open("dariyav", 1);
    open.onupgradeneeded = () => open.result.createObjectStore("out", { keyPath: "id" });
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
      const stop = new AbortController();
      const timer = setTimeout(() => stop.abort(), 90000);
      let answer;
      try {
        // a plain text body: Google's script cannot answer a "preflight" request
        const response = await fetch(info.m, { method: "POST", signal: stop.signal,
          body: JSON.stringify({ k: info.t, op: "add", id: item.id, text: item.text }) });
        answer = await response.json();
      } catch { return "offline"; }
      finally { clearTimeout(timer); }
      if (!answer.ok || answer.id !== item.id) return answer.error === "key" ? "key" : "refused";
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
        key: "Not sent: the phone code is old. Ask the office for a new code.",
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

function clearForm() {
  const site = $("site").value;
  $("form").reset();
  $("site").value = site;
  $("date").value = today();
  photos = {};
  for (const input of document.querySelectorAll(".photo input")) {
    input.parentElement.querySelector("img")?.remove();
    input.parentElement.querySelector("span").hidden = false;
  }
}

async function refresh() {
  waiting = await out("readonly", s => s.getAll()) || [];
  $("send").hidden = !waiting.length;
  $("send").textContent = `⬆ Send ${waiting.length} waiting entr${waiting.length === 1 ? "y" : "ies"}`;
  $("asFile").hidden = !(waiting.length && online());
  if (!waiting.length) $("sent").hidden = true;
}

function show() {
  const info = store.get();
  $("setup").hidden = !!info;
  $("app").hidden = !info;
  if (!info) return;
  options($("site"), info.s, "— No site —");
  options($("unit"), UNITS, "—");
  options($("paid_by"), PAID);
  clearForm();
  refresh().then(() => { if (waiting.length) uploadAndTell(); });
}

function tab(next) {
  kind = next;
  $("tabBuy").classList.toggle("on", kind === "expense");
  $("tabOwn").classList.toggle("on", kind === "personal");
  for (const part of document.querySelectorAll(".buy")) part.hidden = kind === "personal";
}

$("tabBuy").onclick = () => tab("expense");
$("tabOwn").onclick = () => tab("personal");

$("saveSetup").onclick = () => {
  try {
    const info = readCode($("code").value);
    store.set({ ...info, by: $("who").value.trim() });
    say("");
    show();
    navigator.storage?.persist?.();
  } catch { say("That code is not complete. Copy it again from the computer."); }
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
      label.querySelector("span").hidden = true;
      const image = document.createElement("img");
      image.src = "data:image/jpeg;base64," + data;
      label.append(image);
    } catch { say("That photo could not be read. Take it again."); }
  };
}

$("form").onsubmit = async event => {
  event.preventDefault();
  const info = store.get();
  const value = id => $(id).value.trim();
  const amount = value("amount").replace(/[,₹\s]/g, "");
  if (!value("item")) return say("Write what you bought.");
  if (!/^\d+(\.\d{1,2})?$/.test(amount) || Number(amount) <= 0) return say("Write the amount in numbers.");
  // the computer refuses a purchase without one of these, so ask here
  if (kind === "expense" && !value("vendor") && !value("gadi_no")) return say("Write the supplier's name or the gadi number.");
  const entry = { type: kind, by: info.by, date: value("date") || today(), item: value("item"), amount,
    paid_by: value("paid_by"), notes: value("notes"), photos };
  if (kind === "expense") for (const id of ["site", "size", "quantity", "unit", "vendor", "gadi_no"]) entry[id] = value(id);
  const button = event.submitter;
  if (button) button.disabled = true;
  try {
    const locked = await lock(entry, info);
    await out("readwrite", s => s.put({ ...locked, day: today() }));
    clearForm();
    await refresh();
    if (online()) uploadAndTell();  // not awaited: the next entry can be typed meanwhile
    else say("✅ Saved. Press Send when you have internet.");
  } catch { say("Could not save. Check the phone has free space."); }
  finally { if (button) button.disabled = false; }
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

if ("serviceWorker" in navigator) navigator.serviceWorker.register("sw.js");
show();
