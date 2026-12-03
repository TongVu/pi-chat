export type ChatCommand = { name: string; description?: string; source: string };

function unambiguousSkills(commands: ChatCommand[]) {
  const names = new Set(commands.filter((command) => command.source !== "skill").map((command) => command.name));
  const counts = new Map<string, number>();
  for (const command of commands) if (command.source === "skill") counts.set(command.name, (counts.get(command.name) ?? 0) + 1);
  return commands.filter((command) => command.source === "skill" && command.name.startsWith("skill:") &&
    !names.has(command.name) && counts.get(command.name) === 1);
}

export function projectChatSkills(commands: ChatCommand[], enabled = true) {
  if (!enabled) return [];
  return unambiguousSkills(commands).map(({ name, description }) => ({ name: name.slice("skill:".length), description: description ?? "" }));
}

/** Gate Pi's broad native expansion option to one known, unambiguous skill token. */
export function isDirectSkillInvocation(text: unknown, commands: ChatCommand[]) {
  if (typeof text !== "string" || !text.startsWith("/skill:")) return false;
  const separator = text.indexOf(" ");
  const name = text.slice(7, separator < 0 ? undefined : separator);
  if (!name || /[\t\r\n]/.test(name)) return false;
  return unambiguousSkills(commands).some((command) => command.name === `skill:${name}`);
}
