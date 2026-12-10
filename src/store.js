'use strict';

const fs = require('fs');
const path = require('path');
const { createHash } = require('crypto');
const { writeJson, validDateKey, readRecoverableJson } = require('./json-file');
const { buildRollup, writeRollup, readRollup, listRollupDates, dayFromRollup, removeRollups, normalizeImportReceipts } = require('./rollups');
const { purgeExpiredRaw, clearJournal } = require('./retention');
const { migrateStorage } = require('./storage-schema');
const { canonicalAppName, isBrowserProcess } = require('./classifier');
const { isUnrecognizedReason } = require('./browser-rules');
const { migrateGoalSettings } = require('../renderer/lib/goals');
const { appendSegment, normalizeTimeline } = require('./timeline');
const { WINDOW_SHORTCUTS } = require('./window-shortcut');
const { THEME_IDS, normalizeTheme } = require('./theme');
const { normalizeRotationMode } = require('./theme-rotation');

function sanitizeDesktopPreferences(value) {
  return { ...value,
    resumeTrackingNextDay: value.resumeTrackingNextDay === true,
    trackingPauseDate: value.trackingPaused === true && value.onboardingComplete !== false &&
      value.trackingPauseUntil === 0 && validDateKey(value.trackingPauseDate) ? value.trackingPauseDate : '',
    theme: normalizeTheme(value.theme),
    uiMotionEnabled: value.uiMotionEnabled === true,
    uiGlistenEnabled: value.uiGlistenEnabled === true,
    windowShortcut: WINDOW_SHORTCUTS.includes(value.windowShortcut) ? value.windowShortcut : '',
    themeRotationEnabled: value.themeRotationEnabled === true,
    themeRotationMode: normalizeRotationMode(value.themeRotationMode),
    themeRotationAnchorDate: validDateKey(value.themeRotationAnchorDate) ? value.themeRotationAnchorDate : '',
    themeRotationAnchorTheme: THEME_IDS.includes(value.themeRotationAnchorTheme) ? value.themeRotationAnchorTheme : ''
  };
}

