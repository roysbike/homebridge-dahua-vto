"use strict";

const { DahuaClient } = require("./dahua/client");
const { loadAlawWav, resolveChimePath } = require("./dahua/chime");
const { VtoCameraDelegate, buildDoorbellController } = require("./homekit/camera");
const { createLogger } = require("./util/logger");

function normalizeDeviceConfig(raw) {
  const host = raw.host;
  const username = raw.username || "admin";
  const password = raw.password || "";
  const ssl = Boolean(raw.ssl);
  const proto = ssl ? "https" : "http";
  const doorChannel = Number(raw.doorChannel || raw.channel || 1) || 1;
  const unlockSeconds = Number(raw.unlockSeconds || 5) || 5;
  const ffmpegPath = raw.ffmpegPath || raw.videoProcessor || "ffmpeg";
  const twoWayAudio = raw.twoWayAudio !== false;
  // HKSV off by default — enable explicitly once live view/talkback are stable
  const hksv = raw.hksv === true;
  const debug = Boolean(raw.debug);

  const rtspUrl =
    raw.rtspUrl ||
    `rtsp://${encodeURIComponent(username)}:${encodeURIComponent(password)}@${host}:554/cam/realmonitor?channel=1&subtype=${raw.rtspSubtype ?? 0}`;

  return {
    name: raw.name || `Dahua VTO ${host}`,
    // HomeKit identity: filled from VTO magicBox unless explicit override below
    manufacturer: String(raw.manufacturer || "").trim(),
    model: String(raw.model || "").trim(),
    firmware: String(raw.firmware || "").trim(),
    serialNumber: String(raw.serialNumber || "").trim(),
    manufacturerOverride: isIdentityOverride(raw.manufacturer, ["Dahua"]),
    modelOverride: isIdentityOverride(raw.model, ["VTO", ""]),
    firmwareOverride: isIdentityOverride(raw.firmware, ["1.0.0", ""]),
    serialOverride: Boolean(String(raw.serialNumber || "").trim()),
    ffmpegPath,
    rtspUrl,
    twoWayAudio,
    debug,
    dahua: {
      host,
      username,
      password,
      ssl,
      baseUrl: `${proto}://${host}/cgi-bin/`,
      doorChannel,
      unlockSeconds,
      eventCodes: raw.eventCodes || "All",
      dhipEvents: raw.dhipEvents === true,
      dhipPort: Number(raw.dhipPort || 5000) || 5000,
      debug,
      // AlarmLocal index for exit button (VTO2111D / VTO2211G log: index=3)
      exitAlarmIndex: raw.exitAlarmIndex != null ? Number(raw.exitAlarmIndex) : 3,
    },
    sensors: {
      card: raw.cardSensor !== false,
      exit: raw.exitSensor !== false,
      door: raw.doorSensor !== false,
      pulseMs: Number(raw.sensorPulseMs || 3000),
      pollMs: Math.max(1000, Number(raw.statusPollMs || 3000) || 3000),
    },
    controls: {
      silent: raw.silentSwitch !== false,
      nameplate: raw.nameplateLight !== false,
      irLight: raw.irLight !== false,
      volume: raw.volumeControl !== false,
    },
    // Ensure VTO MotionDetect is on at plugin start (for walk-by / HKSV)
    enableMotionDetect: raw.enableMotionDetect !== false,
    ringChime: raw.ringChime === true,
    ringChimeFile: String(raw.ringChimeFile || "").trim(),
    hksv: {
      enabled: hksv,
      prebufferMs: Number(raw.hksvPrebufferMs || 4000),
      fragmentMs: Number(raw.hksvFragmentMs || 4000),
      motionTimeoutMs: Number(raw.motionTimeoutMs || 10000),
    },
  };
}

/** Config field counts as override only when user set a non-default value. */
function isIdentityOverride(value, defaults = []) {
  const v = String(value ?? "").trim();
  if (!v) {
    return false;
  }
  return !defaults.some((d) => String(d).trim().toLowerCase() === v.toLowerCase());
}

/**
 * One VIDEO_DOORBELL accessory: camera + lock + motion + two-way (Amcrest talkback).
 */
