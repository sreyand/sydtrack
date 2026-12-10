'use strict';

const fs = require('fs');
const path = require('path');
const { createHash } = require('crypto');
const { migrateDay, todayKey, emptyDay } = require('./store');
const { LEGACY_BACKUP_FORMAT } = require('./legacy-data-dir');
const { writeJson, validDateKey } = require('./json-file');
const { validateProfiles } = require('./focus-profiles');
const { normalizeTimeline, MAX_SEGMENTS } = require('./timeline');
const { normalizeImportReceipts } = require('./rollups');

function appVersion() {
  try {
    const pkg = require(path.join(__dirname, '..', 'package.json'));
    return pkg.version || '1.0.0';
  } catch (_) {
    return '1.0.0';
  }
}

/**
 * Build a portable .sydtrack backup object from a store + optional rules/ignore.
 */
function buildExport(store, opts) {
  const options = opts || {};
  const includeSettings = !!options.includeSettings;
  const includeRules = !!options.includeRules;
  const includeIgnore = !!options.includeIgnore;

  const payload = {
    format: 'sydtrack-backup',
    schemaVersion: 1,
    exportedAt: new Date().toISOString(),
    appVersion: appVersion(),
    days: store.allDaysMap()
  };

  if (includeSettings) {
    const { trackingPauseDate, ...preferences } = store.getSettings();
    payload.settings = preferences;
  }
  if (includeRules && options.rules) {
    payload.rules = {
      productive: (options.rules.productive || []).slice(),
      unproductive: (options.rules.unproductive || []).slice(),
      other: (options.rules.other || []).slice()
    };
  }
  if (includeIgnore && options.ignore) {
    payload.ignore = Array.isArray(options.ignore)
      ? options.ignore.slice()
      : (options.ignore.ignore || []).slice();
  }

  if (options.sessionManager) payload.sessions = options.sessionManager.exportHistory();
  if (options.identities) payload.identities = structuredClone(options.identities);
  if (options.focusProfiles) payload.profiles = options.focusProfiles.snapshot();
  if (options.browserKeywords) {
    payload.browserKeywords = {
      productive: (options.browserKeywords.productive || []).slice(),
      unproductive: (options.browserKeywords.unproductive || []).slice()
    };
  }
  return payload;
}

/**
 * Import a .sydtrack backup into store.
 * mode: 'merge' | 'replace'
 * Returns { ok, daysImported, appliedSettings, appliedRules, appliedIgnore, error? }
 */
function importBackup(store, obj, opts) {
  const options = opts || {};
  const mode = options.mode === 'replace' ? 'replace' : 'merge';
  const result = {
    ok: false,
    daysImported: 0,
    appliedSettings: false,
    appliedRules: false,
    appliedIgnore: false
  };

  if (obj && obj.format === LEGACY_BACKUP_FORMAT) obj = Object.assign({}, obj, { format: 'sydtrack-backup' });
  if (!obj || obj.format !== 'sydtrack-backup') {
    result.error = 'Invalid backup: missing format sydtrack-backup';
    return result;
  }
  if (Number(obj.schemaVersion) !== 1) {
    result.error = `Unsupported schemaVersion: ${obj.schemaVersion}`;
    return result;
  }

  // Validate the entire payload before replace can clear any user data.
  try { validateBackup(obj); } catch (err) {
    result.error = err.message;
    return result;
  }
  if (mode === 'replace') {
    const cleared = store.clearAllHistory();
    if (!cleared.ok) return { ...result, error: 'Could not clear existing activity before restoring the backup.' };
  }

  Object.assign(result, importActivityDays(store, obj.days, options));

  if (obj.settings && typeof obj.settings === 'object' && options.applySettings !== false) {
    const next = store.applyImportedSettings
      ? store.applyImportedSettings(obj.settings)
      : store.updateSettings(obj.settings);
    if (options.onSettings) options.onSettings(next);
    result.appliedSettings = true;
  }

  if (obj.rules && options.onRules) {
    options.onRules(obj.rules);
    result.appliedRules = true;
  }
  if (obj.ignore && options.onIgnore) {
    const list = Array.isArray(obj.ignore) ? obj.ignore : obj.ignore.ignore || [];
    options.onIgnore(list);
    result.appliedIgnore = true;
  }

  if (obj.identities && options.onIdentities) {
    options.onIdentities(obj.identities);
    result.appliedIdentities = true;
  }
  if (obj.browserKeywords && options.onBrowserKeywords) {
    options.onBrowserKeywords(obj.browserKeywords);
    result.appliedBrowserKeywords = true;
  }
  if (obj.sessions && options.sessionManager) result.sessionsImported = options.sessionManager.importHistory(obj.sessions, mode);
  if (obj.profiles && options.focusProfiles) options.focusProfiles.restore(obj.profiles);
  result.ok = true;
  store.pruneOldHistory();
  return result;
}

