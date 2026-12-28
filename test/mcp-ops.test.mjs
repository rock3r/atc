import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { cmdClaim } from "../src/cli.mjs";
import { sleepSync } from "../src/lock.mjs";
import { MCP_TOOLS, handleMcpRequest, startMcpServer } from "../src/mcp.mjs";
import { readState, withStateTransaction } from "../src/state.mjs";
const HOST = { totalRamMb: 65536, availableRamMb: 32768, freeDiskMb: 100000, cpuCores: 8 };

const posix = process.platform !== "win32";

function setup() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "atc-mcp-"));
  const stateDir = path.join(root, "state");
  fs.mkdirSync(stateDir);
  const proj = path.join(root, "proj");
  fs.mkdirSync(proj);
  fs.writeFileSync(path.join(proj, "gradlew"), '#!/bin/sh\necho "SESSION=$ATC_SESSION_ID ARGS=$*"\n');
  fs.chmodSync(path.join(proj, "gradlew"), 0o755);
  return { root, stateDir, proj, cleanup: () => fs.rmSync(root, { recursive: true, force: true }) };
}

function call(stateDir, name, args, sessionOptions) {
  return handleMcpRequest(stateDir, { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }, sessionOptions);
}

test("mcp: op family tools and atc_batch are listed; no raw command tool exists", () => {
  const names = MCP_TOOLS.map((t) => t.name);
  for (const n of ["atc_gradle", "atc_bazel", "atc_xcode", "atc_android", "atc_ios", "atc_batch", "atc_snapshot", "atc_claim"]) {
    assert.ok(names.includes(n), n);
  }
  assert.ok(!names.some((n) => /exec|shell|command|guard/.test(n)));
  const android = MCP_TOOLS.find((t) => t.name === "atc_android");
  assert.ok(android.inputSchema.properties.operation.enum.includes("prop.set"));
});

test("mcp: atc_gradle runs under the MCP session identity and captures output", { skip: !posix }, async () => {
  const s = setup();
  try {
    const reply = await call(s.stateDir, "atc_gradle", { operation: "tasks", params: { tasks: ["assembleDebug"] } }, { sessionId: "agent-42", cwd: s.proj, env: { ...process.env }, host: HOST });
    const res = JSON.parse(reply.result.content[0].text);
    assert.equal(reply.result.isError, false, res.error);
    assert.match(res.stdout, /^SESSION=agent-42 ARGS=-Dorg\.gradle\.workers\.max=\d+ assembleDebug/);
  } finally {
    s.cleanup();
  }
});

test("mcp: invalid params come back as structured errors", async () => {
  const s = setup();
  try {
    const reply = await call(s.stateDir, "atc_gradle", { operation: "tasks", params: { tasks: ["a;b"], shell: "rm -rf /" } }, { sessionId: "agent-1", cwd: s.proj, host: HOST });
    assert.equal(reply.result.isError, true);
    const res = JSON.parse(reply.result.content[0].text);
    assert.deepEqual(res.errors.map((e) => e.code).sort(), ["pattern_mismatch", "unknown_field"]);
    const unknownOp = await call(s.stateDir, "atc_gradle", { operation: "exec", params: {} }, { sessionId: "agent-1", cwd: s.proj, host: HOST });
    assert.equal(JSON.parse(unknownOp.result.content[0].text).errors[0].code, "unknown_op");
  } finally {
    s.cleanup();
  }
});

test("mcp: atc_batch validate returns exact invocations", { skip: !posix }, async () => {
  const s = setup();
  try {
    const reply = await call(
      s.stateDir,
      "atc_batch",
      { plan: { version: 1, steps: [{ id: "a", op: "gradle.tasks", tasks: ["lint"] }] }, validate: true },
      { sessionId: "agent-7", cwd: s.proj, host: HOST },
    );
    const res = JSON.parse(reply.result.content[0].text);
    assert.equal(reply.result.isError, false, res.error);
    assert.deepEqual(res.steps[0].invocations[0].args, ["lint"]);
  } finally {
    s.cleanup();
  }
});

