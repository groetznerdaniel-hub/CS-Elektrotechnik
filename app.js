"use strict";
/* ==========================================================================
   CS Elektrotechnik – Arbeitszeiterfassung (Online-Version)
   Vanilla JS + Supabase (Auth, Postgres mit RLS, Storage).
   Sicherheit kommt aus der Datenbank (Row Level Security), die Oberfläche
   blendet Funktionen nur zusätzlich rollenabhängig ein/aus.
   ========================================================================== */

const ACTIVITIES = [
  "Verteilung auflegen", "Schlitzen", "Kabel ziehen", "Dosen setzen",
  "Schalter/Steckdosen montieren", "Leuchten montieren", "Zählerschrank",
  "Fehlersuche", "Prüfung/Messung", "Kundentermin", "Baustellenbesprechung",
  "Material holen", "Fahrt", "Büro/Verwaltung", "Krank", "Urlaub",
  "Feiertag", "Sonstiges",
];

const ROLE_LABELS = {
  employee: "Mitarbeiter",
  admin: "App-Admin",
  developer: "Entwickler-Admin",
};

const MONTH_STATUS_LABELS = {
  open: "offen",
  submitted: "eingereicht",
  approved: "freigegeben",
  locked: "gesperrt",
  paid: "ausbezahlt",
};

const state = {
  sb: null,
  user: null,
  profile: null,
  profiles: [],
  entries: [],
  payouts: [],
  rates: [],
  closures: [],
  queue: [],
  selectedEmployeeId: null,
  mfaFactorId: null,
  mfaMode: null, // 'enroll' | 'challenge'
  developerLoginRecorded: false,
};

const $ = (id) => document.getElementById(id);
const isAdminOrDev = () =>
  state.profile && (state.profile.role === "admin" || state.profile.role === "developer");
const isDeveloper = () => state.profile && state.profile.role === "developer";

function esc(value) {
  return String(value ?? "")
    .replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;").replaceAll("'", "&#39;");
}

function fmtEuro(value) {
  return new Intl.NumberFormat("de-DE", { style: "currency", currency: "EUR" })
    .format(Number(value) || 0);
}
function fmtHours(value) {
  return `${(Number(value) || 0).toLocaleString("de-DE", { maximumFractionDigits: 2 })} Std.`;
}
function fmtDate(isoDate) {
  if (!isoDate) return "";
  const [y, m, d] = String(isoDate).slice(0, 10).split("-");
  return `${d}.${m}.${y}`;
}
function fmtTime(t) { return t ? String(t).slice(0, 5) : ""; }
function todayIso() {
  const now = new Date();
  const local = new Date(now.getTime() - now.getTimezoneOffset() * 60000);
  return local.toISOString().slice(0, 10);
}
function currentMonthValue() { return todayIso().slice(0, 7); }
function setMessage(id, text, kind = "") {
  const el = $(id);
  el.textContent = text || "";
  el.className = `message ${kind}`;
}
function profileName(id) {
  const p = state.profiles.find((x) => x.id === id);
  return p ? (p.name || p.email || id) : id;
}

/* --------------------------------------------------------------------------
   IndexedDB-Warteschlange für Offline-Einträge (inkl. Foto-Blob)
   -------------------------------------------------------------------------- */
const QueueDB = {
  dbPromise: null,
  open() {
    if (!this.dbPromise) {
      this.dbPromise = new Promise((resolve, reject) => {
        const req = indexedDB.open("cs-zeiterfassung", 1);
        req.onupgradeneeded = () => {
          req.result.createObjectStore("queue", { keyPath: "id" });
        };
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(req.error);
      });
    }
    return this.dbPromise;
  },
  async tx(mode, fn) {
    const db = await this.open();
    return new Promise((resolve, reject) => {
      const transaction = db.transaction("queue", mode);
      const store = transaction.objectStore("queue");
      const result = fn(store);
      transaction.oncomplete = () => resolve(result && result.result);
      transaction.onerror = () => reject(transaction.error);
    });
  },
  async add(item) { await this.tx("readwrite", (s) => s.put(item)); },
  async remove(id) { await this.tx("readwrite", (s) => s.delete(id)); },
  async all() {
    const db = await this.open();
    return new Promise((resolve, reject) => {
      const req = db.transaction("queue", "readonly").objectStore("queue").getAll();
      req.onsuccess = () => resolve(req.result || []);
      req.onerror = () => reject(req.error);
    });
  },
};

/* --------------------------------------------------------------------------
   Start / Auth
   -------------------------------------------------------------------------- */
function configReady() {
  const cfg = window.APP_CONFIG || {};
  return cfg.SUPABASE_URL && cfg.SUPABASE_ANON_KEY
    && !cfg.SUPABASE_URL.includes("DEIN-")
    && !cfg.SUPABASE_ANON_KEY.includes("DEIN-");
}

function showView(name) {
  for (const v of ["setup", "login", "mfa", "app"]) {
    $(`view-${v}`).classList.toggle("hidden", v !== name);
  }
  $("header-user").classList.toggle("hidden", name !== "app");
}

async function init() {
  registerServiceWorker();
  bindUi();
  if (!configReady() || !window.supabase) {
    showView("setup");
    return;
  }
  state.sb = window.supabase.createClient(
    window.APP_CONFIG.SUPABASE_URL,
    window.APP_CONFIG.SUPABASE_ANON_KEY
  );
  const { data } = await state.sb.auth.getSession();
  await handleSession(data.session);
  state.sb.auth.onAuthStateChange(async (event, session) => {
    if (event === "SIGNED_OUT") {
      state.user = null;
      state.profile = null;
      showView("login");
    } else if (event === "SIGNED_IN" && session && !state.profile) {
      await handleSession(session);
    }
  });
  window.addEventListener("online", () => { syncQueue(); });
}

function registerServiceWorker() {
  if ("serviceWorker" in navigator) {
    navigator.serviceWorker.register("sw.js").catch(() => { /* offline dann nur eingeschränkt */ });
  }
}

async function handleSession(session) {
  if (!session) {
    showView("login");
    return;
  }
  state.user = session.user;
  const { data: profile, error } = await state.sb
    .from("profiles").select("*").eq("id", session.user.id).single();
  if (error || !profile) {
    showView("login");
    setMessage("login-message",
      "Für dieses Konto ist noch kein Profil angelegt. Bitte den Admin bitten, " +
      "das Profil einzurichten (README.md, Schritt 4).", "error");
    await state.sb.auth.signOut();
    return;
  }
  if (!profile.active) {
    showView("login");
    setMessage("login-message", "Dieses Konto ist deaktiviert.", "error");
    await state.sb.auth.signOut();
    return;
  }
  state.profile = profile;

  // Entwickler-Admin: Zwei-Faktor ist Pflicht (Datenbank verlangt AAL2).
  if (profile.role === "developer") {
    const ok = await ensureDeveloperMfa();
    if (!ok) return; // MFA-Ansicht ist sichtbar
  }
  await enterApp();
}

async function ensureDeveloperMfa() {
  const { data: aal } = await state.sb.auth.mfa.getAuthenticatorAssuranceLevel();
  if (aal && aal.currentLevel === "aal2") return true;
  const { data: factors } = await state.sb.auth.mfa.listFactors();
  const totp = (factors && factors.totp || []).find((f) => f.status === "verified")
    || (factors && factors.totp || [])[0];
  showView("mfa");
  setMessage("mfa-message", "");
  if (totp && totp.status === "verified") {
    state.mfaMode = "challenge";
    state.mfaFactorId = totp.id;
    $("mfa-enroll").classList.add("hidden");
    $("mfa-challenge").classList.remove("hidden");
    $("mfa-title").textContent = "Zwei-Faktor-Anmeldung (Entwickler-Admin)";
  } else {
    await startMfaEnroll();
  }
  return false;
}

