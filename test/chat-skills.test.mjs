import test from "node:test";
import assert from "node:assert/strict";
import { isDirectSkillInvocation, projectChatSkills } from "../src/chat-skills.ts";

const commands = [
  { name: "skill:feynman", description: "Explain by analogy", source: "skill", sourceInfo: { path: "/secret/skill.md" }, body: "SECRET" },
  { name: "skill:dupe", source: "skill" },
  { name: "skill:dupe", source: "skill" },
  { name: "skill:collide", source: "skill" },
  { name: "skill:collide", source: "extension" },
  { name: "skill:distinct", description: "Distinct invocation", source: "skill" },
  { name: "distinct", source: "extension" },
  { name: "skill:template", source: "skill" },
  { name: "skill:template", source: "prompt" },
  { name: "review", description: "not a skill", source: "extension" },
];

test("skill discovery is a names-and-descriptions projection of unambiguous skills", () => {
  assert.deepEqual(projectChatSkills(commands), [
    { name: "feynman", description: "Explain by analogy" },
    { name: "distinct", description: "Distinct invocation" },
  ]);
  assert.deepEqual(projectChatSkills(commands, false), []);
  assert.equal(isDirectSkillInvocation("/skill:feynman topic", commands), true, "disabled discovery does not block manual invocation");
  assert.equal(isDirectSkillInvocation("/skill:distinct topic", commands), true, "a bare-name extension does not collide with the skill invocation name");
  assert.equal(JSON.stringify(projectChatSkills(commands)).includes("secret"), false);
  assert.equal(JSON.stringify(projectChatSkills(commands)).includes("SECRET"), false);
});

test("native expansion gate accepts only exact, leading, known skill tokens", () => {
  for (const text of ["/skill:feynman", "/skill:feynman topic", "/skill:feynman "]) {
    assert.equal(isDirectSkillInvocation(text, commands), true, text);
  }
  for (const text of [
    "/skill:unknown topic", "/skill:Feynman topic", "/skill:feyn topic", "/skill:collide topic",
    "/skill:template topic", "/review topic", "quoted /skill:feynman topic", " /skill:feynman topic",
    "\t/skill:feynman topic", "/skill:feynman\ttopic", "/skill:feynman\ntopic", "/skills:feynman topic",
  ]) assert.equal(isDirectSkillInvocation(text, commands), false, text);
  assert.equal(isDirectSkillInvocation(undefined, commands), false);
});
