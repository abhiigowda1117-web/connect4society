/**
 * Connect4Society backend (Google Apps Script web app).
 *
 * One script serves both pages in this repository:
 *   index.html   on-spot registration      POST (no action)  -> Registrations sheet
 *   upload.html  activity photo upload     GET  ?action=lookup&usn=...
 *                                          POST {action:"start"}  -> creates Drive folders
 *                                          POST {action:"upload"} -> saves one file
 *                                          POST {action:"submit"} -> Submissions sheets
 *
 * Setup: see apps-script/README.md.
 */

// ---- Settings -------------------------------------------------------------

// Spreadsheet that holds every sheet below. Leave "" if this script is bound
// to the spreadsheet (opened from Extensions > Apps Script in that sheet).
const SPREADSHEET_ID = "";

// Drive folder that receives every student's photos. Paste the folder ID
// (the part after /folders/ in its link). Leave "" to create
// "Connect4Society Activity Uploads" in My Drive on first use.
const UPLOAD_FOLDER_ID = "";

// On-spot registrations live in the "connnect4society onspot data" sheet (owned by
// connect4society.info@gmail.com and shared with this account as Editor).
// The tabs have no heading row; these are the column positions (A = 0).
// New registrations are added to the first tab listed.
const REG_BOOK_ID = "1UwlLcSr1LrQpe-5IHyHtmFVnTZX70jUU_CKSj-2iu6E";
const REG_TABS = [
  {tab: "Sheet1", time: 0, name: 1, usn: 2, college: 3, email: 4, phone: 5, points: 6, acts: 7},
  {tab: "Sheet2", time: -1, name: 0, usn: 1, college: 2, email: 3, phone: 4, points: 5, acts: 6},
  {tab: "Sheet3", time: -1, name: 0, usn: 1, college: 2, email: 3, phone: 4, points: 5, acts: 6},
  {tab: "Sheet4", time: -1, name: 0, usn: 1, college: 2, email: 3, phone: 4, points: 5, acts: 6}
];
const SUB_SHEET = "Submissions";               // one row per student
const ACT_SHEET = "Submission Activities";     // one row per student per activity

// Students may change their submission after submitting (they confirm their registered phone
// number first). Set to false to lock all submissions, e.g. once reports are being generated.
const ALLOW_EDITS = true;

const MIN_PHOTOS = 3;
const MAX_PHOTOS = 10;
const MAX_FILE_BYTES = 10 * 1024 * 1024;       // per file, after the page compresses photos
const ALLOWED_TYPES = ["image/jpeg", "image/png", "image/webp", "image/heic", "image/heif",
                       "application/pdf",
                       "application/msword",
                       "application/vnd.openxmlformats-officedocument.wordprocessingml.document"];

const SUB_HEADERS = ["Timestamp", "USN", "Name", "College", "Department", "Batch",
                     "AICTE coordinator", "Coordinator designation", "HOD",
                     "Report format", "College template", "Format notes",
                     "Activities", "Total photos", "Student folder"];
const ACT_HEADERS = ["Timestamp", "USN", "Name", "College", "Activity",
                     "Photo count", "Photo links", "Certificate", "Activity folder"];

// ---- Entry points ---------------------------------------------------------

function doGet(e) {
  try {
    const p = (e && e.parameter) || {};
    if (p.action === "lookup") return json_(lookup_(p.usn));
    return json_({success: true, message: "Connect4Society backend is running."});
  } catch (err) {
    return json_({success: false, message: String(err && err.message || err)});
  }
}

function doPost(e) {
  try {
    const data = JSON.parse((e && e.postData && e.postData.contents) || "{}");
    switch (data.action) {
      case "start":  return json_(start_(data));
      case "upload": return json_(upload_(data));
      case "submit": return json_(submit_(data));
      case "log":    return json_(log_(data));
      case "edit":   return json_(edit_(data));
      case undefined:
      case "":
      case "register": return json_(register_(data));
      default: return json_({success: false, message: "Unknown action."});
    }
  } catch (err) {
    return json_({success: false, message: String(err && err.message || err)});
  }
}

// ---- Registration (index.html) --------------------------------------------

