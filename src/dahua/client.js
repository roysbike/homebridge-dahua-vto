"use strict";

const EventEmitter = require("events");
const http = require("http");
const https = require("https");
const { URL } = require("url");
const crypto = require("crypto");
const { digestRequest } = require("../util/digest");
const { DhipEvents } = require("./dhip");

/**
 * Dahua VTO client — CGI aligned with Scrypted Amcrest plugin:
 * https://github.com/koush/scrypted/blob/main/plugins/amcrest/src/amcrest-api.ts
 *
 * unlock:
 *   /cgi-bin/accessControl.cgi?action=openDoor&channel=1&UserID=101&Type=Remote
 * snapshot:
 *   /cgi-bin/snapshot.cgi
 * events:
 *   /cgi-bin/eventManager.cgi?action=attach&codes=[All]
 *   TCP 5000 eventManager.attach (same CallNoAnswered path as DahuaDoorbell2MQTT)
 */
class DahuaClient extends EventEmitter {
  constructor(config, log) {
    super();
    this.config = config;
    this.log = log;
    this._stopped = false;
    this._req = null;
    this._dhip = null;
    this._seenEvents = new Map();
    this._unlockUntil = new Map(); // channel -> timestamp
    this._unlockInflight = new Map();
  }

  async openDoor(channel = this.config.doorChannel) {
    const ch = Number(channel) || 1;
    const now = Date.now();
    const until = this._unlockUntil.get(ch) || 0;
    if (until > now) {
      this.log.info(`Door ${ch}: unlock ignored (cooldown ${Math.ceil((until - now) / 1000)}s)`);
      return "OK (cooldown)";
    }
    if (this._unlockInflight.get(ch)) {
      this.log.info(`Door ${ch}: unlock already in flight`);
      return this._unlockInflight.get(ch);
    }

    // Same URL as Scrypted AmcrestCameraClient.unlock()
    const url =
      `${this.config.baseUrl}accessControl.cgi` +
      `?action=openDoor&channel=${ch}&UserID=101&Type=Remote`;

    const promise = (async () => {
      this.log.info(`Opening door channel ${ch}`);
      const res = await digestRequest(url, {
        username: this.config.username,
        password: this.config.password,
      });

      const body = String(res.body || "").trim();
      // VTO returns HTTP 400 "Bad Request" if unlock is requested again
      // while the strike is still held — treat as success during cooldown.
      if (res.statusCode === 400 || /Bad Request/i.test(body)) {
        this.log.warn(`Door ${ch}: VTO rejected duplicate unlock (already open): ${body}`);
        this._unlockUntil.set(ch, Date.now() + this.config.unlockSeconds * 1000);
        this.emit("doorOpened", { door: ch, duplicate: true });
        return "OK (duplicate)";
      }

      if (res.statusCode < 200 || res.statusCode >= 300 || !/OK/i.test(body)) {
        throw new Error(`openDoor failed: HTTP ${res.statusCode} ${body}`);
      }

      this._unlockUntil.set(ch, Date.now() + this.config.unlockSeconds * 1000);
      this.log.info(`Door ${ch} open OK: ${body}`);
      this.emit("doorOpened", { door: ch });
      return body;
    })();

    this._unlockInflight.set(ch, promise);
    try {
      return await promise;
    } finally {
      this._unlockInflight.delete(ch);
    }
  }

  async closeDoor(channel = this.config.doorChannel) {
    const ch = Number(channel) || 1;
    const url =
      `${this.config.baseUrl}accessControl.cgi` +
      `?action=closeDoor&channel=${ch}&UserID=101&Type=Remote`;
    const res = await digestRequest(url, {
      username: this.config.username,
      password: this.config.password,
    });
    return String(res.body || "").includes("OK");
  }

  /** JPEG snapshot via CGI — preferred over RTSP (Scrypted jpegSnapshot). */
  async snapshot() {
    const url = `${this.config.baseUrl}snapshot.cgi`;
    const res = await digestRequest(url, {
      username: this.config.username,
      password: this.config.password,
      responseType: "buffer",
      timeoutMs: 10000,
    });
    if (res.statusCode < 200 || res.statusCode >= 300 || !Buffer.isBuffer(res.body) || !res.body.length) {
      throw new Error(`snapshot.cgi failed: HTTP ${res.statusCode}`);
    }
    return res.body;
  }