class DahuaVtoAccessory {
  constructor(log, deviceConfig, api, accessory) {
    this.api = api;
    this.accessory = accessory;
    this.config = normalizeDeviceConfig(deviceConfig);
    this.hap = api.hap;
    this.log = createLogger(log, this.config.debug, this.config.name, [
      this.config.dahua.password,
      this.config.rtspUrl,
    ]);

    const { Service, Characteristic, Categories } = this.hap;
    this.infoService = accessory.getService(Service.AccessoryInformation);
    // Placeholders until magicBox.cgi returns real VTO identity (never use IP as serial)
    this.infoService
      .setCharacteristic(Characteristic.Manufacturer, this.config.manufacturer || "Dahua")
      .setCharacteristic(Characteristic.Model, this.config.model || "VTO")
      .setCharacteristic(Characteristic.SerialNumber, this.config.serialNumber || "00000000")
      .setCharacteristic(Characteristic.FirmwareRevision, this.config.firmware || "0.0.0");

    // Prefer doorbell category
    accessory.category = Categories.VIDEO_DOORBELL;

    this.motionActive = false;
    this.motionTimer = null;
    this.lockTimeout = null;
    this.unlocking = false;
    this.targetState = Characteristic.LockTargetState.SECURED;
    this.currentState = Characteristic.LockCurrentState.UNKNOWN;
    this._lockStatusKnown = false;
    this._doorStatusKnown = false;
    this._sensorTimers = new Map();
    this._lastDoorbellAt = 0;
    this._lastCardAt = 0;
    this._lastExitAt = 0;
    this._stopped = false;
    this._polling = false;
    this._doorOpen = null;
    this._silent = false;
    this._nameplateOn = false;
    this._irOn = true;
    this._irBrightness = 60;
    this._micVolume = 50;
    this._speakerVolume = 50;
    // Ignore a stale Close from getLockStatus right after we command an unlock.
    this._ignoreLockCloseUntil = 0;
    this._deviceLockOpen = false;
    this._chimePlaying = false;
    this._chimeAlaw = null;
    if (this.config.ringChime) {
      try {
        this._chimeAlaw = loadAlawWav(resolveChimePath(this.config.ringChimeFile));
        this.log.info(`Ring chime ready (${this._chimeAlaw.length} bytes)`);
      } catch (err) {
        this.log.warn(`Ring chime disabled: ${err.message}`);
      }
    }

    this.dahua = new DahuaClient(this.config.dahua, this.log);
    this.delegate = new VtoCameraDelegate({
      config: this.config,
      log: this.log,
      dahua: this.dahua,
      getMotionActive: () => this.motionActive,
    });

    this.controller = buildDoorbellController(this.delegate, this.config);
    this.delegate.controller = this.controller;

    // Always attach a fresh controller for this process.
    try {
      accessory.configureController(this.controller);
    } catch (err) {
      this.log.warn(`configureController: ${err.message} — replacing existing`);
      try {
        for (const c of [...(accessory.controllers || [])]) {
          try {
            accessory.removeController(c);
          } catch {
            /* ignore */
          }
        }
        accessory.configureController(this.controller);
      } catch (err2) {
        this.log.error(`configureController failed: ${err2.message}`);
      }
    }

    this._setupLock();
    this._setupSensors();
    this._setupControls();
    this._wireEvents();

    // Fetch real Manufacturer / Model / Serial / Firmware from VTO ASAP
    setTimeout(() => {
      this._refreshDeviceInfo().catch((err) => this.log.warn(`Device info: ${err.message}`));
    }, 0);

    // Defer event stream until HAP is up
    setTimeout(() => {
      this._checkMotionDetect()
        .catch((err) => this.log.debug(`MotionDetect check: ${err.message}`))
        .finally(() => {
          try {
            this.dahua.startEventStream();
          } catch (err) {
            this.log.error(`Event stream start failed: ${err.message}`);
          }
          this._startStatusPoll();
          this._refreshControls().catch((err) => this.log.debug(`Controls: ${err.message}`));
        });
    }, 1500);

    this.log.info(
      `Ready @ ${this.config.dahua.host} ` +
        `(model=${this.config.model}, twoWay=${this.config.twoWayAudio}, ` +
        `hksv=${this.config.hksv.enabled}, card=${this.config.sensors.card}, ` +
        `exit=${this.config.sensors.exit}, door=${this.config.sensors.door}, ` +
        `silent=${this.config.controls.silent}, nameplate=${this.config.controls.nameplate}, ` +
        `ir=${this.config.controls.irLight}, volume=${this.config.controls.volume}, ` +
        `debug=${this.config.debug})`
    );
  }

