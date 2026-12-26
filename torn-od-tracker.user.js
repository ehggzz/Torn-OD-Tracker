// ==UserScript==
// @name         Torn OD Tracker
// @namespace    https://github.com/ehggzz/Torn-OD-Tracker
// @version      0.11.0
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
  function factionApiUrl() {
    return `https://api.torn.com/v2/user/faction?comment=TornODTracker`;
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

  function normaliseHistory(data) {
    if (!Array.isArray(data.history)) data.history = [];

    data.history = data.history.map(entry => {
      if (typeof entry === "string") return { od: entry, xanax: null };
      return {
        od: entry?.od || entry?.lastOD || null,
        xanax: Number.isFinite(Number(entry?.xanax)) ? Number(entry.xanax) : null
      };
    }).filter(entry => entry.od);
  }

  function addHistoryEntry(data, odIso, xanaxCount) {
    normaliseHistory(data);
    const existing = data.history.find(x => x.od === odIso);
    if (existing) {
      if (xanaxCount !== null && xanaxCount !== undefined) existing.xanax = xanaxCount;
    } else {
      data.history.unshift({ od: odIso, xanax: xanaxCount });
    }
    data.history = data.history.slice(0, 50);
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

  async function fetchODLogs() {
    if (!effectiveKey()) return null;
    const response = await requestJson(odLogApiUrl());

    if (response?.error) {
      console.warn("[OD Tracker] OD log request returned an API error:", response.error);
      return null;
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
      .filter(entry =>
        Number.isFinite(entry.timestamp) &&
        entry.timestamp > 0 &&
        Number.isFinite(entry.id)
      )
      .sort((a, b) => a.timestamp - b.timestamp);
  }

  async function scanODLogs(data) {
    const response = await fetchODLogs();
    rememberApiResult(data, response);
    if (!response || response.error) {
      await saveData(data);
      return null;
    }

    const logs = getLogList(response);
    if (!logs.length) return false;

    let changed = false;

    const latestOD = [...logs].reverse().find(log => log.id === 2291);

    if (!data.lastOD && latestOD) {
      data.lastOD = new Date(latestOD.timestamp).toISOString();
      data.xanaxSinceOD = 0;
      data.xanaxBaseline = null;
      data.xanaxBaselineForOD = null;
      data.eventCheckpoint = latestOD.timestamp;
      changed = true;
    }

    const trackingStart = new Date(data.trackingStarted || Date.now()).getTime();

    // Backfill OD entries that occurred while this tracker was already in use.
    // Keep the current lastOD as the active timer; older entries are history only.
    if (data.lastOD && Number.isFinite(trackingStart)) {
      const currentODTime = new Date(data.lastOD).getTime();
      for (const log of logs) {
        if (log.id !== 2291 || log.timestamp < trackingStart || log.timestamp >= currentODTime) continue;
        addHistoryEntry(data, new Date(log.timestamp).toISOString(), null);
        changed = true;
      }
    }

    const baseTime = data.lastOD
      ? new Date(data.lastOD).getTime()
      : trackingStart;

    for (const log of logs) {
      if (log.timestamp <= baseTime || log.id !== 2291) continue;

      const odIso = new Date(log.timestamp).toISOString();

      if (data.lastOD !== odIso) {
        if (data.lastOD) {
          addHistoryEntry(data, data.lastOD, Number(data.xanaxSinceOD) || 0);
        }

        data.lastOD = odIso;
        data.xanaxSinceOD = 0;
        data.xanaxBaseline = null;
        data.xanaxBaselineForOD = null;
        data.eventCheckpoint = log.timestamp;
        changed = true;
      }
    }

    if (changed) await saveData(data);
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
        if (log.timestamp > odTime && log.id === 2290) {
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

  async function refreshODChanceData(data) {
    if (!effectiveKey() || effectiveKey() === PDA_API_KEY) return false;
    const [drugResponse, jobResponse, factionResponse, upgradesResponse] = await Promise.all([requestJson(personalStatsDrugsApiUrl()), requestJson(jobApiUrl()), requestJson(factionApiUrl()), requestJson(factionUpgradesApiUrl())]);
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
      #${ROOT_ID} { margin: 8px 0; font-family: Arial, Helvetica, sans-serif; }
      #${ROOT_ID} .odt-header {
        width:100%; box-sizing:border-box; border:0; border-radius:4px;
        padding:9px 11px; background:rgba(30,30,30,.92); color:#ddd;
        text-align:left; font-size:13px; font-weight:600; cursor:pointer;
      }
      #${ROOT_ID} .odt-header:hover { background:rgba(45,45,45,.96); }
      #${ROOT_ID} .odt-arrow { float:right; opacity:.7; }
      #${ROOT_ID} .odt-panel {
        display:none; margin-top:2px; padding:12px; border-radius:0 0 4px 4px;
        background:rgba(24,24,24,.96); color:#ccc; font-size:12px; line-height:1.45;
      }
      #${ROOT_ID} .odt-panel.open { display:block; }
      #${ROOT_ID} .odt-main { text-align:center; margin-bottom:10px; }
      #${ROOT_ID} .odt-time { font-size:19px; font-weight:700; color:#fff; }
      #${ROOT_ID} .odt-stat { margin-top:4px; font-size:13px; color:#ddd; }
      #${ROOT_ID} .odt-muted { opacity:.65; font-size:11px; }
      #${ROOT_ID} .odt-buttons { display:grid; grid-template-columns:1fr 1fr; gap:6px; margin-top:10px; }
      #${ROOT_ID} .odt-updates-toggle { width:100%; margin-top:8px; }
      #${ROOT_ID} .odt-updates { display:none; margin-top:8px; padding:9px; border:1px solid #383838; border-radius:3px; background:#202020; }
      #${ROOT_ID} .odt-updates.open { display:block; }
      #${ROOT_ID} .odt-update { padding:7px 0; border-bottom:1px solid #383838; }
      #${ROOT_ID} .odt-update strong { color:#fff; }
      #${ROOT_ID} .odt-help { margin:7px 0; font-size:11px; line-height:1.5; color:#bbb; }
      #${ROOT_ID} button.odt-action {
        border:1px solid #444; border-radius:3px; padding:7px 5px;
        background:#2a2a2a; color:#ddd; cursor:pointer; font-size:11px;
      }
      #${ROOT_ID} button.odt-action:hover { background:#383838; }
      #${ROOT_ID} .odt-history { margin-top:10px; display:none; }
      #${ROOT_ID} .odt-history.open { display:block; }
      #${ROOT_ID} .odt-history-row { padding:5px 0; border-bottom:1px solid #333; }
      #${ROOT_ID} .odt-history-xan { opacity:.7; margin-left:5px; }
      #${ROOT_ID} .odt-history-gap { opacity:.7; margin-left:5px; }
      #${ROOT_ID} .odt-danger { color:#f08a8a !important; }
      #od-tracker-root .odt-api-note { margin-top:8px; font-size:10px; opacity:.55; }
      #od-tracker-root .odt-chance { margin-top:10px; border-top:1px solid #333; padding-top:9px; }
      #od-tracker-root .odt-chance-header { width:100%; border:0; background:none; color:#ddd; text-align:left; padding:3px 0; font-size:12px; font-weight:600; cursor:pointer; }
      #od-tracker-root .odt-chance-body { display:none; margin-top:7px; }
      #od-tracker-root .odt-chance-body.open { display:block; }
      #od-tracker-root .odt-chance-grid { display:grid; grid-template-columns:1fr auto; gap:4px 8px; }
      #od-tracker-root .odt-chance-value { text-align:right; color:#fff; font-weight:600; }
      #od-tracker-root .odt-chance-note { margin-top:8px; font-size:10px; opacity:.65; }
      #${ROOT_ID} .odt-key-builder { display:block; margin-top:7px; color:#bbb; font-size:11px; text-decoration:underline; text-align:center; }
      #${ROOT_ID} .odt-key-builder:hover { color:#fff; }
      #${ROOT_ID} .odt-api-test { margin-top:7px; }
      #${ROOT_ID} .odt-api-test-results { display:none; margin-top:7px; padding:7px; border:1px solid #333; border-radius:3px; background:#181818; font-size:10px; }
      #${ROOT_ID} .odt-api-test-results.open { display:block; }
      #${ROOT_ID} .odt-test-row { display:flex; justify-content:space-between; gap:8px; padding:2px 0; border-bottom:1px solid #292929; }
      #${ROOT_ID} .odt-test-row:last-child { border-bottom:0; }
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

    const h = root.querySelector(".odt-history");
    if (h.classList.contains("open")) {
      h.innerHTML = data.history.length
        ? data.history.map((entry, i) => {
            const xanax = entry.xanax === null || entry.xanax === undefined
              ? ""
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
        <div class="odt-api-note">Xanax count uses Torn log entries. API: <span class="odt-api-status">Not checked</span></div>
        <button class="odt-action odt-updates-toggle" data-action="updates">📢 What’s new &amp; release notes</button>
        <div class="odt-updates">
          <div class="odt-update"><strong>v0.11.0 — Tracker improvements</strong><br>Added in-script release notes and clearer API key permission guidance.</div>
          <div class="odt-update"><strong>v0.10.0 — OD history</strong><br>Backfills earlier overdose entries available in Torn’s OD log. Historical Xanax totals remain unknown when they cannot be verified.</div>
          <div class="odt-update"><strong>v0.9.1 — Profile visibility</strong><br>Tracker displays only on your own profile, with a fail-closed identity check.</div>
          <div class="odt-muted">Historical records depend on what Torn makes available through your API key. Recovery of every past overdose cannot be guaranteed.</div>
        </div>
        <div class="odt-help"><strong>API key permissions:</strong> Basic (key validation), Log (OD and Xanax history), Personal Stats (OD estimates), Job (Nightclub bonus), and Faction Upgrades (faction OD reduction). A custom key with these permissions is sufficient; Full Access is not required.</div>
        <div class="odt-api-key-row" style="display:flex;gap:6px;margin-top:6px;">
          <input class="odt-api-key-input" type="password" autocomplete="off" autocapitalize="none" spellcheck="false"
            placeholder="Paste Torn API key" style="flex:1;min-width:0;border:1px solid #444;border-radius:3px;padding:7px 8px;background:#1b1b1b;color:#ddd;font-size:11px;">
          <button class="odt-action odt-api-key-button" data-action="apikey" style="width:92px;">Save Key</button>
        </div>
        <button class="odt-action odt-danger odt-clear-key" data-action="clear-key" style="width:100%;margin-top:6px;">🔐 Clear API Key</button>
        <a class="odt-key-builder" href="https://www.torn.com/preferences.php#tab=api?step=addNewKey&title=Torn%20OD%20Tracker&user=basic,log,personalstats,job&faction=upgrades" target="_blank" rel="noopener">🔑 Create a custom OD Tracker API key</a>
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
          ["Personal drug stats", personalStatsDrugsApiUrl()],
          ["Current faction", factionApiUrl()],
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
          '<div class="odt-muted" style="margin-top:6px;">This test only checks access. It does not display or store your API key.</div>';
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