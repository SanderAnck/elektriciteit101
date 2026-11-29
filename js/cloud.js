// Central storage in a Google Sheet through a small Apps Script web app
// (see google/Code.gs and google/KOPPELING.md, script version 5).
//
// Every pupil has an own Chromebook. The pupil chooses the class and types a
// name once; after that the results go to the sheet by themselves, per class.
// No login and no codes for pupils: the Chromebook only knows the web app
// address and the device code (both come with the koppellink).

import { db } from './db.js';
import { getSettings, saveSettings } from './store.js';
import { LESSONS } from './lessons/lessons.js';

export const MIN_VERSION = 5;

/** Connected = linked to the Google script. */
export const isConnected = (s) => Boolean(s.cloudUrl && s.cloudCode && s.cloudEpoch);

export function checkUrl(url) {
  return /^https:\/\/script\.google(usercontent)?\.com\//.test(url);
}

const OLD_SCRIPT = 'Je Google-script is een oudere versie. Plak de nieuwe code uit google/Code.gs in Apps Script en kies Implementeren > Implementaties beheren > Nieuwe versie (zie de handleiding).';

async function rawPost(url, body) {
  // text/plain avoids a CORS preflight, which Apps Script does not answer.
  let res;
  try {
    res = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'text/plain;charset=utf-8' }, body: JSON.stringify(body), redirect: 'follow' });
  } catch {
    // Google answers without CORS headers when it wants a login: the web app is not open to everyone.
    throw new Error(navigator.onLine
      ? 'Google gaf geen toegang. Controleer bij Implementeren: "Uitvoeren als: Ik" en "Wie heeft toegang: Iedereen" (niet "Iedereen met een Google-account"). Open het adres ook eens in een nieuw tabblad: je moet "Het Stroomkringen-script (versie 5) werkt" zien.'
      : 'Geen internetverbinding.');
  }
  if (!res.ok) throw new Error(`De server antwoordde niet (${res.status}).`);
  return res.json().catch(() => { throw new Error('Onverwacht antwoord. Is de web-app goed geïmplementeerd (toegang: iedereen)?'); });
}

async function post(url, body) {
  const data = await rawPost(url, body);
  if (!data.ok) throw new Error(data.error || 'Er ging iets mis.');
  return data;
}

const emit = (name, detail) => window.dispatchEvent(new CustomEvent(`stroomkringen:${name}`, { detail }));

/** Remove all pupil data from this device (the settings stay). */
export async function wipeLocalData() {
  for (const store of ['profiles', 'progress', 'drafts', 'circuits']) await db.clear(store);
}

async function removeLocalProfile(id) {
  for (const r of await db.getAll('progress')) if (r.profileId === id) await db.delete('progress', r.id);
  for (const d of await db.getAll('drafts')) if (d.id.startsWith(`${id}:`)) await db.delete('drafts', d.id);
  for (const c of await db.getAll('circuits')) if (c.profileId === id) await db.delete('circuits', c.id);
  await db.delete('profiles', id);
}

/** The teacher wiped the sheet (or the class is gone): start over on this device. */
async function startOver(newEpoch, reason) {
  await wipeLocalData();
  await saveSettings({ cloudEpoch: newEpoch || (await getSettings()).cloudEpoch, cloudKlas: null, currentProfile: null, cloudOps: [], cloudDirty: false, cloudError: null });
  emit('reset', { reason });
}

class ResetError extends Error {}

/** A request from this device (device code + epoch). */
async function ask(action, extra = {}) {
  const s = await getSettings();
  if (!isConnected(s)) throw new Error('Dit toestel is niet gekoppeld.');
  const data = await rawPost(s.cloudUrl, { action, toestelcode: s.cloudCode, epoch: s.cloudEpoch, ...extra });
  if (data.reset) {
    await startOver(data.epoch, 'wipe');
    throw new ResetError('De leerkracht heeft alle gegevens gewist.');
  }
  if (!data.ok) {
    const err = new Error(data.error || 'Er ging iets mis.');
    err.gone = Boolean(data.gone);
    err.klasGone = Boolean(data.klasGone);
    throw err;
  }
  return data;
}

/** Check the web app address and device code. Returns { version, epoch }. */
export async function testConnection(url, code) {
  if (!checkUrl(url)) throw new Error('Dit is geen adres van een Google Apps Script-web-app (https://script.google.com/…/exec).');
  const res = await post(url, { action: 'ping', toestelcode: code });
  if (!(res.version >= MIN_VERSION)) throw new Error(OLD_SCRIPT);
  return res;
}

/** The pupil of this Chromebook (one per device). */
async function me() {
  const s = await getSettings();
  return s.currentProfile ? (await db.get('profiles', s.currentProfile)) || null : null;
}