  /**
   * Real device identity from magicBox.cgi:
   *   getSystemInfo, getSoftwareVersion, getVendor
   */
  async getDeviceInfo() {
    const sys = await this._magicBox("getSystemInfo");
    const [soft, vendor] = await Promise.all([
      this._magicBox("getSoftwareVersion").catch((err) => {
        this.log.debug(`getSoftwareVersion: ${err.message}`);
        return {};
      }),
      this._magicBox("getVendor").catch((err) => {
        this.log.debug(`getVendor: ${err.message}`);
        return {};
      }),
    ]);

    const model = sys.deviceType || sys.updateSerial || sys.DeviceType || "";
    const serialNumber = sys.serialNumber || sys.SerialNumber || "";
    const hardwareRevision = sys.hardwareVersion || sys.HardwareVersion || "";
    const firmwareRaw =
      soft.version ||
      soft.Version ||
      soft.softwareVersion ||
      sys.version ||
      sys.Version ||
      "";
    const manufacturer =
      vendor.vendor || vendor.Vendor || sys.vendor || sys.Vendor || "Dahua";

    const info = {
      manufacturer: String(manufacturer).trim(),
      model: String(model).trim(),
      serialNumber: String(serialNumber).trim(),
      hardwareRevision: String(hardwareRevision).trim(),
      firmware: formatFirmware(firmwareRaw),
      firmwareFull: String(firmwareRaw).trim(),
      raw: { ...sys, ...soft, ...vendor },
    };
    this.log.debug(`Device info: ${JSON.stringify(info.raw)}`);
    return info;
  }

  async _magicBox(action) {
    const url = `${this.config.baseUrl}magicBox.cgi?action=${encodeURIComponent(action)}`;
    const res = await digestRequest(url, {
      username: this.config.username,
      password: this.config.password,
      timeoutMs: 8000,
    });
    const body = String(res.body || "");
    if (res.statusCode < 200 || res.statusCode >= 300) {
      throw new Error(`magicBox ${action}: HTTP ${res.statusCode} ${body.slice(0, 120)}`);
    }
    return parseDahuaKeyValues(body);
  }

  /**
   * Check if VTO has motion detection enabled (needed for HKSV / HomeKit motion).
   * Many VTOs leave MotionDetect off — then eventManager never sends VideoMotion.
   */
  async getMotionDetectStatus() {
    const url = `${this.config.baseUrl}configManager.cgi?action=getConfig&name=MotionDetect`;
    try {
      const res = await digestRequest(url, {
        username: this.config.username,
        password: this.config.password,
        timeoutMs: 8000,
      });
      const body = String(res.body || "");
      if (res.statusCode < 200 || res.statusCode >= 300) {
        return { ok: false, enabled: null, raw: body.slice(0, 200) };
      }
      const props = parseDahuaKeyValues(body);
      // table.MotionDetect[0].Enable=true  or  MotionDetect[0].Enable=true
      let enabled = null;
      for (const [k, v] of Object.entries(props)) {
        if (/MotionDetect\[\d+\]\.Enable$/i.test(k) || (/\.Enable$/i.test(k) && /MotionDetect/i.test(k))) {
          enabled = v === "true" || v === "1" || v === true;
          break;
        }
      }
      if (enabled === null && /Enable=true/i.test(body)) {
        enabled = true;
      } else if (enabled === null && /Enable=false/i.test(body)) {
        enabled = false;
      }
      return { ok: true, enabled, raw: props };
    } catch (err) {
      return { ok: false, enabled: null, error: err.message };
    }
  }

  /**
   * Door leaf from the VTO door sensor.
   * accessControl.cgi?action=getDoorStatus&channel=1 → Info.status=Open|Close
   */
  async getDoorStatus(channel = this.config.doorChannel) {
    const ch = Number(channel) || 1;
    const url = `${this.config.baseUrl}accessControl.cgi?action=getDoorStatus&channel=${ch}`;
    const props = await this._cgiProps(url, "getDoorStatus");
    const status = lookupConfig(props, "Info.status") || lookupConfig(props, "status");
    if (/^open$/i.test(status)) {
      return "Open";
    }
    if (/^close$/i.test(status)) {
      return "Close";
    }
    throw new Error(`getDoorStatus: unexpected status ${status || "(empty)"}`);
  }