async function startMfaEnroll() {
  // Unfertige Faktoren aufräumen, damit die Einrichtung sauber neu startet.
  const { data: factors } = await state.sb.auth.mfa.listFactors();
  for (const f of (factors && factors.totp) || []) {
    if (f.status !== "verified") {
      await state.sb.auth.mfa.unenroll({ factorId: f.id });
    }
  }
  const { data, error } = await state.sb.auth.mfa.enroll({
    factorType: "totp",
    friendlyName: "CS Zeiterfassung",
  });
  if (error) {
    setMessage("mfa-message", `2FA-Einrichtung fehlgeschlagen: ${error.message}`, "error");
    return;
  }
  state.mfaMode = "enroll";
  state.mfaFactorId = data.id;
  $("mfa-challenge").classList.add("hidden");
  $("mfa-enroll").classList.remove("hidden");
  $("mfa-title").textContent = "Zwei-Faktor-Authentifizierung einrichten";
  // QR-Code kommt als SVG-Data-URI von Supabase.
  $("mfa-qr").innerHTML = `<img alt="QR-Code für Authenticator-App" src="${esc(data.totp.qr_code)}">`;
  $("mfa-secret").textContent = data.totp.secret;
  showView("mfa");
}

async function submitMfa(code) {
  const { data: challenge, error: challengeError } =
    await state.sb.auth.mfa.challenge({ factorId: state.mfaFactorId });
  if (challengeError) throw challengeError;
  const { error } = await state.sb.auth.mfa.verify({
    factorId: state.mfaFactorId,
    challengeId: challenge.id,
    code,
  });
  if (error) throw error;
}

// Sicherung: Erfolgreicher Entwickler-Admin-Login (nach 2FA) wird in der
// Datenbank festgehalten; Christoph bekommt dafür automatisch eine E-Mail
// (Edge Function notify-christoph, README Schritt 9). Einmal pro Sitzung,
// Reloads erzeugen keine weiteren Mails. Fehler hier blockieren die App
// nicht (z. B. wenn das Update-SQL noch nicht ausgeführt wurde).
async function recordDeveloperLogin() {
  if (!isDeveloper() || state.developerLoginRecorded) return;
  state.developerLoginRecorded = true;
  try {
    const { data } = await state.sb.auth.getSession();
    const token = data.session && data.session.access_token;
    let sessionId = null;
    if (token) {
      try {
        const payload = JSON.parse(atob(token.split(".")[1].replaceAll("-", "+").replaceAll("_", "/")));
        sessionId = payload.session_id || null;
      } catch { /* dann ohne Sitzungs-ID */ }
    }
    const guardKey = `cs-dev-login-${sessionId || state.profile.id}`;
    if (sessionStorage.getItem(guardKey)) return;
    const { error } = await state.sb.from("developer_login_events").insert({
      user_id: state.profile.id,
      email: state.profile.email || state.user?.email || null,
      session_id: sessionId,
      user_agent: navigator.userAgent,
    });
    if (!error || error.code === "23505") {
      sessionStorage.setItem(guardKey, "1");
    } else {
      console.warn("Entwickler-Login konnte nicht protokolliert werden:", error.message);
    }
  } catch (err) {
    console.warn("Entwickler-Login konnte nicht protokolliert werden:", err);
  }
}

async function enterApp() {
  $("header-user-name").textContent = state.profile.name || state.profile.email || "";
  $("header-user-role").textContent = ROLE_LABELS[state.profile.role] || state.profile.role;
  $("overview-month").value = currentMonthValue();
  $("entry-date").value = todayIso();
  $("payout-date").value = todayIso();
  $("rate-valid-from").value = todayIso();
  applyRoleVisibility();
  showView("app");
  recordDeveloperLogin(); // bewusst nicht await: blockiert den Start nicht
  await loadAll();
  await refreshQueue();
  await syncQueue();
}

function applyRoleVisibility() {
  const admin = isAdminOrDev();
  $("entry-employee-wrap").classList.toggle("hidden", !admin);
  $("overview-employee-wrap").classList.toggle("hidden", !admin);
  $("import-employee-wrap").classList.toggle("hidden", !admin);
  $("payout-form-card").classList.toggle("hidden", !admin);
  $("rates-card").classList.toggle("hidden", !admin);
  $("profiles-card").classList.toggle("hidden", !admin);
  $("audit-card").classList.toggle("hidden", !admin);
  $("settings-profile").textContent =
    `${state.profile.name || ""} (${state.profile.email || ""}) – Rolle: ${ROLE_LABELS[state.profile.role]}`;
}

/* --------------------------------------------------------------------------
   Daten laden und anzeigen
   -------------------------------------------------------------------------- */
async function loadAll() {
  const [profiles, entries, payouts, rates, closures] = await Promise.all([
    state.sb.from("profiles").select("*").order("name"),
    state.sb.from("entry_amounts").select("*").order("date", { ascending: false }),
    state.sb.from("payouts").select("*").order("date", { ascending: false }),
    state.sb.from("rates").select("*").order("valid_from", { ascending: false }),
    state.sb.from("month_closures").select("*"),
  ]);
  for (const res of [profiles, entries, payouts, rates, closures]) {
    if (res.error) console.error(res.error);
  }
  state.profiles = profiles.data || [];
  state.entries = entries.data || [];
  state.payouts = payouts.data || [];
  state.rates = rates.data || [];
  state.closures = closures.data || [];

  if (!state.selectedEmployeeId) {
    const firstEmployee = state.profiles.find((p) => p.role === "employee");
    state.selectedEmployeeId = isAdminOrDev()
      ? (firstEmployee ? firstEmployee.id : state.profile.id)
      : state.profile.id;
  }
  fillEmployeeSelects();
  fillSuggestions();
  renderAll();
}

function employeeProfiles() {
  // Für Auswahlfelder: alle, die Zeiten erfassen (Mitarbeiter + ggf. Admin).
  const list = state.profiles.filter((p) => p.role !== "developer" && p.active);
  return list.length ? list : state.profiles;
}

function fillEmployeeSelects() {
  const options = employeeProfiles()
    .map((p) => `<option value="${esc(p.id)}">${esc(p.name || p.email)}</option>`)
    .join("");
  for (const id of ["entry-employee", "overview-employee", "payout-employee", "rate-employee", "import-employee"]) {
    const el = $(id);
    el.innerHTML = options;
    el.value = state.selectedEmployeeId;
  }
}

function fillSuggestions() {
  const locations = [...new Set(state.entries.map((e) => e.location).filter(Boolean))].sort();
  $("location-suggestions").innerHTML =
    locations.map((l) => `<option value="${esc(l)}">`).join("");
  $("activity-suggestions").innerHTML =
    ACTIVITIES.map((a) => `<option value="${esc(a)}">`).join("");
}

function renderAll() {
  renderOverview();
  renderPayouts();
  renderRates();
  renderProfiles();
  updateSyncBanner();
}

function selectedMonth() {
  const value = $("overview-month").value || currentMonthValue();
  const [year, month] = value.split("-").map(Number);
  return { year, month, prefix: value };
}

function monthClosure(employeeId, year, month) {
  return state.closures.find(
    (c) => c.employee_id === employeeId && c.year === year && c.month === month
  );
}