  async _refreshDeviceInfo() {
    const info = await this.dahua.getDeviceInfo();
    const { Characteristic } = this.hap;
    const svc = this.infoService;
    if (!svc || !info) {
      return;
    }

    const manufacturer = this.config.manufacturerOverride
      ? this.config.manufacturer
      : info.manufacturer || "Dahua";
    const model = this.config.modelOverride ? this.config.model : info.model || "VTO";
    const serial = this.config.serialOverride
      ? this.config.serialNumber
      : info.serialNumber || "";
    const firmware = this.config.firmwareOverride ? this.config.firmware : info.firmware || "1.0.0";

    if (manufacturer) {
      svc.setCharacteristic(Characteristic.Manufacturer, manufacturer);
      this.config.manufacturer = manufacturer;
    }
    if (model) {
      svc.setCharacteristic(Characteristic.Model, model);
      this.config.model = model;
    }
    if (serial && serial.length >= 2) {
      svc.setCharacteristic(Characteristic.SerialNumber, serial);
      this.config.serialNumber = serial;
    } else if (!this.config.serialOverride) {
      this.log.warn("VTO did not return serialNumber from getSystemInfo");
    }
    if (info.hardwareRevision) {
      try {
        svc.setCharacteristic(Characteristic.HardwareRevision, info.hardwareRevision);
      } catch {
        /* older HAP without HardwareRevision */
      }
    }
    if (firmware) {
      svc.setCharacteristic(Characteristic.FirmwareRevision, firmware);
      this.config.firmware = firmware;
    }

    this.log.info(
      `Device identity from VTO: vendor=${manufacturer} model=${model} ` +
        `serial=${serial || "?"} firmware=${firmware}` +
        (info.firmwareFull && info.firmwareFull !== firmware ? ` (${info.firmwareFull})` : "")
    );
  }

  async _checkMotionDetect() {
    const status = await this.dahua.getMotionDetectStatus();
    if (!status.ok) {
      this.log.debug(`MotionDetect config unavailable: ${status.error || status.raw || "?"}`);
      if (this.config.enableMotionDetect) {
        try {
          await this.dahua.setMotionDetect(true);
          this.log.info("MotionDetect: setConfig Enable=true (status was unavailable)");
        } catch (err) {
          this.log.warn(`MotionDetect enable failed: ${err.message}`);
        }
      }
      return;
    }

    if (status.enabled === true) {
      this.log.info("VTO MotionDetect is enabled");
      return;
    }

    if (status.enabled === false) {
      if (this.config.enableMotionDetect) {
        try {
          await this.dahua.setMotionDetect(true);
          const again = await this.dahua.getMotionDetectStatus();
          if (again.enabled === true) {
            this.log.info("VTO MotionDetect was off — enabled via CGI at plugin start");
          } else {
            this.log.warn(
              "MotionDetect setConfig returned OK but Enable is still not true — check VTO web UI / schedule"
            );
          }
        } catch (err) {
          this.log.warn(
            `VTO MotionDetect is DISABLED and auto-enable failed: ${err.message}. ` +
              "Enable Motion Detection in the VTO web UI for walk-by / HKSV."
          );
        }
      } else {
        this.log.warn(
          "VTO MotionDetect is DISABLED — HomeKit will not see walk-by motion / HKSV clips. " +
            "Set enableMotionDetect=true (default) or enable Motion Detection in the VTO web UI."
        );
      }
      return;
    }

    this.log.info(
      "Could not parse MotionDetect.Enable — if walk-by motion is missing, enable it in VTO web UI"
    );
    if (this.config.enableMotionDetect) {
      try {
        await this.dahua.setMotionDetect(true);
        this.log.info("MotionDetect: attempted setConfig Enable=true");
      } catch (err) {
        this.log.warn(`MotionDetect enable failed: ${err.message}`);
      }
    }
  }