function todayKey(at) {
  const d = at === undefined ? new Date() : new Date(at);
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

const MAX_HISTORY_DAYS = 90;
const SETTINGS_BACKUP_KEEP = 3;

function emptyHour() {
  return { productive: 0, unproductive: 0, other: 0, byApp: Object.create(null) };
}

function emptyByHour() {
  return Array.from({ length: 24 }, () => emptyHour());
}

function appCategoryKey(app, category) {
  if (category === 'productive' || category === 'unproductive') {
    return String(app) + '::' + category;
  }
  return String(app);
}

function activityKey(app, category, activity) {
  return activity ? '@activity:' + JSON.stringify([app, activity.category, activity.reason, category]) : appCategoryKey(app, category);
}
function activityParts(key) {
  try {
    if (!String(key).startsWith('@activity:')) return null;
    const value = JSON.parse(key.slice(10));
    return Array.isArray(value) && value.length === 4 && value.every(v => typeof v === 'string') ? value : null;
  } catch (_) { return null; }
}
function activityId(key, info) {
  const parts = activityParts(key);
  return JSON.stringify(parts ? parts.slice(0, 3) : [appEntryName(key), info.category, 'Keyword not recorded']);
}

function timelineActivityRef(id) {
  return createHash('sha256').update(id).digest('hex');
}

function reclassifyTimeline(day, refs, category, destinationRef) {
  day.timeline = normalizeTimeline(day.timeline.map(segment => refs.has(segment.activityRef)
    ? { ...segment, kind: category, activityRef: destinationRef || segment.activityRef }
    : segment), day.date);
}

function toRollup(day) {
  return buildRollup(migrateDay(day), appEntryName);
}

function retentionCutoffKey(now = new Date()) {
  const cutoff = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  cutoff.setDate(cutoff.getDate() - MAX_HISTORY_DAYS);
  const month = String(cutoff.getMonth() + 1).padStart(2, '0');
  const day = String(cutoff.getDate()).padStart(2, '0');
  return `${cutoff.getFullYear()}-${month}-${day}`;
}

function appEntryName(key) {
  const parts = activityParts(key); if (parts) return parts[0];
  const text = String(key);
  const marker = text.lastIndexOf('::');
  if (marker < 0) return text;
  const suffix = text.slice(marker + 2);
  return suffix === 'productive' || suffix === 'unproductive'
    ? text.slice(0, marker)
    : text;
}

function mergeAppEntries(entries) {
  const merged = new Map();
  for (const entry of entries || []) {
    const category =
      entry.category === 'productive' || entry.category === 'unproductive' || entry.category === 'ignored'
        ? entry.category
        : 'other';
    const key = entry.name + '\u0000' + category;
    const current = merged.get(key);
    if (current) {
      current.seconds += entry.seconds;
    } else {
      merged.set(key, { name: entry.name, seconds: entry.seconds, category });
    }
  }
  return Array.from(merged.values());
}

function categoryForStoredApp(name, current, rules) {
  const text = String(name || '').toLowerCase();
  const { isBrowserProcess, classifyWithReason } = require('./classifier');
  const win = { owner: { name } };
  // Original browser titles/URLs are unavailable in history. Preserve their categories.
  if (isBrowserProcess(win, rules && rules.identities)) return current;
  const classified = classifyWithReason(win, rules);
  if (classified.category !== 'other' || classified.source === 'profile keyword') return classified.category;
  const unproductive = (rules && rules.unproductive) || [];
  const productive = (rules && rules.productive) || [];
  if (unproductive.some((keyword) => text.includes(String(keyword).toLowerCase()))) {
    return 'unproductive';
  }
  if (productive.some((keyword) => text.includes(String(keyword).toLowerCase()))) {
    return 'productive';
  }
  return current === 'productive' || current === 'unproductive' ? current : 'other';
}

function emptyDay(date) {
  return {
    date: date || todayKey(),
    byApp: Object.create(null),
    byCategory: { productive: 0, unproductive: 0, other: 0 },
    byHour: emptyByHour(),
    timeline: [],
    unproductiveStreak: 0,
    lastReminderAt: 0
  };
}

/** Migrate older day objects that lack byHour. */
function migrateDay(raw) {
  if (!raw || typeof raw !== 'object') return emptyDay();
  const day = {
    date: raw.date || todayKey(),
    byApp: cloneAppMap(raw.byApp),
    byCategory: Object.assign(
      { productive: 0, unproductive: 0, other: 0 },
      raw.byCategory || {}
    ),
    byHour: Array.isArray(raw.byHour) && raw.byHour.length === 24
      ? raw.byHour.map((h) => {
          const base = emptyHour();
          const src = h && typeof h === 'object' ? h : {};
          const byApp =
            cloneAppMap(src.byApp);
          return Object.assign(base, src, { byApp });
        })
      : emptyByHour(),
    timeline: normalizeTimeline(raw.timeline, raw.date || todayKey()),
    unproductiveStreak: Number(raw.unproductiveStreak) || 0,
    activityCorrections: canonicalizeActivityCorrections(raw.activityCorrections),
    appCorrections: canonicalizeNamedMap(Object.fromEntries(Object.entries(raw.appCorrections || {}).filter(([name, category]) => name && ['productive', 'unproductive', 'ignored', 'other'].includes(category)))),
    lastReminderAt: Number(raw.lastReminderAt) || 0
  };
  const receipts = normalizeImportReceipts(raw.importReceipts);
  if (receipts.length) day.importReceipts = receipts;
  return day;
}

function canonicalizeStoredKey(key, category) {
  const parts = activityParts(key);
  if (parts) {
    const app = canonicalAppName(parts[0]) || parts[0];
    return activityKey(app, parts[3], { category: parts[1], reason: parts[2] });
  }
  const app = canonicalAppName(appEntryName(key)) || appEntryName(key);
  return appCategoryKey(app, category);
}

function cloneAppMap(map) {
  const out = Object.create(null);
  for (const [key, info] of Object.entries(map || {})) {
    if (!info || typeof info !== 'object') continue;
    const category = ['productive', 'unproductive', 'ignored'].includes(info.category) ? info.category : 'other';
    const name = canonicalizeStoredKey(key, category);
    const seconds = Number(info.seconds);
    if (!Number.isFinite(seconds) || seconds < 0) continue;
    if (!out[name]) out[name] = { seconds: 0, category };
    out[name].seconds += seconds;
    out[name].category = category;
  }
  return out;
}

function canonicalizeActivityCorrections(map) {
  const out = {};
  for (const [key, value] of Object.entries(map || {})) {
    if (!['productive', 'unproductive', 'ignored', 'other'].includes(value)) continue;
    let next = key;
    try {
      const parsed = JSON.parse(key);
      if (Array.isArray(parsed) && typeof parsed[0] === 'string') {
        parsed[0] = canonicalAppName(parsed[0]) || parsed[0];
        next = JSON.stringify(parsed);
      }
    } catch (_) {}
    out[next] = value;
  }
  return out;
}

function canonicalizeNamedMap(map) {
  const out = {};
  for (const [name, value] of Object.entries(map || {})) {
    const key = (canonicalAppName(name) || name).toLowerCase();
    if (!key) continue;
    if (!Object.hasOwn(out, key) || name.toLowerCase() === key) out[key] = value;
  }
  return out;
}

/**
 * Mood from productive / (productive + unproductive).
 * Both zero → meh. Stable ids for animal skins via data-mood.
 * thriving >=0.8, focused >=0.6, meh >=0.4, distracted >=0.2, doomscroll <0.2
 */
function moodFromCategories(byCategory) {
  const prod = Number((byCategory && byCategory.productive) || 0);
  const unp = Number((byCategory && byCategory.unproductive) || 0);
  const denom = prod + unp;
  let id = 'meh';
  let ratio = null;
  if (denom > 0) {
    ratio = prod / denom;
    if (ratio >= 0.8) id = 'thriving';
    else if (ratio >= 0.6) id = 'focused';
    else if (ratio >= 0.4) id = 'meh';
    else if (ratio >= 0.2) id = 'distracted';
    else id = 'doomscroll';
  }
  const meta = {
    thriving: { emoji: '😄', label: 'Thriving' },
    focused: { emoji: '🙂', label: 'Focused' },
    meh: { emoji: '😐', label: 'Meh' },
    distracted: { emoji: '😕', label: 'Distracted' },
    doomscroll: { emoji: '😵', label: 'Doomscroll' }
  };
  const m = meta[id] || meta.meh;
  return { id, emoji: m.emoji, label: m.label, ratio };
}

function defaultSettings() {
  return {
    thresholdSec: defaultThresholdSec(),
    demoMode: false,
    launchAtStartup: true,
    onboardingComplete: true,
    trackingPaused: false,
    trackingPauseUntil: 0,
    resumeTrackingNextDay: false,
    trackingPauseDate: '',
    reminderCooldownSec: 90,
    breakReminderEnabled: false,
    breakReminderMinutes: 60,
    idleTimeoutSec: 300,
    trackMusicWhileIdle: false,
    trackVideoWhileIdle: false,
    pollMs: 3000,
    profileShortcut: '',
    windowShortcut: '',
    focusBoost: false,
    focusBoostRestoreSec: null,
    focusBoostSec: 180,
    focusBoostScheduleEnabled: false,
    focusBoostScheduleStart: '09:00',
    focusBoostScheduleEnd: '17:00',
    reminderMessage: "You've been on {app} for a while... maybe it's time to get back?",
    focusBoostReminderMessage: "Hey! focusboost is enabled. Maybe it's time to refocus?",
    dailyGoalSec: 7200,
    sessionHistoryEnabled: true,
    sessionCustomMin: 45,
    notificationsEnabled: true,
    updateChecksEnabled: false,
    theme: 'midnight',
    uiMotionEnabled: false,
    uiGlistenEnabled: false,
    themeRotationEnabled: false,
    themeRotationMode: 'dark',
    themeRotationAnchorDate: '',
    themeRotationAnchorTheme: ''
  };
}

function applyRuntimeEnvironment(settings) {
  if (process.env.SYDTRACK_THRESHOLD_SEC) {
    settings.thresholdSec = Number(process.env.SYDTRACK_THRESHOLD_SEC);
  }
  if (process.env.SYDTRACK_DEMO === '1' || process.env.SYDTRACK_DEMO === 'true') {
    settings.demoMode = true;
  } else if (process.env.SYDTRACK_DEMO === '0' || process.env.SYDTRACK_DEMO === 'false') {
    settings.demoMode = false;
  }
  if (
    process.platform === 'linux' &&
    !process.env.DISPLAY &&
    process.env.SYDTRACK_FORCE_REAL !== '1' &&
    process.env.SYDTRACK_DEMO == null
  ) {
    settings.demoMode = true;
  }
  return settings;
}

function createStore(dataDir, { onRecovery = () => {}, onboardingForNewInstall = false } = {}) {
  fs.mkdirSync(dataDir, { recursive: true });
  const existingActivity = fs.existsSync(path.join(dataDir, 'stats.json')) ||
    fs.existsSync(path.join(dataDir, 'focus-profiles.json')) ||
    fs.existsSync(path.join(dataDir, 'history'));
  removeRetiredFeatureFiles(dataDir);
  const historyDir = path.join(dataDir, 'history');
  fs.mkdirSync(historyDir, { recursive: true });
  const rollupDir = path.join(dataDir, 'rollups');
  const migration = migrateStorage(dataDir, { buildRollup: toRollup });
  const retentionArmed = !migration.skipped;
  fs.mkdirSync(rollupDir, { recursive: true });
  const filePath = path.join(dataDir, 'stats.json');
  const settingsPath = path.join(dataDir, 'settings.json');
  const summaryCache = new Map();

  let state = migrateDay(loadJson(filePath) || emptyDay());
  if (state.date !== todayKey()) {
    archiveDay(state);
    state = emptyDay();
    persistStats();
  }


  let settingsRecovered = false;
  const savedSettings = readRecoverableJson(settingsPath,
    (value) => value !== null && typeof value === 'object' && !Array.isArray(value),
    (report) => { settingsRecovered = true; onRecovery(report); });
  let settings = applyRuntimeEnvironment(Object.assign(defaultSettings(), savedSettings || {}));
  // An existing installation may predate onboarding. Only a genuinely new
  // desktop install waits for consent; older users keep their current flow.
  const firstRun = onboardingForNewInstall && !savedSettings && !settingsRecovered && !existingActivity;
  if (firstRun) {
    settings.onboardingComplete = false;
    settings.trackingPaused = true;
    settings.launchAtStartup = false;
  } else if (!savedSettings || !Object.prototype.hasOwnProperty.call(savedSettings, 'onboardingComplete')) {
    settings.onboardingComplete = true;
  }
  const needsPollMigration = !!(savedSettings && Number(savedSettings.pollMs) === 750);
  if (needsPollMigration) settings.pollMs = 3000;
  const needsGoalMigration = needsGoalSettingsMigration(savedSettings);
  if (needsGoalMigration && savedSettings) backupSettingsFile(settingsPath);
  settings = applyGoalMigration(settings, savedSettings);
  settings = sanitizeDesktopPreferences(settings);
  const dropRetiredSettings = !!(savedSettings && ['decompressBreaksPerDay', 'decompressBreakMinutes', 'gamificationEnabled', 'duckEnabled']
    .some((key) => Object.prototype.hasOwnProperty.call(savedSettings, key)));
  if (settingsRecovered) Object.assign(settings, { trackingPaused: true, trackingPauseUntil: 0, trackingPauseDate: '' });
  if (firstRun || settingsRecovered || needsPollMigration || needsGoalMigration || dropRetiredSettings) persistSettings();

  function archiveDay(day) {
    summaryCache.clear();
    if (!day || !validDateKey(day.date)) throw new Error('Invalid history date');
    try {
      fs.mkdirSync(historyDir, { recursive: true });
      const dest = path.join(historyDir, `${day.date}.json`);
      writeJson(dest, day);
      writeRollup(rollupDir, toRollup(day));
    } catch (err) {
      console.error('[store] archive day failed', err.message);
      throw err;
    }
  }

  function persistStats() {
    try {
      writeJson(filePath, state);
    } catch (err) {
      console.error('[store] persist stats failed', err.message);
      throw err;
    }
  }

  function persistSettings() {
    try {
      writeJson(settingsPath, settings);
    } catch (err) {
      console.error('[store] persist settings failed', err.message);
      throw err;
    }
  }

  function rollIfNeeded() {
    const t = todayKey();
    if (state.date !== t) {
      archiveDay(state);
      pruneOldHistory();
      state = emptyDay(t);
      persistStats();
    }
  }

  function addSeconds(app, category, seconds, activity) {
    rollIfNeeded();
    if (!Number.isFinite(Number(seconds)) || Number(seconds) <= 0 || category === 'ignored') return state;
    addToDay(state, app, category, seconds, new Date().getHours(), activity);
    persistStats();
    return state;
  }

  function addToDay(state, app, category, seconds, hour, activity) {
    const sec = Number.isFinite(Number(seconds)) ? Math.max(0, Number(seconds)) : 0;
    if (sec === 0) return state;
    // Never persist ignored category into totals
    if (category === 'ignored') return state;

    const cat =
      category === 'productive' || category === 'unproductive' ? category : 'other';
    const entryKey = activityKey(app, cat, activity);
    if (!state.byApp[entryKey]) {
      state.byApp[entryKey] = { seconds: 0, category: cat };
    }
    state.byApp[entryKey].seconds += sec;
    state.byApp[entryKey].category = cat;
    if (!state.byCategory[cat]) state.byCategory[cat] = 0;
    state.byCategory[cat] += sec;

    // Hourly buckets (local hour)
    if (!Array.isArray(state.byHour) || state.byHour.length !== 24) {
      state.byHour = emptyByHour();
    }
    if (!state.byHour[hour]) state.byHour[hour] = emptyHour();
    state.byHour[hour][cat] = (state.byHour[hour][cat] || 0) + sec;
    if (!state.byHour[hour].byApp || typeof state.byHour[hour].byApp !== 'object') {
      state.byHour[hour].byApp = {};
    }
    if (!state.byHour[hour].byApp[entryKey]) {
      state.byHour[hour].byApp[entryKey] = { seconds: 0, category: cat };
    }
    state.byHour[hour].byApp[entryKey].seconds += sec;
    state.byHour[hour].byApp[entryKey].category = cat;

    if (category === 'unproductive') {
      state.unproductiveStreak += sec;
    } else {
      state.unproductiveStreak = 0;
    }

    return state;
  }

  // A delayed sample may arrive after snapshot() has already rolled the day.
  // Load that archive before adding, so existing history is never replaced by a fragment.
  function addInterval(app, category, startedAt, endedAt, activity, profileId = null) {
    if (!Number.isFinite(startedAt) || !Number.isFinite(endedAt) || endedAt <= startedAt) return;
    if (category === 'ignored') return;
    rollIfNeeded();
    const ref = timelineActivityRef(activityId(activityKey(app, category, activity), { category }));
    const days = new Map();
    for (let at = startedAt; at < endedAt;) {
      const date = new Date(at);
      const key = todayKey(at);
      const next = Math.min(endedAt, at + 3600000 -
        (date.getMinutes() * 60000 + date.getSeconds() * 1000 + date.getMilliseconds()));
      if (!days.has(key)) days.set(key, key === state.date ? state : loadHistoryDay(key) || emptyDay(key));
      addToDay(days.get(key), app, category, (next - at) / 1000, date.getHours(), activity);
      appendSegment(days.get(key), at, next, category, profileId, ref);
      at = next;
    }
    for (const [key, day] of days) {
      if (key === state.date) persistStats();
      else archiveDay(day);
    }
  }

  function removeSeconds(app, category, seconds) {
    rollIfNeeded();
    let remaining = Math.max(0, Number(seconds) || 0);
    if (!remaining || category === 'ignored') return state;
    const cat = category === 'productive' || category === 'unproductive' ? category : 'other';
    const key = appCategoryKey(app, cat);
    const entry = state.byApp && state.byApp[key];
    const removed = Math.min(remaining, Number(entry && entry.seconds) || 0);
    if (!removed) return state;
    entry.seconds -= removed;
    state.byCategory[cat] = Math.max(0, (Number(state.byCategory[cat]) || 0) - removed);
    remaining = removed;
    for (let hourIndex = new Date().getHours(); hourIndex >= 0 && remaining > 0; hourIndex -= 1) {
      const hour = state.byHour && state.byHour[hourIndex];
      const hourEntry = hour && hour.byApp && hour.byApp[key];
      const take = Math.min(remaining, Number(hourEntry && hourEntry.seconds) || 0);
      if (!take) continue;
      hourEntry.seconds -= take;
      hour[cat] = Math.max(0, (Number(hour[cat]) || 0) - take);
      remaining -= take;
    }
    if (category === 'unproductive') state.unproductiveStreak = 0;
    persistStats();
    return state;
  }

  function reclassifyStoredApps(rules) {
    rollIfNeeded();
    const nextByApp = {};
    const categoryDelta = { productive: 0, unproductive: 0, other: 0 };
    for (const [key, info] of Object.entries(state.byApp || {})) {
      const name = appEntryName(key);
      const current = info && info.category ? info.category : 'other';
      const next = categoryForStoredApp(name, current, rules);
      const seconds = Math.max(0, Number(info && info.seconds) || 0);
      const nextKey = appCategoryKey(name, next);
      if (!nextByApp[nextKey]) nextByApp[nextKey] = { seconds: 0, category: next };
      nextByApp[nextKey].seconds += seconds;
      categoryDelta[current === 'productive' || current === 'unproductive' ? current : 'other'] -= seconds;
      categoryDelta[next] += seconds;
    }
    state.byApp = nextByApp;
    for (const category of ['productive', 'unproductive', 'other']) {
      state.byCategory[category] = Math.max(
        0,
        (Number(state.byCategory[category]) || 0) + categoryDelta[category]
      );
    for (const hour of state.byHour || []) {
      if (!hour || !hour.byApp) continue;
      const nextByHourApp = {};
      const hourDelta = { productive: 0, unproductive: 0, other: 0 };
      for (const [key, info] of Object.entries(hour.byApp)) {
        const name = appEntryName(key);
        const current = info && info.category ? info.category : 'other';
        const next = categoryForStoredApp(name, current, rules);
        const seconds = Math.max(0, Number(info && info.seconds) || 0);
        const nextKey = appCategoryKey(name, next);
        if (!nextByHourApp[nextKey]) nextByHourApp[nextKey] = { seconds: 0, category: next };
        nextByHourApp[nextKey].seconds += seconds;
        const oldCat = current === 'productive' || current === 'unproductive' ? current : 'other';
        hourDelta[oldCat] -= seconds;
        hourDelta[next] += seconds;
      }
      hour.byApp = nextByHourApp;
      for (const category of ['productive', 'unproductive', 'other']) {
        hour[category] = Math.max(0, (Number(hour[category]) || 0) + hourDelta[category]);
      }
    }
    }
    persistStats();
    return state;
  }

  function correctAppToday(name, category) {
    if (typeof name !== 'string' || !name.trim() || name.length > 500 || !['productive', 'unproductive', 'ignored', 'other'].includes(category)) throw new Error('Invalid app correction.');
    rollIfNeeded();
    const next = structuredClone(state);
    const identity = name.toLowerCase();
    const refs = new Set(Object.entries(next.byApp)
      .filter(([key]) => appEntryName(key).toLowerCase() === identity)
      .map(([key, info]) => timelineActivityRef(activityId(key, info))));
    const correctBucket = (bucket, totals) => {
      let seconds = 0;
      for (const [key, info] of Object.entries(bucket.byApp || {})) {
        if (appEntryName(key).toLowerCase() !== identity) continue;
        const value = Number(info.seconds) || 0;
        seconds += value;
        if (info.category !== 'ignored') totals[info.category] = Math.max(0, (totals[info.category] || 0) - value);
        delete bucket.byApp[key];
      }
      if (seconds) {
        bucket.byApp[appCategoryKey(name, category)] = { seconds, category };
        if (category !== 'ignored') totals[category] = (totals[category] || 0) + seconds;
      }
    };
    correctBucket(next, next.byCategory);
    for (const hour of next.byHour) correctBucket(hour, hour);
    next.appCorrections = { ...next.appCorrections, [identity]: category };
    reclassifyTimeline(next, refs, category, timelineActivityRef(activityId(appCategoryKey(name, category), { category })));
    next.unproductiveStreak = 0;
    writeJson(filePath, next);
    state = next;
    return snapshot();
  }

  function correctActivityToday(id, category, identities) {
    rollIfNeeded();
    if (typeof id !== 'string' || !['productive', 'unproductive', 'ignored', 'other'].includes(category)) throw new Error('Invalid activity correction');
    if (!Object.entries(state.byApp).some(([key, info]) => activityId(key, info) === id)) throw new Error('Activity no longer available');
    const [name, originalCategory, reason] = JSON.parse(id);
    if (category !== 'other' && isBrowserProcess({ owner: { name } }, identities) &&
        isUnrecognizedReason(reason)) {
      throw new Error('Unrecognized browser pages cannot be changed as one group. Add a specific title keyword in Focus Tags.');
    }
    return moveActivityCorrection(id, category, category);
  }

  // Capture only the previous override, not a day snapshot. Undo moves the
  // current seconds back, including time earned since the original change.
  function activityUndoState(id) {
    rollIfNeeded();
    const entry = Object.entries(state.byApp).find(([key, info]) => activityId(key, info) === id);
    if (!entry) throw new Error('Activity no longer available');
    return { date: state.date, id, previousCategory: entry[1].category,
      previousOverride: (state.activityCorrections || {})[id] ?? null };
  }

  function restoreActivityCorrection(change) {
    rollIfNeeded();
    const current = activityUndoState(change.id);
    if (current.date !== change.date) throw new Error('This change belongs to a different day.');
    if (current.previousOverride !== change.expectedCategory || current.previousCategory !== change.expectedCategory) {
      throw new Error('This activity changed again. Undo is no longer available.');
    }
    return moveActivityCorrection(change.id, change.previousCategory, change.previousOverride);
  }

  function moveActivityCorrection(id, category, override) {
    const [name, originalCategory, reason] = JSON.parse(id);
    const next = structuredClone(state);
    for (const bucket of [next, ...next.byHour]) {
      const totals = bucket === next ? next.byCategory : bucket;
      let seconds = 0;
      for (const [key, info] of Object.entries(bucket.byApp)) {
        if (activityId(key, info) !== id) continue;
        seconds += info.seconds;
        if (info.category !== 'ignored') totals[info.category] = Math.max(0, (totals[info.category] || 0) - info.seconds);
        delete bucket.byApp[key];
      }
      if (seconds) {
        const key = activityKey(name, category, { category: originalCategory, reason });
        bucket.byApp[key] = { seconds, category };
        if (category !== 'ignored') totals[category] = (totals[category] || 0) + seconds;
      }
    }
    next.activityCorrections = { ...next.activityCorrections };
    if (override === null) delete next.activityCorrections[id];
    else next.activityCorrections[id] = override;
    reclassifyTimeline(next, new Set([timelineActivityRef(id)]), category);
    next.unproductiveStreak = 0;
    writeJson(filePath, next); state = next;
    return snapshot();
  }

  function markReminder() {
    state.lastReminderAt = Date.now();
    persistStats();
  }

  function resetStreak() {
    if (!state.unproductiveStreak) return;
    state.unproductiveStreak = 0;
    persistStats();
  }

  function shouldRemind() {
    const threshold = Number(settings.thresholdSec) || 600;
    const cooldown = (Number(settings.reminderCooldownSec) || 90) * 1000;
    if (state.unproductiveStreak < threshold) return false;
    if (state.lastReminderAt && Date.now() - state.lastReminderAt < cooldown) return false;
    return true;
  }

  function loadHistoryDay(dateKey) {
    if (!validDateKey(dateKey)) return null;
    const raw = loadJson(path.join(historyDir, `${dateKey}.json`));
    if (raw) return migrateDay(raw);
    const rollup = readRollup(rollupDir, dateKey);
    return rollup ? migrateDay(dayFromRollup(rollup)) : null;
  }

  function readRawDay(dateKey) {
    if (!validDateKey(dateKey)) return null;
    const raw = loadJson(path.join(historyDir, `${dateKey}.json`));
    if (!raw) return null;
    const day = migrateDay(raw);
    day.date = dateKey;
    return day;
  }

  function pruneOldHistory() {
    summaryCache.clear();
    if (!retentionArmed) {
      return { purged: [], kept: [], errors: [], skipped: true };
    }
    try {
      return purgeExpiredRaw({
        dataDir,
        historyDir,
        rollupDir,
        cutoffKey: retentionCutoffKey(),
        readRawDay,
        buildRollup: toRollup
      });
    } catch (err) {
      console.error('[store] prune history failed', err.message);
      return { purged: [], kept: [], errors: [{ date: null, message: err.message }] };
    }
  }

  function listHistoryDates() {
    try {
      if (!fs.existsSync(historyDir)) return [];
      return fs
        .readdirSync(historyDir)
        .filter((f) => /^\d{4}-\d{2}-\d{2}\.json$/.test(f))
        .map((f) => f.replace(/\.json$/, ''))
        .sort();
    } catch (_) {
      return [];
    }
  }

  /** Last 7 calendar days including today, oldest → newest. */
  function weekSummary(count = 7) {
    const days = [];
    const now = new Date();
    for (let i = count - 1; i >= 0; i--) {
      const d = new Date(now.getFullYear(), now.getMonth(), now.getDate() - i);
      const y = d.getFullYear();
      const m = String(d.getMonth() + 1).padStart(2, '0');
      const day = String(d.getDate()).padStart(2, '0');
      const key = `${y}-${m}-${day}`;
      if (key !== state.date && summaryCache.has(key)) {
        days.push(structuredClone(summaryCache.get(key)));
        continue;
      }
      let dayObj = null;
      if (key === state.date) {
        dayObj = state;
      } else {
        dayObj = loadHistoryDay(key);
      }
      let topApps = [];
      if (dayObj && dayObj.byApp && typeof dayObj.byApp === 'object') {
        topApps = mergeAppEntries(Object.entries(dayObj.byApp).map(([name, info]) => ({
            name: appEntryName(name),
            seconds: (info && info.seconds) || 0,
            category: (info && info.category) || 'other'
          })))
          .filter((e) => e.category !== 'ignored' && e.seconds > 0)
          .sort((a, b) => b.seconds - a.seconds);
      }
      days.push({
        date: key,
        byCategory: dayObj
          ? Object.assign(
              { productive: 0, unproductive: 0, other: 0 },
              dayObj.byCategory || {}
            )
          : { productive: 0, unproductive: 0, other: 0 },
        apps: topApps,
        topApps: topApps.slice(0, 3)
      });
      if (key !== state.date) summaryCache.set(key, structuredClone(days[days.length - 1]));
    }
    return days;
  }

  /**
  * @param {string[]|null} ignoreList optional — filter ignored process names out of topApps
  *   and subtract their stored totals. Other category totals remain authoritative so a browser
  *   tab switch cannot reclassify history.
   */
  function snapshot(ignoreList, { includeWeek = false } = {}) {
    rollIfNeeded();
    const { appMatchesIgnore } = require('./classifier');
    const ignore = ignoreList || [];

    const entries = mergeAppEntries(Object.entries(state.byApp).map(([name, info]) => ({
      name: appEntryName(name),
      seconds: info.seconds,
      category: info.category
    })));

    const ignoredEntries = ignore.length
      ? entries.filter((e) => appMatchesIgnore(e.name, ignore))
      : [];
    const visible = entries.filter(
      (e) => e.category !== 'ignored' && !ignoredEntries.includes(e)
    );

    const byCategory = Object.assign(
      { productive: 0, unproductive: 0, other: 0 },
      state.byCategory || {}
    );
    for (const e of ignoredEntries) {
      const cat = e.category === 'productive' || e.category === 'unproductive' ? e.category : 'other';
      byCategory[cat] = Math.max(0, (byCategory[cat] || 0) - e.seconds);
    }

    const topAppList = visible.sort((a, b) => b.seconds - a.seconds).slice(0, 40);
    const topAppIds = new Set(topAppList.map(app => app.name + '\0' + app.category));
    const reasonsByApp = new Map();
    const genericReasons = new Set(['No matching rule', 'No matching keyword', 'Browser default', 'App identity', 'Keyword not recorded']);
    for (const [key, info] of Object.entries(state.byApp)) {
      const parts = activityParts(key);
      const reason = parts && parts[2];
      if (!reason || genericReasons.has(reason)) continue;
      const id = appEntryName(key) + '\0' + info.category;
      if (!topAppIds.has(id)) continue;
      if (!reasonsByApp.has(id)) reasonsByApp.set(id, new Map());
      const reasons = reasonsByApp.get(id);
      reasons.set(reason, (reasons.get(reason) || 0) + (Number(info.seconds) || 0));
    }
    const topApps = topAppList.map((app) => {
      const reasons = reasonsByApp.get(app.name + '\0' + app.category);
      const top = reasons && [...reasons].sort((a, b) => b[1] - a[1])[0];
      return { ...app, topMatch: top ? { reason: top[0], seconds: top[1] } : null };
    });
    const mood = moodFromCategories(byCategory);

    return {
      date: state.date,
      byCategory,
      topApps,
      // Complete, category-independent app totals for the Apps donut. Ignored
      // activity is excluded, but the detailed rows below remain correctable.
      appBreakdown: visible.map(app => ({ name: app.name, seconds: app.seconds, category: app.category })),
      otherApps: visible.filter(app => app.category === 'other' && app.seconds > 0).slice(0, 5),
      analyticsApps: Object.values(Object.entries(state.byApp).reduce((apps, [key, info]) => {
        const name = appEntryName(key), id = name.toLowerCase();
        if (!Object.hasOwn(apps, id)) apps[id] = { name, seconds: 0, category: info.category };
        apps[id].seconds += info.seconds;
        if (apps[id].category !== info.category) apps[id].category = 'mixed';
        return apps;
      }, Object.create(null))).sort((a, b) => b.seconds - a.seconds).slice(0, 10),
      activityRows: (() => {
        const rows = Object.entries(state.byApp).map(([key, info]) => ({ id: activityId(key, info), name: appEntryName(key), reason: activityParts(key)?.[2] || 'Keyword not recorded', ...info }));
        const totals = new Map();
        for (const row of rows) totals.set(row.name, (totals.get(row.name) || 0) + row.seconds);
        const names = [...totals].sort((a,b) => b[1] - a[1]).slice(0,10).map(entry => entry[0]);
        return rows.filter(row => names.includes(row.name)).sort((a,b) => names.indexOf(a.name) - names.indexOf(b.name) || b.seconds - a.seconds);
      })(),
      appCorrections: { ...state.appCorrections },
      byHour: (state.byHour || emptyByHour()).map((h) => {
        const src = h || {};
        const byApp =
          src.byApp && typeof src.byApp === 'object' ? { ...src.byApp } : {};
        return Object.assign(emptyHour(), src, { byApp });
      }),
      ...(includeWeek ? { week: weekSummary() } : {}),
      unproductiveStreak: state.unproductiveStreak,
      lastReminderAt: state.lastReminderAt,
      mood,
      settings: { ...settings },
      dataDir,
      filePath
    };
  }

  function updateSettings(partial) {
    const previous = settings;
    settings = Object.assign({}, settings, partial);
    if (process.env.SYDTRACK_THRESHOLD_SEC && partial.thresholdSec == null) {
      settings.thresholdSec = Number(process.env.SYDTRACK_THRESHOLD_SEC);
    }
    settings = migrateGoalSettings(settings, { existingInstall: true });
    settings = sanitizeDesktopPreferences(settings);
    try { persistSettings(); }
    catch (err) { settings = previous; throw err; }
    return { ...settings };
  }

  function applyImportedSettings(raw) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { ...settings };
    // Imported preferences can opt in, but an old pause may not arm this device.
    raw = { ...raw, trackingPauseDate: '' };
    const previous = settings;
    if (needsGoalSettingsMigration(raw)) {
      if (fs.existsSync(settingsPath)) backupSettingsFile(settingsPath);
      // Migrate the imported snapshot itself. Merging current schema-2
      // fields first would hide dailyGoalSec-only backups.
      settings = Object.assign(
        {},
        settings,
        migrateGoalSettings(Object.assign({}, raw, { goalsSchema: 0 }), { existingInstall: true })
      );
    } else {
      settings = Object.assign({}, settings, raw);
    }
    settings = migrateGoalSettings(settings, { existingInstall: true });
    settings = sanitizeDesktopPreferences(settings);
    try { persistSettings(); }
    catch (err) { settings = previous; throw err; }
    return { ...settings };
  }

  function getSettings() {
    return { ...settings };
  }

  function getState() {
    return state;
  }

  function replaceToday(dayObj) {
    const next = migrateDay(dayObj);
    writeJson(filePath, next);
    state = next;
    return state;
  }

  function clearToday() {
    state = emptyDay(todayKey());
    persistStats();
    return state;
  }

  function clearAllHistory() {
    summaryCache.clear();
    const failed = [];
    const forget = (filePath) => {
      try {
        if (fs.existsSync(filePath)) fs.rmSync(filePath, { recursive: true, force: true });
      } catch (err) {
        failed.push({ path: filePath, message: err.message });
      }
    };
    try { clearJournal(dataDir); } catch (err) {
      failed.push({ path: path.join(dataDir, 'retention-journal.json'), message: err.message });
    }
    if (fs.existsSync(historyDir)) {
      for (const f of fs.readdirSync(historyDir)) {
        if (/^\d{4}-\d{2}-\d{2}\.json$/.test(f)) forget(path.join(historyDir, f));
      }
    }
    try { removeRollups(rollupDir); } catch (err) {
      failed.push({ path: rollupDir, message: err.message });
    }
    if (failed.length) console.error('[store] clear history failed', failed.map((item) => item.path).join(', '));
    state = emptyDay(todayKey());
    persistStats();
    return { ok: failed.length === 0, failed, state };
  }

  function eraseActivityAndSettings() {
    const cleared = clearAllHistory();
    settings = applyRuntimeEnvironment(defaultSettings());
    settings = migrateGoalSettings(settings, { existingInstall: false });
    persistSettings();
    return { ok: cleared.ok, failed: cleared.failed, stats: snapshot() };
  }

  /** Raw days within retention, plus rollups for days whose raw file was purged. */
  function allDaysMap() {
    const map = {};
    const dates = new Set(listHistoryDates());
    for (const key of listRollupDates(rollupDir)) dates.add(key);
    for (const key of dates) {
      const d = loadHistoryDay(key);
      if (d) map[key] = d;
    }
    map[state.date] = state;
    return map;
  }

  function writeHistoryDay(dayObj) {
    const day = migrateDay(dayObj);
    if (!day.date) return;
    archiveDay(day);
  }

  function getHistoryDir() {
    return historyDir;
  }

  function correctOtherAppToday(name, category) {
    rollIfNeeded();
    if (typeof name !== 'string' || !name.trim() || !['productive', 'unproductive'].includes(category)) {
      throw new Error('Invalid Other correction');
    }
    const identity = name.toLowerCase();
    const next = structuredClone(state);
    let changed = 0;
    const refs = new Set();
    for (const bucket of [next, ...next.byHour]) {
      const totals = bucket === next ? next.byCategory : bucket;
      for (const [key, info] of Object.entries(bucket.byApp || {})) {
        if (info.category !== 'other' || appEntryName(key).toLowerCase() !== identity) continue;
        const seconds = Number(info.seconds) || 0;
        const parts = activityParts(key);
        const id = activityId(key, info);
        const destination = parts
          ? activityKey(parts[0], category, { category: parts[1], reason: parts[2] })
          : appCategoryKey(appEntryName(key), category);
        delete bucket.byApp[key];
        if (!bucket.byApp[destination]) bucket.byApp[destination] = { seconds: 0, category };
        bucket.byApp[destination].seconds += seconds;
        totals.other = Math.max(0, (totals.other || 0) - seconds);
        totals[category] = (totals[category] || 0) + seconds;
        if (bucket === next) {
          refs.add(timelineActivityRef(id));
          next.activityCorrections[id] = category;
          changed += seconds;
        }
      }
    }
    if (!changed) throw new Error('No unclassified time remains for this app');
    reclassifyTimeline(next, refs, category);
    next.unproductiveStreak = 0;
    writeJson(filePath, next);
    state = next;
    return snapshot();
  }

  function timelineDay(dateKey) {
    if (!validDateKey(dateKey)) return null;
    rollIfNeeded();
    const day = dateKey === state.date ? state : loadHistoryDay(dateKey);
    if (!day) return null;
    const corrected = Object.keys(day.activityCorrections || {}).length || Object.keys(day.appCorrections || {}).length;
    const segments = normalizeTimeline(day.timeline, dateKey);
    const unlinked = segment => segment.kind !== 'idle' && !segment.activityRef;
    return {
      date: dateKey,
      omittedUnlinkedSegments: !!corrected && segments.some(unlinked),
      timeline: normalizeTimeline(segments.filter(segment => segment.kind !== 'ignored' && (!corrected || !unlinked(segment)))
        .map(({ activityRef, ...segment }) => segment), dateKey),
      byCategory: {
        productive: Number(day.byCategory && day.byCategory.productive) || 0,
        unproductive: Number(day.byCategory && day.byCategory.unproductive) || 0,
        other: Number(day.byCategory && day.byCategory.other) || 0
      },
      byHour: (day.byHour || emptyByHour()).map(hour => ({
        productive: Number(hour && hour.productive) || 0,
        unproductive: Number(hour && hour.unproductive) || 0,
        other: Number(hour && hour.other) || 0
      }))
    };
  }

  function addTimelineGap(startedAt, endedAt) {
    if (!Number.isFinite(startedAt) || !Number.isFinite(endedAt) || endedAt <= startedAt) return;
    rollIfNeeded();
    const days = new Map();
    for (let at = startedAt; at < endedAt;) {
      const date = new Date(at);
      const key = todayKey(at);
      const next = Math.min(endedAt, new Date(date.getFullYear(), date.getMonth(), date.getDate() + 1).getTime());
      if (!days.has(key)) days.set(key, key === state.date ? state : loadHistoryDay(key) || emptyDay(key));
      appendSegment(days.get(key), at, next, 'idle');
      at = next;
    }
    for (const [key, day] of days) {
      if (key === state.date) persistStats();
      else archiveDay(day);
    }
  }

  // Raw days expire after 90 days, but their compact rollups do not. Prefer
  // one verified rollup per date so an archived raw day is never counted twice.
  function lifetimeSummary() {
    rollIfNeeded();
    const totals = { productive: 0, unproductive: 0, other: 0 };
    const dates = new Set([...listHistoryDates(), ...listRollupDates(rollupDir), state.date]);
    let activeDays = 0;
    let firstDay = null;
    let lastDay = null;
    let longestDay = { date: null, seconds: 0 };
    for (const date of [...dates].sort()) {
      const day = date === state.date ? state : (readRollup(rollupDir, date) || readRawDay(date));
      if (!day) continue;
      const byCategory = day.byCategory || {};
      const seconds = ['productive', 'unproductive', 'other'].reduce((sum, category) => {
        const value = Number(byCategory[category]);
        const safe = Number.isFinite(value) && value > 0 ? value : 0;
        totals[category] += safe;
        return sum + safe;
      }, 0);
      if (!seconds) continue;
      activeDays++;
      if (!firstDay) firstDay = date;
      lastDay = date;
      if (seconds > longestDay.seconds) longestDay = { date, seconds };
    }
    return {
      byCategory: totals,
      totalSeconds: totals.productive + totals.unproductive + totals.other,
      activeDays,
      firstDay,
      lastDay,
      averageSeconds: activeDays ? (totals.productive + totals.unproductive + totals.other) / activeDays : 0,
      longestDay
    };
  }

  pruneOldHistory();

  return {
    addSeconds,
    addInterval,
    addTimelineGap,
    timelineDay,
    removeSeconds,
    reclassifyStoredApps,
    correctAppToday,
    correctActivityToday,
    activityUndoState,
    restoreActivityCorrection,
    correctOtherAppToday,
    getActivityCorrection: (name, activity) => { rollIfNeeded(); return (state.activityCorrections || {})[JSON.stringify([name, activity.category, activity.reason])]; },
    getAppCorrection: name => { rollIfNeeded(); const corrections = state.appCorrections || {}; const key = String(name).toLowerCase(); return Object.hasOwn(corrections, key) ? corrections[key] : undefined; },
    markReminder,
    resetStreak,
    shouldRemind,
    snapshot,
    historySummary: (count = 7) => {
      rollIfNeeded();
      return weekSummary(Math.min(90, Math.max(1, Math.floor(Number(count) || 7))));
    },
    lifetimeSummary,
    hourlyHistory: (count = 14) => {
      rollIfNeeded();
      return hourlyHistoryDays(count, {
        today: new Date(),
        loadDay: (key) => (key === state.date ? state : loadHistoryDay(key))
      });
    },
    updateSettings,
    applyImportedSettings,
    getSettings,
    getState,
    replaceToday,
    clearToday,
    clearAllHistory,
    eraseActivityAndSettings,
    allDaysMap,
    writeHistoryDay,
    loadHistoryDay,
    listHistoryDates,
    listRollupDates: () => listRollupDates(rollupDir),
    pruneOldHistory,
    archiveDay,
    getHistoryDir,
    migration,
    filePath,
    settingsPath,
    dataDir
  };
}