function renderOverview() {
  const employeeId = state.selectedEmployeeId;
  const { year, month, prefix } = selectedMonth();
  const monthEntries = state.entries.filter(
    (e) => e.employee_id === employeeId && String(e.date).startsWith(prefix)
  );
  const queuedMonth = state.queue.filter(
    (q) => q.entry.employee_id === employeeId && String(q.entry.date).startsWith(prefix)
  );

  const sum = (rows, fn) => rows.reduce((acc, r) => acc + (Number(fn(r)) || 0), 0);
  const monthHours = sum(monthEntries, (e) => e.net_hours);
  const monthTravel = monthEntries.filter((e) => e.travel_allowance_claimed).length;
  const monthAmount = sum(monthEntries, (e) => e.amount);

  const allEntries = state.entries.filter((e) => e.employee_id === employeeId);
  const totalAmount = sum(allEntries, (e) => e.amount);
  const totalHours = sum(allEntries, (e) => e.net_hours);
  const totalTravel = allEntries.filter((e) => e.travel_allowance_claimed).length;
  const myPayouts = state.payouts.filter((p) => p.employee_id === employeeId);
  const paidAmount = sum(myPayouts, (p) => p.amount);
  const paidHours = sum(myPayouts, (p) => p.hours);
  const paidTravel = sum(myPayouts, (p) => p.travel_allowances);

  $("sum-hours").textContent = fmtHours(monthHours);
  $("sum-travel").textContent = String(monthTravel);
  $("sum-amount").textContent = fmtEuro(monthAmount);
  $("sum-open").textContent = fmtEuro(totalAmount - paidAmount);
  $("sum-paid").textContent = fmtEuro(paidAmount);
  $("sum-remaining").textContent =
    `${fmtHours(totalHours - paidHours)} · ${totalTravel - paidTravel} Fahrpauschalen`;

  const missingRate = monthEntries.some((e) => e.rate_missing);
  $("rate-warning").classList.toggle("hidden", !missingRate);
  if (missingRate) {
    $("rate-warning").textContent =
      "Achtung: Für einen Teil dieses Monats ist kein Stundenlohn hinterlegt. " +
      "Der Betrag ist deshalb unvollständig. Bitte in den Einstellungen einen Satz mit passendem Gültigkeitsdatum eintragen.";
  }

  const closure = monthClosure(employeeId, year, month);
  const status = closure ? closure.status : "open";
  $("month-status").textContent = MONTH_STATUS_LABELS[status] || status;
  renderMonthActions(employeeId, year, month, status);
  renderEntryList(monthEntries, queuedMonth, status);
}

function renderMonthActions(employeeId, year, month, status) {
  const wrap = $("month-actions");
  const buttons = [];
  const isOwn = employeeId === state.profile.id;
  if (!isAdminOrDev() && isOwn && status === "open") {
    buttons.push(`<button type="button" class="btn btn-secondary btn-small" data-month-action="submitted">Monat einreichen</button>`);
  }
  if (!isAdminOrDev() && isOwn && status === "submitted") {
    buttons.push(`<button type="button" class="btn btn-secondary btn-small" data-month-action="open">Einreichung zurückziehen</button>`);
  }
  if (isAdminOrDev()) {
    if (status === "open" || status === "submitted") {
      buttons.push(`<button type="button" class="btn btn-secondary btn-small" data-month-action="approved">Freigeben</button>`);
    }
    if (status === "approved") {
      buttons.push(`<button type="button" class="btn btn-secondary btn-small" data-month-action="locked">Sperren</button>`);
      buttons.push(`<button type="button" class="btn btn-secondary btn-small" data-month-action="paid">Als ausbezahlt markieren</button>`);
    }
    if (status !== "open") {
      buttons.push(`<button type="button" class="btn btn-ghost btn-small" data-month-action="open">Wieder öffnen</button>`);
    }
  }
  wrap.innerHTML = buttons.join("");
  wrap.querySelectorAll("[data-month-action]").forEach((btn) => {
    btn.addEventListener("click", () =>
      setMonthStatus(employeeId, year, month, btn.dataset.monthAction));
  });
}

async function setMonthStatus(employeeId, year, month, status) {
  if (status === "approved"
      && !confirm("Monat freigeben? Alle Fotos dieses Monats werden danach "
        + "endgültig gelöscht. Zeiteinträge und Beträge bleiben erhalten.")) {
    return;
  }
  const payload = {
    employee_id: employeeId, year, month, status,
    submitted_at: status === "submitted" ? new Date().toISOString() : undefined,
  };
  const { error } = await state.sb.from("month_closures")
    .upsert(payload, { onConflict: "employee_id,year,month" });
  if (error) {
    alert(`Monatsstatus konnte nicht geändert werden: ${error.message}`);
    return;
  }
  // Fotos löschen, sobald Christoph den Monat freigegeben hat. Bei
  // 'paid'/'locked' werden übrig gebliebene Fotos desselben Monats
  // ebenfalls gelöscht, falls die Freigabe-Löschung fehlgeschlagen ist.
  // Die Statusänderung wird bei einem Löschfehler nicht zurückgerollt.
  if (["approved", "paid", "locked"].includes(status)) {
    const photoError = await deleteMonthPhotos(employeeId, year, month);
    if (photoError) {
      alert("Der Monatsstatus wurde geändert, aber die Fotos konnten nicht "
        + `vollständig gelöscht werden: ${photoError}. Bitte später beim `
        + "Sperren/Ausbezahlt-Markieren erneut versuchen oder den "
        + "Entwickler-Admin informieren.");
    }
  }
  await loadAll();
}

async function deleteMonthPhotos(employeeId, year, month) {
  const monthPrefix = `${year}-${String(month).padStart(2, "0")}`;
  const { data: rows, error: selectError } = await state.sb
    .from("entries")
    .select("id, photo_path")
    .eq("employee_id", employeeId)
    .gte("date", `${monthPrefix}-01`)
    .lt("date", month === 12
      ? `${year + 1}-01-01`
      : `${year}-${String(month + 1).padStart(2, "0")}-01`)
    .not("photo_path", "is", null);
  if (selectError) return selectError.message;
  if (!rows || rows.length === 0) return null;

  const paths = rows.map((r) => r.photo_path).filter(Boolean);
  const { error: storageError } = await state.sb.storage
    .from("entry-photos").remove(paths);
  if (storageError) return storageError.message;

  const { error: updateError } = await state.sb.from("entries")
    .update({ photo_path: null })
    .in("id", rows.map((r) => r.id));
  if (updateError) return updateError.message;
  return null;
}

function entryItemHtml(e, monthStatus, pending = false) {
  const canEdit = !pending && (isAdminOrDev()
    || (e.employee_id === state.profile.id && monthStatus === "open"));
  const badges = [
    pending ? `<span class="badge badge-pending">noch nicht übertragen</span>` : "",
    e.status === "review" ? `<span class="badge badge-review">Prüfung nötig</span>` : "",
    e.travel_allowance_claimed ? `<span class="badge badge-travel">Fahrpauschale</span>` : "",
  ].join(" ");
  const amount = pending ? "" :
    `<div class="entry-amount">${fmtEuro(e.amount)}<br><span class="entry-meta">${fmtHours(e.net_hours)}</span></div>`;
  const actions = pending ? "" : `
    <div class="entry-actions">
      ${e.photo_path ? `<button type="button" class="btn btn-secondary btn-small" data-photo="${esc(e.photo_path)}">Foto ansehen</button>` : ""}
      ${e.status === "review" && isAdminOrDev()
        ? `<button type="button" class="btn btn-secondary btn-small" data-approve-entry="${esc(e.id)}">Prüfung: übernehmen</button>` : ""}
      ${canEdit ? `<button type="button" class="btn btn-secondary btn-small" data-edit-entry="${esc(e.id)}">Bearbeiten</button>` : ""}
      ${canEdit ? `<button type="button" class="btn btn-danger btn-small" data-delete-entry="${esc(e.id)}">Löschen</button>` : ""}
    </div>`;
  return `
    <div class="entry-item">
      <div class="entry-main">
        <div class="entry-title">${fmtDate(e.date)} · ${esc(e.location || "Ohne Ort")} ${badges}</div>
        <div class="entry-meta">
          ${esc(e.activity || "")} · ${fmtTime(e.start_time)}–${fmtTime(e.end_time)}
          · Pause ${Number(e.break_minutes) || 0} Min.
        </div>
        <div class="entry-photo-slot"></div>
      </div>
      ${amount}
      ${actions}
    </div>`;
}

function renderEntryList(monthEntries, queuedMonth, monthStatus) {
  const list = $("entry-list");
  const queuedHtml = queuedMonth
    .map((q) => entryItemHtml(q.entry, monthStatus, true)).join("");
  const entriesHtml = [...monthEntries]
    .sort((a, b) => String(a.date).localeCompare(String(b.date))
      || String(a.start_time).localeCompare(String(b.start_time)))
    .map((e) => entryItemHtml(e, monthStatus)).join("");
  list.innerHTML = queuedHtml + entriesHtml
    || `<p class="empty-note">Keine Einträge in diesem Monat.</p>`;

  list.querySelectorAll("[data-edit-entry]").forEach((btn) =>
    btn.addEventListener("click", () => startEditEntry(btn.dataset.editEntry)));
  list.querySelectorAll("[data-delete-entry]").forEach((btn) =>
    btn.addEventListener("click", () => deleteEntry(btn.dataset.deleteEntry)));
  list.querySelectorAll("[data-approve-entry]").forEach((btn) =>
    btn.addEventListener("click", () => approveReviewEntry(btn.dataset.approveEntry)));
  list.querySelectorAll("[data-photo]").forEach((btn) =>
    btn.addEventListener("click", () => showPhoto(btn)));
}