/** Profiles from before version 5 carry a token: they are already in the sheet. */
const registered = (p) => Boolean(p && (p.registered || p.token));

/** Connected but the pupil has no class (or no name) yet: show the welcome screen. */
export const needsSetup = (profile, s) => !profile || (isConnected(s) && !profile.klasId);

/**
 * Link this device to the sheet. The pupil on this device and the stars go
 * along to the sheet. With klasId the pupil is placed in that class at once.
 */
export async function connect({ url, code, deviceName, klasId = null }) {
  const res = await testConnection(url, code);
  const s = await getSettings();
  const same = s.cloudUrl === url && s.cloudCode === code && s.cloudEpoch === res.epoch;
  if (!same) {
    // A new sheet: keep the pupil of this device and send everything again.
    const p = await me();
    for (const o of await db.getAll('profiles')) if (o.id !== p?.id) await removeLocalProfile(o.id);
    if (p) {
      const { token, ...rest } = p;
      await db.put('profiles', { ...rest, klasId: null, registered: false });
      for (const r of await db.getAll('progress')) if (r.profileId === p.id && r.done) await db.put('progress', { ...r, pending: true });
    }
  }
  await saveSettings({
    cloudUrl: url, cloudCode: code, cloudEpoch: res.epoch, deviceName: deviceName || s.deviceName || 'Chromebook',
    ...(same ? {} : { cloudKlas: null, cloudOps: [], cloudDirty: true, cloudLastSync: null }),
    cloudError: null,
  });
  const p = await me();
  if (klasId && !p?.klasId) {
    const klas = (await listClasses()).find((c) => c.id === klasId);
    if (klas) {
      await saveSettings({ cloudKlas: klasInfo(klas) });
      if (p) await db.put('profiles', { ...p, klasId: klas.id, registered: false });
    }
  }
  if (p) syncNow();
}

/** Unlink this device. The pupil and the stars stay here; in the sheet everything stays too. */
export async function disconnect() {
  const p = await me();
  if (p) await db.put('profiles', { ...p, registered: false, token: undefined });
  await saveSettings({ cloudUrl: '', cloudCode: '', cloudEpoch: null, cloudKlas: null, cloudOps: [], cloudDirty: false, cloudLastSync: null, cloudError: null });
  teacherCode = null;
}

const klasInfo = (k) => ({ id: k.id, name: k.name, unlockAll: Boolean(k.unlockAll) });

// ---------- Class and pupil ----------

export async function listClasses() {
  return (await ask('classes')).classes || [];
}

/** The welcome screen: name, icon and (when connected) the class. Made once per Chromebook. */
export async function setupPupil({ name, icon, klas = null }) {
  if (klas) await saveSettings({ cloudKlas: klasInfo(klas) });
  const s = await getSettings();
  const p = await me();
  const clean = name.trim().slice(0, 20);
  if (p) {
    await db.put('profiles', { ...p, name: clean, icon, klasId: s.cloudKlas?.id || p.klasId || null, registered: false });
  } else {
    const id = `u${Date.now().toString(36)}${Math.random().toString(36).slice(2, 5)}`;
    await db.put('profiles', { id, name: clean, icon, klasId: s.cloudKlas?.id || null, createdAt: new Date().toISOString() });
    await saveSettings({ currentProfile: id });
  }
  if (isConnected(s)) {
    await saveSettings({ cloudDirty: true });
    syncNow();
  }
  return me();
}

// The sheet uses the lesson number that pupils see in the app (nr), not the internal id.
const nrOf = (id) => LESSONS.find((l) => l.id === Number(id))?.nr ?? Number(id);
/** A row from the sheet: by title (also right for rows from before 0.9.1), else by number. */
const idOfRow = (r) => (LESSONS.find((l) => r.title && l.title === r.title) || LESSONS.find((l) => l.nr === Number(r.lessonId)))?.id;

/** A row written before 0.9.1, with the internal id instead of the lesson number. */
const oldNumber = (r) => {
  const l = r.title && LESSONS.find((x) => x.title === r.title);
  return Boolean(l && Number(r.lessonId) !== l.nr);
};

/** Correct the sheet: clear this pupil's rows and send all results again with the right numbers. */
async function renumber(profileId) {
  for (const r of await db.getAll('progress')) if (r.profileId === profileId && r.done) await db.put('progress', { ...r, pending: true });
  const s = await getSettings();
  await saveSettings({ cloudDirty: true, cloudOps: [...(s.cloudOps || []), { op: 'reset', profileId }] });
  await syncNow();
}

