import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

const read = (file) => readFile(new URL(file, import.meta.url), "utf8");

test("Team notifications delegate permission and delivery to the isolated shared-origin companion", async () => {
  const [team, chat, observer, companion, service] = await Promise.all([
    read("../web/chat/team.js"), read("../web/chat/page.js"), read("../web/chat/team-notifications.js"),
    read("../web/team-notification-companion.js"), read("../src/team-notification-service.ts"),
  ]);
  assert.doesNotMatch(team, /Notification\.requestPermission/);
  assert.doesNotMatch(team, /pi-chat:team-desktop-notifications/);
  assert.match(team, /window\.open\("about:blank", popupName\)/);
  assert.match(team, /const result = await api\("\/api\/team"\)/);
  assert.match(team, /target\.location\.replace\(targetUrl\.href\)/);
  assert.match(team, /pi-chat:team-notifications:attachment-v1/);
  assert.match(team, /pi-chat-notification-ready/);
  assert.match(team, /notificationIdentityVerified && reconnectRecord/);
  assert.match(team, /reconnectRecord\.preference === notificationBootstrap\.preference/);
  assert.match(team, /notificationWindow\.postMessage\(\{ type: "pi-chat-notification-attach"/);
  assert.match(team, /target\.postMessage\(\{ type: "pi-chat-notification-reattach"/);
  assert.match(companion, /data\.challenge !== readyChallenge/);
  assert.match(companion, /generation !== requestGeneration/);
  assert.match(chat, /companionOnly: true/);
  assert.match(observer, /if \(companionOnly\) \{ deliver\?\.\(notice\); return; \}/);
  assert.match(companion, /event\.source !== window\.opener \|\| !claims \|\| event\.origin !== claims\.origin/);
  assert.match(companion, /data\?\.attachment !== attachment/);
  assert.match(companion, /pi-chat-notification-ready/);
  assert.match(companion, /Notification\.requestPermission\(\)/);
  assert.match(companion, /permission\(\) === "default"/);
  assert.match(companion, /pi-chat:team-notifications:v1:/);
  assert.match(service, /readTeamNotificationTicket\(input\.ticket, input\.chatOrigin\)/);
  assert.doesNotMatch(companion, /targetOrigin\s*:\s*["']\*["']/);
});