  /**
   * Strike / lock module. status=Open|Close, onLineStatus=OnLine|OffLine.
   */
  async getLockStatus(channel = this.config.doorChannel) {
    const ch = Number(channel) || 1;
    const url = `${this.config.baseUrl}accessControl.cgi?action=getLockStatus&channel=${ch}`;
    const props = await this._cgiProps(url, "getLockStatus");
    const status = lookupConfig(props, "status");
    const online = lookupConfig(props, "onLineStatus");
    const normalized = /^open$/i.test(status) ? "Open" : /^close$/i.test(status) ? "Close" : "";
    if (!normalized) {
      throw new Error(`getLockStatus: unexpected status ${status || "(empty)"}`);
    }
    return {
      status: normalized,
      online: !online || /^online$/i.test(online),
    };
  }

  async getConfig(name) {
    const url =
      `${this.config.baseUrl}configManager.cgi?action=getConfig` +
      `&name=${encodeURIComponent(name)}`;
    return this._cgiProps(url, `getConfig ${name}`);
  }

  /**
   * configManager setConfig. Keys keep Dahua form, e.g. Sound.SilentMode, SignLight[0].Mode.
   * Brackets are encoded — the VTO rejects a raw "[" in the URL.
   */
  async setConfig(pairs) {
    const qs = Object.entries(pairs)
      .map(([key, value]) => `${encodeURIComponent(key)}=${encodeURIComponent(value)}`)
      .join("&");
    const url = `${this.config.baseUrl}configManager.cgi?action=setConfig&${qs}`;
    const res = await digestRequest(url, {
      username: this.config.username,
      password: this.config.password,
      timeoutMs: 10000,
    });
    const body = String(res.body || "").trim();
    if (res.statusCode < 200 || res.statusCode >= 300 || !/OK/i.test(body)) {
      throw new Error(`setConfig failed: HTTP ${res.statusCode} ${body}`);
    }
    return body;
  }

  async _cgiProps(url, label) {
    const res = await digestRequest(url, {
      username: this.config.username,
      password: this.config.password,
      timeoutMs: 8000,
    });
    const body = String(res.body || "");
    if (res.statusCode < 200 || res.statusCode >= 300) {
      throw new Error(`${label}: HTTP ${res.statusCode} ${body.slice(0, 160)}`);
    }
    return parseDahuaKeyValues(body);
  }

  /**
   * Enable/disable MotionDetect via configManager setConfig (channel 0 = video channel).
   * Same CGI as:
   *   .../configManager.cgi?action=setConfig&MotionDetect[0].Enable=true
   */
  async setMotionDetect(enabled, channel = 0) {
    const ch = Number.isFinite(Number(channel)) ? Number(channel) : 0;
    const on = Boolean(enabled);
    const url =
      `${this.config.baseUrl}configManager.cgi?action=setConfig` +
      `&MotionDetect[${ch}].Enable=${on}`;
    const res = await digestRequest(url, {
      username: this.config.username,
      password: this.config.password,
      timeoutMs: 10000,
    });
    const body = String(res.body || "").trim();
    if (res.statusCode < 200 || res.statusCode >= 300 || !/OK/i.test(body)) {
      // Fallback used by some IPC firmwares
      const url2 =
        `${this.config.baseUrl}configManager.cgi?action=setConfig` +
        `&MotionDetect[${ch}].Enable=${on}&MotionDetect[${ch}].DetectVersion=V3.0`;
      const res2 = await digestRequest(url2, {
        username: this.config.username,
        password: this.config.password,
        timeoutMs: 10000,
      });
      const body2 = String(res2.body || "").trim();
      if (res2.statusCode < 200 || res2.statusCode >= 300 || !/OK/i.test(body2)) {
        throw new Error(
          `setMotionDetect failed: HTTP ${res.statusCode} ${body} / fallback HTTP ${res2.statusCode} ${body2}`
        );
      }
      return body2;
    }
    return body;
  }