  _setupLock() {
    const { Service, Characteristic } = this.hap;
    let lockService = this.accessory.getService(Service.LockMechanism);
    if (!lockService) {
      lockService = this.accessory.addService(Service.LockMechanism, "Door Lock");
    }
    this.lockService = lockService;

    const doorbellService = this.accessory.getService(Service.Doorbell);
    if (doorbellService) {
      try {
        doorbellService.addLinkedService(lockService);
      } catch {
        /* already linked */
      }
    }

    const pushLockState = (target, current) => {
      setTimeout(() => {
        lockService.updateCharacteristic(Characteristic.LockTargetState, target);
        lockService.updateCharacteristic(Characteristic.LockCurrentState, current);
      }, 150);
    };

    lockService.updateCharacteristic(
      Characteristic.LockCurrentState,
      Characteristic.LockCurrentState.UNKNOWN
    );

    lockService
      .getCharacteristic(Characteristic.LockCurrentState)
      .onGet(() => this.currentState);

    lockService
      .getCharacteristic(Characteristic.LockTargetState)
      .onGet(() => this.targetState)
      .onSet(async (value) => {
        this.targetState = value;
        if (value !== Characteristic.LockTargetState.UNSECURED) {
          return;
        }
        if (this.unlocking) {
          this.log.info("Lock SET ignored (unlock in progress)");
          return;
        }

        this.unlocking = true;
        this._ignoreLockCloseUntil = Date.now() + 2000;
        try {
          await this.dahua.openDoor(this.config.dahua.doorChannel);
          this.currentState = Characteristic.LockCurrentState.UNSECURED;
          pushLockState(Characteristic.LockTargetState.UNSECURED, this.currentState);

          if (this.lockTimeout) {
            clearTimeout(this.lockTimeout);
          }
          this.lockTimeout = setTimeout(() => {
            this.lockTimeout = null;
            this.unlocking = false;
            if (this._deviceLockOpen) {
              return;
            }
            this.targetState = Characteristic.LockTargetState.SECURED;
            this.currentState = Characteristic.LockCurrentState.SECURED;
            pushLockState(this.targetState, this.currentState);
            this.log.info("Door re-secured");
          }, this.config.dahua.unlockSeconds * 1000);
        } catch (err) {
          this.unlocking = false;
          this.log.error(`Unlock failed: ${err.message}`);
          if (this._lockStatusKnown) {
            this.targetState =
              this.currentState === Characteristic.LockCurrentState.UNSECURED
                ? Characteristic.LockTargetState.UNSECURED
                : Characteristic.LockTargetState.SECURED;
          } else {
            this.currentState = Characteristic.LockCurrentState.UNKNOWN;
          }
          pushLockState(this.targetState, this.currentState);
          const { HapStatusError, HAPStatus } = this.hap;
          if (HapStatusError && HAPStatus) {
            throw new HapStatusError(HAPStatus.SERVICE_COMMUNICATION_FAILURE);
          }
          throw err;
        }
      });
  }

  _setupSensors() {
    const { Service, Characteristic } = this.hap;
    const doorbellService = this.accessory.getService(Service.Doorbell);

    if (this.config.sensors.card) {
      this.cardService =
        this.accessory.getServiceById(Service.ContactSensor, "card") ||
        this.accessory.getService("Card Access") ||
        this.accessory.addService(Service.ContactSensor, "Card Access", "card");
      this.cardService.updateCharacteristic(
        Characteristic.ContactSensorState,
        Characteristic.ContactSensorState.CONTACT_DETECTED
      );
      try {
        doorbellService?.addLinkedService(this.cardService);
      } catch {
        /* ignore */
      }
    }

    if (this.config.sensors.exit) {
      this.exitService =
        this.accessory.getServiceById(Service.ContactSensor, "exit") ||
        this.accessory.getService("Exit Button") ||
        this.accessory.addService(Service.ContactSensor, "Exit Button", "exit");
      this.exitService.updateCharacteristic(
        Characteristic.ContactSensorState,
        Characteristic.ContactSensorState.CONTACT_DETECTED
      );
      try {
        doorbellService?.addLinkedService(this.exitService);
      } catch {
        /* ignore */
      }
    }

    if (this.config.sensors.door) {
      this.doorService =
        this.accessory.getServiceById(Service.ContactSensor, "door") ||
        this.accessory.getService("Door") ||
        this.accessory.addService(Service.ContactSensor, "Door", "door");
      this.doorService
        .getCharacteristic(Characteristic.ContactSensorState)
        .onGet(() => {
          if (!this._doorStatusKnown) {
            const { HapStatusError, HAPStatus } = this.hap;
            throw new HapStatusError(HAPStatus.SERVICE_COMMUNICATION_FAILURE);
          }
          return this._doorOpen
            ? Characteristic.ContactSensorState.CONTACT_NOT_DETECTED
            : Characteristic.ContactSensorState.CONTACT_DETECTED;
        });
      try {
        doorbellService?.addLinkedService(this.doorService);
      } catch {
        /* ignore */
      }
    }
  }