function needsGoalSettingsMigration(saved) {
  // Missing or non-numeric schema must migrate. Number(undefined) < 2 is false.
  return !saved || !(Number(saved.goalsSchema) >= 2);
}

function applyGoalMigration(settings, savedSettings) {
  return migrateGoalSettings(settings, { existingInstall: !!savedSettings });
}

function listSettingsBackups(settingsPath) {
  if (!settingsPath) return [];
  const dir = path.dirname(settingsPath);
  const prefix = path.basename(settingsPath) + '.';
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir)
    .filter((name) => name.startsWith(prefix) && name.endsWith('.bak'))
    .map((name) => path.join(dir, name))
    .sort();
}

function pruneSettingsBackups(settingsPath, keep) {
  const retain = Number.isFinite(Number(keep)) ? Math.max(0, Math.floor(Number(keep))) : SETTINGS_BACKUP_KEEP;
  const files = listSettingsBackups(settingsPath);
  const extra = files.slice(0, Math.max(0, files.length - retain));
  for (const file of extra) {
    try { fs.unlinkSync(file); } catch (_) {}
  }
  return extra;
}

function backupSettingsFile(settingsPath, at) {
  if (!settingsPath || !fs.existsSync(settingsPath)) return null;
  const stamp = (at || new Date()).toISOString().replace(/[:.]/g, '-');
  const dest = settingsPath + '.' + stamp + '.bak';
  fs.copyFileSync(settingsPath, dest);
  pruneSettingsBackups(settingsPath, SETTINGS_BACKUP_KEEP);
  return dest;
}

