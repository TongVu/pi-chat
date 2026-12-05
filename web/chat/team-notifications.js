export function createTeamNoticeObserver(window, { isEnabled, permission, isSavedView = () => false, deliver, companionOnly = false }) {
  const seen = new Set();
  return function observe(response, { baseline = false } = {}) {
    if (!Object.prototype.hasOwnProperty.call(response, "teamNotice")) return;
    const notice = response.teamNotice;
    if (!notice || !["action", "result"].includes(notice.kind) || typeof notice.key !== "string" || !notice.key) return;
    if (seen.has(notice.key)) return;
    seen.add(notice.key);
    if (baseline || (window.document.visibilityState !== "hidden" && !isSavedView()) || !isEnabled() || permission() !== "granted") return;
    if (companionOnly) { deliver?.(notice); return; }
    if (deliver?.(notice)) return;
    try {
      new window.Notification("Pi Chat Teams", {
        body: notice.kind === "action" ? "Action needed" : "Result ready",
        tag: `pi-chat-team-${notice.kind}-${notice.key}`,
      });
    } catch {
      // Consume a failed delivery once; polling and the in-app Team status remain independent.
    }
  };
}