  _setupControls() {
    const { Service, Characteristic } = this.hap;
    const doorbellService = this.accessory.getService(Service.Doorbell);
    const link = (service) => {
      try {
        doorbellService?.addLinkedService(service);
      } catch {
        /* already linked */
      }
    };

    if (this.config.controls.silent) {
      this.silentService =
        this.accessory.getServiceById(Service.Switch, "silent") ||
        this.accessory.getService("Silent") ||
        this.accessory.addService(Service.Switch, "Silent", "silent");
      link(this.silentService);
      this.silentService
        .getCharacteristic(Characteristic.On)
        .onGet(() => this._silent)
        .onSet(async (value) => {
          const on = Boolean(value);
          await this._writeConfig({ "Sound.SilentMode": on }, "Silent mode");
          this._silent = on;
          this.log.info(`Silent mode ${on ? "on" : "off"}`);
        });
    }

    if (this.config.controls.nameplate) {
      this.nameplateService =
        this.accessory.getServiceById(Service.Lightbulb, "nameplate") ||
        this.accessory.getService("Nameplate") ||
        this.accessory.addService(Service.Lightbulb, "Nameplate", "nameplate");
      link(this.nameplateService);
      // On forces SignLight Mode=On. Off returns to Auto so a scene does not
      // leave the nameplate permanently dark (this VTO ships in Auto).
      this.nameplateService
        .getCharacteristic(Characteristic.On)
        .onGet(() => this._nameplateOn)
        .onSet(async (value) => {
          const on = Boolean(value);
          const mode = on ? "On" : "Auto";
          await this._writeConfig({ "SignLight[0].Mode": mode }, "Nameplate");
          this._nameplateOn = on;
          this.log.info(`Nameplate ${mode}`);
        });
    }

    if (this.config.controls.irLight) {
      this.irService =
        this.accessory.getServiceById(Service.Lightbulb, "ir") ||
        this.accessory.getService("IR Light") ||
        this.accessory.addService(Service.Lightbulb, "IR Light", "ir");
      link(this.irService);
      this.irService
        .getCharacteristic(Characteristic.On)
        .onGet(() => this._irOn)
        .onSet(async (value) => {
          const on = Boolean(value);
          await this._writeConfig({ "FlashLight.Enable": on }, "IR light");
          this._irOn = on;
          this.log.info(`IR light ${on ? "on" : "off"}`);
        });
      const brightness = this._ensureChar(this.irService, Characteristic.Brightness);
      brightness
        .onGet(() => this._irBrightness)
        .onSet(async (value) => {
          const level = clampPercent(value);
          await this._writeConfig({ "FlashLight.Brightness": level }, "IR brightness");
          this._irBrightness = level;
          this.log.info(`IR brightness ${level}`);
        });
    }

    if (this.config.controls.volume) {
      const speaker =
        this.accessory.getService(Service.Speaker) ||
        this.accessory.addService(Service.Speaker, "Speaker", "speaker");
      const mic =
        this.accessory.getService(Service.Microphone) ||
        this.accessory.addService(Service.Microphone, "Microphone", "microphone");
      this._bindVolume(speaker, "AudioOutputVolume[0]", "_speakerVolume", "Speaker");
      this._bindVolume(mic, "AudioInputVolume[0]", "_micVolume", "Microphone");
    }
  }

  _bindVolume(service, configKey, cacheKey, label) {
    const { Characteristic } = this.hap;
    const volume = this._ensureChar(service, Characteristic.Volume);
    volume
      .onGet(() => this[cacheKey])
      .onSet(async (value) => {
        const level = clampPercent(value);
        await this._writeConfig({ [configKey]: level }, label);
        this[cacheKey] = level;
        this.log.info(`${label} volume ${level}`);
      });
  }

  _ensureChar(service, characteristic) {
    if (typeof service.testCharacteristic === "function" && !service.testCharacteristic(characteristic)) {
      return service.addCharacteristic(characteristic);
    }
    return service.getCharacteristic(characteristic);
  }

  async _writeConfig(pairs, label) {
    try {
      await this.dahua.setConfig(pairs);
    } catch (err) {
      this.log.error(`${label}: ${err.message}`);
      const { HapStatusError, HAPStatus } = this.hap;
      if (HapStatusError && HAPStatus) {
        throw new HapStatusError(HAPStatus.SERVICE_COMMUNICATION_FAILURE);
      }
      throw err;
    }
  }

  _startStatusPoll() {
    if (this._pollTimer || this._stopped) {
      return;
    }
    const tick = () => {
      this._pollStatus().catch((err) => this.log.debug(`Status poll: ${err.message}`));
    };
    tick();
    this._pollTimer = setInterval(tick, this.config.sensors.pollMs);
  }