async function showPhoto(btn) {
  const { data, error } = await state.sb.storage
    .from("entry-photos").createSignedUrl(btn.dataset.photo, 300);
  if (error) { alert(`Foto konnte nicht geladen werden: ${error.message}`); return; }
  const slot = btn.closest(".entry-item").querySelector(".entry-photo-slot");
  slot.innerHTML = `<img class="entry-photo" alt="Foto zum Eintrag" src="${esc(data.signedUrl)}">`;
}

function renderPayouts() {
  const list = $("payout-list");
  const rows = state.payouts.filter(
    (p) => isAdminOrDev() || p.employee_id === state.profile.id
  );
  list.innerHTML = rows.map((p) => `
    <div class="entry-item">
      <div class="entry-main">
        <div class="entry-title">${fmtDate(p.date)} · ${esc(profileName(p.employee_id))}</div>
        <div class="entry-meta">${fmtHours(p.hours)} · ${Number(p.travel_allowances) || 0} Fahrpauschalen
          ${p.note ? `· ${esc(p.note)}` : ""}</div>
      </div>
      <div class="entry-amount">${fmtEuro(p.amount)}</div>
      ${isAdminOrDev() ? `<div class="entry-actions">
        <button type="button" class="btn btn-danger btn-small" data-delete-payout="${esc(p.id)}">Löschen</button>
      </div>` : ""}
    </div>`).join("")
    || `<p class="empty-note">Noch keine Auszahlungen.</p>`;
  list.querySelectorAll("[data-delete-payout]").forEach((btn) =>
    btn.addEventListener("click", () => deletePayout(btn.dataset.deletePayout)));
}

function renderRates() {
  if (!isAdminOrDev()) return;
  $("rate-list").innerHTML = state.rates.map((r) => `
    <div class="entry-item">
      <div class="entry-main">
        <div class="entry-title">${esc(profileName(r.employee_id))}</div>
        <div class="entry-meta">gültig ab ${fmtDate(r.valid_from)}</div>
      </div>
      <div class="entry-amount">${fmtEuro(r.hourly_rate)}/Std.<br>
        <span class="entry-meta">Fahrpauschale ${fmtEuro(r.travel_allowance)}</span></div>
      <div class="entry-actions">
        <button type="button" class="btn btn-danger btn-small" data-delete-rate="${esc(r.id)}">Löschen</button>
      </div>
    </div>`).join("")
    || `<p class="empty-note">Noch keine Sätze hinterlegt.</p>`;
  $("rate-list").querySelectorAll("[data-delete-rate]").forEach((btn) =>
    btn.addEventListener("click", async () => {
      if (!confirm("Diesen Satz wirklich löschen? Beträge werden neu berechnet.")) return;
      const { error } = await state.sb.from("rates").delete().eq("id", btn.dataset.deleteRate);
      if (error) { alert(error.message); return; }
      await loadAll();
    }));
}

function renderProfiles() {
  if (!isAdminOrDev()) return;
  $("profile-list").innerHTML = state.profiles.map((p) => `
    <div class="entry-item">
      <div class="entry-main">
        <div class="entry-title">${esc(p.name || p.email)}
          <span class="badge badge-travel">${esc(ROLE_LABELS[p.role] || p.role)}</span>
          ${p.active ? "" : `<span class="badge badge-review">deaktiviert</span>`}
        </div>
        <div class="entry-meta">${esc(p.email || "")}</div>
      </div>
      <div class="entry-actions">
        ${isDeveloper() && p.id !== state.profile.id ? `
          <select data-role-for="${esc(p.id)}" aria-label="Rolle">
            ${Object.keys(ROLE_LABELS).map((r) =>
              `<option value="${r}" ${r === p.role ? "selected" : ""}>${ROLE_LABELS[r]}</option>`).join("")}
          </select>` : ""}
        ${p.id !== state.profile.id && p.role !== "developer" ? `
          <button type="button" class="btn btn-secondary btn-small" data-toggle-active="${esc(p.id)}">
            ${p.active ? "Deaktivieren" : "Aktivieren"}</button>` : ""}
      </div>
    </div>`).join("");
  $("profile-list").querySelectorAll("[data-toggle-active]").forEach((btn) =>
    btn.addEventListener("click", async () => {
      const p = state.profiles.find((x) => x.id === btn.dataset.toggleActive);
      const { error } = await state.sb.from("profiles")
        .update({ active: !p.active }).eq("id", p.id);
      if (error) { alert(error.message); return; }
      await loadAll();
    }));
  $("profile-list").querySelectorAll("[data-role-for]").forEach((sel) =>
    sel.addEventListener("change", async () => {
      const { error } = await state.sb.from("profiles")
        .update({ role: sel.value }).eq("id", sel.dataset.roleFor);
      if (error) { alert(error.message); }
      await loadAll();
    }));
}

/* --------------------------------------------------------------------------
   Einträge speichern (online oder Offline-Warteschlange)
   -------------------------------------------------------------------------- */
async function compressPhoto(file) {
  if (!file || !file.type.startsWith("image/")) return file;
  try {
    const bitmap = await createImageBitmap(file);
    const maxSide = 1600;
    const scale = Math.min(1, maxSide / Math.max(bitmap.width, bitmap.height));
    if (scale === 1 && file.size < 800 * 1024) return file;
    const canvas = document.createElement("canvas");
    canvas.width = Math.round(bitmap.width * scale);
    canvas.height = Math.round(bitmap.height * scale);
    canvas.getContext("2d").drawImage(bitmap, 0, 0, canvas.width, canvas.height);
    return await new Promise((resolve) =>
      canvas.toBlob((blob) => resolve(blob || file), "image/jpeg", 0.82));
  } catch {
    return file;
  }
}

function isNetworkError(error) {
  const msg = String((error && error.message) || error || "").toLowerCase();
  return !navigator.onLine
    || msg.includes("failed to fetch")
    || msg.includes("network")
    || msg.includes("load failed");
}

async function uploadPhoto(employeeId, entryId, blob) {
  const path = `${employeeId}/${entryId}.jpg`;
  const { error } = await state.sb.storage.from("entry-photos")
    .upload(path, blob, { upsert: true, contentType: blob.type || "image/jpeg" });
  if (error) throw error;
  return path;
}

