"use strict";

/**
 * Hide credentials and session keys before anything is written to the log.
 */
function redactSecrets(value, extraSecrets = []) {
  let text = String(value ?? "");

  text = text.replace(
    /\b((?:rtsp|rtsps|http|https):\/\/)([^:/?#\s]+):([^@/?#\s]+)@/gi,
    "$1$2:****@"
  );
  text = text.replace(/(-srtp_out_params\s+)\S+/gi, "$1****");
  text = text.replace(/(Authorization[=:\s]+)[^\s]+/gi, "$1****");
  text = text.replace(/\b(response|nonce|cnonce)="[^"]*"/gi, '$1="****"');

  for (const secret of extraSecrets) {
    const raw = String(secret || "");
    if (raw.length < 4) {
      continue;
    }
    text = text.split(raw).join("****");
    try {
      const encoded = encodeURIComponent(raw);
      if (encoded !== raw) {
        text = text.split(encoded).join("****");
      }
    } catch {
      /* ignore malformed values */
    }
  }

  return text;
}

module.exports = {
  redactSecrets,
};