  async _pollStatus() {
    if (this._stopped || this._polling) {
      return;
    }
    this._polling = true;
    try {
      const channel = this.config.dahua.doorChannel;
      const jobs = [this.dahua.getLockStatus(channel)];
      if (this.config.sensors.door) {
        jobs.push(this.dahua.getDoorStatus(channel));
      }
      const [lockResult, doorResult] = await Promise.allSettled(jobs);
      if (this._stopped) {
        return;
      }
      if (lockResult.status === "fulfilled") {
        this._applyLockStatus(lockResult.value);
      } else {
        this.log.debug(`Lock status: ${lockResult.reason?.message || lockResult.reason}`);
      }
      if (doorResult && doorResult.status === "fulfilled") {
        this._applyDoorStatus(doorResult.value);
      } else if (doorResult && doorResult.status === "rejected") {
        this.log.debug(`Door status: ${doorResult.reason?.message || doorResult.reason}`);
      }
    } finally {
      this._polling = false;
    }
  }

  _applyDoorStatus(status) {
    if (!this.doorService || !status) {
      return;
    }
    const open = status === "Open";
    const first = !this._doorStatusKnown;
    this._doorStatusKnown = true;
    if (!first && this._doorOpen === open) {
      return;
    }
    this._doorOpen = open;
    const { Characteristic } = this.hap;
    this.doorService.updateCharacteristic(
      Characteristic.ContactSensorState,
      open
        ? Characteristic.ContactSensorState.CONTACT_NOT_DETECTED
        : Characteristic.ContactSensorState.CONTACT_DETECTED
    );
    this.log.info(`Door contact ${open ? "open" : "closed"}`);
  }

  /**
   * Strike state from the VTO. A Close reading just after unlock is ignored
   * so a stale poll does not snap the lock shut before the strike opens.
   */
  _applyLockStatus(lock) {
    if (!lock || !this.lockService) {
      return;
    }
    const open = lock.status === "Open";
    if (open) {
      this._deviceLockOpen = true;
    } else if (Date.now() < this._ignoreLockCloseUntil) {
      return;
    } else {
      this._deviceLockOpen = false;
    }
    const { Characteristic } = this.hap;
    const target = open
      ? Characteristic.LockTargetState.UNSECURED
      : Characteristic.LockTargetState.SECURED;
    const current = open
      ? Characteristic.LockCurrentState.UNSECURED
      : Characteristic.LockCurrentState.SECURED;
    const first = !this._lockStatusKnown;
    this._lockStatusKnown = true;
    if (!first && this.targetState === target && this.currentState === current) {
      return;
    }
    this.targetState = target;
    this.currentState = current;
    this.lockService.updateCharacteristic(Characteristic.LockTargetState, target);
    this.lockService.updateCharacteristic(Characteristic.LockCurrentState, current);
    if (!open) {
      this.unlocking = false;
      if (this.lockTimeout) {
        clearTimeout(this.lockTimeout);
        this.lockTimeout = null;
      }
      this.log.info("Door re-secured (device)");
    } else {
      this.log.info("Door unlocked (device)");
    }
  }