function register_(d) {
  const name = clean_(d.name, 100), usn = normUsn_(d.usn), college = clean_(d.college, 150);
  const email = clean_(d.email, 150).toLowerCase(), phone = clean_(d.contact, 15);
  const points = Number(d.points);
  const acts = (Array.isArray(d.activities) ? d.activities : []).map(a => clean_(a, 150)).filter(String);

  if (!name || !usn || !college || !email) return fail_("Please fill in every required field.");
  if (!/^\d{10}$/.test(phone)) return fail_("Enter a 10-digit phone number.");
  if ([20, 40, 60, 80, 100].indexOf(points) < 0) return fail_("Choose the points you need.");
  if (acts.length !== points / 20) return fail_("Choose exactly " + points / 20 + " activities.");

  const lock = LockService.getScriptLock();
  lock.waitLock(20000);
  try {
    const regs = readRegistrations_();
    if (regs.some(r => r.usn === usn)) return fail_("This USN is already registered. Contact the organiser if your details need to change.");
    if (regs.some(r => r.email && r.email === email)) return fail_("This email is already registered with another USN.");
    const first = REG_TABS[0];
    const sh = SpreadsheetApp.openById(REG_BOOK_ID).getSheetByName(first.tab);
    const stamp = Utilities.formatDate(new Date(), Session.getScriptTimeZone(), "dd/MM/yyyy HH:mm:ss");
    sh.appendRow([stamp, name, usn, college, email, "'" + phone, points].concat(acts));
  } finally {
    lock.releaseLock();
  }
  return {success: true, message: "Registration submitted."};
}

// ---- Photo upload (upload.html) -------------------------------------------

/**
 * Returns what the student filled in at on-spot registration, for the upload page to show
 * read-only. Email and phone are partly hidden, because anyone who knows a USN can look it up.
 */
function lookup_(rawUsn) {
  const usn = normUsn_(rawUsn);
  if (!usn) return fail_("Enter your USN.");
  const reg = findRegistration_(usn);
  if (!reg) return fail_("No on-spot registration found for " + usn + ". Check the USN, or ask the organiser to register you.");
  const done = findSubmission_(usn);
  return {
    success: true,
    student: studentInfo_(usn, reg),
    submitted: done ? Utilities.formatDate(done, Session.getScriptTimeZone(), "d MMM yyyy, h:mm a") : "",
    editable: ALLOW_EDITS,
    minPhotos: MIN_PHOTOS, maxPhotos: MAX_PHOTOS
  };
}

function studentInfo_(usn, reg) {
  return {usn: usn, name: reg.name, college: reg.college, email: maskEmail_(reg.email),
          phone: maskPhone_(reg.phone), points: reg.points || String(reg.activities.length * 20),
          registered: reg.registered, activities: reg.activities};
}

/**
 * Opens a finished submission for changes. The student must give the phone number from their
 * on-spot registration. Returns their saved details and files (with small previews) and an
 * edit token for upload_ / submit_.
 */