async function saveEntry(event) {
  event.preventDefault();
  setMessage("entry-message", "");
  const editingId = $("entry-id").value;
  const employeeId = isAdminOrDev() ? $("entry-employee").value : state.profile.id;
  const entry = {
    id: editingId || crypto.randomUUID(),
    employee_id: employeeId,
    date: $("entry-date").value,
    location: $("entry-location").value.trim(),
    activity: $("entry-activity").value.trim(),
    start_time: $("entry-start").value,
    end_time: $("entry-end").value,
    break_minutes: Number($("entry-break").value) || 0,
    travel_allowance_claimed: $("entry-travel").checked,
    client_created_at: new Date().toISOString(),
  };
  if (entry.end_time <= entry.start_time) {
    setMessage("entry-message", "Ende muss nach dem Beginn liegen.", "error");
    return;
  }
  const photoFile = $("entry-photo").files[0] || null;
  const photoBlob = photoFile ? await compressPhoto(photoFile) : null;

  // Bearbeiten geht nur online; neue Einträge dürfen offline in die Warteschlange.
  if (editingId && !navigator.onLine) {
    setMessage("entry-message",
      "Bearbeiten ist offline nicht möglich. Bitte mit Internetverbindung erneut versuchen.", "error");
    return;
  }

  if (!navigator.onLine && !editingId) {
    await queueEntry(entry, photoBlob);
    setMessage("entry-message",
      "Offline gespeichert. Der Eintrag wird automatisch übertragen, sobald wieder Verbindung besteht.", "ok");
    resetEntryForm();
    return;
  }

  try {
    if (photoBlob) {
      entry.photo_path = await uploadPhoto(employeeId, entry.id, photoBlob);
    } else if (editingId) {
      const existing = state.entries.find((e) => e.id === editingId);
      if (existing) entry.photo_path = existing.photo_path;
    }
    const { error } = editingId
      ? await state.sb.from("entries").update(entry).eq("id", editingId)
      : await state.sb.from("entries").upsert(entry);
    if (error) throw error;
    setMessage("entry-message", "Eintrag gespeichert.", "ok");
    resetEntryForm();
    await loadAll();
  } catch (error) {
    if (!editingId && isNetworkError(error)) {
      await queueEntry(entry, photoBlob);
      setMessage("entry-message",
        "Keine Verbindung – Eintrag wurde auf dem Gerät gespeichert und wird später automatisch übertragen.", "ok");
      resetEntryForm();
    } else {
      setMessage("entry-message", `Speichern fehlgeschlagen: ${error.message}`, "error");
    }
  }
}

async function queueEntry(entry, photoBlob) {
  await QueueDB.add({
    id: entry.id,
    entry,
    photoBlob: photoBlob || null,
    queuedAt: new Date().toISOString(),
  });
  await refreshQueue();
  renderOverview();
}

async function refreshQueue() {
  try {
    state.queue = await QueueDB.all();
  } catch {
    state.queue = [];
  }
  updateSyncBanner();
}

function updateSyncBanner() {
  const banner = $("sync-banner");
  if (!state.queue.length) {
    banner.classList.add("hidden");
    return;
  }
  banner.classList.remove("hidden");
  $("sync-text").textContent =
    `${state.queue.length} Eintrag/Einträge noch nicht übertragen (offline gespeichert).`;
}

let syncing = false;
async function syncQueue() {
  if (syncing || !state.sb || !state.profile || !navigator.onLine) return;
  await refreshQueue();
  if (!state.queue.length) return;
  syncing = true;
  try {
    for (const item of [...state.queue]) {
      const entry = { ...item.entry };
      try {
        if (item.photoBlob) {
          entry.photo_path = await uploadPhoto(entry.employee_id, entry.id, item.photoBlob);
        }
        const { error } = await state.sb.from("entries").upsert(entry);
        if (error) throw error;
        await QueueDB.remove(item.id);
      } catch (error) {
        if (isNetworkError(error)) break;
        console.error("Sync-Fehler", item.id, error);
        // Fachlicher Fehler (z. B. Rechte): Eintrag bleibt in der Warteschlange
        // und wird als "noch nicht übertragen" angezeigt, statt verloren zu gehen.
        break;
      }
    }
  } finally {
    syncing = false;
  }
  await refreshQueue();
  await loadAll();
}

function resetEntryForm() {
  $("form-entry").reset();
  $("entry-id").value = "";
  $("entry-date").value = todayIso();
  $("entry-start").value = "08:00";
  $("entry-end").value = "16:00";
  $("entry-break").value = "30";
  $("entry-form-title").textContent = "Neuer Eintrag";
  $("btn-entry-save").textContent = "Eintrag speichern";
  $("btn-entry-cancel").classList.add("hidden");
  if (isAdminOrDev()) $("entry-employee").value = state.selectedEmployeeId;
}

function startEditEntry(id) {
  const e = state.entries.find((x) => x.id === id);
  if (!e) return;
  $("entry-id").value = e.id;
  if (isAdminOrDev()) $("entry-employee").value = e.employee_id;
  $("entry-date").value = e.date;
  $("entry-location").value = e.location || "";
  $("entry-activity").value = e.activity || "";
  $("entry-start").value = fmtTime(e.start_time);
  $("entry-end").value = fmtTime(e.end_time);
  $("entry-break").value = e.break_minutes ?? 30;
  $("entry-travel").checked = Boolean(e.travel_allowance_claimed);
  $("entry-form-title").textContent = "Eintrag bearbeiten";
  $("btn-entry-save").textContent = "Änderungen speichern";
  $("btn-entry-cancel").classList.remove("hidden");
  switchTab("erfassen");
  window.scrollTo({ top: 0, behavior: "smooth" });
}

async function deleteEntry(id) {
  if (!confirm("Diesen Eintrag wirklich löschen?")) return;
  const e = state.entries.find((x) => x.id === id);
  const { error } = await state.sb.from("entries").delete().eq("id", id);
  if (error) { alert(`Löschen fehlgeschlagen: ${error.message}`); return; }
  if (e && e.photo_path) {
    await state.sb.storage.from("entry-photos").remove([e.photo_path]);
  }
  await loadAll();
}

async function approveReviewEntry(id) {
  const { error } = await state.sb.from("entries")
    .update({ status: "open" }).eq("id", id);
  if (error) { alert(error.message); return; }
  await loadAll();
}

/* --------------------------------------------------------------------------
   Auszahlungen & Sätze
   -------------------------------------------------------------------------- */
function currentRate(employeeId, dateIso) {
  return state.rates
    .filter((r) => r.employee_id === employeeId && r.valid_from <= dateIso)
    .sort((a, b) => String(b.valid_from).localeCompare(String(a.valid_from)))[0] || null;
}

function suggestPayoutAmount() {
  const rate = currentRate($("payout-employee").value, $("payout-date").value || todayIso());
  if (!rate) return;
  const amount = (Number($("payout-hours").value) || 0) * Number(rate.hourly_rate)
    + (Number($("payout-travel").value) || 0) * Number(rate.travel_allowance);
  $("payout-amount").value = amount.toFixed(2);
}

async function savePayout(event) {
  event.preventDefault();
  const payload = {
    employee_id: $("payout-employee").value,
    date: $("payout-date").value,
    hours: Number($("payout-hours").value) || 0,
    travel_allowances: Number($("payout-travel").value) || 0,
    amount: Number($("payout-amount").value) || 0,
    note: $("payout-note").value.trim(),
    created_by: state.profile.id,
  };
  const { error } = await state.sb.from("payouts").insert(payload);
  if (error) {
    setMessage("payout-message", `Speichern fehlgeschlagen: ${error.message}`, "error");
    return;
  }
  setMessage("payout-message", "Auszahlung gespeichert.", "ok");
  $("form-payout").reset();
  $("payout-date").value = todayIso();
  fillEmployeeSelects();
  await loadAll();
}

async function deletePayout(id) {
  if (!confirm("Diese Auszahlung wirklich löschen?")) return;
  const { error } = await state.sb.from("payouts").delete().eq("id", id);
  if (error) { alert(error.message); return; }
  await loadAll();
}

async function saveRate(event) {
  event.preventDefault();
  const payload = {
    employee_id: $("rate-employee").value,
    hourly_rate: Number($("rate-hourly").value),
    travel_allowance: Number($("rate-travel").value),
    valid_from: $("rate-valid-from").value,
    created_by: state.profile.id,
  };
  const { error } = await state.sb.from("rates")
    .upsert(payload, { onConflict: "employee_id,valid_from" });
  if (error) {
    setMessage("rate-message", `Speichern fehlgeschlagen: ${error.message}`, "error");
    return;
  }
  setMessage("rate-message", "Satz gespeichert. Beträge wurden neu berechnet.", "ok");
  await loadAll();
}

/* --------------------------------------------------------------------------
   CSV-Export (gleiches Spaltenformat wie die bisherige App)
   -------------------------------------------------------------------------- */