/** Make the local copy equal to the sheet, but keep results that were not sent yet. */
async function replaceProgress(profileId, rows) {
  let changedAny = false;
  const central = new Map();
  for (const r of rows) {
    const lessonId = idOfRow(r);
    if (lessonId !== undefined) central.set(lessonId, { ...r, lessonId });
  }
  for (const old of await db.getAll('progress')) {
    if (old.profileId !== profileId || old.pending) continue;
    if (!central.has(Number(old.lessonId))) { await db.delete('progress', old.id); changedAny = true; }
  }
  for (const r of central.values()) {
    const id = `${profileId}:${r.lessonId}`;
    const old = await db.get('progress', id);
    if (old?.pending) continue;
    if (old?.done && old.stars === (r.stars || 0)) continue;
    await db.put('progress', { id, profileId, lessonId: Number(r.lessonId), done: true, stars: r.stars || 0, fails: r.fails || 0, hints: r.hints || 0, doneAt: r.doneAt || new Date().toISOString() });
    changedAny = true;
  }
  return changedAny;
}

/** Profiles from older versions that are not the pupil of this device go away once sent. */
async function pruneOthers() {
  const s = await getSettings();
  if (!isConnected(s) || s.cloudDirty) return;
  for (const p of await db.getAll('profiles')) if (p.id !== s.currentProfile) await removeLocalProfile(p.id);
}

/** The class is gone before the pupil was in the sheet: choose the class again, keep the stars. */
async function classMissing() {
  const p = await me();
  if (p) await db.put('profiles', { ...p, klasId: null, registered: false });
  await saveSettings({ cloudKlas: null });
  emit('reset', { reason: 'class' });
}

// ---------- Sending ----------

let sending = null;

/** Send what is waiting on this device. Returns true when sent. */
export function syncNow() {
  if (!sending) sending = doSync().finally(() => { sending = null; });
  return sending;
}

async function doSync() {
  const s = await getSettings();
  if (!isConnected(s)) return false;
  try {
    // First time: put the pupil in the sheet (in the chosen class).
    const pupil = await me();
    if (pupil?.klasId && !registered(pupil)) {
      try {
        await ask('register', { id: pupil.id, klasId: pupil.klasId, name: pupil.name, icon: pupil.icon, deviceName: s.deviceName || 'Chromebook' });
      } catch (err) {
        if (err.klasGone) { await classMissing(); return false; }
        throw err;
      }
      const now = await db.get('profiles', pupil.id);
      if (now && now.name === pupil.name && now.icon === pupil.icon && now.klasId === pupil.klasId) await db.put('profiles', { ...now, registered: true });
    }
    const profiles = (await db.getAll('profiles')).filter(registered);
    const known = new Set(profiles.map((p) => p.id));
    const pending = (await db.getAll('progress')).filter((r) => r.done && r.pending && known.has(r.profileId));
    const title = (id) => LESSONS.find((l) => l.id === id)?.title || '';
    const ops = s.cloudOps || [];
    const res = await ask('sync', {
      deviceName: s.deviceName || 'Chromebook',
      klasId: s.cloudKlas?.id || undefined,
      ops,
      pupils: profiles.map((p) => ({ id: p.id })),
      progress: pending.map((r) => ({ profileId: r.profileId, lessonId: nrOf(r.lessonId), title: title(r.lessonId), stars: r.stars, fails: r.fails, hints: r.hints, doneAt: r.doneAt })),
    });
    // Results saved again while we were sending stay pending.
    for (const r of pending) {
      const now = await db.get('progress', r.id);
      if (now && now.doneAt === r.doneAt) await db.put('progress', { ...now, pending: false });
    }
    const after = await getSettings();
    const mine = await me();
    const waiting = (await db.getAll('progress')).some((r) => r.pending) || Boolean(mine?.klasId && !registered(mine));
    await saveSettings({ cloudOps: (after.cloudOps || []).slice(ops.length), cloudDirty: (after.cloudOps || []).length > ops.length || waiting, cloudLastSync: new Date().toISOString(), cloudError: null });
    if (res.klas === null && s.cloudKlas) {
      await startOver(null, 'class');
      return true;
    }
    if (res.klas) await saveSettings({ cloudKlas: klasInfo(res.klas) });
    for (const id of res.gone || []) {
      await removeLocalProfile(id);
      if ((await getSettings()).currentProfile === id) {
        await saveSettings({ currentProfile: null });
        emit('gone', { id });
      }
    }
    await pruneOthers();
    return true;
  } catch (err) {
    if (err instanceof ResetError) return false;
    await saveSettings({ cloudDirty: true, cloudError: err.message || 'Geen verbinding' });
    return false;
  }
}

