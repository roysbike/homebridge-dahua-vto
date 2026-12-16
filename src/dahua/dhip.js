"use strict";

const net = require("net");
const crypto = require("crypto");

const DHIP_HEAD = 0x20000000;
const DHIP_MARK = 0x44484950; // "DHIP"

/**
 * Dahua private event channel on TCP 5000.
 * Same subscription the doorbell MQTT bridges use: global.login, then
 * eventManager.attach { codes: ["All"] }. Events arrive as
 * client.notifyEventStream and are handed to DahuaClient._ingestEvent.
 */
class DhipEvents {
  constructor(client) {
    this.client = client;
    this.log = client.log;
    this.config = client.config;
    this._socket = null;
    this._buf = Buffer.alloc(0);
    this._stopped = true;
    this._requestId = 0;
    this._sessionId = 0;
    this._phase = "idle";
    this._keepTimer = null;
    this._reconnectTimer = null;
    this._keepAliveMs = 55000;
  }

  start() {
    this._stopped = false;
    this._connect();
  }

  stop() {
    this._stopped = true;
    this._clearTimers();
    const socket = this._socket;
    this._socket = null;
    if (socket) {
      socket.destroy();
    }
  }

  _port() {
    const n = Number(this.config.dhipPort);
    return n > 0 ? n : 5000;
  }

  _connect() {
    if (this._stopped) {
      return;
    }
    this._clearTimers();
    this._buf = Buffer.alloc(0);
    this._phase = "challenge";
    this._sessionId = 0;
    this._requestId = 0;

    const host = this.config.host;
    const port = this._port();
    const socket = net.connect({ host, port });
    this._socket = socket;
    socket.setKeepAlive(true);
    socket.setTimeout(0);

    socket.on("connect", () => {
      this.log.info(`Binary event stream connecting ${host}:${port}`);
      this._send("global.login", {
        clientType: "",
        ipAddr: "(null)",
        loginType: "Direct",
        userName: this.config.username,
        password: "",
      });
    });
    socket.on("data", (chunk) => this._onData(chunk));
    socket.on("error", (err) => {
      this.log.warn(`Binary event stream error: ${err.message}`);
    });
    socket.on("close", () => {
      if (this._socket === socket) {
        this._socket = null;
      }
      this._scheduleReconnect("closed");
    });
  }

  _scheduleReconnect(reason) {
    this._clearTimers();
    if (this._stopped) {
      return;
    }
    this.log.warn(`Binary event stream reconnect in 5s (${reason})`);
    this._reconnectTimer = setTimeout(() => this._connect(), 5000);
  }

  _clearTimers() {
    if (this._keepTimer) {
      clearInterval(this._keepTimer);
      this._keepTimer = null;
    }
    if (this._reconnectTimer) {
      clearTimeout(this._reconnectTimer);
      this._reconnectTimer = null;
    }
  }

  _send(method, params) {
    const socket = this._socket;
    if (!socket || socket.destroyed) {
      return;
    }
    this._requestId += 1;
    const body = JSON.stringify({
      id: this._requestId,
      session: this._sessionId,
      magic: "0x1234",
      method,
      params: params || {},
    });
    const json = Buffer.from(body, "utf8");
    const header = Buffer.alloc(32);
    header.writeUInt32BE(DHIP_HEAD, 0);
    header.writeUInt32BE(DHIP_MARK, 4);
    header.writeUInt32LE(json.length, 16);
    header.writeUInt32LE(json.length, 24);
    socket.write(Buffer.concat([header, json]));
  }

  _onData(chunk) {
    this._buf = Buffer.concat([this._buf, chunk]);
    while (this._buf.length >= 32) {
      if (this._buf.readUInt32BE(0) !== DHIP_HEAD || this._buf.readUInt32BE(4) !== DHIP_MARK) {
        this._buf = this._buf.subarray(1);
        continue;
      }
      const jsonLen = this._buf.readUInt32LE(16);
      const totalLen = this._buf.readUInt32LE(24);
      const bodyLen = Math.max(jsonLen, totalLen);
      if (jsonLen < 2 || bodyLen > 8_000_000) {
        this._buf = this._buf.subarray(1);
        continue;
      }
      if (this._buf.length < 32 + bodyLen) {
        return;
      }
      const text = this._buf.subarray(32, 32 + jsonLen).toString("utf8").replace(/\0+$/g, "").trim();
      this._buf = this._buf.subarray(32 + bodyLen);
      if (!text) {
        continue;
      }
      let msg;
      try {
        msg = JSON.parse(text);
      } catch (err) {
        this.log.debug(`Binary event parse error: ${err.message}`);
        continue;
      }
      this._onMessage(msg);
    }
  }

  _onMessage(msg) {
    if (msg.method === "client.notifyEventStream") {
      this._onEvents(msg.params || {});
      return;
    }
    if (this._phase === "challenge") {
      this._onChallenge(msg);
      return;
    }
    if (this._phase === "login") {
      this._onLogin(msg);
      return;
    }
    if (this._phase === "attach") {
      this._phase = "live";
      if (msg.result === true || msg.params?.SID != null) {
        this.log.info(`Binary event stream attached (SID ${msg.params?.SID ?? "?"})`);
      } else {
        this.log.warn(
          `Binary event attach failed: ${JSON.stringify(msg.error || msg).slice(0, 240)}`
        );
      }
    }
  }

  _onChallenge(msg) {
    const params = msg.params || {};
    if (!params.random || !params.realm) {
      const why = msg.error?.message || "no login challenge";
      this.log.warn(`Binary event login challenge failed: ${why}`);
      this._socket?.destroy();
      return;
    }
    this._sessionId = msg.session || 0;
    this._phase = "login";
    this._send("global.login", {
      userName: this.config.username,
      password: hashPassword(this.config.username, this.config.password, params.random, params.realm),
      clientType: "",
      ipAddr: "(null)",
      loginType: "Direct",
      authorityType: "Default",
    });
  }

  _onLogin(msg) {
    if (msg.result !== true) {
      this.log.warn(`Binary event login failed: ${msg.error?.message || "rejected"}`);
      this._socket?.destroy();
      return;
    }
    const keep = Number(msg.params?.keepAliveInterval) || 60;
    this._keepAliveMs = Math.max(15, keep - 5) * 1000;
    this._phase = "attach";
    const codes = String(this.config.eventCodes || "All")
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
    this._send("eventManager.attach", { codes: codes.length ? codes : ["All"] });
    this._keepTimer = setInterval(() => {
      this._send("global.keepAlive", {
        timeout: keep,
        active: true,
      });
    }, this._keepAliveMs);
  }

  _onEvents(params) {
    const list = Array.isArray(params.eventList) ? params.eventList : [];
    for (const item of list) {
      const code = item?.Code;
      if (!code) {
        continue;
      }
      const data = item.Data && typeof item.Data === "object" ? item.Data : {};
      this.client._ingestEvent({
        Code: String(code),
        Action: String(item.Action || item.eventAction || "Pulse"),
        Index: Number(item.Index ?? 0) || 0,
        Data: data,
        source: "dhip",
        raw: JSON.stringify(item),
      });
    }
  }
}

function hashPassword(username, password, random, realm) {
  const inner = crypto.createHash("md5").update(`${username}:${realm}:${password}`).digest("hex").toUpperCase();
  return crypto.createHash("md5").update(`${username}:${random}:${inner}`).digest("hex").toUpperCase();
}

module.exports = { DhipEvents };