  startEventStream() {
    this._stopped = false;
    this._connectEvents();
    if (this.config.dhipEvents !== false) {
      if (!this._dhip) {
        this._dhip = new DhipEvents(this);
      }
      this._dhip.start();
    }
  }

  stop() {
    this._stopped = true;
    if (this._req) {
      this._req.destroy();
      this._req = null;
    }
    if (this._dhip) {
      this._dhip.stop();
    }
  }

  _connectEvents() {
    if (this._stopped) {
      return;
    }

    const codes = encodeURIComponent(`[${this.config.eventCodes}]`);
    const urlString = `${this.config.baseUrl}eventManager.cgi?action=attach&codes=${codes}`;
    const url = new URL(urlString);
    const transport = url.protocol === "https:" ? https : http;

    this.log.info(`Connecting event stream: ${url.hostname}`);

    const start = (authHeader) => {
      const req = transport.request(
        {
          protocol: url.protocol,
          hostname: url.hostname,
          port: url.port || (url.protocol === "https:" ? 443 : 80),
          path: `${url.pathname}${url.search}`,
          method: "GET",
          headers: {
            ...(authHeader ? { Authorization: authHeader } : {}),
            Connection: "keep-alive",
          },
          rejectUnauthorized: false,
        },
        (res) => {
          if (res.statusCode === 401) {
            const challenge = res.headers["www-authenticate"];
            res.resume();
            if (!challenge) {
              this._scheduleReconnect("401 without challenge");
              return;
            }
            const auth = buildDigestAuth({
              challenge,
              method: "GET",
              url,
              username: this.config.username,
              password: this.config.password,
            });
            start(auth);
            return;
          }

          if (res.statusCode !== 200) {
            this._scheduleReconnect(`event HTTP ${res.statusCode}`);
            res.resume();
            return;
          }

          this.log.info("Event stream connected");
          this.emit("connected");
          res.socket?.setKeepAlive(true);

          let buffer = "";
          res.setEncoding("utf8");
          res.on("data", (chunk) => {
            buffer += chunk;
            const parts = buffer.split(/\r?\n\r?\n/);
            buffer = parts.pop() || "";
            for (const part of parts) {
              this._handleEventChunk(part);
            }
          });
          res.on("end", () => this._scheduleReconnect("event stream ended"));
          res.on("error", (err) => this._scheduleReconnect(err.message));
        }
      );

      this._req = req;
      req.on("error", (err) => this._scheduleReconnect(err.message));
      req.setTimeout(0);
      req.end();
    };

    start(null);
  }

  _handleEventChunk(raw) {
    try {
      this._parseEventChunk(raw);
    } catch (err) {
      this.log.warn(`Event parse error: ${err.message}`);
    }
  }

  _parseEventChunk(raw) {
    const text = raw.trim();
    if (!text || text.startsWith("--") || text.startsWith("HTTP/")) {
      return;
    }

    const codeMatch = text.match(/Code=([^;]+)/i);
    const actionMatch = text.match(/action=([^;]+)/i);
    const indexMatch = text.match(/index=([^;]+)/i);
    if (!codeMatch) {
      if (this.config.debug) {
        this.log.debug(`Event chunk without Code=: ${text.slice(0, 200)}`);
      }
      return;
    }

    const code = codeMatch[1].trim();
    const action = actionMatch ? actionMatch[1].trim() : "Pulse";
    const index = indexMatch ? Number(indexMatch[1].trim()) : 0;
    let data = {};
    const dataMatch = text.match(/data=(\{[\s\S]*\})/i);
    if (dataMatch) {
      try {
        data = JSON.parse(dataMatch[1]);
      } catch {
        data = { raw: dataMatch[1] };
      }
    }

    const event = { Code: code, Action: action, Index: index, Data: data, raw: text, source: "cgi" };
    this._ingestEvent(event);
  }

