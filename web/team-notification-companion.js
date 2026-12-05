const status = document.getElementById("status");
const enable = document.getElementById("enable");
const query = new URL(location.href).searchParams;
const initialTicket = query.get("ticket"), initialAttachment = query.get("attachment"), chatOrigin = query.get("chatOrigin");
let claims, attachment = initialAttachment, attached = false, enabled = false;
let generation = 0, initialHandshakeUsed = false, permissionPending = false, readyChallenge, pendingAttachment;
let announceReady = () => {};
const usedAttachments = new Set();
const newChallenge = () => [...crypto.getRandomValues(new Uint8Array(24))].map((byte) => byte.toString(16).padStart(2, "0")).join("");
const prefKey = () => `pi-chat:team-notifications:v1:${claims.preference}`;
function report(message) {
  status.textContent = message;
  enable.textContent = enabled ? "Disable desktop notifications" : "Enable desktop notifications";
  enable.setAttribute("aria-pressed", String(enabled));
  if (claims && window.opener) window.opener.postMessage({ type: "pi-chat-notification-state", attachment, enabled, connected: attached, message }, claims.origin);
}
function permission() {
  try { return typeof Notification === "function" ? Notification.permission : "unsupported"; }
  catch { return "unsupported"; }
}
function validClaims(value, expectedOrigin, expectedAttachment) {
  return value && Object.keys(value).sort().join(",") === "attachment,expires,origin,preference,v" && value.v === 1 && value.origin === expectedOrigin && value.attachment === expectedAttachment &&
    /^[a-f0-9]{36}$/.test(value.attachment || "") && /^[a-f0-9]{64}$/.test(value.preference || "") &&
    Number.isFinite(value.expires) && value.expires >= Date.now();
}
async function validateTicket(ticket, expectedOrigin, expectedAttachment) {
  const response = await fetch("/attach", {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ ticket, attachment: expectedAttachment, chatOrigin: expectedOrigin }),
    credentials: "omit", cache: "no-store",
  });
  if (!response.ok) throw new Error("The attachment is invalid or expired.");
  const value = await response.json();
  if (!validClaims(value, expectedOrigin, expectedAttachment)) throw new Error("The attachment is invalid or expired.");
  return value;
}
try { enable.disabled = true; } catch {}
(async () => {
  let parsedChatOrigin;
  try { parsedChatOrigin = new URL(chatOrigin); } catch {}
  if (!initialTicket || !/^[a-f0-9]{36}$/.test(initialAttachment || "") || !chatOrigin ||
      parsedChatOrigin?.origin !== chatOrigin || parsedChatOrigin?.protocol !== "http:" || !window.opener) {
    report("Open this page from a Pi Chat Teams control. No session is connected."); return;
  }
  try {
    claims = await validateTicket(initialTicket, chatOrigin, initialAttachment);
    window.addEventListener("message", function initialAttach(event) {
      if (initialHandshakeUsed || event.source !== window.opener || event.origin !== claims.origin ||
          event.data?.type !== "pi-chat-notification-attach" || event.data.attachment !== attachment ||
          event.data.ticket !== initialTicket || event.data.preference !== claims.preference) return;
      initialHandshakeUsed = true;
      usedAttachments.add(attachment);
      attached = true;
      try { enabled = localStorage.getItem(prefKey()) === "on"; } catch { enabled = false; }
      enable.disabled = false;
      report(permission() === "unsupported" ? "Notifications are unsupported here; Teams remains usable in chat." :
        permission() === "denied" ? "Permission is blocked for this site. Allow it in Safari Websites → Notifications and macOS System Settings → Notifications." :
        enabled ? "Connected; this session is enabled." : "Connected; this session is off. Enable here to opt in.");
    });
    window.addEventListener("message", async (event) => {
      if (event.source !== window.opener || !claims || event.origin !== claims.origin) return;
      const data = event.data;
      if (data?.type === "pi-chat-notification-reattach") {
        if (data.fromAttachment !== attachment || data.chatOrigin !== claims.origin || data.challenge !== readyChallenge || typeof data.ticket !== "string" ||
            !/^[a-f0-9]{36}$/.test(data.attachment || "") || typeof data.preference !== "string" || pendingAttachment || usedAttachments.has(data.attachment)) return;
        const acceptedChallenge = readyChallenge;
        const startedAt = ++generation;
        pendingAttachment = data.attachment;
        readyChallenge = undefined;
        try {
          const renewed = await validateTicket(data.ticket, data.chatOrigin, data.attachment);
          if (generation !== startedAt || pendingAttachment !== data.attachment || acceptedChallenge !== data.challenge || data.fromAttachment !== attachment || renewed.preference !== claims.preference ||
              renewed.preference !== data.preference || renewed.attachment !== data.attachment || usedAttachments.has(renewed.attachment)) return;
          claims = renewed;
          attachment = renewed.attachment;
          pendingAttachment = undefined;
          usedAttachments.add(attachment);
          attached = true;
          try { enabled = localStorage.getItem(prefKey()) === "on"; } catch { enabled = false; }
          enable.disabled = false;
          readyChallenge = newChallenge();
          report(permission() === "unsupported" ? "Notifications are unsupported here; Teams remains usable in chat." :
            permission() === "denied" ? "Permission is blocked for this site. Allow it in Safari Websites → Notifications and macOS System Settings → Notifications." :
            enabled ? "Reconnected; this session is enabled." : "Reconnected; this session remains off.");
          announceReady();
        } catch {
          // An expired or invalid reconnect never changes the saved choice.
          if (generation === startedAt) { pendingAttachment = undefined; readyChallenge = newChallenge(); announceReady(); }
        }
        return;
      }
      if (data?.type === "pi-chat-notification-disconnect") {
        const activeMatch = attached && data.attachment === attachment;
        const pendingMatch = Boolean(pendingAttachment && data.attachment === pendingAttachment);
        if (!activeMatch && !pendingMatch) return;
        generation++;
        usedAttachments.add(data.attachment);
        if (pendingAttachment) usedAttachments.add(pendingAttachment);
        pendingAttachment = undefined;
        if (activeMatch) attached = false;
        readyChallenge = newChallenge();
        enable.disabled = true;
        report("Chat disconnected. This session choice is saved; reconnect from chat to resume delivery.");
        announceReady();
        return;
      }
      if (!attached || data?.attachment !== attachment) return;
      if (data.type === "pi-chat-notification-choice" && typeof data.enabled === "boolean") {
        if (data.enabled && permission() !== "granted") {
          report(permission() === "denied" ? "Permission is blocked. Allow notifications for this site in Safari settings, then use Enable here." : "Use Enable in this window to grant permission and opt in.");
          return;
        }
        generation++;
        enabled = data.enabled;
        try { localStorage.setItem(prefKey(), enabled ? "on" : "off"); } catch {}
        report(enabled ? "Enabled for this session while its chat is open and connected." : "Alerts are off for this session.");
        return;
      }
      if (data.type === "pi-chat-team-notice" && enabled && permission() === "granted" &&
          ["action", "result"].includes(data.kind) && typeof data.tag === "string" &&
          data.tag.startsWith(`${claims.preference}:`) && data.tag.length <= 512) {
        try { new Notification("Pi Chat Teams", { body: data.kind === "action" ? "Action needed" : "Result ready", tag: `pi-chat-team-${data.tag}` }); } catch {}
      }
    });
    readyChallenge = newChallenge();
    announceReady = () => window.opener?.postMessage({ type: "pi-chat-notification-ready", attachment, challenge: readyChallenge }, claims.origin);
    announceReady();
    window.setInterval(announceReady, 1500);
  } catch (error) { report(`${error.message} Return to chat and reconnect; this session remains disconnected.`); }
})();
enable.addEventListener("click", async () => {
  if (!attached || !claims || permissionPending) return;
  if (enabled) {
    enabled = false;
    try { localStorage.setItem(prefKey(), "off"); } catch {}
    report("Alerts are off for this session."); return;
  }
  if (permission() === "unsupported") { report("Desktop notifications are unsupported in this browser."); return; }
  if (permission() === "denied") { report("Permission is blocked. Allow this site in Safari Websites → Notifications and macOS System Settings → Notifications, then retry."); return; }
  const requestGeneration = generation, requestAttachment = attachment, requestPreference = claims.preference;
  permissionPending = true;
  enable.disabled = true;
  try {
    // Keep requestPermission directly in this trusted Enable click handler.
    const result = permission() === "default" ? await Notification.requestPermission() : permission();
    if (!attached || generation !== requestGeneration || attachment !== requestAttachment || claims.preference !== requestPreference) return;
    if (result !== "granted") { report(result === "denied" ? "Permission was denied. Allow this site in Safari settings before retrying." : "Permission was not granted; this session stays off."); return; }
    enabled = true;
    try { localStorage.setItem(prefKey(), "on"); } catch {}
    report("Enabled for this session while its chat is open and connected.");
  } catch { if (attached && generation === requestGeneration && attachment === requestAttachment) report("Could not request notification permission; this session stays off."); }
  finally { permissionPending = false; enable.disabled = !attached; }
});