function edit_(d) {
  if (!ALLOW_EDITS) return fail_("Changes are closed now. Contact the organiser.");
  const usn = normUsn_(d.usn);
  const reg = usn && findRegistration_(usn);
  if (!reg) return fail_("No on-spot registration found for this USN.");

  const cache = CacheService.getScriptCache(), tries = "edittry_" + usn;
  const failed = Number(cache.get(tries) || 0);
  if (failed >= 5) return fail_("Too many wrong phone numbers. Try again in 15 minutes.");
  const given = String(d.phone || "").replace(/\D/g, "").slice(-10);
  if (!reg.phone || given.length !== 10 || given !== reg.phone.slice(-10)) {
    cache.put(tries, String(failed + 1), 900);
    return fail_("That phone number doesn't match the one you gave at registration.");
  }
  cache.remove(tries);

  const sub = lastRowFor_(book_().getSheetByName(SUB_SHEET), usn);
  if (!sub) return fail_("No submission found for this USN yet. Submit normally first.");
  const idOf = link => (String(link).match(/[?&]id=([\w-]+)/) || [])[1];
  const preview = id => {
    try {
      const file = DriveApp.getFileById(id);
      if (file.isTrashed()) return null;
      let thumb = "";
      try { const t = file.getThumbnail(); if (t) thumb = "data:" + (t.getContentType() || "image/png") + ";base64," + Utilities.base64Encode(t.getBytes()); } catch (e) {}
      return {id: id, name: file.getName(), thumb: thumb};
    } catch (e) { return null; }
  };

  // Drive folders, as when submitting for the first time.
  const lock = LockService.getScriptLock();
  lock.waitLock(20000);
  let state;
  try {
    let student;
    try { student = DriveApp.getFolderById(idOf(sub[14])); } catch (e) { student = child_(uploadRoot_(), usn + " - " + reg.name); }
    const folders = {};
    reg.activities.forEach((a, i) => folders["a" + i] = child_(student, a).getId());
    folders.template = child_(student, "College report template").getId();
    state = {usn: usn, student: student.getId(), folders: folders, edit: true};
  } finally {
    lock.releaseLock();
  }

  // Files saved last time, per activity.
  const files = {};
  const actSheet = book_().getSheetByName(ACT_SHEET);
  const actRows = actSheet && actSheet.getLastRow() > 1
    ? actSheet.getRange(2, 1, actSheet.getLastRow() - 1, ACT_HEADERS.length).getValues().filter(r => normUsn_(r[1]) === usn) : [];
  reg.activities.forEach((a, i) => {
    const row = actRows.filter(r => String(r[4]).trim().toLowerCase() === a.trim().toLowerCase()).pop();
    const photos = row ? String(row[6]).split(",").map(idOf).filter(Boolean).map(preview).filter(Boolean) : [];
    const certId = row ? idOf(row[7]) : null;
    files["a" + i] = {photos: photos, cert: certId ? preview(certId) : null};
  });
  const template = String(sub[10] || "").split(",").map(idOf).filter(Boolean).map(preview).filter(Boolean)
    .map(f => ({id: f.id, name: f.name}));

  const token = Utilities.getUuid();
  CacheService.getScriptCache().put("up_" + token, JSON.stringify(state), 21600);
  return {
    success: true, token: token, student: studentInfo_(usn, reg), files: files, template: template,
    details: {dept: sub[4], batch: sub[5], coord: sub[6], desig: sub[7], hod: sub[8],
              format: /college/i.test(sub[9]) ? "college" : "standard", notes: sub[11]},
    minPhotos: MIN_PHOTOS, maxPhotos: MAX_PHOTOS
  };
}

/** Creates the student's Drive folders and returns an upload token valid for 6 hours. */
function start_(d) {
  const usn = normUsn_(d.usn);
  const reg = usn && findRegistration_(usn);
  if (!reg) return fail_("No on-spot registration found for this USN.");
  if (findSubmission_(usn)) return fail_("Photos for this USN were already submitted. Contact the organiser to change them.");

  const lock = LockService.getScriptLock();
  lock.waitLock(20000);
  let state;
  try {
    const root = uploadRoot_();
    const student = child_(root, usn + " - " + reg.name);
    const folders = {};
    reg.activities.forEach((a, i) => folders["a" + i] = child_(student, a).getId());
    folders.template = child_(student, "College report template").getId();
    state = {usn: usn, student: student.getId(), folders: folders};
  } finally {
    lock.releaseLock();
  }
  const token = Utilities.getUuid();
  CacheService.getScriptCache().put("up_" + token, JSON.stringify(state), 21600);
  return {success: true, token: token};
}