let timer = null;

/** Something changed: send it soon (and again later if we are offline). */
export async function scheduleSync(change = null, delay = 1500) {
  const s = await getSettings();
  if (!isConnected(s)) return;
  const ops = change?.op ? (change.profileIds || []).map((profileId) => ({ op: change.op, profileId })) : [];
  await saveSettings({ cloudDirty: true, cloudOps: [...(s.cloudOps || []), ...ops] });
  clearTimeout(timer);
  timer = setTimeout(() => syncNow(), delay);
}

/** At start-up and when the connection returns: send what is still waiting. */
export function startAutoSync() {
  const retry = () => getSettings().then((s) => { if (isConnected(s) && s.cloudDirty && navigator.onLine) syncNow(); });
  retry();
  window.addEventListener('online', retry);
  setInterval(retry, 5 * 60 * 1000);
}

let lastPull = 0;

/**
 * Bring the local copy of this pupil up to date with the sheet: class
 * settings (lessons opened or locked by the teacher), a new name, resets.
 * Returns true when something changed.
 */
export async function pullProgress(profileId, { force = false } = {}) {
  const s = await getSettings();
  if (!isConnected(s) || !navigator.onLine) return false;
  if (!force && Date.now() - lastPull < 5000) return false;
  lastPull = Date.now();
  try {
    let p = await db.get('profiles', profileId);
    if (!p?.klasId) return false;
    if (s.cloudDirty || !registered(p)) await syncNow();
    if ((await getSettings()).currentProfile !== profileId) return true; // removed by the sync
    p = await db.get('profiles', profileId);
    if (!p?.klasId) return true; // class missing: choose again
    if (!registered(p)) return false; // still offline
    const res = await ask('profile', { id: profileId });
    if (!res.klas) {
      await startOver(null, 'class');
      return true;
    }
    let changed = false;
    const cur = (await getSettings()).cloudKlas;
    const klas = klasInfo(res.klas);
    if (!cur || cur.id !== klas.id || cur.name !== klas.name || cur.unlockAll !== klas.unlockAll) {
      await saveSettings({ cloudKlas: klas });
      changed = true;
    }
    const now = await db.get('profiles', profileId);
    if (now && (now.name !== res.pupil.name || now.klasId !== res.pupil.klasId)) {
      // Renamed or moved by the teacher.
      await db.put('profiles', { ...now, name: res.pupil.name, klasId: res.pupil.klasId });
      changed = true;
    }
    const rows = res.progress || [];
    changed = (await replaceProgress(profileId, rows)) || changed;
    if (rows.some(oldNumber)) await renumber(profileId);
    return changed;
  } catch (err) {
    if (err instanceof ResetError) return true;
    if (err.gone) {
      await removeLocalProfile(profileId);
      await saveSettings({ currentProfile: null });
      emit('gone', { id: profileId });
      return true;
    }
    return false;
  }
}

// ---------- Koppellink ----------

/** A link that connects another Chromebook in one click (optionally to one class). */
export function linkFor(s, klasId = null) {
  const o = { u: s.cloudUrl, c: s.cloudCode };
  if (klasId) o.k = klasId;
  const payload = btoa(unescape(encodeURIComponent(JSON.stringify(o))));
  return `${location.origin}${location.pathname}#/koppel/${payload}`;
}

export function parseLink(param) {
  try {
    const o = JSON.parse(decodeURIComponent(escape(atob(param))));
    if (o && checkUrl(o.u) && o.c) return { url: o.u, code: o.c, klasId: o.k || null };
  } catch { /* fall through */ }
  return null;
}

// ---------- Teacher (LEERKRACHTCODE, only kept in memory) ----------

let teacherCode = null;

export const teacherLoggedIn = () => Boolean(teacherCode);
export const teacherLogout = () => { teacherCode = null; };

export async function teacherLogin(code) {
  const s = await getSettings();
  const res = await post(s.cloudUrl, { action: 'teacherPing', leerkrachtcode: code });
  if (!(res.version >= MIN_VERSION)) throw new Error(OLD_SCRIPT);
  teacherCode = code;
  return res;
}

/** Teacher actions: overview, addClass, updateClass, deleteClass, renamePupil, resetPupil, deletePupil, wipe. */
export async function teacher(action, extra = {}) {
  const s = await getSettings();
  if (!teacherCode) throw new Error('Log eerst in met de leerkrachtcode.');
  const res = await post(s.cloudUrl, { action, leerkrachtcode: teacherCode, ...extra });
  // After a wipe this device starts over too.
  if (res.epoch && res.epoch !== s.cloudEpoch) await startOver(res.epoch, 'wipe');
  return res;
}