test("mcp: cancelling atc_claim removes the queue ticket", async () => {
  const s = setup();
  const inventory = {
    host: HOST,
    running: [
      {
        deviceKey: "avd:Pixel_8_API_35",
        avd: "Pixel_8_API_35",
        serial: "emulator-5554",
        kind: "emulator",
        online: true,
        ramSizeMb: 2048,
        requiredRamMb: 3072,
        snapshots: [],
        profile: { deviceType: "phone", apiLevel: "android-35" },
      },
    ],
    offline: [],
    creatable: [],
    probes: { emulatorListOk: true, adbDevicesOk: true, androidCliOk: true },
  };
  try {
    const owner = cmdClaim(
      s.stateDir,
      { session: "owner", avd: "Pixel_8_API_35" },
      { inventory, livenessCheck: () => true, host: HOST },
    );
    assert.equal(owner.exitCode, 0, owner.error);

    const replyPromise = handleMcpRequest(
      s.stateDir,
      {
        jsonrpc: "2.0",
        id: 7,
        method: "tools/call",
        params: { name: "atc_claim", arguments: { avd: "Pixel_8_API_35", waitSec: 30 } },
      },
      { sessionId: "waiter", inventory, livenessCheck: () => true, host: HOST },
    );
    assert.equal(typeof replyPromise.then, "function");
    assert.equal(readState(s.stateDir).queue.length, 1, "waiting claim must enqueue a ticket");

    handleMcpRequest(s.stateDir, {
      jsonrpc: "2.0",
      method: "notifications/cancelled",
      params: { requestId: 7 },
    });
    const reply = await replyPromise;
    const res = JSON.parse(reply.result.content[0].text);
    assert.equal(reply.result.isError, true);
    assert.equal(res.exitCode, 1);
    assert.match(res.error, /cancelled/i);
    assert.equal(readState(s.stateDir).queue.length, 0);
  } finally {
    s.cleanup();
  }
});

