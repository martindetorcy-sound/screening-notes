// Screening Notes → Pro Tools markers
//
// Reads the CSV files exported by the Screening Notes app (one per person, or the merged CSV
// from the markers page; the earlier "…_markers.txt" files work too) and creates one marker
// (Memory Location) per note in the Pro Tools session that is open, through Avid's
// Pro Tools Scripting SDK (PTSL, built into Pro Tools 2023.3 and later).
//
// Runs on any Mac with nothing to install: JavaScript for Automation + the system's curl.
//   • As an app: double-click "Screening Markers.app", or drop one or more CSV files on it.
//   • From Terminal: osascript -l JavaScript pt-markers.js notes1.csv [notes2.csv …]
//
// Several people's notes can go into the same session: each marker starts with the person's
// code (e.g. "MAR"). Markers are created without colour.

'use strict';

var PTSL_URL = 'http://127.0.0.1:31416/ptsl.PTSL/SendGrpcRequest';
var PTSL_VERSION = 5;
var CMD = { HostReadyCheck: 13, GetSessionTimeCodeRate: 38, GetSessionName: 42, RegisterConnection: 70, CreateMemoryLocation: 71, SetMainCounterFormat: 100, GetMainCounterFormat: 102 };
var STATUS_COMPLETED = 3, STATUS_FAILED = 4;
var NAME_MAX = 31;

/* ---------------- Texts ---------------- */

var TXT = {
  fr: {
    choose: 'Choisis le ou les fichiers CSV exportés par Screening Notes',
    no_pt: 'Pro Tools ne répond pas.\n\nOuvre Pro Tools (2023.3 ou plus récent) avec la session où mettre les markers, puis relance.',
    no_session: 'Aucune session n’est ouverte dans Pro Tools.',
    bad_file: 'Ce fichier n’est pas un CSV de Screening Notes :\n',
    confirm: 'Ajouter {n} markers dans la session « {session} » ?\n\n{files}',
    fps_warn: '\n\nAttention : le fps des notes ({file}) est différent de celui de la session ({session}). Les TC seront convertis.',
    done: '{ok} markers ajoutés dans « {session} ».',
    failed: '\n\n{n} n’ont pas pu être créés :\n{list}',
    add: 'Ajouter', cancel: 'Annuler', voice: 'note vocale',
  },
  en: {
    choose: 'Choose the CSV file(s) exported by Screening Notes',
    no_pt: 'Pro Tools is not answering.\n\nOpen Pro Tools (2023.3 or later) with the session that should get the markers, then try again.',
    no_session: 'No session is open in Pro Tools.',
    bad_file: 'This file is not a Screening Notes CSV:\n',
    confirm: 'Add {n} markers to the session “{session}”?\n\n{files}',
    fps_warn: '\n\nWarning: the notes’ fps ({file}) differs from the session’s ({session}). Timecodes will be converted.',
    done: '{ok} markers added to “{session}”.',
    failed: '\n\n{n} could not be created:\n{list}',
    add: 'Add', cancel: 'Cancel', voice: 'voice note',
  },
  es: {
    choose: 'Elige el o los archivos CSV exportados por Screening Notes',
    no_pt: 'Pro Tools no responde.\n\nAbre Pro Tools (2023.3 o posterior) con la sesión que debe recibir los marcadores y vuelve a intentarlo.',
    no_session: 'No hay ninguna sesión abierta en Pro Tools.',
    bad_file: 'Este archivo no es un CSV de Screening Notes:\n',
    confirm: '¿Añadir {n} marcadores a la sesión «{session}»?\n\n{files}',
    fps_warn: '\n\nAtención: los fps de las notas ({file}) son distintos de los de la sesión ({session}). Los TC se convertirán.',
    done: '{ok} marcadores añadidos a «{session}».',
    failed: '\n\n{n} no se pudieron crear:\n{list}',
    add: 'Añadir', cancel: 'Cancelar', voice: 'nota de voz',
  },
};
var lang = 'fr';
function tr(key, vars) {
  var s = (TXT[lang] || TXT.fr)[key] || TXT.fr[key] || key;
  if (vars) s = s.replace(/\{(\w+)\}/g, function (_, k) { return k in vars ? String(vars[k]) : ''; });
  return s;
}

/* ---------------- Platform (JXA on the Mac, Node for tests) ---------------- */