function hourlyHistoryDays(count, { today, loadDay } = {}) {
  const n = Math.min(90, Math.max(1, Math.floor(Number(count) || 14)));
  const now = today || new Date();
  const days = [];
  for (let i = n - 1; i >= 0; i--) {
    const d = new Date(now.getFullYear(), now.getMonth(), now.getDate() - i);
    const key = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
    const dayObj = loadDay ? loadDay(key) : null;
    const byHour = dayObj && Array.isArray(dayObj.byHour) ? dayObj.byHour : emptyByHour();
    days.push({
      date: key,
      byHour: byHour.map((bucket) => ({
        productive: Math.max(0, Number(bucket && bucket.productive) || 0),
        unproductive: Math.max(0, Number(bucket && bucket.unproductive) || 0),
        other: Math.max(0, Number(bucket && bucket.other) || 0)
      }))
    });
  }
  return days;
}

function removeRetiredFeatureFiles(dir) {
  const filePath = path.join(dir, 'decompress.json');
  try { if (fs.existsSync(filePath)) fs.unlinkSync(filePath); } catch (_) {}
  return filePath;
}

function defaultThresholdSec() {
  if (process.env.SYDTRACK_THRESHOLD_SEC) {
    return Number(process.env.SYDTRACK_THRESHOLD_SEC);
  }
  return 10 * 60;
}

function loadJson(p) {
  try {
    if (fs.existsSync(p)) {
      return JSON.parse(fs.readFileSync(p, 'utf8'));
    }
  } catch (err) {
    console.error('[store] read failed', p, err.message);
    throw err;
  }
  return null;
}

module.exports = {
  createStore,
  todayKey,
  emptyDay,
  emptyByHour,
  emptyHour,
  migrateDay,
  moodFromCategories,
  MAX_HISTORY_DAYS,
  SETTINGS_BACKUP_KEEP,
  appEntryName,
  appCategoryKey,
  activityKey,
  toRollup,
  retentionCutoffKey,
  defaultSettings,
  needsGoalSettingsMigration,
  applyGoalMigration,
  backupSettingsFile,
  pruneSettingsBackups,
  hourlyHistoryDays,
  removeRetiredFeatureFiles
};