  async _refreshControls() {
    const { Characteristic } = this.hap;
    const { lookupConfig } = require("./dahua/client");
    const tasks = [];

    if (this.config.controls.silent) {
      tasks.push(
        this.dahua.getConfig("Sound").then((props) => {
          this._silent = lookupConfig(props, "SilentMode") === "true";
          this.silentService?.updateCharacteristic(Characteristic.On, this._silent);
          this.log.info(`Silent mode ${this._silent ? "on" : "off"}`);
        })
      );
    }
    if (this.config.controls.nameplate) {
      tasks.push(
        this.dahua.getConfig("SignLight").then((props) => {
          const mode = lookupConfig(props, "SignLight[0].Mode") || lookupConfig(props, "Mode");
          this._nameplateOn = String(mode).toLowerCase() === "on";
          this.nameplateService?.updateCharacteristic(Characteristic.On, this._nameplateOn);
          this.log.info(`Nameplate ${mode || "?"}`);
        })
      );
    }
    if (this.config.controls.irLight) {
      tasks.push(
        this.dahua.getConfig("FlashLight").then((props) => {
          this._irOn = lookupConfig(props, "Enable") !== "false";
          const brightness = Number(lookupConfig(props, "Brightness"));
          if (Number.isFinite(brightness)) {
            this._irBrightness = clampPercent(brightness);
          }
          this.irService?.updateCharacteristic(Characteristic.On, this._irOn);
          this.irService
            ?.getCharacteristic(Characteristic.Brightness)
            ?.updateValue(this._irBrightness);
          this.log.info(`IR light ${this._irOn ? "on" : "off"} brightness ${this._irBrightness}`);
        })
      );
    }
    if (this.config.controls.volume) {
      tasks.push(
        this.dahua.getConfig("AudioInputVolume").then((props) => {
          const level = Number(lookupConfig(props, "AudioInputVolume[0]"));
          if (!Number.isFinite(level)) {
            return;
          }
          this._micVolume = clampPercent(level);
          this.accessory
            .getService(this.hap.Service.Microphone)
            ?.getCharacteristic(Characteristic.Volume)
            ?.updateValue(this._micVolume);
          this.log.info(`Microphone volume ${this._micVolume}`);
        })
      );
      tasks.push(
        this.dahua.getConfig("AudioOutputVolume").then((props) => {
          const level = Number(lookupConfig(props, "AudioOutputVolume[0]"));
          if (!Number.isFinite(level)) {
            return;
          }
          this._speakerVolume = clampPercent(level);
          this.accessory
            .getService(this.hap.Service.Speaker)
            ?.getCharacteristic(Characteristic.Volume)
            ?.updateValue(this._speakerVolume);
          this.log.info(`Speaker volume ${this._speakerVolume}`);
        })
      );
    }

    const results = await Promise.allSettled(tasks);
    for (const result of results) {
      if (result.status === "rejected") {
        this.log.warn(`Control read failed: ${result.reason?.message || result.reason}`);
      }
    }
  }

  /**
   * Pulse a contact sensor: CONTACT_NOT_DETECTED = "triggered" for automations,
   * then back to CONTACT_DETECTED (idle closed).
   */
  _pulseContact(service, key, reason = "") {
    if (!service) {
      return;
    }
    const { Characteristic } = this.hap;
    service.updateCharacteristic(
      Characteristic.ContactSensorState,
      Characteristic.ContactSensorState.CONTACT_NOT_DETECTED
    );
    this.log.info(`Sensor ${key} triggered${reason ? ` (${reason})` : ""}`);

    const prev = this._sensorTimers.get(key);
    if (prev) {
      clearTimeout(prev);
    }
    const t = setTimeout(() => {
      service.updateCharacteristic(
        Characteristic.ContactSensorState,
        Characteristic.ContactSensorState.CONTACT_DETECTED
      );
      this._sensorTimers.delete(key);
    }, this.config.sensors.pulseMs);
    this._sensorTimers.set(key, t);
  }

  _markDoorUnlocked(source = "") {
    const { Characteristic } = this.hap;
    if (!this.lockService) {
      return;
    }
    this.targetState = Characteristic.LockTargetState.UNSECURED;
    this.currentState = Characteristic.LockCurrentState.UNSECURED;
    this.lockService.updateCharacteristic(Characteristic.LockTargetState, this.targetState);
    this.lockService.updateCharacteristic(Characteristic.LockCurrentState, this.currentState);
    this.log.info(`Door unlocked (${source || "event"})`);
    this._ignoreLockCloseUntil = Date.now() + 2000;

    if (this.lockTimeout) {
      clearTimeout(this.lockTimeout);
    }
    this.lockTimeout = setTimeout(() => {
      this.lockTimeout = null;
      this.unlocking = false;
      if (this._deviceLockOpen) {
        return;
      }
      this.targetState = Characteristic.LockTargetState.SECURED;
      this.currentState = Characteristic.LockCurrentState.SECURED;
      this.lockService.updateCharacteristic(Characteristic.LockTargetState, this.targetState);
      this.lockService.updateCharacteristic(Characteristic.LockCurrentState, this.currentState);
      this.log.info("Door re-secured");
    }, this.config.dahua.unlockSeconds * 1000);
  }

