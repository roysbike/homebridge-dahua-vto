"use strict";

const { redactSecrets } = require("./redact");

/**
 * Homebridge logger wrapper.
 * When debug=true, debug lines go to info so users see them without Homebridge -D.
 * Passwords, RTSP credentials and SRTP keys are stripped from every line.
 */
function createLogger(log, debug = false, prefix = "", secrets = []) {
  const p = prefix ? `[${prefix}] ` : "";

  const scrub = (value) => {
    if (typeof value === "string") {
      return redactSecrets(value, secrets);
    }
    if (value instanceof Error) {
      return redactSecrets(value.stack || value.message, secrets);
    }
    try {
      return redactSecrets(JSON.stringify(value), secrets);
    } catch {
      return redactSecrets(String(value), secrets);
    }
  };

  const write = (level, args) => {
    if (!args.length) {
      return;
    }
    const [first, ...rest] = args;
    if (typeof first === "string") {
      log[level](p + scrub(first), ...rest.map(scrub));
    } else if (first instanceof Error) {
      log[level](p + scrub(first), ...rest.map(scrub));
    } else {
      log[level](p + scrub(first), ...rest.map(scrub));
    }
  };

  return {
    info: (...args) => write("info", args),
    warn: (...args) => write("warn", args),
    error: (...args) => write("error", args),
    debug: (...args) => {
      if (debug) {
        const [first, ...rest] = args;
        if (typeof first === "string") {
          log.info(`${p}[DEBUG] ${scrub(first)}`, ...rest.map(scrub));
        } else {
          write("info", [`[DEBUG]`, first, ...rest]);
        }
      } else {
        write("debug", args);
      }
    },
  };
}

module.exports = {
  createLogger,
};