  /**
   * CGI and the TCP 5000 stream both deliver the same call.
   * Keep the first copy inside a few seconds and drop the rest.
   */
  _ingestEvent(event) {
    const callId = event?.Data?.CallID ?? "";
    const key = `${event.Code}|${event.Action}|${event.Index}|${callId}`;
    const now = Date.now();
    const prev = this._seenEvents.get(key);
    if (prev && now - prev < 3000) {
      this.log.debug(`Event deduped ${event.Code}/${event.Action} (${event.source || "?"})`);
      return;
    }
    this._seenEvents.set(key, now);
    if (this._seenEvents.size > 80) {
      for (const [seenKey, at] of this._seenEvents) {
        if (now - at > 10000) {
          this._seenEvents.delete(seenKey);
        }
      }
    }
    this._dispatchEvent(event);
  }

  _dispatchEvent(event) {
    const { Code: code, Action: action, Data: data, Index: index } = event;
    const via = event.source === "dhip" ? " binary" : "";
    this.log.debug(`Event ${code}/${action}${via}` + (this.config.debug ? ` raw=${String(event.raw || "").slice(0, 500)}` : ""));
    this.emit("event", event);

    // Benign noise — acknowledge so debug is not flooded
    const ignore = new Set([
      "SIPRegisterResult",
      "TimeChange",
      "NTPAdjustTime",
      "RtspSessionDisconnect",
    ]);
    if (ignore.has(code)) {
      return;
    }

    // Scrypted AmcrestEvent mappings + VTO2111D / VTO2211G field events
    let handled = true;

    // Motion / IVS / SMD — HomeKit + HKSV need MotionDetected
    const motionStart = isMotionStart(code, action);
    const motionStop = isMotionStop(code, action);
    if (motionStart) {
      this.emit("motion", true, event);
    } else if (motionStop) {
      this.emit("motion", false, event);
    } else if (code === "CallNoAnswered" && action === "Start") {
      this.emit("doorbell", event);
      this.emit("motion", true, event);
    } else if (code === "_CallNoAnswer_" && action === "Pulse") {
      this.emit("doorbell", event);
    } else if (code === "_DoTalkAction_" && (action === "Invite" || action === "Pulse")) {
      this.emit("doorbell", event);
    } else if (code === "Invite" && action === "Pulse") {
      // Same call as CallNoAnswered on many VTOs — doorbell only (dedupe in accessory)
      this.emit("doorbell", event);
    } else if (code === "BackKeyLight") {
      const state = data?.State;
      if (state === 1 || state === 8 || state === "1" || state === "8") {
        this.emit("doorbell", event);
      } else {
        handled = false;
      }
    } else if (code === "DoorCard") {
      // Card presented: data.Number = hex card id
      this.emit("card", {
        ...event,
        cardNo: String(data?.Number || data?.CardNo || "").trim(),
      });
    } else if (code === "AccessControl") {
      this.emit("accessControl", event);
      const cardNo = String(data?.CardNo || "").trim();
      const name = String(data?.Name || "");
      const status = data?.Status;
      const method = Number(data?.Method);
      const opened = name === "OpenDoor" && (status === 1 || status === "1");

      if (cardNo) {
        this.emit("card", { ...event, cardNo });
      } else if (opened && (method === 5 || method === 4)) {
        // Method 5 = exit button OpenDoor on VTO2111D / VTO2211G
        this.emit("exit", event);
      }

      if (opened) {
        this.emit("doorOpened", {
          door: this.config.doorChannel,
          source: cardNo ? "card" : method === 5 ? "exit" : "accessControl",
          cardNo,
          event,
        });
      }
    } else if (code === "AlarmLocal" && action === "Start") {
      // Exit button on tested VTOs uses AlarmLocal index=3
      const exitIndex = this.config.exitAlarmIndex;
      if (exitIndex == null || Number(exitIndex) === index) {
        this.emit("exit", event);
      } else {
        this.emit("alarmLocal", event);
      }
    } else if (code === "AlarmLocal" && action === "Stop") {
      // paired with Start — ignore
    } else {
      handled = false;
    }

    // Help users testing other VTO models: surface unknown CGI codes when debug is on
    if (!handled && this.config.debug) {
      this.log.debug(
        `Unhandled event (please include in GitHub issue if ring/motion missing): ` +
          `${code}/${action} data=${JSON.stringify(data)}`
      );
    }
  }

  _scheduleReconnect(reason) {
    if (this._stopped) {
      return;
    }
    this.log.warn(`Event stream reconnect in 5s (${reason})`);
    this._req = null;
    setTimeout(() => this._connectEvents(), 5000);
  }
}