function validateBackup(obj) {
  if (obj.profiles != null) validateProfiles(obj.profiles);
  const record = (value) => value && typeof value === 'object' && !Array.isArray(value);
  const fail = (message) => { throw new Error('Invalid backup: ' + message); };
  const number = (value) => typeof value === 'number' && Number.isFinite(value) && value >= 0;
  const appMap = (map) => {
    if (map == null) return;
    if (!record(map)) fail('app totals must be an object');
    for (const info of Object.values(map)) {
      if (!record(info) || !number(info.seconds) || !['productive', 'unproductive', 'other', 'ignored'].includes(info.category)) fail('invalid app total');
    }
  };
  const totals = (map) => {
    if (map == null) return;
    if (!record(map)) fail('category totals must be an object');
    for (const cat of ['productive', 'unproductive', 'other']) {
      if (map[cat] != null && !number(map[cat])) fail('invalid category total');
    }
  };
  const tags = (list) => {
    if (!Array.isArray(list) || list.some((x) => typeof x !== 'string')) fail('tags must be string arrays');
  };
  if (!record(obj.days)) fail('days must be an object');
  for (const [key, day] of Object.entries(obj.days)) {
    if (!validDateKey(key) || !record(day)) fail('invalid day');
    appMap(day.byApp); totals(day.byCategory);
    if (day.byHour != null) {
      if (!Array.isArray(day.byHour) || day.byHour.length !== 24) fail('expected 24 hourly buckets');
      for (const hour of day.byHour) {
        if (!record(hour)) fail('invalid hour');
        totals(hour); appMap(hour.byApp);
      }
    }
    if (day.timeline != null && (!Array.isArray(day.timeline) || day.timeline.length > MAX_SEGMENTS ||
      day.timeline.some(segment => !record(segment) ||
        normalizeTimeline([segment], key).length !== 1))) fail('invalid timeline');
  }
  if (obj.settings != null && !record(obj.settings)) fail('invalid settings');
  if (obj.rules != null) {
    if (!record(obj.rules)) fail('invalid rules');
    tags(obj.rules.productive); tags(obj.rules.unproductive);
    if (obj.rules.other != null) tags(obj.rules.other);
  }
  if (obj.ignore != null) tags(Array.isArray(obj.ignore) ? obj.ignore : obj.ignore.ignore);
  if (obj.identities != null) {
    if (!record(obj.identities)) fail('invalid identities');
    for (const key of ['productiveApps', 'ignoredApps']) tags(obj.identities[key]);
    if (obj.identities.browserApps != null) tags(obj.identities.browserApps);
  }
  if (obj.browserKeywords != null) {
    if (!record(obj.browserKeywords)) fail('invalid browser keywords');
    tags(obj.browserKeywords.productive);
    tags(obj.browserKeywords.unproductive);
  }
  if (obj.sessions != null) {
    if (!record(obj.sessions)) fail('invalid sessions');
    const ids = new Set();
    for (const [date, entries] of Object.entries(obj.sessions)) {
      if (!validDateKey(date) || !Array.isArray(entries)) fail('invalid session day');
      for (const entry of entries) {
        if (!record(entry) || typeof entry.id !== 'string' || !entry.id || ids.has(entry.id) || entry.date !== date ||
          !['completed', 'stopped'].includes(entry.status) || !number(entry.startedAt) || !number(entry.endedAt) || entry.endedAt < entry.startedAt ||
          !number(entry.plannedSec) || !number(entry.elapsedSec) || !number(entry.distractionCount) || !Array.isArray(entry.topApps)) fail('invalid session');
        if (entry.intention != null && (typeof entry.intention !== 'string' || entry.intention.length > 80 || /[\x00-\x1f\x7f]/.test(entry.intention))) fail('invalid session intention');
        ids.add(entry.id);
        for (const app of entry.topApps) if (!record(app) || typeof app.name !== 'string' || !number(app.seconds) || !['productive', 'unproductive', 'other', 'ignored'].includes(app.category)) fail('invalid session app');
      }
    }
  }
  // Reject prototype setters even in optional settings before Object.assign.
  const inspect = (value) => {
    if (!value || typeof value !== 'object') return;
    for (const [key, child] of Object.entries(value)) {
      if (['__proto__', 'constructor', 'prototype'].includes(key)) fail('unsafe object key');
      inspect(child);
    }
  };
  inspect(obj);
}