/** Saves one file. The page sends files one at a time, several in parallel. */
function upload_(d) {
  const state = state_(d.token);
  if (!state) return fail_("Upload session expired. Reload the page and try again.");
  const folderId = state.folders[d.slot];
  if (!folderId) return fail_("Unknown activity.");
  const type = String(d.type || "");
  if (ALLOWED_TYPES.indexOf(type) < 0 && !/^image\//.test(type)) return fail_("That file type is not accepted: " + type);

  const bytes = Utilities.base64Decode(String(d.data || ""));
  if (!bytes.length) return fail_("The file was empty.");
  if (bytes.length > MAX_FILE_BYTES) return fail_("File is larger than " + MAX_FILE_BYTES / 1048576 + " MB.");

  const name = clean_(d.name, 120).replace(/[\\/]/g, "_") || "file";
  const file = DriveApp.getFolderById(folderId).createFile(Utilities.newBlob(bytes, type, name));
  return {success: true, id: file.getId()};
}

/** Records the finished submission once every file is uploaded. */
function submit_(d) {
  const state = state_(d.token);
  if (!state) return fail_("Upload session expired. Reload the page and try again.");
  const usn = state.usn;
  const reg = findRegistration_(usn);
  if (!reg) return fail_("Registration not found.");

  const f = d.details || {};
  const details = {
    dept: clean_(f.dept, 120), batch: clean_(f.batch, 20), coord: clean_(f.coord, 100),
    desig: clean_(f.desig, 80), hod: clean_(f.hod, 100),
    format: f.format === "college" ? "College's own format" : "Standard Connect4Society format",
    notes: clean_(f.notes, 1000)
  };
  if (!details.dept || !/^\d{4}-\d{4}$/.test(details.batch) || !details.coord || !details.desig || !details.hod)
    return fail_("Some student details are missing.");

  const files = d.files || {};
  const link = id => "https://drive.google.com/open?id=" + id;
  const rows = [];
  let total = 0;
  for (let i = 0; i < reg.activities.length; i++) {
    const got = files["a" + i] || {};
    const photos = (got.photos || []).map(String).filter(Boolean);
    if (photos.length < MIN_PHOTOS) return fail_(reg.activities[i] + " needs at least " + MIN_PHOTOS + " photos.");
    if (photos.length > MAX_PHOTOS) return fail_(reg.activities[i] + " has more than " + MAX_PHOTOS + " photos.");
    if (!got.cert) return fail_("Upload the certificate for " + reg.activities[i] + ".");
    total += photos.length;
    rows.push({activity: reg.activities[i], photos: photos.map(link),
               cert: got.cert ? link(String(got.cert)) : "", folder: link(state.folders["a" + i])});
  }
  const template = (files.template && files.template.length) ? files.template.map(link).join(", ") : "";
  if (f.format === "college" && !template) return fail_("Upload your college's report template.");

  const lock = LockService.getScriptLock();
  lock.waitLock(20000);
  try {
    const subSheet = sheet_(SUB_SHEET, SUB_HEADERS);
    const act = sheet_(ACT_SHEET, ACT_HEADERS);
    let firstTime = new Date(), edited = "";
    if (state.edit) {
      // Replace the earlier rows; keep the original submission time and record the edit time.
      const old = lastRowFor_(subSheet, usn);
      if (old && old[0]) firstTime = old[0];
      edited = new Date();
      deleteRowsFor_(subSheet, usn);
      deleteRowsFor_(act, usn);
      if (subSheet.getRange(1, 16).getValue() !== "Last edited") subSheet.getRange(1, 16).setValue("Last edited").setFontWeight("bold");
    } else if (findSubmission_(usn)) {
      return fail_("Photos for this USN were already submitted.");
    }
    const now = firstTime;
    subSheet.appendRow([now, usn, reg.name, reg.college, details.dept, details.batch,
      details.coord, details.desig, details.hod, details.format, template, details.notes,
      reg.activities.join(" | "), total, link(state.student), edited]);
    rows.forEach(r => act.appendRow([now, usn, reg.name, reg.college, r.activity,
      r.photos.length, r.photos.join(", "), r.cert, r.folder]));
  } finally {
    lock.releaseLock();
  }
  // An edit token stays valid (6 hours), so a retry after a lost reply simply saves again.
  if (!state.edit) CacheService.getScriptCache().remove("up_" + d.token);

  if (state.edit) {
    // Move photos the student removed (and leftovers from failed tries) to Drive's bin.
    const keep = {};
    reg.activities.forEach((a, i) => {
      const got = files["a" + i] || {};
      (got.photos || []).forEach(id => keep[id] = 1);
      if (got.cert) keep[got.cert] = 1;
    });
    (files.template || []).forEach(id => keep[id] = 1);
    Object.keys(state.folders).forEach(k => {
      try {
        const it = DriveApp.getFolderById(state.folders[k]).getFiles();
        while (it.hasNext()) { const file = it.next(); if (!keep[file.getId()]) file.setTrashed(true); }
      } catch (e) { /* leave it */ }
    });
  }
  return {success: true, photos: total, edited: !!state.edit};
}

/** The last row in a sheet whose USN (column B) matches, or null. */
function lastRowFor_(sh, usn) {
  if (!sh || sh.getLastRow() < 2) return null;
  const rows = sh.getRange(2, 1, sh.getLastRow() - 1, sh.getLastColumn()).getValues();
  for (let i = rows.length - 1; i >= 0; i--) if (normUsn_(rows[i][1]) === usn) return rows[i];
  return null;
}
/** Deletes every row whose USN (column B) matches. */
function deleteRowsFor_(sh, usn) {
  if (!sh || sh.getLastRow() < 2) return;
  const usns = sh.getRange(2, 2, sh.getLastRow() - 1, 1).getValues();
  for (let i = usns.length - 1; i >= 0; i--) if (normUsn_(usns[i][0]) === usn) sh.deleteRow(i + 2);
}

/** Records a failed upload in the "Upload problems" tab so organisers can see what went wrong. */
function log_(d) {
  const sh = sheet_("Upload problems", ["Timestamp", "USN", "Step", "Error", "File", "File type", "Size (KB)", "Phone / browser"]);
  if (sh.getLastRow() > 5000) return {success: true};
  sh.appendRow([new Date(), normUsn_(d.usn), clean_(d.stage, 20), clean_(d.message, 500), clean_(d.file, 150),
    clean_(d.type, 80), d.size ? Math.round(Number(d.size) / 1024) : "", clean_(d.device, 300)]);
  return {success: true};
}

// ---- Helpers --------------------------------------------------------------

function json_(obj) {
  return ContentService.createTextOutput(JSON.stringify(obj)).setMimeType(ContentService.MimeType.JSON);
}
function fail_(message) { return {success: false, message: message}; }
function clean_(v, max) { return String(v == null ? "" : v).trim().slice(0, max); }
function normUsn_(v) { return clean_(v, 30).toUpperCase().replace(/\s+/g, ""); }

function book_() {
  return SPREADSHEET_ID ? SpreadsheetApp.openById(SPREADSHEET_ID) : SpreadsheetApp.getActiveSpreadsheet();
}
function sheet_(name, headers) {
  const ss = book_();
  let sh = ss.getSheetByName(name);
  if (!sh) {
    sh = ss.insertSheet(name);
    sh.appendRow(headers);
    sh.setFrozenRows(1);
    sh.getRange(1, 1, 1, headers.length).setFontWeight("bold");
  }
  return sh;
}

/** Reads every registration from all tabs in REG_TABS. */
function readRegistrations_() {
  const book = SpreadsheetApp.openById(REG_BOOK_ID);
  const out = [];
  REG_TABS.forEach(t => {
    const sh = book.getSheetByName(t.tab);
    if (!sh || sh.getLastRow() < 1) return;
    sh.getDataRange().getDisplayValues().forEach(r => {
      const usn = normUsn_(r[t.usn]);
      if (!usn || usn === "USN") return;
      const acts = r.slice(t.acts).map(x => String(x).trim()).filter(Boolean);
      out.push({
        usn: usn,
        name: String(r[t.name] || "").trim(),
        college: String(r[t.college] || "").trim(),
        email: String(r[t.email] || "").trim().toLowerCase(),
        phone: String(r[t.phone] || "").replace(/\D/g, ""),
        points: String(r[t.points] || "").trim(),
        registered: t.time >= 0 ? String(r[t.time] || "").trim() : "",
        activities: acts.filter((x, i) => acts.indexOf(x) === i)
      });
    });
  });
  return out;
}
/** Returns this USN's registration, preferring the newest row in the first tab. */
function findRegistration_(usn) {
  const matches = readRegistrations_().filter(r => r.usn === usn);
  if (!matches.length) return null;
  const main = matches.filter(r => r.registered);
  return main.length ? main[main.length - 1] : matches[0];
}
/** Returns the submission date for this USN, or null. */
function findSubmission_(usn) {
  const sh = book_().getSheetByName(SUB_SHEET);
  if (!sh || sh.getLastRow() < 2) return null;
  const rows = sh.getRange(2, 1, sh.getLastRow() - 1, 2).getValues();
  for (let i = rows.length - 1; i >= 0; i--) if (normUsn_(rows[i][1]) === usn) return rows[i][0];
  return null;
}
function maskEmail_(e) {
  const m = String(e || "").match(/^(.{1,3})[^@]*(@.+)$/);
  return m ? m[1] + "•••" + m[2] : "";
}
function maskPhone_(p) {
  p = String(p || "");
  return p.length >= 6 ? p.slice(0, 2) + "••••••" + p.slice(-2) : "";
}
function state_(token) {
  const raw = token && CacheService.getScriptCache().get("up_" + token);
  return raw ? JSON.parse(raw) : null;
}
function uploadRoot_() {
  if (UPLOAD_FOLDER_ID) return DriveApp.getFolderById(UPLOAD_FOLDER_ID);
  const props = PropertiesService.getScriptProperties();
  const saved = props.getProperty("UPLOAD_ROOT");
  if (saved) { try { return DriveApp.getFolderById(saved); } catch (e) {} }
  const folder = DriveApp.createFolder("Connect4Society Activity Uploads");
  props.setProperty("UPLOAD_ROOT", folder.getId());
  return folder;
}
function child_(parent, name) {
  const it = parent.getFoldersByName(name);
  return it.hasNext() ? it.next() : parent.createFolder(name);
}
