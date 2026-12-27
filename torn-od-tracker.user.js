// ==UserScript==
// @name         Torn OD Tracker
// @namespace    https://github.com/ehggzz/Torn-OD-Tracker
// @version      0.13.2
// @description  Track time since your last overdose and Xanax taken since then. Displays only on your own Torn profile.
// @author       ehggzz
// @license      MIT
// @updateURL    https://raw.githubusercontent.com/ehggzz/Torn-OD-Tracker/main/torn-od-tracker.user.js
// @downloadURL  https://raw.githubusercontent.com/ehggzz/Torn-OD-Tracker/main/torn-od-tracker.user.js
// @match        https://www.torn.com/*
// @run-at       document-end
// ==/UserScript==

(async () => {
  "use strict";

  const STORAGE_KEY = "od_tracker_data_v1";
  const ROOT_ID = "od-tracker-root";
  const PDA_API_KEY = "###PDA-APIKEY###";
  let runtimeApiKey = PDA_API_KEY;

  async function getStoredApiKey() {
    try {
      if (typeof PDA_storage !== "undefined") {
        const value = String((await PDA_storage.get("od_tracker_api_key", "")) || "").trim();
        if (value) return value;
      }
    } catch (e) {
      console.warn("[OD Tracker] Could not read PDA API key storage:", e);
    }

    try {
      return String(localStorage.getItem("od_tracker_api_key") || "").trim();
    } catch (e) {
      console.warn("[OD Tracker] Could not read browser API key storage:", e);
      return "";
    }
  }

  async function saveStoredApiKey(key) {
    const value = String(key || "").trim();

    try {
      if (typeof PDA_storage !== "undefined") {
        await PDA_storage.set("od_tracker_api_key", value);
      }
    } catch (e) {
      console.warn("[OD Tracker] Could not save PDA API key storage:", e);
    }

    try {
      localStorage.setItem("od_tracker_api_key", value);
    } catch (e) {
      console.warn("[OD Tracker] Could not save browser API key storage:", e);
    }
  }

  function effectiveKey() {
    return runtimeApiKey && runtimeApiKey !== "###PDA-APIKEY###" ? runtimeApiKey : "";
  }
  function eventsApiUrl() {
    return `https://api.torn.com/user/?selections=events&comment=TornODTracker`;
  }
  // Match the proven Networth Tracker profile check: use Torn's own
  // logged-in user marker, with the profile link as a fallback.
  function getLoggedInUserId() {
    try {
      const raw = document.getElementById("torn-user")?.value;
      if (raw) {
        const parsed = JSON.parse(raw);
        const id = String(parsed?.id || "");
        if (/^\d+$/.test(id)) return id;
      }
    } catch {}
    const selectors = [
      '#sidebar a[href*="profiles.php?XID="]',
      'a[aria-label^="Name:"][href*="profiles.php?XID="]',
      '.settings-menu a[href*="profiles.php?XID="]',
      'header a[href*="profiles.php?XID="]'
    ];
    for (const selector of selectors) {
      const link = document.querySelector(selector);
      const match = link?.getAttribute("href")?.match(/[?&]XID=(\d+)/i);
      if (match) return match[1];
    }
    return "";
  }
  function getViewedProfileId() {
    if (!/\/profiles\.php$/i.test(location.pathname)) return null;
    const params = new URLSearchParams(location.search);
    let rawId = params.get("XID") || params.get("xid");
    if (!rawId) {
      for (const [key, value] of params.entries()) {
        if (key.toLowerCase() === "xid") {
          rawId = value;
          break;
        }
      }
    }
    const id = Number(rawId);
    return Number.isSafeInteger(id) && id > 0 ? id : null;
  }
  function isOwnProfilePage() {
    if (!/\/profiles\.php$/i.test(location.pathname)) return false;
    const viewedProfileId = getViewedProfileId();
    const ownProfileId = getLoggedInUserId();
    return !!viewedProfileId && !!ownProfileId && String(viewedProfileId) === String(ownProfileId);
  }
  // Current Torn API v2 dedicated user log endpoint.
  function odLogApiUrl() {
    return `https://api.torn.com/v2/user/log?log=2291&limit=100&key=${encodeURIComponent(effectiveKey())}&comment=TornODTracker`;
  }
  function xanaxLogApiUrl() {
    return `https://api.torn.com/v2/user/log?log=2290,2291&limit=100&key=${encodeURIComponent(effectiveKey())}&comment=TornODTracker`;
  }
  function keyInfoApiUrl() {
    return `https://api.torn.com/key/?selections=info&key=${encodeURIComponent(effectiveKey())}&comment=ODTracker`;
  }
  function personalStatsDrugsApiUrl() {
    return `https://api.torn.com/v2/user/personalstats?cat=drugs&comment=TornODTracker`;
  }
  function jobApiUrl() {
    return `https://api.torn.com/v2/user/job?comment=TornODTracker`;
  }
  function factionUpgradesApiUrl() {
    return `https://api.torn.com/v2/faction/upgrades?comment=TornODTracker`;
  }
  const POLL_MS = 5 * 60 * 1000;
  const OD_STATS_POLL_MS = 30 * 60 * 1000;
  const COMMUNITY_XANAX_OD_RATE = 1 / 33;

  function getDrugStats(response) {
    const drugs = response?.personalstats?.drugs;
    if (!drugs) return null;
    return { xanax: Number(drugs.xanax) || 0, overdoses: Number(drugs.overdoses) || 0, total: Number(drugs.total) || 0 };
  }

  function getJobInfo(response) {
    const job = response?.job;
    if (!job) return null;
    const typeName = String(job?.type?.name || "");
    return { companyId: Number(job?.id) || null, companyTypeId: Number(job?.type_id) || null, companyName: String(job?.name || ""), companyTypeName: typeName, rating: Number(job?.rating) || 0, isNightclub: /nightclub/i.test(typeName) || /nightclub/i.test(String(job?.name || "")) };
  }

  function getFactionODReduction(response) {
    const branches = [...(Array.isArray(response?.upgrades?.peace) ? response.upgrades.peace : []), ...(Array.isArray(response?.upgrades?.war) ? response.upgrades.war : [])];
    let reduction = 0;
    let detected = false;
    for (const branch of branches) {
      if (!/toleration/i.test(String(branch?.name || ""))) continue;
      for (const upgrade of (Array.isArray(branch?.upgrades) ? branch.upgrades : [])) {
        const text = String(upgrade?.name || "") + " " + String(upgrade?.ability || "");
        if (/overdosing/i.test(text)) {
          reduction = Math.min(30, Math.max(0, Number(upgrade?.level) || 0) * 3);
          detected = true;
        }
      }
    }
    return { reduction, detected };
  }

  function calculateODChance(data) {
    const stats = data.odChance?.drugStats;
    if (!stats) return null;
    const factionReduction = Math.min(30, Math.max(0, Number(data.odChance?.factionReduction) || 0));
    const nightclubReduction = data.odChance?.nightclub7 ? 50 : 0;
    const perDose = COMMUNITY_XANAX_OD_RATE * (1 - factionReduction / 100) * (1 - nightclubReduction / 100);
    const doses = Math.max(0, Number(data.xanaxSinceOD) || 0);
    const cumulative = 1 - Math.pow(1 - perDose, doses);
    const lifetimeRate = stats.total > 0 ? stats.overdoses / stats.total : null;
    return { perDose, cumulative, lifetimeRate, doses, factionReduction, nightclubReduction };
  }

  const defaultData = {
    lastOD: null,
    trackingStarted: null,
    odBackfillNext: null,
    odBackfillComplete: false,
    history: [],
    xanaxSinceOD: 0,
    eventCheckpoint: null,
    xanaxBaseline: null,
    xanaxBaselineForOD: null,
    apiStatus: "Not checked",
    apiError: null,
    odChance: { drugStats: null, factionReduction: 0, factionDetected: false, nightclub7: false, nightclubDetected: false, lastChecked: null, error: null }
  };

  async function loadData() {
    try {
      if (typeof PDA_storage !== "undefined") {
        return { ...defaultData, ...(await PDA_storage.get(STORAGE_KEY, defaultData)) };
      }
    } catch (e) {
      console.warn("[OD Tracker] PDA storage unavailable:", e);
    }

    try {
      const raw = localStorage.getItem(STORAGE_KEY);
      return raw ? { ...defaultData, ...JSON.parse(raw) } : { ...defaultData };
    } catch {
      return { ...defaultData };
    }
  }

  async function saveData(data) {
    try {
      if (typeof PDA_storage !== "undefined") {
        await PDA_storage.set(STORAGE_KEY, data);
        return;
      }
    } catch (e) {
      console.warn("[OD Tracker] PDA storage write failed:", e);
    }
    localStorage.setItem(STORAGE_KEY, JSON.stringify(data));
  }

  function formatDuration(ms) {
    if (!Number.isFinite(ms) || ms < 0) return "0m";
    const totalMinutes = Math.floor(ms / 60000);
    const days = Math.floor(totalMinutes / 1440);
    const hours = Math.floor((totalMinutes % 1440) / 60);
    const minutes = totalMinutes % 60;
    if (days > 0) return `${days}d ${hours}h ${minutes}m`;
    if (hours > 0) return `${hours}h ${minutes}m`;
    return `${minutes}m`;
  }

  function formatCompactDuration(ms) {
    if (!Number.isFinite(ms) || ms < 0) return "0m";
    const totalHours = Math.floor(ms / 3600000);
    const days = Math.floor(totalHours / 24);
    const hours = totalHours % 24;
    const minutes = Math.floor((ms % 3600000) / 60000);
    if (days > 0) return `${days}d ${hours}h`;
    if (hours > 0) return `${hours}h ${minutes}m`;
    return `${minutes}m`;
  }

  function escapeHtml(value) {
    return String(value ?? "").replace(/[&<>"']/g, ch => ({
      "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;"
    }[ch]));
  }

  function formatDate(value) {
    if (!value) return "Unknown";
    const d = new Date(value);
    if (Number.isNaN(d.getTime())) return "Unknown";
    return d.toLocaleString("en-GB", {
      day: "2-digit",
      month: "2-digit",
      year: "numeric",
      hour: "2-digit",
      minute: "2-digit",
      hour12: false
    });
  }

  function parseUserDateTime(value) {
    const text = String(value || "").trim();
    const uk = text.match(/^(\d{1,2})[\/-](\d{1,2})[\/-](\d{4})(?:\s+(\d{1,2}):(\d{2}))?$/);

    if (uk) {
      const day = Number(uk[1]);
      const month = Number(uk[2]);
      const year = Number(uk[3]);
      const hour = uk[4] === undefined ? 0 : Number(uk[4]);
      const minute = uk[5] === undefined ? 0 : Number(uk[5]);

      if (month < 1 || month > 12 || day < 1 || hour > 23 || minute > 59) return null;

      const d = new Date(year, month - 1, day, hour, minute, 0, 0);
      if (
        d.getFullYear() !== year ||
        d.getMonth() !== month - 1 ||
        d.getDate() !== day ||
        d.getHours() !== hour ||
        d.getMinutes() !== minute
      ) return null;

      return d;
    }

    const iso = new Date(text);
    return Number.isNaN(iso.getTime()) ? null : iso;
  }

  function historyMinuteKey(value) {
    const time = new Date(value).getTime();
    return Number.isFinite(time) ? Math.floor(time / 60000) : null;
  }

  function normaliseHistory(data) {
    if (!Array.isArray(data.history)) data.history = [];

    const unique = new Map();
    for (const raw of data.history) {
      const entry = typeof raw === "string"
        ? { od: raw, xanax: null }
        : { od: raw?.od || raw?.lastOD || null, xanax: raw?.xanax };
      if (!entry.od) continue;

      const numericXanax = entry.xanax === null || entry.xanax === undefined || entry.xanax === ""
        ? null
        : Number(entry.xanax);
      entry.xanax = Number.isFinite(numericXanax) ? numericXanax : null;

      const key = historyMinuteKey(entry.od);
      if (key === null) continue;
      const existing = unique.get(key);
      if (!existing || (existing.xanax === null && entry.xanax !== null)) {
        unique.set(key, entry);
      }
    }

    data.history = Array.from(unique.values())
      .sort((a, b) => new Date(b.od).getTime() - new Date(a.od).getTime())
      .slice(0, 50);
  }

  function addHistoryEntry(data, odIso, xanaxCount) {
    normaliseHistory(data);
    const key = historyMinuteKey(odIso);
    const existing = data.history.find(x => historyMinuteKey(x.od) === key);
    if (existing) {
      if (xanaxCount !== null && xanaxCount !== undefined) existing.xanax = xanaxCount;
    } else {
      data.history.push({ od: odIso, xanax: xanaxCount ?? null });
    }
    normaliseHistory(data);
  }

  function isXanaxUse(eventText) {
    return typeof eventText === "string" &&
      /\b(?:popped?|took)\b.*\bxanax\b/i.test(eventText);
  }

  function isXanaxOD(eventText) {
    return typeof eventText === "string" &&
      /overdos/i.test(eventText) &&
      /xanax/i.test(eventText);
  }

  function getEventList(events) {
    if (!events) return [];
    const list = Array.isArray(events) ? events : Object.values(events);
    return list
      .map(e => ({
        timestamp: Number(e?.timestamp) * 1000,
        text: typeof e?.event === "string" ? e.event : ""
      }))
      .filter(e => Number.isFinite(e.timestamp) && e.timestamp > 0)
      .sort((a, b) => a.timestamp - b.timestamp);
  }

  async function requestJson(url) {
    try {
      const key = effectiveKey();
      if (!key) return { error: { code: "LOCAL", error: "No API key" } };

      const headers = {
        "Accept": "application/json",
        "Authorization": `ApiKey ${key}`
      };

      const request = typeof PDA_httpGet === "function"
        ? PDA_httpGet(url, headers)
        : fetch(url, { headers });

      const result = await Promise.race([
        request,
        new Promise((_, reject) =>
          setTimeout(() => reject(new Error("Torn API request timed out after 15 seconds")), 15000)
        )
      ]);

      const text = result?.responseText ?? result;
      return typeof text === "string" ? JSON.parse(text) : await result.json();
    } catch (e) {
      console.warn("[OD Tracker] API request failed:", e);
      return { error: { code: "LOCAL", error: e?.message || "Request failed" } };
    }
  }

  function rememberApiResult(data, response) {
    if (response?.error) {
      data.apiStatus = "Error";
      data.apiError = response.error;
      return;
    }
    if (response) {
      data.apiStatus = "Connected";
      data.apiError = null;
    }
  }

  function getApiStartupStatus() {
    if (!effectiveKey()) {
      return "API key needed";
    }
    if (typeof PDA_httpGet !== "function") {
      return "PDA_httpGet unavailable";
    }
    return "Not checked";
  }

  function withKey(url) {
    try {
      const parsed = new URL(url);
      if (!parsed.searchParams.get("key")) {
        parsed.searchParams.set("key", effectiveKey());
      }
      return parsed.toString();
    } catch {
      return url;
    }
  }

  async function validateApiKey(data) {
    if (!effectiveKey()) {
      data.apiStatus = "API key needed";
      data.apiError = { code: "LOCAL", error: "No API key" };
      await saveData(data);
      return false;
    }

    data.apiStatus = "Checking key…";
    data.apiError = null;
    await saveData(data);
    await render(data);

    const response = await requestJson(keyInfoApiUrl());
    if (response?.error) {
      rememberApiResult(data, response);
      await saveData(data);
      return false;
    }

    data.apiStatus = "Connected";
    data.apiError = null;
    await saveData(data);
    return true;
  }

  async function fetchODLogs(url = null) {
    if (!effectiveKey()) return null;
    const response = await requestJson(url ? withKey(url) : odLogApiUrl());

    if (response?.error) {
      console.warn("[OD Tracker] OD log request returned an API error:", response.error);
    }
    return response;
  }

  function getLogList(response) {
    if (!response?.log || !Array.isArray(response.log)) return [];

    return response.log
      .map(entry => ({
        userLogId: String(entry?.id || ""),
        timestamp: Number(entry?.timestamp) * 1000,
        id: Number(entry?.details?.id),
        title: String(entry?.details?.title || "")
      }))
      .filter(entry => Number.isFinite(entry.timestamp) && entry.timestamp > 0)
      .sort((a, b) => a.timestamp - b.timestamp);
  }

  async function scanODLogs(data) {
    data.odBackfillDiag = data.odBackfillDiag || {};
    const diag = data.odBackfillDiag;
    diag.lastRun = new Date().toISOString();
    diag.status = "Checking newest OD page";
    diag.pagesScanned = 0;
    diag.recordsFound = 0;
    diag.oldestDate = null;
    diag.hasOlderPage = false;
    diag.lastError = null;

    // Always check the newest page for live OD detection.
    const response = await fetchODLogs();
    rememberApiResult(data, response);
    if (!response || response.error) {
      diag.status = "Blocked: newest-page request failed";
      diag.lastError = response?.error
        ? "Error " + (response.error.code ?? "?") + ": " + (response.error.error ?? "API request failed")
        : "No response received from Torn";
      await saveData(data);
      return null;
    }

    const newestLogs = getLogList(response);
    diag.newestPageRecords = newestLogs.length;
    let changed = false;

    // Import the newest page too. The first page is part of the historical
    // backfill; previously only pages reached through a prev link were saved.
    // Keep Xanax totals unknown unless they were already recorded locally.
    for (const log of newestLogs) {
      addHistoryEntry(data, new Date(log.timestamp).toISOString(), null);
    }
    if (newestLogs.length) changed = true;
    // The request is already filtered by log=2291; v2 entry IDs are unique record IDs, not log-type IDs.
    const latestOD = newestLogs[newestLogs.length - 1] || null;

    if (!data.lastOD && latestOD) {
      data.lastOD = new Date(latestOD.timestamp).toISOString();
      data.xanaxSinceOD = 0;
      data.xanaxBaseline = null;
      data.xanaxBaselineForOD = null;
      data.eventCheckpoint = latestOD.timestamp;
      changed = true;
    }

    // Historical import is independent of installation date. Torn's prev link
    // is the authoritative cursor for older records, so scans can resume later.
    if (!data.odBackfillComplete) {
      let nextUrl = data.odBackfillNext || response?._metadata?.links?.prev || null;
      diag.hasOlderPage = !!nextUrl;
      let pages = 0;
      let records = 0;
      let oldest = null;
      const seen = new Set();
      while (nextUrl && pages < 5 && !seen.has(nextUrl)) {
        seen.add(nextUrl);
        pages++;
        const page = await fetchODLogs(nextUrl);
        rememberApiResult(data, page);
        if (!page || page.error) {
          data.odBackfillNext = nextUrl;
          diag.lastError = page?.error
            ? "Error " + (page.error.code ?? "?") + ": " + (page.error.error ?? "API request failed")
            : "No response received for an older page";
          break;
        }
        const pageLogs = getLogList(page);
        records += pageLogs.length;
        for (const log of pageLogs) {
          const iso = new Date(log.timestamp).toISOString();
          if (!oldest || log.timestamp < oldest) oldest = log.timestamp;
          if (data.lastOD && iso === data.lastOD) continue;
          addHistoryEntry(data, iso, null);
          changed = true;
        }
        nextUrl = page?._metadata?.links?.prev || null;
        data.odBackfillNext = nextUrl;
        if (!nextUrl) data.odBackfillComplete = true;
      }
      diag.pagesScanned = pages;
      diag.recordsFound = records;
      diag.oldestDate = oldest ? new Date(oldest).toISOString() : null;
      diag.hasOlderPage = !!nextUrl;
      if (diag.lastError) {
        diag.status = "Blocked: older-page request failed";
      } else if (data.odBackfillComplete) {
        diag.status = "Complete: no older page supplied";
      } else if (nextUrl) {
        diag.status = "In progress: more older pages available";
      } else {
        diag.status = newestLogs.length
          ? "Newest page imported; no older-page link returned"
          : "No older-page link returned and newest page was empty";
      }
    } else {
      diag.status = "Backfill was previously marked complete; this run did not request older pages.";
      diag.hasOlderPage = !!data.odBackfillNext;
    }

    // Keep live timer current from the newest page; older imported entries
    // remain history only and never replace the active last-OD timestamp.
    for (const log of newestLogs) {
      // The newest page was requested with log=2291; trust the endpoint filter.
      const iso = new Date(log.timestamp).toISOString();
      if (!data.lastOD || log.timestamp > new Date(data.lastOD).getTime()) {
        if (data.lastOD) addHistoryEntry(data, data.lastOD, Number(data.xanaxSinceOD) || 0);
        data.lastOD = iso;
        data.xanaxSinceOD = 0;
        data.xanaxBaseline = null;
        data.xanaxBaselineForOD = null;
        data.eventCheckpoint = log.timestamp;
        changed = true;
      }
    }

    diag.historyEntriesSaved = Array.isArray(data.history) ? data.history.length : 0;
    diag.lastRun = new Date().toISOString();
    await saveData(data);
    return changed;
  }

  async function countXanaxLogsSinceOD(data) {
    if (!data.lastOD) return null;

    const odTime = new Date(data.lastOD).getTime();
    if (!Number.isFinite(odTime)) return null;
    if (!effectiveKey() || effectiveKey() === "###PDA-APIKEY###") return null;

    let url = `https://api.torn.com/v2/user/log?log=2290&limit=100&key=${encodeURIComponent(effectiveKey())}&from=${Math.floor(odTime / 1000)}&comment=TornODTracker`;
    let total = 0;
    let pages = 0;
    const seenPages = new Set();

    while (url && pages < 20 && !seenPages.has(url)) {
      seenPages.add(url);
      pages++;

      const response = await requestJson(url);
      rememberApiResult(data, response);
      if (!response || response.error) {
        if (response?.error) {
          console.warn("[OD Tracker] Xanax log request returned an API error:", response.error);
          await saveData(data);
        }
        return null;
      }

      for (const log of getLogList(response)) {
        // This request is filtered with log=2290, so every returned entry is Xanax use.
        if (log.timestamp > odTime) {
          total++;
        }
      }

      const next = response?._metadata?.links?.next;
      url = next ? withKey(next) : null;
    }

    return total;
  }

  async function syncXanaxCount(data) {
    const count = await countXanaxLogsSinceOD(data);
    if (count === null) return false;

    if (Number(data.xanaxSinceOD) !== count) {
      data.xanaxSinceOD = count;
      await saveData(data);
      return true;
    }

    return false;
  }

  // Torn can cache historical log queries for 30 seconds. Give every
  // interval/page request a distinct timestamp so adjacent intervals cannot
  // accidentally reuse the previous interval's response.
  let historicalLogCacheBust = 0;
  function nextHistoricalLogCacheBust() {
    historicalLogCacheBust = Math.max(
      Math.floor(Date.now() / 1000),
      historicalLogCacheBust + 1
    );
    return historicalLogCacheBust;
  }

  async function countXanaxBetweenODs(data, olderOD, newerOD) {
    const fromMs = new Date(olderOD).getTime();
    const toMs = new Date(newerOD).getTime();
    if (!Number.isFinite(fromMs) || !Number.isFinite(toMs) || toMs <= fromMs) return null;

    // 2290 is normal Xanax use; 2291 is a Xanax overdose, which still
    // represents a Xanax dose and must be included in the interval total.
    let url = `https://api.torn.com/v2/user/log?log=2290,2291&limit=100&key=${encodeURIComponent(effectiveKey())}&from=${Math.floor(fromMs / 1000)}&to=${Math.ceil(toMs / 1000)}&comment=TornODTracker`;
    let total = 0;
    let pages = 0;
    const seenPages = new Set();
    const seenLogs = new Set();

    while (url && pages < 10 && !seenPages.has(url)) {
      seenPages.add(url);
      pages++;
      try {
        const requestUrl = new URL(withKey(url));
        requestUrl.searchParams.set("timestamp", String(nextHistoricalLogCacheBust()));
        const response = await requestJson(requestUrl.toString());
        rememberApiResult(data, response);
        if (!response || response.error) {
          console.warn("[OD Tracker] Historical Xanax interval request failed:", response?.error || "No response");
          return null;
        }

        for (const log of getLogList(response)) {
          if (log.timestamp > fromMs && log.timestamp <= toMs && !seenLogs.has(log.userLogId)) {
            seenLogs.add(log.userLogId);
            total++;
          }
        }

        const next = response?._metadata?.links?.next;
        url = next ? withKey(next) : null;
      } catch (error) {
        console.warn("[OD Tracker] Historical Xanax interval parsing failed:", error);
        return null;
      }
    }

    if (url) {
      console.warn("[OD Tracker] Historical Xanax interval reached the page safety limit.");
      return null;
    }
    return total;
  }

  async function syncHistoricalXanaxCounts(data) {
    if (!effectiveKey() || effectiveKey() === "###PDA-APIKEY###") return false;
    normaliseHistory(data);

    // v0.13.0 could save false zeroes when Torn returned a cached/empty
    // historical response. Recheck those values once; preserve positive
    // counts and let the corrected API query verify genuine zeroes.
    if (data.historicalXanaxFixVersion !== 1) {
      for (const entry of data.history) {
        if (entry.xanax === 0) entry.xanax = null;
      }
      data.historicalXanaxFixVersion = 1;
      await saveData(data);
    }

    const timeline = [...data.history];
    if (data.lastOD && !timeline.some(entry => historyMinuteKey(entry.od) === historyMinuteKey(data.lastOD))) {
      timeline.push({ od: data.lastOD, xanax: null });
    }
    timeline.sort((a, b) => new Date(b.od).getTime() - new Date(a.od).getTime());

    let changed = false;
    for (let i = 1; i < timeline.length; i++) {
      const newer = timeline[i - 1];
      const older = timeline[i];
      const stored = data.history.find(entry => historyMinuteKey(entry.od) === historyMinuteKey(older.od));
      if (!stored || (stored.xanax !== null && stored.xanax !== undefined)) continue;

      const count = await countXanaxBetweenODs(data, older.od, newer.od);
      if (count === null) continue;
      stored.xanax = count;
      changed = true;
      await saveData(data);
    }
    return changed;
  }

  async function refreshODChanceData(data) {
    if (!effectiveKey() || effectiveKey() === PDA_API_KEY) return false;
    const [drugResponse, jobResponse, upgradesResponse] = await Promise.all([requestJson(personalStatsDrugsApiUrl()), requestJson(jobApiUrl()), requestJson(factionUpgradesApiUrl())]);
    data.odChance = data.odChance || { ...defaultData.odChance };
    const stats = !drugResponse?.error ? getDrugStats(drugResponse) : null;
    const job = !jobResponse?.error ? getJobInfo(jobResponse) : null;
    const faction = !upgradesResponse?.error ? getFactionODReduction(upgradesResponse) : { reduction: 0, detected: false };
    if (stats) data.odChance.drugStats = stats;
    if (job) {
      data.odChance.nightclubDetected = job.isNightclub;
      data.odChance.nightclub7 = job.isNightclub && job.rating >= 7;
    }
    if (faction.detected) {
      data.odChance.factionReduction = faction.reduction;
      data.odChance.factionDetected = true;
    }
    data.odChance.lastChecked = new Date().toISOString();
    data.odChance.error = null;
    await saveData(data);
    return true;
  }

  async function fetchEvents() {
    if (!effectiveKey() || effectiveKey() === "###PDA-APIKEY###") return null;

    try {
      if (typeof PDA_httpGet === "function") {
        const response = await PDA_httpGet(eventsApiUrl(), {
          "Accept": "application/json",
          "Authorization": `ApiKey ${effectiveKey()}`
        });
        const text = response?.responseText ?? response;
        return typeof text === "string" ? JSON.parse(text) : text;
      }

      const response = await fetch(eventsApiUrl(), {
        headers: {
          "Accept": "application/json",
          "Authorization": `ApiKey ${effectiveKey()}`
        }
      });
      return await response.json();
    } catch (e) {
      console.warn("[OD Tracker] Event request failed:", e);
      return null;
    }
  }

  async function scanEvents(data) {
    const response = await fetchEvents();
    if (!response || response.error || !response.events) return false;

    const events = getEventList(response.events);
    if (!events.length) return false;

    normaliseHistory(data);

    const baseTime = data.lastOD
      ? new Date(data.lastOD).getTime()
      : new Date(data.trackingStarted || Date.now()).getTime();

    if (!data.eventCheckpoint) data.eventCheckpoint = baseTime;

    let checkpoint = Number(data.eventCheckpoint) || baseTime;
    let changed = false;

    for (const event of events) {
      if (event.timestamp <= checkpoint) continue;

      if (isXanaxOD(event.text)) {
        const odIso = new Date(event.timestamp).toISOString();

        if (data.lastOD !== odIso) {
          if (data.lastOD) {
            addHistoryEntry(data, data.lastOD, Number(data.xanaxSinceOD) || 0);
          }

          data.lastOD = odIso;
          data.xanaxSinceOD = 0;
          data.xanaxBaseline = null;
          data.xanaxBaselineForOD = null;
          changed = true;
        }
      }

      checkpoint = Math.max(checkpoint, event.timestamp);
    }

    if (checkpoint !== data.eventCheckpoint) {
      data.eventCheckpoint = checkpoint;
      changed = true;
    }

    if (changed) await saveData(data);

    const xanaxChanged = await syncXanaxCount(data);
    return changed || xanaxChanged;
  }

  function injectStyles() {
    if (document.getElementById("od-tracker-style")) return;
    const style = document.createElement("style");
    style.id = "od-tracker-style";
    style.textContent = `
      #${ROOT_ID}{--od-bg:#111820;--od-panel:#19232d;--od-panel2:#202c38;--od-line:#344352;--od-text:#f2f5f8;--od-muted:#9aa8b5;--od-accent:#e2b965;margin:12px 0 14px;width:100%;box-sizing:border-box;font-family:Inter,system-ui,-apple-system,BlinkMacSystemFont,"Segoe UI",Arial,sans-serif;color:var(--od-text);position:relative;z-index:20;font-size:14px;line-height:1.5}
      #${ROOT_ID} *{box-sizing:border-box}
      #${ROOT_ID} .odt-header{display:flex;align-items:center;justify-content:space-between;min-height:52px;width:100%;background:#19232d;border:1px solid #3a4858;border-radius:9px;padding:13px 16px;color:var(--od-text);font-weight:750;font-size:15px;letter-spacing:.1px;cursor:pointer;box-shadow:0 4px 14px #0003}
      #${ROOT_ID} .odt-header:hover{background:#202d39;border-color:#667587}
      #${ROOT_ID} .odt-arrow{font-size:13px;color:var(--od-accent);margin-left:10px}
      #${ROOT_ID} .odt-panel{display:none;margin-top:8px;background:#121a22;border:1px solid #2d3a47;border-radius:9px;padding:12px;color:var(--od-text);box-shadow:0 8px 22px #0003}
      #${ROOT_ID} .odt-panel.open{display:block}
      #${ROOT_ID} .odt-main{text-align:left;margin-bottom:12px;padding:18px 16px;background:linear-gradient(125deg,#263442 0%,#1b2732 58%,#18222c 100%);border:1px solid #596778;border-left:3px solid var(--od-accent);border-radius:8px}
      #${ROOT_ID} .odt-time{font-size:clamp(25px,7vw,34px);font-weight:800;letter-spacing:-.8px;color:#fff;font-variant-numeric:tabular-nums;line-height:1.18}
      #${ROOT_ID} .odt-status{font-size:11px;letter-spacing:1.2px;text-transform:uppercase;color:#aab6c2;font-weight:800;margin-top:4px}
      #${ROOT_ID} .odt-last,#${ROOT_ID} .odt-stat{margin-top:7px;font-size:13px;color:#c4ced7}
      #${ROOT_ID} .odt-buttons{display:grid;grid-template-columns:1fr 1fr;gap:7px;margin-top:10px}
      #${ROOT_ID} button.odt-action{border:1px solid #465666;border-radius:6px;padding:10px 9px;background:#263442;color:#f3f6fa;cursor:pointer;font:inherit;font-size:12px;font-weight:700;transition:background .15s,border-color .15s}
      #${ROOT_ID} button.odt-action:hover{background:#344657;border-color:#718397}
      #${ROOT_ID} .odt-muted{color:var(--od-muted);font-size:11px}
      #${ROOT_ID} .odt-history{margin-top:12px;display:none;padding:0 2px}
      #${ROOT_ID} .odt-history.open{display:block}
      #${ROOT_ID} .odt-history-row{padding:8px 0;border-bottom:1px solid #ffffff0d;font-size:13px;color:#d5dce3}
      #${ROOT_ID} .odt-history-xan,#${ROOT_ID} .odt-history-gap{color:var(--od-muted);margin-left:5px}
      #${ROOT_ID} .odt-danger{color:#e58188!important}
      #${ROOT_ID} .odt-api-note{margin-top:10px;font-size:11px;color:var(--od-muted)}
      #${ROOT_ID} .odt-updates-toggle{width:100%;margin-top:9px}
      #${ROOT_ID} .odt-updates{display:none;margin-top:8px;padding:12px;background:var(--od-panel);border:1px solid #303e4c;border-radius:8px}
      #${ROOT_ID} .odt-updates.open{display:block}
      #${ROOT_ID} .odt-update{padding:9px 0;border-bottom:1px solid #ffffff0d;font-size:13px}
      #${ROOT_ID} .odt-update strong{color:#fff}
      #${ROOT_ID} .odt-help{margin:10px 0;font-size:11px;line-height:1.55;color:var(--od-muted)}
      #${ROOT_ID} .odt-api-key-row input{background:#19232d!important;border:1px solid #465666!important;border-radius:6px!important;color:#f2f5f8!important;padding:10px!important}
      #${ROOT_ID} .odt-key-builder{display:block;margin-top:9px;color:var(--od-accent);font-size:12px;text-align:center;text-decoration:none}
      #${ROOT_ID} .odt-chance{margin-top:12px;padding-top:10px;border-top:1px solid #344352}
      #${ROOT_ID} .odt-chance-header{width:100%;border:1px solid #344352;border-radius:6px;background:#19232d;color:#f2f5f8;text-align:left;padding:10px;font-size:13px;font-weight:700;cursor:pointer}
      #${ROOT_ID} .odt-chance-body{display:none;margin-top:9px;padding:12px;background:var(--od-panel);border:1px solid #303e4c;border-radius:8px}
      #${ROOT_ID} .odt-chance-body.open{display:block}
      #${ROOT_ID} .odt-chance-grid{display:grid;grid-template-columns:1fr auto;gap:8px 10px;font-size:12px}
      #${ROOT_ID} .odt-chance-value{color:#fff;font-weight:700;text-align:right}
      #${ROOT_ID} .odt-chance-note{margin-top:9px;color:var(--od-muted);font-size:11px}
      #${ROOT_ID} .odt-api-test{width:100%;margin-top:9px}
      #${ROOT_ID} .odt-api-test-results{display:none;margin-top:8px;padding:9px;background:var(--od-panel);border:1px solid #303e4c;border-radius:8px;font-size:11px}
      #${ROOT_ID} .odt-api-test-results.open{display:block}
      #${ROOT_ID} .odt-test-row{display:flex;justify-content:space-between;gap:8px;padding:5px 0;border-bottom:1px solid #ffffff0d}
      #${ROOT_ID} .odt-backfill-diagnostics{margin-top:10px;padding:10px;background:var(--od-panel);border:1px solid #344352;border-radius:7px;font-size:11px}
      #${ROOT_ID} .odt-diag-row{display:flex;justify-content:space-between;gap:10px;padding:4px 0;border-bottom:1px solid #ffffff0d}
      #${ROOT_ID} .odt-diag-row b{text-align:right;color:#fff}
      #${ROOT_ID} .odt-diag-error{margin-top:7px;color:#ff9292;overflow-wrap:anywhere}
      #${ROOT_ID} .odt-diag-small{margin-top:7px;color:var(--od-muted)}
    `;
    document.head.appendChild(style);
  }

  function findProfileInsertionPoint() {
    return document.querySelector("#profileroot") ||
      document.querySelector(".profile-container") ||
      document.querySelector("#mainContainer .content-wrapper") ||
      document.querySelector("#mainContainer") ||
      document.body;
  }

  async function setLastOD(iso, data, preserveCount = false) {
    const value = new Date(iso);
    if (Number.isNaN(value.getTime())) return;

    if (data.lastOD && !preserveCount) {
      addHistoryEntry(data, data.lastOD, Number(data.xanaxSinceOD) || 0);
    }

    data.lastOD = value.toISOString();
    data.xanaxSinceOD = preserveCount ? (Number(data.xanaxSinceOD) || 0) : 0;
    data.xanaxBaseline = null;
    data.xanaxBaselineForOD = null;
    data.eventCheckpoint = value.getTime();
    data.trackingStarted = data.trackingStarted || new Date().toISOString();

    await saveData(data);
    await syncXanaxCount(data);
    await render(data);
  }

  async function render(data) {
    const root = document.getElementById(ROOT_ID);
    if (!root) return;

    normaliseHistory(data);

    const panel = root.querySelector(".odt-panel");
    root.querySelector(".odt-arrow").textContent = panel.classList.contains("open") ? "▴" : "▾";

    const chance = calculateODChance(data);
    if (chance) {
      root.querySelector(".odt-per-dose").textContent = (chance.perDose * 100).toFixed(2) + "%";
      root.querySelector(".odt-cumulative").textContent = (chance.cumulative * 100).toFixed(1) + "%";
      root.querySelector(".odt-faction").textContent = chance.factionReduction + "%";
      root.querySelector(".odt-nightclub").textContent = chance.nightclubReduction + "%";
      root.querySelector(".odt-lifetime").textContent = chance.lifetimeRate === null ? "Unavailable" : (chance.lifetimeRate * 100).toFixed(2) + "%";
    } else {
      root.querySelector(".odt-per-dose").textContent = "Unavailable";
      root.querySelector(".odt-cumulative").textContent = "Unavailable";
      root.querySelector(".odt-faction").textContent = "Unavailable";
      root.querySelector(".odt-nightclub").textContent = "Unavailable";
      root.querySelector(".odt-lifetime").textContent = "Unavailable";
    }

    if (data.lastOD) {
      root.querySelector(".odt-time").textContent =
        formatDuration(Date.now() - new Date(data.lastOD).getTime());
      root.querySelector(".odt-status").textContent = "since last overdose";
      root.querySelector(".odt-last").textContent =
        `Last OD: ${formatDate(data.lastOD)}`;
      const xanax = Number(data.xanaxSinceOD) || 0;
      root.querySelector(".odt-xanax").textContent =
        `💊 ${xanax.toLocaleString("en-GB")} Xan`;
    } else {
      root.querySelector(".odt-time").textContent = "Previous OD unknown";
      root.querySelector(".odt-status").textContent =
        data.trackingStarted
          ? `Tracking since ${formatDate(data.trackingStarted)}`
          : "Tracking has not started";
      root.querySelector(".odt-last").textContent = "";
      root.querySelector(".odt-xanax").textContent =
        `💊 Xanax since tracking started: ${Number(data.xanaxSinceOD) || 0}`;
    }

    const apiKeyButton = root.querySelector(".odt-api-key-button");
    if (apiKeyButton) apiKeyButton.textContent = effectiveKey() ? "Save Key" : "Save Key";

    const apiStatus = root.querySelector(".odt-api-status");
    if (apiStatus) {
      if (data.apiStatus === "Error" && data.apiError) {
        const code = String(data.apiError.code ?? "?");
        const message = String(data.apiError.error ?? "API request failed");
        apiStatus.textContent = "Error " + code + ": " + message;
      } else {
        apiStatus.textContent = data.apiStatus || "Not checked";
      }
    }

    const diag = data.odBackfillDiag || {};
    const diagBox = root.querySelector(".odt-backfill-diagnostics");
    if (diagBox) {
      const oldest = diag.oldestDate ? formatDate(diag.oldestDate) : "Not found yet";
      const error = diag.lastError ? '<div class="odt-diag-error">' + escapeHtml(diag.lastError) + '</div>' : "";
      diagBox.innerHTML = '<strong>Historical scan diagnostics</strong>' +
        '<div class="odt-diag-row"><span>Status</span><b>' + escapeHtml(diag.status || "Waiting for scan") + '</b></div>' +
        '<div class="odt-diag-row"><span>Newest page OD records</span><b>' + (Number(diag.newestPageRecords) || 0) + '</b></div>' +
        '<div class="odt-diag-row"><span>Older pages scanned this run</span><b>' + (Number(diag.pagesScanned) || 0) + '</b></div>' +
        '<div class="odt-diag-row"><span>OD records returned from older pages</span><b>' + (Number(diag.recordsFound) || 0) + '</b></div>' +
        '<div class="odt-diag-row"><span>Oldest OD found this run</span><b>' + escapeHtml(oldest) + '</b></div>' +
        '<div class="odt-diag-row"><span>More older pages available</span><b>' + (diag.hasOlderPage ? "Yes" : "No / unknown") + '</b></div>' +
        '<div class="odt-diag-row"><span>Saved history entries</span><b>' + (Array.isArray(data.history) ? data.history.length : 0) + '</b></div>' +
        error + '<div class="odt-diag-small">Last scan: ' + escapeHtml(diag.lastRun ? formatDate(diag.lastRun) : "Not run") + '</div>';
    }

    const h = root.querySelector(".odt-history");
    if (h.classList.contains("open")) {
      h.innerHTML = data.history.length
        ? data.history.map((entry, i) => {
            const xanax = entry.xanax === null || entry.xanax === undefined
              ? '<span class="odt-history-xan odt-muted">• Xanax count unavailable</span>'
              : `<span class="odt-history-xan">• ${entry.xanax} Xanax</span>`;
            const newerEntry = data.history[i - 1];
            const gap = newerEntry
              ? `<span class="odt-history-gap">• ${formatCompactDuration(new Date(newerEntry.od).getTime() - new Date(entry.od).getTime())} between ODs</span>`
              : "";
            return `<div class="odt-history-row">${i + 1}. ${formatDate(entry.od)} ${xanax} ${gap}</div>`;
          }).join("")
        : '<div class="odt-muted">No OD history recorded yet.</div>';
    }
  }

  async function build(data) {
    if (document.getElementById(ROOT_ID)) return;

    injectStyles();

    const root = document.createElement("section");
    root.id = ROOT_ID;
    root.innerHTML = `
      <button class="odt-header" type="button" aria-expanded="false">
        💊 OD Tracker <span class="odt-arrow">▾</span>
      </button>
      <div class="odt-panel">
        <div class="odt-main">
          <div class="odt-time">Loading…</div>
          <div class="odt-status">Loading…</div>
          <div class="odt-last"></div>
          <div class="odt-stat odt-xanax">💊 Xanax since OD: 0</div>
        </div>
        <div class="odt-buttons">
          <button class="odt-action" data-action="record">💀 Record OD</button>
          <button class="odt-action" data-action="edit">✏️ Edit</button>
          <button class="odt-action" data-action="history">📜 History</button>
          <button class="odt-action odt-danger" data-action="reset">🗑️ Reset</button>
        </div>
        <div class="odt-history"></div>
        <div class="odt-backfill-diagnostics"></div>
        <div class="odt-api-note">Xanax count uses Torn log entries. API: <span class="odt-api-status">Not checked</span></div>
        <button class="odt-action odt-updates-toggle" data-action="updates">📢 What’s new &amp; release notes</button>
        <div class="odt-updates">
          <div class="odt-update"><strong>v0.13.2 — Recalculate previous zero counts</strong><br>One-time migration clears unverified zero totals from the earlier historical scan so they are recalculated using the corrected Xanax/OD log query. Existing positive totals and OD history are preserved.</div>
          <div class="odt-update"><strong>v0.13.1 — Historical Xanax count correction</strong><br>Includes Xanax overdose entries in interval totals and adds a unique cache-busting timestamp to every historical log request so Torn cannot reuse a previous interval's cached response. Unknown values remain unavailable unless the log verifies the count.</div>
          <div class="odt-update"><strong>v0.13.0 — Historical Xanax between ODs</strong><br>Backfills Xanax usage counts for each historical interval between consecutive ODs using Torn's Xanax log. Unknown values stay blank if the log cannot verify the interval; zero is shown only when the log confirms no Xanax entries.</div>
          <div class="odt-update"><strong>v0.12.9 — Remove unnecessary faction check</strong><br>Removes the unused Current faction API request and its permission test. Faction OD upgrades remain available through the dedicated faction upgrades endpoint and continue to feed the OD chance estimate.</div>
          <div class="odt-update"><strong>v0.12.8 — History deduplication &amp; unknown Xanax values</strong><br>Deduplicates OD events to the displayed minute, sorts history newest first, and preserves unknown Xanax counts as unknown rather than converting null to zero. Known positive counts are retained.</div>
          <div class="odt-update"><strong>v0.12.7 — Import newest OD page</strong><br>Imports all OD records returned on the initial API page into History, even when Torn supplies no older-page cursor. Existing Xanax totals are retained; unknown historical totals remain marked unknown. Repeat scans are safe and do not duplicate entries.</div>
          <div class="odt-update"><strong>v0.12.6 — Backfill restart &amp; diagnostic correction</strong><br>Restarts the historical scan once and reports newest-page record count, pagination progress and whether a previous run had marked the scan complete. Existing history and API key are preserved.</div>
          <div class="odt-update"><strong>v0.12.5 — Historical scan diagnostics</strong><br>Shows older-page requests, returned OD records, oldest recovered date, pagination availability and API errors so historical import failures can be identified without resetting saved data.</div>
          <div class="odt-update"><strong>v0.12.4 — Historical OD recovery fix</strong><br>Corrected log parsing to trust Torn's OD/Xanax type filters instead of treating unique v2 entry IDs as log-type IDs. Restarts the historical scan safely while preserving saved history and API key.</div>
          <div class="odt-update"><strong>v0.12.0 — Visual refresh &amp; full history scan</strong><br>Matched the NetWorth Tracker theme and added resumable historical OD log pagination.</div>
          <div class="odt-update"><strong>v0.10.0 — OD history</strong><br>Backfills earlier overdose entries available in Torn’s OD log. Historical Xanax totals remain unknown when they cannot be verified.</div>
          <div class="odt-update"><strong>v0.9.1 — Profile visibility</strong><br>Tracker displays only on your own profile, with a fail-closed identity check.</div>
          <div class="odt-muted">Historical import works backwards through Torn’s available OD log pages, independent of installation date. Recovery of every lifetime overdose cannot be guaranteed.</div>
        </div>
        <div class="odt-help"><strong>API key permissions:</strong> Basic (key validation), Log (OD and Xanax history), Personal Stats (OD estimates), Job (Nightclub bonus), and Faction Upgrades (faction OD reduction). A custom key with these permissions is sufficient; Full Access is not required.</div>
        <div class="odt-api-key-row" style="display:flex;gap:6px;margin-top:6px;">
          <input class="odt-api-key-input" type="password" autocomplete="off" autocapitalize="none" spellcheck="false"
            placeholder="Paste Torn API key" style="flex:1;min-width:0;border:1px solid #444;border-radius:3px;padding:7px 8px;background:#1b1b1b;color:#ddd;font-size:11px;">
          <button class="odt-action odt-api-key-button" data-action="apikey" style="width:92px;">Save Key</button>
        </div>
        <button class="odt-action odt-danger odt-clear-key" data-action="clear-key" style="width:100%;margin-top:6px;">🔐 Clear API Key</button>
        <a class="odt-key-builder" href="https://www.torn.com/preferences.php#tab=api?step=addNewKey&title=Torn%20OD%20Tracker&user=basic,log,personalstats,job,faction&faction=upgrades" target="_blank" rel="noopener">🔑 Create a custom OD Tracker API key</a>
        <div class="odt-chance">
          <button class="odt-chance-header" type="button">📊 OD Chance Estimate <span class="odt-chance-arrow" style="float:right;opacity:.7;">▾</span></button>
          <div class="odt-chance-body">
            <div class="odt-chance-grid">
              <span>Estimated per-Xanax chance</span><span class="odt-chance-value odt-per-dose">Checking…</span>
              <span>Estimated chance across Xanax since OD</span><span class="odt-chance-value odt-cumulative">Checking…</span>
              <span>Faction OD reduction</span><span class="odt-chance-value odt-faction">Checking…</span>
              <span>7★ Nightclub reduction</span><span class="odt-chance-value odt-nightclub">Checking…</span>
              <span>Lifetime drug OD rate</span><span class="odt-chance-value odt-lifetime">Checking…</span>
            </div>
            <div class="odt-chance-note">⚠️ Rough statistical estimate only. Torn overdose is random, so this cannot predict when an OD will happen. Your actual result may differ significantly.</div>
            <div class="odt-muted" style="margin-top:6px;">Baseline uses a community-derived estimate of about 1 OD per 33 Xanax. This is not an official Torn-published probability.</div>
          </div>
        </div>

        <button class="odt-action odt-api-test" data-action="test-api" style="width:100%;">🧪 Test OD data access</button>
        <div class="odt-api-test-results"></div>
      </div>`;

    findProfileInsertionPoint().prepend(root);

    const header = root.querySelector(".odt-header");
    const panel = root.querySelector(".odt-panel");

    const chanceHeader = root.querySelector(".odt-chance-header");
    const chanceBody = root.querySelector(".odt-chance-body");
    chanceHeader.addEventListener("click", () => {
      const open = chanceBody.classList.toggle("open");
      root.querySelector(".odt-chance-arrow").textContent = open ? "▴" : "▾";
    });

    header.addEventListener("click", () => {
      const open = panel.classList.toggle("open");
      header.setAttribute("aria-expanded", String(open));
      header.querySelector(".odt-arrow").textContent = open ? "▴" : "▾";
    });

    root.addEventListener("click", async event => {
      const button = event.target.closest("[data-action]");
      if (!button) return;

      const action = button.dataset.action;

      if (action === "clear-key") {
        if (!effectiveKey()) {
          alert("There is no saved API key to clear.");
          return;
        }
        if (confirm("Clear the saved Torn API key from OD Tracker?")) {
          runtimeApiKey = PDA_API_KEY;
          await saveStoredApiKey("");
          data.apiStatus = "API key cleared";
          data.apiError = null;
          await saveData(data);
          const input = root.querySelector(".odt-api-key-input");
          if (input) input.value = "";
          await render(data);
        }
        return;
      } else if (action === "apikey") {
        const input = root.querySelector(".odt-api-key-input");
        const value = String(input?.value || "").trim();

        if (!value) {
          data.apiStatus = "Error";
          data.apiError = { code: "LOCAL", error: "No API key entered" };
          await saveData(data);
          await render(data);
          return;
        }

        runtimeApiKey = value;
        await saveStoredApiKey(runtimeApiKey);
        data.apiStatus = "Checking key…";
        data.apiError = null;
        await render(data);

        const valid = await validateApiKey(data);
        if (valid) {
          await scanODLogs(data);
          await syncXanaxCount(data);
        }
        await render(data);

        if (input) input.value = "";
        return;
      } else if (action === "test-api") {
        const results = root.querySelector(".odt-api-test-results");
        if (!effectiveKey()) {
          if (results) {
            results.classList.add("open");
            results.innerHTML = '<div class="odt-muted">Save a Torn API key first.</div>';
          }
          return;
        }

        button.disabled = true;
        button.textContent = "🧪 Testing…";

        const tests = [
          ["OD history log", odLogApiUrl()],
          ["Xanax / OD log", xanaxLogApiUrl()],
          ["Personal drug stats", personalStatsDrugsApiUrl()],
          ["Current job", jobApiUrl()],
          ["Faction OD upgrades", factionUpgradesApiUrl()]
        ];

        const output = [];
        for (const [label, url] of tests) {
          const response = await requestJson(url);
          if (response?.error) {
            const code = String(response.error.code ?? "?");
            const message = String(response.error.error ?? "API error");
            output.push({ label, ok: false, text: `❌ Error ${code}: ${message}` });
          } else {
            output.push({ label, ok: true, text: "✅ Accessible" });
          }
        }

        if (results) {
          results.classList.add("open");
          results.innerHTML = output.map(row =>
            `<div class="odt-test-row"><span>${row.label}</span><span>${row.text}</span></div>`
          ).join("") +
          '<div class="odt-muted" style="margin-top:6px;">This test checks access to OD history, Xanax logs and tracker data. It does not display or store your API key.</div>';
        }

        button.disabled = false;
        button.textContent = "🧪 Test OD data access";
        return;
      } else if (action === "updates") {
        root.querySelector(".odt-updates").classList.toggle("open");
        button.textContent = root.querySelector(".odt-updates").classList.contains("open") ? "📢 Hide release notes" : "📢 What’s new & release notes";
        return;
      } else if (action === "record") {
        if (confirm("Record an overdose now?")) {
          await setLastOD(new Date().toISOString(), data);
        }
      } else if (action === "edit") {
        const value = prompt(
          "Enter your last overdose date/time in UK format (DD/MM/YYYY HH:MM). Time is optional.\n\nExample: 05/09/2026 21:30",
          data.lastOD ? formatDate(data.lastOD) : ""
        );

        if (value) {
          const parsed = parseUserDateTime(value);

          if (!parsed) {
            alert("I couldn't read that date. Please use DD/MM/YYYY HH:MM\n\nExample: 05/09/2026 21:30");
            return;
          }

          await setLastOD(parsed.toISOString(), data);
        }
      } else if (action === "history") {
        root.querySelector(".odt-history").classList.toggle("open");
        await render(data);
      } else if (action === "reset") {
        if (confirm("Reset OD Tracker and erase its recorded OD history?")) {
          data.lastOD = null;
          data.trackingStarted = new Date().toISOString();
          data.xanaxSinceOD = 0;
          data.xanaxBaseline = null;
          data.xanaxBaselineForOD = null;
          data.eventCheckpoint = data.trackingStarted ? new Date(data.trackingStarted).getTime() : Date.now();
          data.history = [];
          await saveData(data);
          await render(data);
        }
      }
    });

    await refreshODChanceData(data);
    await render(data);
    setInterval(() => render(data), 30000);
    setInterval(async () => { await refreshODChanceData(data); await render(data); }, OD_STATS_POLL_MS);
  }

  async function init() {
    const data = await loadData();

    // Earlier builds could incorrectly mark the historical scan complete
    // when they failed to follow Torn's older-page cursor. Force one clean
    // backfill restart on this upgrade while preserving existing OD history,
    // the current timer, and the saved API key.
    if (data.odBackfillVersion !== 3) {
      data.odBackfillNext = null;
      data.odBackfillComplete = false;
      data.odBackfillVersion = 3;
      await saveData(data);
    }

    runtimeApiKey = (await getStoredApiKey()) || PDA_API_KEY;
    data.apiStatus = getApiStartupStatus();

    // On profile pages, verify ownership before doing any tracker work.
    // If identity cannot be confirmed, fail closed and leave the page untouched.
    if (location.pathname.toLowerCase().endsWith("/profiles.php")) {
      const ownsViewedProfile = isOwnProfilePage();
      if (!ownsViewedProfile) return;
    }
    if (data.apiStatus !== "Not checked") {
      await saveData(data);
    }

    if (!data.trackingStarted) {
      data.trackingStarted = new Date().toISOString();
      await saveData(data);
    }

    const logResult = await scanODLogs(data);
    if (logResult === null) {
      await scanEvents(data);
    }
    await syncXanaxCount(data);
    await syncHistoricalXanaxCounts(data);
    await refreshODChanceData(data);

    setInterval(async () => {
      const latestLogResult = await scanODLogs(data);
      if (latestLogResult === null) {
        await scanEvents(data);
      }
      await syncXanaxCount(data);
      await render(data);
    }, POLL_MS);

    if (!/\/profiles\.php/i.test(location.pathname)) return;

    let attempts = 0;
    const timer = setInterval(async () => {
      attempts++;
      if (findProfileInsertionPoint()) {
        clearInterval(timer);
        await build(data);
      }
      if (attempts >= 20) clearInterval(timer);
    }, 500);
  }

  init();
})();