function activityReceipt(day) {
  const { byApp, byHour, byCategory, timeline } = day;
  const canonical = JSON.stringify({ byApp, byHour, byCategory, timeline }, (_key, value) =>
    value && typeof value === 'object' && !Array.isArray(value)
      ? Object.fromEntries(Object.keys(value).sort().map(key => [key, value[key]]))
      : value);
  return createHash('sha256').update(canonical).digest('hex');
}

function hasActivity(day) {
  return day && (Object.keys(day.byApp).length > 0 || Object.values(day.byCategory).some(seconds => seconds > 0) ||
    day.timeline.length > 0 || day.byHour.some(hour => hour.productive || hour.unproductive || hour.other));
}

function inspectActivityDays(store, days) {
  const today = todayKey();
  if (store.getState().date !== today) store.snapshot();
  return Object.entries(days).map(([date, raw]) => {
    const incoming = migrateDay({ ...raw, date });
    const current = date === today ? migrateDay(store.getState()) : store.loadHistoryDay(date);
    const receipt = activityReceipt(incoming);
    const duplicate = current?.importReceipts?.includes(receipt) || (current && receipt === activityReceipt(current));
    return { date, today: date === today, incoming, current, receipt, duplicate, overlap: !!hasActivity(current) };
  });
}

function previewBackupImport(store, backup) {
  if (!backup || !['sydtrack-backup', LEGACY_BACKUP_FORMAT].includes(backup.format) || Number(backup.schemaVersion) !== 1) {
    throw new Error('Invalid or unsupported sydtrack backup.');
  }
  validateBackup(backup);
  const days = inspectActivityDays(store, backup.days);
  return {
    newDays: days.filter(day => !day.duplicate && !day.overlap).length,
    duplicates: days.filter(day => day.duplicate).length,
    overlapDates: days.filter(day => !day.duplicate && day.overlap).map(day => day.date).sort(),
    sessions: Object.values(backup.sessions || {}).reduce((count, entries) => count + entries.length, 0)
  };
}

function importActivityDays(store, days, options) {
  const result = { daysImported: 0, daysAlreadyImported: 0, daysKept: 0 };
  for (const { today, incoming, current, receipt, duplicate, overlap } of inspectActivityDays(store, days)) {
    const replace = options.mode === 'replace';
    if (!replace && duplicate) {
      result.daysAlreadyImported++;
      continue;
    }
    if (!replace && overlap && (options.overlappingDays !== 'add' ||
      (options.addOverlapDates && !options.addOverlapDates.includes(incoming.date)))) {
      result.daysKept++;
      continue;
    }
    const day = !replace && overlap ? mergeDays(current, incoming) : incoming;
    day.importReceipts = normalizeImportReceipts([...(current?.importReceipts || []), ...(incoming.importReceipts || []), receipt]);
    if (today) store.replaceToday(day);
    else store.writeHistoryDay(day);
    result.daysImported++;
  }
  return result;
}

function mergeDays(a, b) {
  const out = migrateDay(a);
  const other = migrateDay(b);
  for (const cat of ['productive', 'unproductive', 'other']) {
    out.byCategory[cat] = (out.byCategory[cat] || 0) + (other.byCategory[cat] || 0);
  }
  for (let h = 0; h < 24; h++) {
    for (const cat of ['productive', 'unproductive', 'other']) {
      out.byHour[h][cat] =
        (out.byHour[h][cat] || 0) + ((other.byHour[h] && other.byHour[h][cat]) || 0);
    }
    mergeAppMap(out.byHour[h].byApp, other.byHour[h].byApp);
  }
  mergeAppMap(out.byApp, other.byApp);
  out.timeline = normalizeTimeline([...out.timeline, ...other.timeline], out.date);
  out.unproductiveStreak = Math.max(out.unproductiveStreak || 0, other.unproductiveStreak || 0);
  out.lastReminderAt = Math.max(out.lastReminderAt || 0, other.lastReminderAt || 0);
  return out;
}

function mergeAppMap(target, source) {
  for (const [key, info] of Object.entries(source || {})) {
    if (!target[key]) target[key] = { ...info };
    else target[key].seconds += info.seconds;
  }
}

function clearToday(store) {
  return store.clearToday();
}

function clearAllHistory(store) {
  return store.clearAllHistory();
}

function writeBackupFile(filePath, payload) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  writeJson(filePath, payload);
}

function readBackupFile(filePath) {
  return JSON.parse(fs.readFileSync(filePath, 'utf8'));
}

module.exports = {
  buildExport,
  importBackup,
  previewBackupImport,
  clearToday,
  clearAllHistory,
  writeBackupFile,
  readBackupFile,
  appVersion,
  mergeDays
};