var IS_JXA = typeof Application !== 'undefined' && typeof ObjC !== 'undefined';
var app = null;
if (IS_JXA) { ObjC.import('Foundation'); app = Application.currentApplication(); app.includeStandardAdditions = true; }

function sh(cmd) {
  if (IS_JXA) return app.doShellScript(cmd);
  return require('child_process').execSync(cmd, { encoding: 'utf8' }).replace(/\n$/, '');
}
function q(s) { return "'" + String(s).replace(/'/g, "'\\''") + "'"; }
function readText(path) {
  if (IS_JXA) {
    var s = $.NSString.stringWithContentsOfFileEncodingError(path, $.NSUTF8StringEncoding, null);
    return s.isNil() ? null : s.js;
  }
  try { return require('fs').readFileSync(path, 'utf8'); } catch (e) { return null; }
}
function tmpDir() { return sh('mktemp -d "${TMPDIR:-/tmp}/screeningmarkers.XXXXXX"'); }

/* ---------------- Minimal protobuf + gRPC over curl ---------------- */

function utf8Bytes(str) {
  var b = unescape(encodeURIComponent(str)), out = [];
  for (var i = 0; i < b.length; i++) out.push(b.charCodeAt(i));
  return out;
}
function utf8String(bytes) {
  var s = '';
  for (var i = 0; i < bytes.length; i++) s += String.fromCharCode(bytes[i]);
  try { return decodeURIComponent(escape(s)); } catch (e) { return s; }
}
function varint(n) { var out = []; while (n > 127) { out.push((n & 127) | 128); n = Math.floor(n / 128); } out.push(n); return out; }
function fieldVarint(no, n) { return varint(no << 3).concat(varint(n)); }
function fieldBytes(no, bytes) { return varint((no << 3) | 2).concat(varint(bytes.length), bytes); }

// ptsl.Request { RequestHeader header = 1; string request_body_json = 2; }
// ptsl.RequestHeader { string task_id = 1; CommandId command = 2; int32 version = 3; string session_id = 4; }
function encodeRequest(command, sessionId, bodyJson) {
  var header = fieldVarint(2, command).concat(fieldVarint(3, PTSL_VERSION));
  if (sessionId) header = header.concat(fieldBytes(4, utf8Bytes(sessionId)));
  var msg = fieldBytes(1, header);
  if (bodyJson) msg = msg.concat(fieldBytes(2, utf8Bytes(bodyJson)));
  return msg;
}

function parseFields(bytes) {
  var f = {}, i = 0;
  function rv() { var r = 0, m = 1, b; do { b = bytes[i++]; r += (b & 127) * m; m *= 128; } while (b & 128); return r; }
  while (i < bytes.length) {
    var key = rv(), no = Math.floor(key / 8), wt = key & 7, val;
    if (wt === 0) val = rv();
    else if (wt === 2) { var len = rv(); val = bytes.slice(i, i + len); i += len; }
    else if (wt === 5) { val = bytes.slice(i, i + 4); i += 4; }
    else if (wt === 1) { val = bytes.slice(i, i + 8); i += 8; }
    else throw new Error('protobuf: wire type ' + wt);
    f[no] = val;
  }
  return f;
}

// ptsl.Response { ResponseHeader header = 1; string response_body_json = 2; string response_error_json = 3; }
// ptsl.ResponseHeader { … TaskStatus status = 3; … }
function decodeResponse(bytes) {
  var f = parseFields(bytes);
  var header = f[1] ? parseFields(f[1]) : {};
  return { status: header[3] || 0, body: f[2] ? utf8String(f[2]) : '', error: f[3] ? utf8String(f[3]) : '' };
}

function toHex(bytes) { var s = ''; for (var i = 0; i < bytes.length; i++) s += (bytes[i] < 16 ? '0' : '') + bytes[i].toString(16); return s; }
function fromHex(h) { var out = []; for (var i = 0; i + 1 < h.length; i += 2) out.push(parseInt(h.substr(i, 2), 16)); return out; }

var WORK = null;
function grpc(command, sessionId, body) {
  var msg = encodeRequest(command, sessionId, body ? JSON.stringify(body) : '');
  var len = msg.length;
  var frame = [0, (len >>> 24) & 255, (len >>> 16) & 255, (len >>> 8) & 255, len & 255].concat(msg);
  if (!WORK) WORK = tmpDir();
  var req = WORK + '/req.bin', res = WORK + '/res.bin';
  var hex;
  try {
    hex = sh("printf %s " + toHex(frame) + " | xxd -r -p > " + q(req) +
      " && curl -s --max-time 30 --http2-prior-knowledge -X POST -H 'content-type: application/grpc' -H 'te: trailers'" +
      " --data-binary @" + q(req) + " -o " + q(res) + " " + PTSL_URL +
      " && xxd -p " + q(res) + " | tr -d '\\n'");
  } catch (e) {
    var err = new Error('no_pt'); err.noPT = true; throw err;
  }
  var bytes = fromHex(hex);
  if (bytes.length < 5) { var e2 = new Error('no_pt'); e2.noPT = true; throw e2; }
  var n = (bytes[1] << 24 | bytes[2] << 16 | bytes[3] << 8 | bytes[4]) >>> 0;
  var r = decodeResponse(bytes.slice(5, 5 + n));
  var parsed = null;
  try { parsed = r.body ? JSON.parse(r.body) : {}; } catch (e) { parsed = {}; }
  if (r.status === STATUS_FAILED) {
    var msgs = [];
    try { (JSON.parse(r.error).errors || []).forEach(function (x) { msgs.push(x.command_error_message || x.command_error_type); }); } catch (e) { msgs.push(r.error); }
    throw new Error(msgs.join('; ') || 'PTSL error');
  }
  return parsed;
}

/* ---------------- Timecode ---------------- */

var APP_RATES = { '23.976': [24, 24000 / 1001, false], '24': [24, 24, false], '25': [25, 25, false], '29.97': [30, 30000 / 1001, false], '29.97df': [30, 30000 / 1001, true], '30': [30, 30, false], '48': [48, 48, false], '50': [50, 50, false], '59.94': [60, 60000 / 1001, false], '59.94df': [60, 60000 / 1001, true], '60': [60, 60, false] };
var PT_RATES = {
  STCR_Fps23976: [24, 24000 / 1001, false], STCR_Fps24: [24, 24, false], STCR_Fps25: [25, 25, false],
  STCR_Fps2997: [30, 30000 / 1001, false], STCR_Fps2997Drop: [30, 30000 / 1001, true], SSTCRate_Fps2997Drop: [30, 30000 / 1001, true],
  STCR_Fps30: [30, 30, false], STCR_Fps30Drop: [30, 30, true], STCR_Fps47952: [48, 48000 / 1001, false], STCR_Fps48: [48, 48, false],
  STCR_Fps50: [50, 50, false], STCR_Fps5994: [60, 60000 / 1001, false], STCR_Fps5994Drop: [60, 60000 / 1001, true],
  STCR_Fps60: [60, 60, false], STCR_Fps60Drop: [60, 60, true], STCR_Fps100: [100, 100, false],
  STCR_Fps11988: [120, 120000 / 1001, false], STCR_Fps11988Drop: [120, 120000 / 1001, true], STCR_Fps120: [120, 120, false], STCR_Fps120Drop: [120, 120, true],
};
function rateLabel(r) { return (Math.round(r[1] * 1000) / 1000) + (r[2] ? ' DF' : ''); }
function sameRate(a, b) { return a && b && a[0] === b[0] && Math.abs(a[1] - b[1]) < 1e-6 && a[2] === b[2]; }

function parseTC(tc, nominal, df) {
  var d = String(tc).replace(/[^0-9]/g, '');
  if (d.length !== 8) return null;
  var n = ((+d.slice(0, 2) * 60 + +d.slice(2, 4)) * 60 + +d.slice(4, 6)) * nominal + +d.slice(6, 8);
  if (!df) return n;
  var minutes = +d.slice(0, 2) * 60 + +d.slice(2, 4);
  return n - Math.round(nominal / 15) * (minutes - Math.floor(minutes / 10));
}
function pad(n) { return (n < 10 ? '0' : '') + n; }
function framesToTC(frames, rate) {
  var nom = rate[0], df = rate[2];
  if (df) {
    var drop = Math.round(nom / 15); // 2 at 30, 4 at 60, 8 at 120
    var per10 = Math.round(rate[1] * 600), per1 = nom * 60 - drop;
    var d = Math.floor(frames / per10), m = frames % per10;
    frames += drop * 9 * d + (m > drop ? drop * Math.floor((m - drop) / per1) : 0);
  }
  var f = frames % nom, s = Math.floor(frames / nom);
  return pad(Math.floor(s / 3600) % 24) + ':' + pad(Math.floor(s / 60) % 60) + ':' + pad(s % 60) + (df ? ';' : ':') + pad(f);
}
// TC from the app, expressed in the session's rate (unchanged when the rates match).
function convertTC(tc, from, to) {
  if (!from || !to || sameRate(from, to)) return tc;
  var seconds = parseTC(tc, from[0], from[2]) / from[1];
  return framesToTC(Math.round(seconds * to[1]), to);
}

/* ---------------- Input files ---------------- */

// CSV with ";", "," or tab as separator, quotes allowed.
function parseCSV(text) {
  var lines = text.split(/\r?\n/), first = lines[0];
  for (var k = 0; k < lines.length; k++) if (/(^|[;,\t"])\s*TC\s*($|[;,\t"])/i.test(lines[k])) { first = lines[k]; break; }
  var sep = [';', '\t', ','].sort(function (a, b) { return first.split(b).length - first.split(a).length; })[0];
  var rows = [], row = [], cell = '', inQ = false;
  for (var i = 0; i < text.length; i++) {
    var c = text.charAt(i);
    if (inQ) { if (c === '"') { if (text.charAt(i + 1) === '"') { cell += '"'; i++; } else inQ = false; } else cell += c; }
    else if (c === '"') inQ = true;
    else if (c === sep) { row.push(cell); cell = ''; }
    else if (c === '\n' || c === '\r') { if (c === '\r' && text.charAt(i + 1) === '\n') i++; row.push(cell); rows.push(row); row = []; cell = ''; }
    else cell += c;
  }
  if (cell || row.length) { row.push(cell); rows.push(row); }
  return rows;
}
var FIELDS = {
  tc: ['tc'], text: ['note', 'nota', 'commentaire', 'comment', 'comentario'], done: ['corrige', 'fixed', 'corregido'],
  tag: ['code', 'codigo'], name: ['auteur', 'author', 'autor'], fps: ['fps'], title: ['titre', 'title', 'titulo']
};
function fieldOf(x) {
  var k = ascii(x).toLowerCase();
  for (var f in FIELDS) if (FIELDS[f].indexOf(k) >= 0) return f;
  return null;
}
function isTC(x) { return /^\d\d[:;.]\d\d[:;.]\d\d[:;.]\d\d$/.test(String(x || '').replace(/^\s+|\s+$/g, '')); }
function trim(x) { return String(x || '').replace(/^\s+|\s+$/g, ''); }

// Returns { notes: [{ tc, tag, name, fps, text, type }] }, or null if the file is not ours.
// CSV columns are found by name (French, English or Spanish):
//  • CSV (current app):  Title, Fps, Code, Author once at the top, then TC, Note, Fixed
//  • CSV (7 Dec 2026):   No, TC, Code, Author, Fps, Note, Title, Fixed (6 Dec 2026: Colour after Author)
//  • CSV (earlier app):  No, Author, TC, TC end, Type, Duration, Comment, Position
//  • "_markers.txt" (earlier app): #meta lines, then TC <tab> TYPE <tab> TEXT
function parseInput(text) {
  if (!text) return null;
  text = text.replace(/^﻿/, '');
  var notes = [];
  if (text.indexOf('#ScreeningNotes markers') === 0) {
    var meta = {};
    text.split(/\r?\n/).forEach(function (line) {
      if (!line) return;
      var p = line.split('\t');
      if (line.charAt(0) === '#') { meta[p[0].slice(1)] = p.slice(1).join('\t'); return; }
      if (!isTC(p[0])) return;
      notes.push({ tc: p[0], tag: trim(meta.tag), name: trim(meta.user), fps: meta.fps || '', text: trim(p.slice(2).join(' ')), type: p[1] || 'text' });
    });
    return notes.length ? { notes: notes, lang: meta.lang } : null;
  }
  var rows = parseCSV(text);
  if (!rows.length) return null;
  var h = -1, col = {}, meta = {}, i, j, f;
  for (i = 0; i < rows.length && h < 0; i++) for (j = 0; j < rows[i].length; j++) if (fieldOf(rows[i][j]) === 'tc') { h = i; break; }
  if (h < 0) col = { tc: 1, tag: 2, name: 3, fps: 4, text: 5 };
  else for (j = 0; j < rows[h].length; j++) { f = fieldOf(rows[h][j]); if (f && !(f in col)) col[f] = j; }
  for (i = 0; i < h; i++) { f = fieldOf(rows[i][0]); if (f) meta[f] = trim(rows[i][1]); }
  function get(r, k) { var v = col[k] !== undefined ? r[col[k]] : undefined; return trim(v !== undefined ? v : meta[k]); }
  for (i = h + 1; i < rows.length; i++) {
    var r = rows[i];
    if (!isTC(r[col.tc])) continue;
    var nm = get(r, 'name');
    notes.push({ tc: trim(r[col.tc]), tag: (get(r, 'tag') || nm).toUpperCase(), name: nm, fps: get(r, 'fps'), text: get(r, 'text'), type: 'text' });
  }
  return notes.length ? { notes: notes } : null;
}

// Plain ASCII, like the app's exports (é → e, typographic quotes and dashes replaced).
var ASCII_MAP = { 'œ': 'oe', 'Œ': 'OE', 'æ': 'ae', 'Æ': 'AE', 'ß': 'ss', 'ø': 'o', 'Ø': 'O', '‘': "'", '’': "'", '‚': "'", '“': '"', '”': '"', '„': '"', '«': '"', '»': '"', '–': '-', '—': '-', '−': '-', '…': '...', '•': '-', '·': '-', '\u00a0': ' ', '\u202f': ' ' };
function ascii(x) {
  var s = String(x || '').replace(/[^\x00-\x7f]/g, function (c) { return ASCII_MAP[c] || c; });
  if (s.normalize) s = s.normalize('NFD').replace(/[\u0300-\u036f]/g, '');
  return s.replace(/[¡¿]/g, '').replace(/[\t\r\n]+/g, ' ').replace(/[^\x20-\x7e]/g, '').replace(/ {2,}/g, ' ').replace(/^\s+|\s+$/g, '');
}

function markerFor(note, index) {
  var tag = ascii(note.tag);
  var text = ascii(note.text);
  var body = text || (tr('voice') + ' ' + index);
  var name = ascii((tag ? tag + ' ' : '') + body);
  if (name.length > NAME_MAX) name = name.slice(0, NAME_MAX).replace(/\s+$/, '');
  note = { name: ascii(note.name), type: note.type, text: text };
  var who = note.name ? note.name + (tag && tag !== note.name.toUpperCase() ? ' (' + tag + ')' : '') : tag;
  var comments = ascii([who, note.type === 'voice' ? tr('voice') : '', note.text].filter(function (x) { return x; }).join(' - '));
  return { name: name, comments: comments };
}

/* ---------------- Main ---------------- */

function createMarkers(files, ui) {
  var parsed = [];
  for (var i = 0; i < files.length; i++) {
    var p = parseInput(readText(files[i]));
    if (!p) { ui.alert(tr('bad_file') + files[i]); return; }
    p.path = files[i];
    parsed.push(p);
  }
  if (parsed[0] && parsed[0].lang) lang = parsed[0].lang;

  var sid;
  try {
    grpc(CMD.HostReadyCheck, '', null);
    sid = grpc(CMD.RegisterConnection, '', { company_name: 'Screening Notes', application_name: 'Screening Markers' }).session_id;
  } catch (e) { ui.alert(e.noPT ? tr('no_pt') : String(e.message)); return; }

  var session = '';
  try { session = grpc(CMD.GetSessionName, sid, null).session_name || ''; } catch (e) { /* checked below */ }
  if (!session) { ui.alert(tr('no_session')); return; }

  var sessionRate = null;
  try { sessionRate = PT_RATES[grpc(CMD.GetSessionTimeCodeRate, sid, null).current_setting] || null; } catch (e) { /* keep TC as is */ }

  var total = 0, summary = [], warn = '';
  parsed.forEach(function (p) {
    total += p.notes.length;
    var who = [];
    p.notes.forEach(function (n) {
      var w = n.name || n.tag || '?';
      if (who.indexOf(w) < 0) who.push(w);
      var r = APP_RATES[n.fps];
      if (sessionRate && r && !sameRate(r, sessionRate) && !warn) warn = tr('fps_warn', { file: rateLabel(r), session: rateLabel(sessionRate) });
    });
    summary.push(who.join(', ') + ' : ' + p.notes.length + ' — ' + p.path.split('/').pop());
  });
  if (!ui.confirm(tr('confirm', { n: total, session: session, files: summary.join('\n') }) + warn)) return;

  // Times are read in the main counter's format: switch it to timecode, then put it back.
  var previous = null;
  try {
    var c = grpc(CMD.GetMainCounterFormat, sid, null);
    var currentScale = c.current_setting || c.current_type || '';
    if (currentScale && !/time\s*code/i.test(currentScale)) {
      previous = currentScale;
      grpc(CMD.SetMainCounterFormat, sid, { time_scale: 'TimeCode' });
    }
  } catch (e) { /* older Pro Tools: assume timecode */ }

  var ok = 0, failed = [];
  try {
    parsed.forEach(function (p) {
      p.notes.forEach(function (note, k) {
        var m = markerFor(note, k + 1);
        var tc = convertTC(note.tc.replace(/[;.]/g, ':'), APP_RATES[note.fps], sessionRate);
        var body = {
          name: m.name, start_time: tc, end_time: tc,
          time_properties: 'TP_Marker', reference: 'MLR_Absolute', location: 'MLC_MainRuler',
          general_properties: { zoom_settings: false, pre_post_roll_times: false, track_visibility: false, track_heights: false, group_enables: false, window_configuration: false },
          comments: m.comments,
        };
        try {
          grpc(CMD.CreateMemoryLocation, sid, body);
          ok++;
        } catch (e) {
          failed.push(note.tc + ' ' + m.name + ' — ' + e.message);
        }
      });
    });
  } finally {
    if (previous) { try { grpc(CMD.SetMainCounterFormat, sid, { time_scale: previous }); } catch (e) { /* ignore */ } }
  }
  var msg = tr('done', { ok: ok, session: session });
  if (failed.length) msg += tr('failed', { n: failed.length, list: failed.slice(0, 12).join('\n') });
  ui.alert(msg);
  return { ok: ok, failed: failed };
}

/* ---------------- Entry points ---------------- */

var jxaUI = {
  alert: function (m) { app.activate(); app.displayDialog(m, { buttons: ['OK'], defaultButton: 'OK', withTitle: 'Screening Markers' }); },
  confirm: function (m) {
    app.activate();
    try { app.displayDialog(m, { buttons: [tr('cancel'), tr('add')], defaultButton: tr('add'), cancelButton: tr('cancel'), withTitle: 'Screening Markers' }); return true; }
    catch (e) { return false; }
  },
};

function cleanup() { if (WORK) { try { sh('rm -f ' + q(WORK + '/req.bin') + ' ' + q(WORK + '/res.bin') + ' && rmdir ' + q(WORK)); } catch (e) { /* ignore */ } WORK = null; } }

function runWith(paths) {
  try { createMarkers(paths, jxaUI); } finally { cleanup(); }
}

// Dropped on the app.
function openDocuments(docs) {
  runWith(docs.map(function (d) { return d.toString(); }));
}

// Double-clicked, or run with osascript.
function run(argv) {
  if (!IS_JXA) return;
  var paths = (argv || []).filter(function (a) { return a; });
  if (!paths.length) {
    var sys = (($.NSLocale.preferredLanguages.firstObject.js) || 'fr').slice(0, 2);
    if (TXT[sys]) lang = sys;
    app.activate();
    var picked;
    try { picked = app.chooseFile({ withPrompt: tr('choose'), multipleSelectionsAllowed: true }); } catch (e) { return; }
    paths = [].concat(picked).map(function (f) { return f.toString(); });
  }
  runWith(paths);
}

if (!IS_JXA && typeof module !== 'undefined') {
  module.exports = { encodeRequest: encodeRequest, decodeResponse: decodeResponse, parseInput: parseInput, markerFor: markerFor, convertTC: convertTC, framesToTC: framesToTC, createMarkers: createMarkers, cleanup: cleanup, APP_RATES: APP_RATES, PT_RATES: PT_RATES, setURL: function (u) { PTSL_URL = u; } };
}