function buildDigestAuth({ challenge, method, url, username, password }) {
  const parsed = {};
  const body = String(challenge).replace(/^Digest\s+/i, "");
  for (const part of body.match(/(?:[a-zA-Z0-9_]+)=(?:"[^"]*"|[^,]*)/g) || []) {
    const idx = part.indexOf("=");
    const key = part.slice(0, idx);
    let val = part.slice(idx + 1).trim();
    if (val.startsWith('"') && val.endsWith('"')) {
      val = val.slice(1, -1);
    }
    parsed[key] = val;
  }

  const realm = parsed.realm || "";
  const nonce = parsed.nonce || "";
  const qop = (parsed.qop || "").split(",")[0].trim();
  const opaque = parsed.opaque;
  const nc = "00000001";
  const cnonce = crypto.randomBytes(8).toString("hex");
  const uri = `${url.pathname}${url.search}`;
  const ha1 = crypto.createHash("md5").update(`${username}:${realm}:${password}`).digest("hex");
  const ha2 = crypto.createHash("md5").update(`${method}:${uri}`).digest("hex");
  const response = qop
    ? crypto.createHash("md5").update(`${ha1}:${nonce}:${nc}:${cnonce}:${qop}:${ha2}`).digest("hex")
    : crypto.createHash("md5").update(`${ha1}:${nonce}:${ha2}`).digest("hex");

  const parts = [
    `Digest username="${username}"`,
    `realm="${realm}"`,
    `nonce="${nonce}"`,
    `uri="${uri}"`,
    `response="${response}"`,
  ];
  if (qop) {
    parts.push(`qop=${qop}`, `nc=${nc}`, `cnonce="${cnonce}"`);
  }
  if (opaque) {
    parts.push(`opaque="${opaque}"`);
  }
  return parts.join(", ");
}

module.exports = {
  DahuaClient,
  parseDahuaKeyValues,
  lookupConfig,
  formatFirmware,
  isMotionStart,
  isMotionStop,
};

/** Codes that mean “someone / something moved” for HomeKit + HKSV. */
const MOTION_CODES = new Set([
  "VideoMotion",
  "VideoMotionInfo",
  "SmartMotionHuman",
  "SmartMotionVehicle",
  "CrossLineDetection",
  "CrossRegionDetection",
  "FaceDetection",
  "WanderDetection",
  "MoveDetection",
  "RioterDetection",
  "LeftDetection",
  "TakenAwayDetection",
  "VideoAbnormalDetection",
  "IntelliFrame",
]);

function isMotionStart(code, action) {
  if (!MOTION_CODES.has(code)) {
    return false;
  }
  // Start or Pulse (some firmware only pulses)
  return action === "Start" || action === "Pulse";
}

function isMotionStop(code, action) {
  if (!MOTION_CODES.has(code)) {
    return false;
  }
  return action === "Stop";
}

/** Find a Dahua key with or without the table. prefix. */
function lookupConfig(props, key) {
  if (!props) {
    return undefined;
  }
  if (props[key] != null && props[key] !== "") {
    return props[key];
  }
  const tail = `.${key}`;
  for (const [raw, value] of Object.entries(props)) {
    const norm = raw.replace(/^table\./, "");
    if (norm === key || norm.endsWith(tail)) {
      return value;
    }
  }
  return undefined;
}

function parseDahuaKeyValues(body) {
  const out = {};
  for (const line of String(body).split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("--")) {
      continue;
    }
    const idx = trimmed.indexOf("=");
    if (idx <= 0) {
      continue;
    }
    out[trimmed.slice(0, idx).trim()] = trimmed.slice(idx + 1).trim();
  }
  return out;
}

/** Keep real Dahua firmware string for HomeKit (e.g. 4.500.0000000.8.R). */
function formatFirmware(raw) {
  const s = String(raw || "").trim();
  if (!s) {
    return "1.0.0";
  }
  // "4.500.0000000.8.R,build:2021-02-03" → "4.500.0000000.8.R"
  const main = s.split(",")[0].trim();
  // HomeKit string limit
  return main.slice(0, 64) || "1.0.0";
}
