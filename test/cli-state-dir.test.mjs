import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { acquireLock, releaseLock, resolveStateDir, StateDirError } from "../src/lock.mjs";
import { runCli } from "../src/cli.mjs";

const posix = process.platform !== "win32";
const ATC_BIN = fileURLToPath(new URL("../bin/atc.mjs", import.meta.url));

function runAtc(args, extraEnv = {}) {
  const env = { ...process.env, ...extraEnv };
  for (const key of Object.keys(env)) {
    if (key.startsWith("ATC_") && extraEnv[key] === undefined) delete env[key];
  }
  return spawnSync(process.execPath, [ATC_BIN, ...args], {
    encoding: "utf8",
    env,
    timeout: 15_000,
  });
}

function captureStdio(fn) {
  const stdout = [];
  const stderr = [];
  const origOut = process.stdout.write.bind(process.stdout);
  const origErr = process.stderr.write.bind(process.stderr);
  process.stdout.write = (chunk, encoding, cb) => {
    stdout.push(String(chunk));
    if (typeof encoding === "function") encoding();
    else if (typeof cb === "function") cb();
    return true;
  };
  process.stderr.write = (chunk, encoding, cb) => {
    stderr.push(String(chunk));
    if (typeof encoding === "function") encoding();
    else if (typeof cb === "function") cb();
    return true;
  };
  return Promise.resolve()
    .then(fn)
    .finally(() => {
      process.stdout.write = origOut;
      process.stderr.write = origErr;
    })
    .then((code) => ({ code, stdout: stdout.join(""), stderr: stderr.join("") }));
}

function makeLockedStateDir() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "atc-locked-"));
  const locked = path.join(root, "locked");
  fs.mkdirSync(locked, { mode: 0o500 });
  const stateDir = path.join(locked, "atc");
  return {
    root,
    locked,
    stateDir,
    cleanup() {
      try {
        fs.chmodSync(locked, 0o700);
      } catch {
        // Best-effort so rm can succeed
      }
      fs.rmSync(root, { recursive: true, force: true });
    },
  };
}

test("informational commands succeed without touching an unwritable state directory", { skip: !posix }, async () => {
  const fx = makeLockedStateDir();
  try {
    const env = { ATC_STATE_DIR: fx.stateDir };
    const cases = [
      [["--version"], /\d+\.\d+\.\d+/],
      [["--help"], /Agent Traffic Control/],
      [["guide"], /workflow guide/i],
      [["exec", "--help"], /Usage: atc exec/],
      [["exec", "gradle", "tasks", "--help"], /atc exec gradle tasks /],
      [["exec", "android", "prop", "get", "--help"], /atc exec android prop get <key>/],
    ];
    for (const [args, stdoutRe] of cases) {
      const res = await captureStdio(() => runCli(args, env));
      assert.equal(res.code, 0, `${args.join(" ")}: ${res.stderr}`);
      assert.match(res.stdout, stdoutRe, args.join(" "));
      assert.equal(fs.existsSync(fx.stateDir), false, `must not create ${fx.stateDir} for ${args.join(" ")}`);
      assert.doesNotMatch(res.stderr, /node:fs|Error: EACCES|Error: EPERM/);
    }

    const spawned = runAtc(["--version"], env);
    assert.equal(spawned.status, 0, spawned.stderr);
    assert.doesNotMatch(spawned.stderr, /node:fs|Error: EACCES|Error: EPERM/);
    assert.equal(fs.existsSync(fx.stateDir), false);
  } finally {
    fx.cleanup();
  }
});

test("state-touching commands print a short [atc] error for an unwritable state directory", { skip: !posix }, async () => {
  const fx = makeLockedStateDir();
  try {
    let threw = false;
    try {
      resolveStateDir(fx.stateDir);
    } catch (err) {
      threw = true;
      assert.equal(err instanceof StateDirError, true);
      assert.match(err.message, /state directory/);
      assert.ok(err.message.includes(fx.stateDir), err.message);
      assert.doesNotMatch(err.message, /node:fs/);
    }

    const env = { ATC_STATE_DIR: fx.stateDir };
    const res = await captureStdio(() => runCli(["status"], env));
    if (!threw) {
      // Root (and similar) can still mkdir through mode 0500; skip the CLI assertion.
      return;
    }
    assert.equal(res.code, 1, res.stderr);
    assert.match(res.stderr, /^\[atc\] Cannot access state directory /);
    assert.match(res.stderr, /EACCES|EPERM/);
    assert.doesNotMatch(res.stderr, /at Object\.(mkdirSync|lstatSync)|node:fs:\d+/);

    const spawned = runAtc(["status"], env);
    assert.equal(spawned.status, 1, spawned.stderr);
    assert.match(spawned.stderr, /^\[atc\] Cannot access state directory /);
    assert.doesNotMatch(spawned.stderr, /at Object\.(mkdirSync|lstatSync)|node:fs:\d+/);
  } finally {
    fx.cleanup();
  }
});

test("acquireLock wraps EACCES/EPERM as StateDirError", { skip: !posix }, () => {
  const fx = makeLockedStateDir();
  try {
    // Directory exists but is not writable: lock mkdir fails even when resolve would have created it.
    fs.chmodSync(fx.locked, 0o700);
    fs.mkdirSync(fx.stateDir, { mode: 0o500 });
    let threw = false;
    try {
      const handle = acquireLock(fx.stateDir, 50);
      releaseLock(handle);
    } catch (err) {
      threw = true;
      if (err instanceof StateDirError) {
        assert.match(err.message, /state directory/);
        assert.match(err.code, /EACCES|EPERM/);
      } else if (err?.code === "EACCES" || err?.code === "EPERM") {
        assert.fail(`raw ${err.code} leaked from acquireLock: ${err.stack}`);
      } else {
        // Timeout / other lock errors mean we could write the lock dir (e.g. running as root).
        threw = false;
      }
    }
    if (!threw) {
      return;
    }
  } finally {
    fx.cleanup();
  }
});
