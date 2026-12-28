import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { cmdClaim, cmdExec } from "../src/cli.mjs";
import {
  getAncestorPids,
  resolveStableParentPid,
  withStateTransaction,
} from "../src/state.mjs";

const posix = process.platform !== "win32";
const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const ATC_BIN = path.join(REPO_ROOT, "bin", "atc.mjs");
const HOST = { totalRamMb: 65536, availableRamMb: 32768, freeDiskMb: 100000, cpuCores: 8 };

const mockInventory = {
  host: { totalRamMb: 32768, availableRamMb: 16384, freeDiskMb: 65536, cpuCores: 12 },
  running: [
    {
      deviceKey: "avd:Pixel_8_API_35",
      avd: "Pixel_8_API_35",
      serial: "emulator-5554",
      kind: "emulator",
      online: true,
      ramSizeMb: 2048,
      requiredRamMb: 3072,
      dataDiskMb: 6656,
      snapshots: [],
      profile: {
        deviceType: "phone",
        deviceName: "pixel_8",
        apiLevel: "android-35",
        services: "google_apis",
        playStore: false,
        abi: "arm64-v8a",
      },
    },
  ],
  offline: [],
  creatable: [],
};

function stripSessionEnv(base = process.env) {
  const env = {};
  for (const [key, value] of Object.entries(base)) {
    if (/SESSION|CONVERSATION|TMUX|^TERM_SESSION|^ATC_|CURSOR_TRACE_ID/.test(key)) continue;
    env[key] = value;
  }
  return env;
}

function tmp(prefix = "atc-wrapper-lease-") {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function script(file, body) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `#!/bin/sh\n${body}\n`);
  fs.chmodSync(file, 0o755);
  return file;
}

function setup() {
  const root = tmp();
  const stateDir = path.join(root, "state");
  fs.mkdirSync(stateDir, { recursive: true });
  const bin = path.join(root, "bin");
  fs.mkdirSync(bin, { recursive: true });
  const proj = path.join(root, "proj");
  fs.mkdirSync(proj, { recursive: true });
  script(path.join(bin, "adb"), 'echo "Pixel 8"');
  const env = { ...stripSessionEnv(), PATH: `${bin}:/usr/bin:/bin`, ATC_STATE_DIR: stateDir };
  return { root, stateDir, bin, proj, env, cleanup: () => fs.rmSync(root, { recursive: true, force: true }) };
}

const bashChain = [
  { pid: 88001, ppid: 5050, comm: "bash", args: "bash -c atc claim" },
  { pid: 5050, ppid: 1, comm: "-zsh", args: "-zsh" },
];
const zshChain = [
  { pid: 88002, ppid: 5050, comm: "zsh", args: "zsh -c atc exec android prop get ro.product.model" },
  { pid: 5050, ppid: 1, comm: "-zsh", args: "-zsh" },
];
const shChain = [
  { pid: 88003, ppid: 5050, comm: "sh", args: "sh -c atc exec android prop get ro.product.model" },
  { pid: 5050, ppid: 1, comm: "-zsh", args: "-zsh" },
];
const npxChain = [
  { pid: 88004, ppid: 88000, comm: "node", args: "node /usr/local/bin/npx-cli.js atc exec" },
  { pid: 88000, ppid: 5050, comm: "npx", args: "npx atc exec" },
  { pid: 5050, ppid: 1, comm: "-zsh", args: "-zsh" },
];

test("resolveStableParentPid walks bash -c, zsh -c, sh -c, and npx to pid 5050", () => {
  assert.equal(resolveStableParentPid(88001, bashChain), 5050);
  assert.equal(resolveStableParentPid(88002, zshChain), 5050);
  assert.equal(resolveStableParentPid(88003, shChain), 5050);
  assert.equal(resolveStableParentPid(88004, npxChain), 5050);
});

test("resolveStableParentPid does not walk node other-agent.js or a login -zsh", () => {
  const otherAgent = [
    { pid: 77001, ppid: 5050, comm: "node", args: "node other-agent.js" },
    { pid: 5050, ppid: 1, comm: "-zsh", args: "-zsh" },
  ];
  assert.equal(resolveStableParentPid(77001, otherAgent), 77001);

  const loginZsh = [{ pid: 5050, ppid: 1, comm: "-zsh", args: "-zsh" }];
  assert.equal(resolveStableParentPid(5050, loginZsh), 5050);
});

test("empty processChain does not shadow ancestorProcessCache", () => {
  const ppid = process.ppid;
  getAncestorPids(ppid);
  assert.equal(resolveStableParentPid(ppid, []), resolveStableParentPid(ppid, null));
});