function csvCell(value) {
  const s = String(value ?? "");
  return /[";\n]/.test(s) ? `"${s.replaceAll('"', '""')}"` : s;
}
function deNumber(value) {
  return (Number(value) || 0).toFixed(2).replace(".", ",");
}
function weekdayDe(isoDate) {
  return new Date(`${isoDate}T12:00:00`).toLocaleDateString("de-DE", { weekday: "long" });
}

function exportCsv() {
  const employeeId = state.selectedEmployeeId;
  const { prefix } = selectedMonth();
  const header = ["Mitarbeiter", "Typ", "Datum", "Wochentag", "Ort", "Tätigkeit",
    "Beginn", "Ende", "Pause (min)", "Fahrpauschale", "Arbeitszeit (h)",
    "Verdienst (€)", "Stundenlohn (€)", "Fahrpauschale (€)"];
  const lines = [header.join(";")];
  const name = profileName(employeeId);
  state.entries
    .filter((e) => e.employee_id === employeeId && String(e.date).startsWith(prefix))
    .sort((a, b) => String(a.date).localeCompare(String(b.date)))
    .forEach((e) => lines.push([
      csvCell(name), "Arbeit", e.date, weekdayDe(e.date), csvCell(e.location),
      csvCell(e.activity), fmtTime(e.start_time), fmtTime(e.end_time),
      e.break_minutes, e.travel_allowance_claimed ? "Ja" : "",
      deNumber(e.net_hours), deNumber(e.amount),
      deNumber(e.hourly_rate), deNumber(e.travel_allowance_rate),
    ].join(";")));
  state.payouts
    .filter((p) => p.employee_id === employeeId && String(p.date).startsWith(prefix))
    .forEach((p) => lines.push([
      csvCell(name), "Auszahlung", p.date, weekdayDe(p.date), "", csvCell(p.note),
      "", "", "", p.travel_allowances ? `-${p.travel_allowances}` : "",
      deNumber(-Number(p.hours)), deNumber(-Number(p.amount)), "", "",
    ].join(";")));

  const blob = new Blob(["\ufeff" + lines.join("\n")], { type: "text/csv;charset=utf-8" });
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = `arbeitszeiten-${prefix}.csv`;
  a.click();
  URL.revokeObjectURL(a.href);
}

/* --------------------------------------------------------------------------
   Import aus der bisherigen App
   - JSON-Sicherung: { app:"cs-arbeitszeit", version, name, rate, fpRate,
       entries:[{id,d,ort,tat,b,e,p,fp,ph:[fotoIds]}],
       payouts:[{id,d,h,fp,n}], photos:{fotoId: dataURL} }
   - CSV der bisherigen App mit festen Spalten (Typ Arbeit/Auszahlung)
   - Generisches Mapping gängiger Feldnamen als Fallback
   -------------------------------------------------------------------------- */
function parseDeNumber(value) {
  const n = parseFloat(String(value ?? "").replace(/\./g, "").replace(",", "."));
  return Number.isNaN(n) ? 0 : n;
}
function normalizeDate(value) {
  const s = String(value ?? "").trim();
  if (/^\d{4}-\d{2}-\d{2}/.test(s)) return s.slice(0, 10);
  const m = s.match(/^(\d{1,2})\.(\d{1,2})\.(\d{4})$/);
  if (m) return `${m[3]}-${m[2].padStart(2, "0")}-${m[1].padStart(2, "0")}`;
  return "";
}
function normalizeTime(value) {
  const m = String(value ?? "").trim().match(/^(\d{1,2}):(\d{2})/);
  return m ? `${m[1].padStart(2, "0")}:${m[2]}` : "";
}
function parseCsv(text) {
  const rows = [];
  let row = [], cell = "", inQuotes = false;
  const delimiter = (text.split("\n")[0].match(/;/g) || []).length >=
    (text.split("\n")[0].match(/,/g) || []).length ? ";" : ",";
  const src = text.replace(/^\ufeff/, "");
  for (let i = 0; i < src.length; i++) {
    const ch = src[i];
    if (inQuotes) {
      if (ch === '"') {
        if (src[i + 1] === '"') { cell += '"'; i++; } else inQuotes = false;
      } else cell += ch;
    } else if (ch === '"') inQuotes = true;
    else if (ch === delimiter) { row.push(cell); cell = ""; }
    else if (ch === "\n") { row.push(cell.replace(/\r$/, "")); rows.push(row); row = []; cell = ""; }
    else cell += ch;
  }
  if (cell || row.length) { row.push(cell); rows.push(row); }
  return rows.filter((r) => r.some((c) => String(c).trim() !== ""));
}

function pick(obj, aliases) {
  for (const key of aliases) {
    if (obj[key] !== undefined && obj[key] !== null && obj[key] !== "") return obj[key];
  }
  const lower = {};
  for (const [k, v] of Object.entries(obj)) lower[k.toLowerCase()] = v;
  for (const key of aliases) {
    const v = lower[key.toLowerCase()];
    if (v !== undefined && v !== null && v !== "") return v;
  }
  return undefined;
}

function mapImportedEntry(raw, employeeId) {
  const date = normalizeDate(pick(raw, ["d", "date", "datum", "Datum"]));
  const start = normalizeTime(pick(raw, ["b", "beginn", "start", "start_time", "Beginn"]));
  const end = normalizeTime(pick(raw, ["e", "ende", "end", "end_time", "Ende"]));
  if (!date || !start || !end) return null;
  const travelRaw = pick(raw, ["fp", "fahrpauschale", "travel", "travel_allowance_claimed", "Fahrpauschale"]);
  return {
    id: crypto.randomUUID(),
    employee_id: employeeId,
    date,
    location: String(pick(raw, ["ort", "location", "Ort"]) || ""),
    activity: String(pick(raw, ["tat", "tätigkeit", "taetigkeit", "activity", "Tätigkeit"]) || ""),
    start_time: start,
    end_time: end,
    break_minutes: Math.round(parseDeNumber(pick(raw, ["p", "pause", "break_minutes", "Pause (min)", "Pause"]) || 0)),
    travel_allowance_claimed: travelRaw === true || travelRaw === 1
      || ["ja", "true", "1", "x"].includes(String(travelRaw).trim().toLowerCase()),
    _photoIds: Array.isArray(raw.ph) ? raw.ph : [],
  };
}

async function runImport() {
  const file = $("import-file").files[0];
  if (!file) {
    setMessage("import-message", "Bitte zuerst eine Sicherungsdatei auswählen.", "error");
    return;
  }
  const employeeId = isAdminOrDev() ? $("import-employee").value : state.profile.id;
  setMessage("import-message", "Import läuft …");
  try {
    const text = await file.text();
    let rawEntries = [], rawPayouts = [], photos = {}, backupRate = null, backupFpRate = null;

    if (/\.json$/i.test(file.name) || text.trim().startsWith("{") || text.trim().startsWith("[")) {
      const json = JSON.parse(text);
      if (Array.isArray(json)) {
        rawEntries = json;
      } else {
        rawEntries = json.entries || json.eintraege || json.data || [];
        rawPayouts = json.payouts || json.auszahlungen || [];
        photos = json.photos || {};
        if (Number(json.rate) > 0) backupRate = Number(json.rate);
        if (Number(json.fpRate) > 0) backupFpRate = Number(json.fpRate);
        if (json.settings) {
          backupRate = backupRate ?? (Number(pick(json.settings, ["rate", "stundenlohn"])) || null);
          backupFpRate = backupFpRate ?? (Number(pick(json.settings, ["fpRate", "fahrpauschale"])) || null);
        }
      }
    } else {
      const rows = parseCsv(text);
      const header = rows[0] || [];
      for (const row of rows.slice(1)) {
        const obj = {};
        header.forEach((h, i) => { obj[h.trim()] = row[i]; });
        const type = String(pick(obj, ["Typ", "type"]) || "").trim();
        if (type === "Auszahlung") {
          rawPayouts.push({
            d: pick(obj, ["Datum", "date"]),
            h: Math.abs(parseDeNumber(pick(obj, ["Arbeitszeit (h)", "stunden", "hours"]))),
            fp: Math.abs(parseInt(pick(obj, ["Fahrpauschale"]), 10) || 0),
            n: pick(obj, ["Tätigkeit", "notiz", "note"]) || "",
          });
          if (backupRate === null && parseDeNumber(pick(obj, ["Stundenlohn (€)"])) > 0) {
            backupRate = parseDeNumber(pick(obj, ["Stundenlohn (€)"]));
          }
          if (backupFpRate === null && parseDeNumber(pick(obj, ["Fahrpauschale (€)"])) > 0) {
            backupFpRate = parseDeNumber(pick(obj, ["Fahrpauschale (€)"]));
          }
        } else {
          rawEntries.push(obj);
          if (backupRate === null && parseDeNumber(pick(obj, ["Stundenlohn (€)"])) > 0) {
            backupRate = parseDeNumber(pick(obj, ["Stundenlohn (€)"]));
          }
          if (backupFpRate === null && parseDeNumber(pick(obj, ["Fahrpauschale (€)"])) > 0) {
            backupFpRate = parseDeNumber(pick(obj, ["Fahrpauschale (€)"]));
          }
        }
      }
    }

    // Satz aus der Sicherung übernehmen (nur Admin/Entwickler dürfen Sätze schreiben)
    let rateNote = "";
    if (isAdminOrDev() && backupRate !== null) {
      const dates = rawEntries.map((e) => normalizeDate(pick(e, ["d", "date", "datum", "Datum"])))
        .filter(Boolean).sort();
      const validFrom = dates[0] || todayIso();
      const { error } = await state.sb.from("rates").upsert({
        employee_id: employeeId,
        hourly_rate: backupRate,
        travel_allowance: backupFpRate ?? 0,
        valid_from: validFrom,
        created_by: state.profile.id,
      }, { onConflict: "employee_id,valid_from" });
      rateNote = error
        ? ` Satz konnte nicht übernommen werden (${error.message}).`
        : ` Stundenlohn/Fahrpauschale ab ${fmtDate(validFrom)} übernommen.`;
    } else if (backupRate !== null) {
      rateNote = " Hinweis: Stundenlohn aus der Sicherung muss der Admin in den Einstellungen eintragen.";
    }

    const signature = (e) =>
      [e.date, fmtTime(e.start_time), fmtTime(e.end_time), e.location || "", e.activity || ""].join("|");
    const existing = new Set(
      state.entries.filter((e) => e.employee_id === employeeId).map(signature)
    );

    let imported = 0, skipped = 0, photosImported = 0, extraPhotos = 0;
    for (const raw of rawEntries) {
      const entry = mapImportedEntry(raw, employeeId);
      if (!entry) { skipped++; continue; }
      if (existing.has(signature(entry))) { skipped++; continue; }
      existing.add(signature(entry));
      const photoIds = entry._photoIds;
      delete entry._photoIds;
      if (photoIds.length && photos[photoIds[0]]) {
        try {
          const blob = await (await fetch(photos[photoIds[0]])).blob();
          entry.photo_path = await uploadPhoto(employeeId, entry.id, await compressPhoto(blob));
          photosImported++;
          extraPhotos += photoIds.length - 1;
        } catch { /* Eintrag trotzdem importieren */ }
      }
      const { error } = await state.sb.from("entries").insert(entry);
      if (error) { skipped++; console.error(error); } else imported++;
    }

    const payoutSignature = (p) => [p.date, p.hours, p.travel_allowances, p.note || ""].join("|");
    const existingPayouts = new Set(
      state.payouts.filter((p) => p.employee_id === employeeId).map(payoutSignature)
    );
    let payoutsImported = 0, payoutsSkipped = 0;
    for (const raw of rawPayouts) {
      const date = normalizeDate(pick(raw, ["d", "date", "datum", "Datum"]));
      const hours = Math.abs(parseDeNumber(pick(raw, ["h", "stunden", "hours"]) || 0));
      const travel = Math.abs(parseInt(pick(raw, ["fp", "fahrpauschalen", "travel_allowances"]), 10) || 0);
      const note = String(pick(raw, ["n", "notiz", "note"]) || "");
      if (!date || (hours === 0 && travel === 0)) { payoutsSkipped++; continue; }
      const rate = currentRate(employeeId, date);
      const amount = hours * (backupRate ?? (rate ? Number(rate.hourly_rate) : 0))
        + travel * (backupFpRate ?? (rate ? Number(rate.travel_allowance) : 0));
      const payout = {
        employee_id: employeeId, date, hours, travel_allowances: travel,
        amount: Math.round(amount * 100) / 100, note, created_by: state.profile.id,
      };
      if (existingPayouts.has(payoutSignature(payout))) { payoutsSkipped++; continue; }
      existingPayouts.add(payoutSignature(payout));
      const { error } = await state.sb.from("payouts").insert(payout);
      if (error) { payoutsSkipped++; console.error(error); } else payoutsImported++;
    }

    setMessage("import-message",
      `Import fertig: ${imported} Einträge und ${payoutsImported} Auszahlungen übernommen` +
      (photosImported ? `, ${photosImported} Fotos` : "") +
      (extraPhotos ? ` (${extraPhotos} weitere Fotos konnten nicht übernommen werden, pro Eintrag ist ein Foto vorgesehen)` : "") +
      `. Übersprungen (Dubletten/ungültig): ${skipped + payoutsSkipped}.${rateNote}` +
      " Bitte Monatssummen und offenen Betrag mit der alten App vergleichen.",
      "ok");
    await loadAll();
  } catch (error) {
    setMessage("import-message",
      `Import fehlgeschlagen: ${error.message}. Erwartet wird eine Datensicherung (.json) oder CSV aus der bisherigen App.`,
      "error");
  }
}

/* --------------------------------------------------------------------------
   Änderungsverlauf
   -------------------------------------------------------------------------- */
const AUDIT_TABLE_LABELS = {
  entries: "Zeiteintrag", payouts: "Auszahlung",
  rates: "Stundenlohn/Fahrpauschale", month_closures: "Monatsabschluss",
  profiles: "Konto/Rolle",
};
const AUDIT_ACTION_LABELS = { INSERT: "angelegt", UPDATE: "geändert", DELETE: "gelöscht" };
const AUDIT_FIELD_LABELS = {
  email: "E-Mail", name: "Name", role: "Rolle", active: "Aktiv",
  employee_id: "Mitarbeiter", date: "Datum", location: "Ort",
  activity: "Tätigkeit", start_time: "Beginn", end_time: "Ende",
  break_minutes: "Pause (Min.)", travel_allowance_claimed: "Fahrpauschale",
  photo_path: "Foto",
  status: "Status", hours: "Stunden", travel_allowances: "Fahrpauschalen",
  amount: "Betrag", note: "Notiz", hourly_rate: "Stundenlohn",
  travel_allowance: "Fahrpauschale (Betrag)", valid_from: "Gültig ab",
  year: "Jahr", month: "Monat",
};

function auditValue(field, value) {
  if (value === null || value === undefined || value === "") return "–";
  if (field === "employee_id") return profileName(value);
  if (field === "role") return ROLE_LABELS[value] || String(value);
  if (typeof value === "boolean") return value ? "ja" : "nein";
  if (field === "amount" || field === "hourly_rate" || field === "travel_allowance") {
    return fmtEuro(value);
  }
  if (field === "date" || field === "valid_from") return fmtDate(value);
  if (field === "start_time" || field === "end_time") return fmtTime(value);
  const text = String(value);
  return text.length > 80 ? text.slice(0, 80) + "…" : text;
}

function auditDetails(row) {
  const oldData = row.old_data || {};
  const newData = row.new_data || {};
  const skip = new Set(["id", "created_at", "updated_at"]);
  const fields = [...new Set([...Object.keys(oldData), ...Object.keys(newData)])]
    .filter((f) => !skip.has(f));
  const lines = [];
  if (row.action === "UPDATE") {
    for (const f of fields) {
      if (JSON.stringify(oldData[f] ?? null) !== JSON.stringify(newData[f] ?? null)) {
        lines.push(`${AUDIT_FIELD_LABELS[f] || f}: ${auditValue(f, oldData[f])} → ${auditValue(f, newData[f])}`);
      }
    }
  } else {
    const data = row.action === "DELETE" ? oldData : newData;
    for (const f of fields) {
      if (data[f] === null || data[f] === undefined || data[f] === "") continue;
      lines.push(`${AUDIT_FIELD_LABELS[f] || f}: ${auditValue(f, data[f])}`);
    }
  }
  return lines;
}

async function loadAudit() {
  const [audit, logins, outbox] = await Promise.all([
    state.sb.from("audit_log").select("*")
      .order("created_at", { ascending: false }).limit(100),
    state.sb.from("developer_login_events").select("*")
      .order("logged_in_at", { ascending: false }).limit(20),
    state.sb.from("notification_outbox").select("*")
      .order("created_at", { ascending: false }).limit(20),
  ]);

  if (audit.error) {
    $("audit-list").innerHTML = `<p class="empty-note">${esc(audit.error.message)}</p>`;
  } else {
    $("audit-list").innerHTML = (audit.data || []).map((row) => {
      const details = auditDetails(row);
      return `
    <div class="entry-item">
      <div class="entry-main">
        <div class="entry-title">${esc(AUDIT_TABLE_LABELS[row.table_name] || row.table_name)}
          ${esc(AUDIT_ACTION_LABELS[row.action] || row.action)}
          ${row.actor_role === "developer" ? '<span class="badge badge-travel">Entwickler-Admin</span>' : ""}</div>
        <div class="entry-meta">
          ${new Date(row.created_at).toLocaleString("de-DE")} ·
          ${esc(ROLE_LABELS[row.actor_role] || row.actor_role || "System")}
        </div>
        ${details.length ? `<div class="entry-meta">${details.map(esc).join("<br>")}</div>` : ""}
      </div>
    </div>`;
    }).join("") || `<p class="empty-note">Noch keine Einträge im Verlauf.</p>`;
  }

  // Entwickler-Logins + E-Mail-Versandstatus (für Christoph als Sicherung).
  // Fehlen die Tabellen noch (Update-SQL nicht ausgeführt), Hinweis zeigen.
  const loginEl = $("developer-login-list");
  if (loginEl) {
    loginEl.innerHTML = logins.error
      ? `<p class="empty-note">Login-Protokoll noch nicht eingerichtet (update-benachrichtigungen.sql ausführen).</p>`
      : (logins.data || []).map((row) => `
        <div class="entry-item"><div class="entry-main">
          <div class="entry-title">Entwickler-Admin-Login</div>
          <div class="entry-meta">${new Date(row.logged_in_at).toLocaleString("de-DE")} ·
            ${esc(row.email || "")}</div>
        </div></div>`).join("")
        || `<p class="empty-note">Noch keine Entwickler-Admin-Logins protokolliert.</p>`;
  }
  const outboxEl = $("notification-list");
  if (outboxEl) {
    const statusLabels = {
      pending: "wartet auf Versand", sending: "wird gesendet",
      sent: "E-Mail gesendet", failed: "Versand fehlgeschlagen",
    };
    const kindLabels = {
      developer_login: "Entwickler-Login",
      developer_change: "Entwickler-Änderung",
      month_submitted: "Monat eingereicht (Excel-Anhang)",
    };
    outboxEl.innerHTML = outbox.error
      ? `<p class="empty-note">Benachrichtigungen noch nicht eingerichtet (README Schritt 9).</p>`
      : (outbox.data || []).map((row) => `
        <div class="entry-item"><div class="entry-main">
          <div class="entry-title">${esc(row.subject || row.kind)}</div>
          <div class="entry-meta">${new Date(row.created_at).toLocaleString("de-DE")} ·
            ${esc(kindLabels[row.kind] || row.kind)} ·
            an ${esc(row.recipient_email)} · ${esc(statusLabels[row.status] || row.status)}
            ${row.attempts ? `· Versuche: ${row.attempts}` : ""}
            ${row.last_error ? `<br>Fehler: ${esc(row.last_error)}` : ""}</div>
        </div></div>`).join("")
        || `<p class="empty-note">Noch keine Benachrichtigungen.</p>`;
  }
}

/* --------------------------------------------------------------------------
   UI verdrahten
   -------------------------------------------------------------------------- */
function switchTab(name) {
  document.querySelectorAll(".tab").forEach((t) =>
    t.classList.toggle("active", t.dataset.tab === name));
  for (const panel of ["erfassen", "uebersicht", "auszahlungen", "einstellungen"]) {
    $(`tab-${panel}`).classList.toggle("hidden", panel !== name);
  }
}

function bindUi() {
  document.querySelectorAll(".tab").forEach((t) =>
    t.addEventListener("click", () => switchTab(t.dataset.tab)));

  $("form-login").addEventListener("submit", async (event) => {
    event.preventDefault();
    setMessage("login-message", "Anmeldung läuft …");
    const { data, error } = await state.sb.auth.signInWithPassword({
      email: $("login-email").value.trim(),
      password: $("login-password").value,
    });
    if (error) {
      setMessage("login-message", `Anmeldung fehlgeschlagen: ${error.message}`, "error");
      return;
    }
    setMessage("login-message", "");
    await handleSession(data.session);
  });

  $("btn-reset-password").addEventListener("click", async () => {
    const email = $("login-email").value.trim();
    if (!email) {
      setMessage("login-message", "Bitte zuerst die E-Mail-Adresse eingeben.", "error");
      return;
    }
    const { error } = await state.sb.auth.resetPasswordForEmail(email, {
      redirectTo: window.location.href.split("#")[0],
    });
    setMessage("login-message", error
      ? `E-Mail konnte nicht gesendet werden: ${error.message}`
      : "E-Mail zum Zurücksetzen des Passworts wurde gesendet (falls ein Konto existiert).",
      error ? "error" : "ok");
  });

  $("btn-logout").addEventListener("click", async () => {
    await state.sb.auth.signOut();
    state.profile = null;
    showView("login");
  });
  $("btn-mfa-logout").addEventListener("click", async () => {
    await state.sb.auth.signOut();
    state.profile = null;
    showView("login");
  });

  $("form-mfa").addEventListener("submit", async (event) => {
    event.preventDefault();
    try {
      await submitMfa($("mfa-code").value.trim());
      $("mfa-code").value = "";
      setMessage("mfa-message", "");
      await enterApp();
    } catch (error) {
      setMessage("mfa-message", `Code ungültig: ${error.message}`, "error");
    }
  });

  $("btn-mfa-setup").addEventListener("click", async () => {
    const { data: factors } = await state.sb.auth.mfa.listFactors();
    const verified = ((factors && factors.totp) || []).some((f) => f.status === "verified");
    if (verified) {
      setMessage("mfa-settings-message",
        "Zwei-Faktor-Authentifizierung ist für dieses Konto bereits eingerichtet.", "ok");
      return;
    }
    await startMfaEnroll();
  });

  $("form-entry").addEventListener("submit", saveEntry);
  $("btn-entry-cancel").addEventListener("click", resetEntryForm);
  $("btn-stamp-in").addEventListener("click", () => {
    const now = new Date();
    $("entry-date").value = todayIso();
    $("entry-start").value =
      `${String(now.getHours()).padStart(2, "0")}:${String(now.getMinutes()).padStart(2, "0")}`;
  });
  $("btn-stamp-out").addEventListener("click", () => {
    const now = new Date();
    $("entry-end").value =
      `${String(now.getHours()).padStart(2, "0")}:${String(now.getMinutes()).padStart(2, "0")}`;
  });
  $("btn-sync-now").addEventListener("click", syncQueue);

  $("overview-month").addEventListener("change", renderOverview);
  $("overview-employee").addEventListener("change", (event) => {
    state.selectedEmployeeId = event.target.value;
    fillEmployeeSelects();
    renderOverview();
  });
  $("btn-csv").addEventListener("click", exportCsv);

  $("form-payout").addEventListener("submit", savePayout);
  for (const id of ["payout-hours", "payout-travel", "payout-employee", "payout-date"]) {
    $(id).addEventListener("input", suggestPayoutAmount);
    $(id).addEventListener("change", suggestPayoutAmount);
  }
  $("form-rate").addEventListener("submit", saveRate);
  $("btn-import").addEventListener("click", runImport);
  $("btn-audit-load").addEventListener("click", loadAudit);
}

init();