  setMotion(active, reason = "") {
    const { Service, Characteristic } = this.hap;
    this.motionActive = Boolean(active);

    // Prefer the MotionSensor created by DoorbellController (required for HKSV)
    let motionService =
      this.accessory.getService(Service.MotionSensor) ||
      this.accessory.services?.find((s) => s.UUID === Service.MotionSensor.UUID);

    if (!motionService) {
      this.log.warn(`Motion service missing — cannot notify HomeKit (${reason || "motion"})`);
      return;
    }

    const char = motionService.getCharacteristic(Characteristic.MotionDetected);
    // updateValue notifies HomeKit / triggers HKSV when going true
    if (typeof char.updateValue === "function") {
      char.updateValue(this.motionActive);
    } else {
      motionService.updateCharacteristic(Characteristic.MotionDetected, this.motionActive);
    }

    this.log.info(`Motion=${this.motionActive}${reason ? ` (${reason})` : ""}`);
    if (this.motionTimer) {
      clearTimeout(this.motionTimer);
      this.motionTimer = null;
    }
    if (this.motionActive) {
      this.motionTimer = setTimeout(() => {
        this.motionActive = false;
        if (typeof char.updateValue === "function") {
          char.updateValue(false);
        } else {
          motionService.updateCharacteristic(Characteristic.MotionDetected, false);
        }
        this.log.info("Motion auto-cleared");
      }, this.config.hksv.motionTimeoutMs);
    }
  }

  _wireEvents() {
    this.dahua.on("motion", (active, event) => {
      this.setMotion(active, event?.Code || "motion");
    });

    this.dahua.on("doorbell", (event) => {
      const now = Date.now();
      // CallNoAnswered + Invite often arrive together — one Home notification
      if (now - this._lastDoorbellAt < 2500) {
        this.log.debug(`Doorbell deduped (${event?.Code || "unknown"})`);
        return;
      }
      this._lastDoorbellAt = now;
      const via = event?.source === "dhip" ? " via binary" : "";
      this.log.info(`Doorbell ring (${event?.Code || "unknown"}${via})`);
      this.setMotion(true, "doorbell");
      try {
        this.controller.ringDoorbell();
      } catch (err) {
        this.log.warn(`ringDoorbell failed: ${err.message}`);
      }
      this._playRingChime();
    });

    this.dahua.on("card", (event) => {
      const now = Date.now();
      if (now - this._lastCardAt < 2000) {
        return;
      }
      this._lastCardAt = now;
      const cardNo = event?.cardNo || event?.Data?.Number || event?.Data?.CardNo || "";
      this.log.info(`Card access${cardNo ? ` (${cardNo})` : ""}`);
      this._pulseContact(this.cardService, "card", cardNo || event?.Code);
      this.setMotion(true, "card");
    });

    this.dahua.on("exit", (event) => {
      const now = Date.now();
      if (now - this._lastExitAt < 2000) {
        return;
      }
      this._lastExitAt = now;
      this.log.info(`Exit button (${event?.Code || "unknown"} index=${event?.Index ?? "?"})`);
      this._pulseContact(this.exitService, "exit", event?.Code);
      this.setMotion(true, "exit");
    });

    this.dahua.on("doorOpened", (info) => {
      // Physical open (card / exit / accessControl) — mirror lock in Home
      if (!this.unlocking) {
        this._markDoorUnlocked(info?.source || "accessControl");
      }
    });
  }

  _playRingChime() {
    if (!this._chimeAlaw) {
      return;
    }
    if (this._silent) {
      this.log.debug("Ring chime skipped: silent mode");
      return;
    }
    const talkback = this.delegate?.talkback;
    if (!talkback) {
      return;
    }
    if (talkback.active || this._chimePlaying) {
      this.log.debug("Ring chime skipped: speaker busy");
      return;
    }
    this._chimePlaying = true;
    talkback
      .playAlaw(this._chimeAlaw, this.config.dahua.doorChannel)
      .then((sent) => {
        this.log.info(`Ring chime played (${sent} bytes)`);
      })
      .catch((err) => {
        this.log.warn(`Ring chime failed: ${err.message}`);
      })
      .finally(() => {
        this._chimePlaying = false;
      });
  }

  teardown() {
    this._stopped = true;
    try {
      this.delegate?.talkback?.stop();
    } catch {
      /* ignore */
    }
    if (this._pollTimer) {
      clearInterval(this._pollTimer);
      this._pollTimer = null;
    }
    try {
      this.dahua.stop();
    } catch {
      /* ignore */
    }
    if (this.motionTimer) {
      clearTimeout(this.motionTimer);
    }
    if (this.lockTimeout) {
      clearTimeout(this.lockTimeout);
    }
    for (const t of this._sensorTimers.values()) {
      clearTimeout(t);
    }
    this._sensorTimers.clear();
  }
}

function clampPercent(value) {
  const n = Math.round(Number(value));
  if (!Number.isFinite(n)) {
    return 0;
  }
  return Math.min(100, Math.max(0, n));
}

module.exports = {
  DahuaVtoAccessory,
  normalizeDeviceConfig,
};