test("cmdExec: claim via bash -c then exec via zsh -c share ppid-5050", { skip: !posix }, async () => {
  const s = setup();
  try {
    const env = stripSessionEnv(s.env);
    const live = (pid) => pid === 5050;
    const claim = cmdClaim(
      s.stateDir,
      { api: "35" },
      {
        env,
        cwd: s.proj,
        ppid: 88001,
        ancestorPids: [88001, 5050],
        processChain: bashChain,
        inventory: mockInventory,
        host: HOST,
        livenessCheck: live,
      },
    );
    assert.equal(claim.exitCode, 0, claim.error);
    assert.equal(claim.lease.sessionId, "ppid-5050");

    const execRes = await cmdExec(
      s.stateDir,
      ["android", "prop", "get", "ro.product.model", "--wait", "0"],
      {
        env,
        cwd: s.proj,
        ppid: 88002,
        ancestorPids: [88002, 5050],
        processChain: zshChain,
        inventory: mockInventory,
        host: HOST,
        livenessCheck: live,
      },
    );
    assert.equal(execRes.exitCode, 0, execRes.error);
  } finally {
    s.cleanup();
  }
});

test("cmdExec: unrelated pid 90909 is refused with no lease", { skip: !posix }, async () => {
  const s = setup();
  try {
    const env = stripSessionEnv(s.env);
    const live = (pid) => pid === 5050;
    const claim = cmdClaim(
      s.stateDir,
      { api: "35" },
      {
        env,
        cwd: s.proj,
        ppid: 88001,
        ancestorPids: [88001, 5050],
        processChain: bashChain,
        inventory: mockInventory,
        host: HOST,
        livenessCheck: live,
      },
    );
    assert.equal(claim.exitCode, 0, claim.error);

    const refused = await cmdExec(
      s.stateDir,
      ["android", "prop", "get", "ro.product.model", "--wait", "0"],
      {
        env,
        cwd: s.proj,
        ppid: 90909,
        ancestorPids: [90909],
        processChain: [{ pid: 90909, ppid: 1, comm: "node", args: "node other-agent.js" }],
        inventory: mockInventory,
        host: HOST,
        livenessCheck: live,
      },
    );
    assert.equal(refused.exitCode, 3, refused.error);
    assert.match(String(refused.error), /holds no active android device lease/);
    assert.match(String(refused.error), /ppid-90909/);
  } finally {
    s.cleanup();
  }
});

function seedLease(stateDir, sessionId) {
  withStateTransaction(stateDir, (state, { now }) => {
    state.leases["avd:Pixel_8_API_35"] = {
      leaseId: "lease_wrapper_demo",
      deviceKey: "avd:Pixel_8_API_35",
      platform: "android",
      kind: "emulator",
      avd: "Pixel_8_API_35",
      serial: "emulator-5554",
      state: "active",
      sessionId,
      anchorPid: process.pid,
      claimedAtMs: now,
      renewedAtMs: now,
      expiresAtMs: now + 600_000,
      firstSeenOfflineAtMs: null,
    };
    return { mutated: true };
  });
}

function posixExecEnv(stateDir, binDir) {
  const env = stripSessionEnv();
  env.PATH = `${binDir}:/usr/bin:/bin`;
  env.ATC_STATE_DIR = stateDir;
  return env;
}

function spawnWrappedExec(shell, env) {
  const inner = `${JSON.stringify(process.execPath)} ${JSON.stringify(ATC_BIN)} exec android prop get ro.product.model --wait 0`;
  return spawnSync(shell, ["-c", inner], {
    env,
    cwd: REPO_ROOT,
    encoding: "utf8",
  });
}

test("posix: bash -c and sh -c exec walk to ppid-${process.pid}", { skip: !posix }, () => {
  const s = setup();
  try {
    seedLease(s.stateDir, `ppid-${process.pid}`);
    const env = posixExecEnv(s.stateDir, s.bin);
    for (const shell of ["bash", "sh"]) {
      const res = spawnWrappedExec(shell, env);
      assert.equal(res.status, 0, `${shell} -c exec failed: ${res.stderr || res.stdout}`);
    }
  } finally {
    s.cleanup();
  }
});

test("posix negative: bash -c exec refused for a foreign ppid session", { skip: !posix }, () => {
  const s = setup();
  try {
    seedLease(s.stateDir, "ppid-999888111");
    const env = posixExecEnv(s.stateDir, s.bin);
    const res = spawnWrappedExec("bash", env);
    assert.equal(res.status, 3, res.stderr || res.stdout);
    assert.match(`${res.stderr}${res.stdout}`, /holds no active android device lease/);
  } finally {
    s.cleanup();
  }
});