test("mcp: closing stdin aborts a queued atc_claim and does not recreate the ticket", async () => {
  const s = setup();
  const inventory = {
    host: HOST,
    running: [
      {
        deviceKey: "avd:Pixel_8_API_35",
        avd: "Pixel_8_API_35",
        serial: "emulator-5554",
        kind: "emulator",
        online: true,
        ramSizeMb: 2048,
        requiredRamMb: 3072,
        snapshots: [],
        profile: { deviceType: "phone", apiLevel: "android-35" },
      },
    ],
    offline: [],
    creatable: [],
    probes: { emulatorListOk: true, adbDevicesOk: true, androidCliOk: true },
  };
  const stdin = new Readable({ read() {} });
  try {
    const owner = cmdClaim(
      s.stateDir,
      { session: "owner", avd: "Pixel_8_API_35" },
      { inventory, livenessCheck: () => true, host: HOST },
    );
    assert.equal(owner.exitCode, 0, owner.error);

    const serverDone = startMcpServer(s.stateDir, {
      sessionId: "waiter",
      inventory,
      livenessCheck: () => true,
      host: HOST,
      stdin,
      stdout: { write() { return true; } },
    });
    stdin.push(
      `${JSON.stringify({
        jsonrpc: "2.0",
        id: 9,
        method: "tools/call",
        params: { name: "atc_claim", arguments: { avd: "Pixel_8_API_35", waitSec: 30 } },
      })}\n`,
    );

    const deadline = Date.now() + 2000;
    while (readState(s.stateDir).queue.length === 0 && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.equal(readState(s.stateDir).queue.length, 1, "waiting claim must enqueue a ticket");

    stdin.push(null);
    await serverDone;
    await new Promise((resolve) => setTimeout(resolve, 0));
    assert.equal(readState(s.stateDir).queue.length, 0);

    await new Promise((resolve) => setTimeout(resolve, 1200));
    const state = readState(s.stateDir);
    assert.equal(state.queue.length, 0, "closed transport must not recreate a queue ticket");
    assert.equal(
      Object.values(state.leases || {}).some((l) => l.sessionId === "waiter"),
      false,
      "closed transport must not acquire a lease",
    );
  } finally {
    stdin.destroy();
    s.cleanup();
  }
});

test("mcp: slow discovery preserves queue ticket timing across claim polls", async () => {
  const s = setup();
  const avdHome = path.join(s.root, "avd");
  fs.mkdirSync(avdHome);
  const inventory = {
    host: HOST,
    running: [
      {
        deviceKey: "avd:Pixel_8_API_35",
        avd: "Pixel_8_API_35",
        serial: "emulator-5554",
        kind: "emulator",
        online: true,
        ramSizeMb: 2048,
        requiredRamMb: 3072,
        snapshots: [],
        profile: { deviceType: "phone", apiLevel: "android-35" },
      },
    ],
    offline: [],
    creatable: [],
    probes: { emulatorListOk: true, adbDevicesOk: true, androidCliOk: true },
  };
  let listCalls = 0;
  const runner = (cmd, args = []) => {
    if (cmd === "android" && args[0] === "emulator" && args[1] === "list") {
      listCalls += 1;
      if (listCalls > 1) sleepSync(80);
      return {
        status: 0,
        stdout: "Pixel_8_API_35  Pixel 8  android-35  Online  emulator-5554\n",
        stderr: "",
      };
    }
    if (cmd === "adb" && args[0] === "devices") {
      return {
        status: 0,
        stdout: "List of devices attached\nemulator-5554\tdevice\n",
        stderr: "",
      };
    }
    return { status: 0, stdout: "", stderr: "" };
  };
  try {
    const owner = cmdClaim(
      s.stateDir,
      { session: "owner", avd: "Pixel_8_API_35" },
      { inventory, livenessCheck: () => true, host: HOST },
    );
    assert.equal(owner.exitCode, 0, owner.error);

    const replyPromise = handleMcpRequest(
      s.stateDir,
      {
        jsonrpc: "2.0",
        id: 11,
        method: "tools/call",
        params: { name: "atc_claim", arguments: { avd: "Pixel_8_API_35", waitSec: 30 } },
      },
      { sessionId: "waiter", runner, avdHome, livenessCheck: () => true, host: HOST },
    );
    const queuedDeadline = Date.now() + 2000;
    while (readState(s.stateDir).queue.length === 0 && Date.now() < queuedDeadline) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    const queued = readState(s.stateDir).queue[0];
    assert.ok(queued, "waiting claim must enqueue a ticket");
    const timing = {
      ticketId: queued.ticketId,
      enqueuedAtMs: queued.enqueuedAtMs,
      starvationDeadlineMs: queued.starvationDeadlineMs,
      queueSeq: queued.queueSeq,
    };

    withStateTransaction(s.stateDir, (state) => {
      const t = (state.queue || []).find((q) => q.ticketId === timing.ticketId);
      if (!t) return { mutated: false };
      t.lastHeartbeatAtMs = Date.now() - 60_000;
      return { mutated: true };
    });

    const listsAfterAge = listCalls;
    const rediscoverDeadline = Date.now() + 3000;
    while (listCalls <= listsAfterAge && Date.now() < rediscoverDeadline) {
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    assert.ok(listCalls > listsAfterAge, "second poll must rediscover after the heartbeat expires");

    const after = readState(s.stateDir).queue[0];
    assert.equal(readState(s.stateDir).queue.length, 1);
    assert.equal(after.ticketId, timing.ticketId);
    assert.equal(after.enqueuedAtMs, timing.enqueuedAtMs);
    assert.equal(after.starvationDeadlineMs, timing.starvationDeadlineMs);
    assert.equal(after.queueSeq, timing.queueSeq);

    handleMcpRequest(s.stateDir, {
      jsonrpc: "2.0",
      method: "notifications/cancelled",
      params: { requestId: 11 },
    });
    await replyPromise;
  } finally {
    s.cleanup();
  }
});
