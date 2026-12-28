import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const SRC_DIR = path.dirname(fileURLToPath(import.meta.url));
const GUIDES_DIR = path.join(SRC_DIR, "guides");
const SKILL_FILE = path.join(SRC_DIR, "..", "skills", "atc", "SKILL.md");

export const GUIDE_TOPICS = Object.freeze([
  "workflow",
  "profiles",
  "snapshots",
  "multi-agent",
  "traps",
  "skill",
]);

const GUIDE_ALIASES = Object.freeze({
  default: "workflow",
  overview: "workflow",
  quickstart: "workflow",
  help: "workflow",
  profile: "profiles",
  device: "profiles",
  devices: "profiles",
  physical: "profiles",
  fleet: "profiles",
  snapshot: "snapshots",
  reset: "snapshots",
  wipe: "snapshots",
  resources: "snapshots",
  multiagent: "multi-agent",
  queue: "multi-agent",
  hook: "multi-agent",
  hooks: "multi-agent",
  guard: "multi-agent",
  mcp: "multi-agent",
  concurrency: "multi-agent",
  build: "multi-agent",
  builds: "multi-agent",
  batch: "multi-agent",
  plan: "multi-agent",
  phase: "multi-agent",
  coscheduling: "multi-agent",
  gradle: "multi-agent",
  bazel: "multi-agent",
  trap: "traps",
  troubleshooting: "traps",
  errors: "traps",
  "exit-codes": "traps",
  audit: "traps",
  logs: "traps",
  skills: "skill",
  "skill.md": "skill",
});

export function resolveGuideTopic(rawTopic) {
  if (!rawTopic || !String(rawTopic).trim()) {
    return "workflow";
  }
  const normalized = String(rawTopic).trim().toLowerCase();
  if (GUIDE_TOPICS.includes(normalized)) {
    return normalized;
  }
  if (Object.prototype.hasOwnProperty.call(GUIDE_ALIASES, normalized)) {
    return GUIDE_ALIASES[normalized];
  }
  return null;
}

function guideMarkdownPath(topic) {
  if (topic === "skill") {
    return SKILL_FILE;
  }
  return path.join(GUIDES_DIR, `${topic}.md`);
}

export function cmdGuide(rawTopic = "workflow") {
  const topic = resolveGuideTopic(rawTopic);
  if (!topic) {
    return {
      exitCode: 1,
      error: `Unknown guide "${rawTopic}": choose one of ${GUIDE_TOPICS.join(", ")}.`,
    };
  }
  const filePath = guideMarkdownPath(topic);
  const text = fs.readFileSync(filePath, "utf8");
  return {
    exitCode: 0,
    topic,
    topics: [...GUIDE_TOPICS],
    text,
  };
}
