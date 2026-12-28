import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { OPS, OpError, _canonicalPrivatePathForTest, listOps, resolveOpName } from "../src/ops/catalog.mjs";
import {
  PATTERNS,
  WINDOWS_BATCH_ARG_RE,
  WINDOWS_BATCH_PATH_FORBIDDEN_RE,
  checkPattern,
  isSafePathSyntax,
  quoteRemote,
} from "../src/ops/patterns.mjs";
import { formatErrors, parseOpArgv, suggest, validateBatchPlan, validateOpParams } from "../src/validate.mjs";

function tmpDir(prefix = "atc-ops-") {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function touch(file, mode = 0o755) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, "");
  fs.chmodSync(file, mode);
  return file;
}

const androidLease = { serial: "emulator-5554" };
const iosLease = { serial: "11111111-2222-3333-4444-555555555555" };

// ---------------------------------------------------------------- patterns

test("patterns: gradle task names and paths", () => {
  for (const ok of ["assembleDebug", ":app:test", "app:connectedDebugAndroidTest", ":lib-core:check"]) {
    assert.ok(checkPattern("gradleTask", ok), ok);
  }
  for (const bad of ["-x", "--offline", "a;b", "a b", "$(id)", "", "::a", "a:"]) {
    assert.ok(!checkPattern("gradleTask", bad), bad);
  }
});

test("patterns: bazel labels", () => {
  for (const ok of ["//...", "//app:tests", "@repo//pkg:t", "//a/b/c:all"]) assert.ok(checkPattern("bazelTarget", ok), ok);
  for (const ok of ["app:tests", "--config=x", "//a;b", "//a b"]) assert.ok(!checkPattern("bazelTarget", ok), ok);
});

test("patterns: transport-safe rejects quotes, spaces and shell metacharacters", () => {
  assert.ok(checkPattern("transportSafe", "debug.flag=1,a/b:c@d+e"));
  for (const bad of ["a b", "a'b", 'a"b', "a;b", "$x", "a`b", "a|b", "a&b", "a>b", "-flag"]) {
    assert.ok(!checkPattern("transportSafe", bad), bad);
  }
  assert.equal(PATTERNS.transportSafe.forceable, false);
});

test("patterns: device identifiers are not forceable", () => {
  for (const k of ["androidPackage", "androidActivity", "androidPermission", "iosBundleId", "url", "propKey", "snapshotName"]) {
    assert.equal(PATTERNS[k].forceable, false, k);
  }
  for (const k of ["gradleTask", "bazelTarget", "xcodeName"]) assert.equal(PATTERNS[k].forceable, true, k);
});

test("patterns: urls without metacharacters", () => {
  assert.ok(checkPattern("url", "myapp://open/item?id=3"));
  assert.ok(checkPattern("url", "https://example.com/a"));
  for (const bad of ["https://x y", "myapp://a;rm", "x'y:z", "noscheme"]) assert.ok(!checkPattern("url", bad), bad);
});

test("patterns: path syntax and windows rules", () => {
  assert.ok(isSafePathSyntax("app/build/out.apk"));
  assert.ok(isSafePathSyntax("dir with spaces/a.apk"));
  assert.ok(!isSafePathSyntax("-rf"));
  assert.ok(!isSafePathSyntax("a\nb"));
  assert.ok(!isSafePathSyntax(""));
  assert.ok(WINDOWS_BATCH_ARG_RE.test(":app:assembleDebug"));
  assert.ok(!WINDOWS_BATCH_ARG_RE.test("%PATH%"));
  assert.ok(!WINDOWS_BATCH_ARG_RE.test("a&b"));
  assert.ok(WINDOWS_BATCH_PATH_FORBIDDEN_RE.test("C:\\work\\%NAME%\\gradlew.bat"));
  assert.ok(!WINDOWS_BATCH_PATH_FORBIDDEN_RE.test("C:\\My Projects\\app\\gradlew.bat"));
  assert.equal(quoteRemote("com.example"), "'com.example'");
});

// ---------------------------------------------------------------- catalog

test("catalog: every op has a system, kind and params", () => {
  for (const op of listOps()) {
    assert.ok(op.name.startsWith(`${op.system}.`), op.name);
    assert.ok(["build", "device", "snapshot"].includes(op.kind), op.name);
    assert.equal(typeof op.params, "object", op.name);
    if (op.positional) for (const p of [op.positional].flat()) assert.ok(op.params[p], `${op.name} positional ${p}`);
    if (op.kind !== "snapshot") assert.equal(typeof op.invocations, "function", op.name);
  }
  for (const required of ["android.prop.get", "android.prop.set", "android.permission", "ios.privacy", "snapshot.save", "snapshot.load", "bazel.clean", "xcode.clean"]) {
    assert.ok(OPS[required], required);
  }
});

test("catalog: resolveOpName handles kebab-case verbs", () => {
  assert.equal(resolveOpName("xcode", "build-for-testing"), "xcode.buildForTesting");
  assert.equal(resolveOpName("gradle", "tasks"), "gradle.tasks");
  assert.equal(resolveOpName("git", "status"), null);
  assert.equal(resolveOpName("gradle", "nope"), null);
});

test("gradle.tasks: resolves wrapper upwards and builds literal argv", () => {
  const root = tmpDir();
  const wrapper = touch(path.join(root, "gradlew"));
  const sub = path.join(root, "app", "src");
  fs.mkdirSync(sub, { recursive: true });
  const inv = OPS["gradle.tasks"].invocations(
    { tasks: [":app:assembleDebug"], offline: true, properties: { flavor: "free" } },
    { cwd: sub, platform: "darwin" },
  );
  assert.deepEqual(inv, [{ cmd: wrapper, args: [":app:assembleDebug", "--offline", "-Pflavor=free"], cwd: root }]);
});

test("gradle.tasks: missing wrapper is a clear error", () => {
  const root = tmpDir();
  assert.throws(
    () => OPS["gradle.tasks"].invocations({ tasks: ["build"] }, { cwd: root, platform: "darwin" }),
    (e) => e instanceof OpError && e.code === "gradle_wrapper_not_found",
  );
});

test("gradle.tasks: windows uses gradlew.bat", () => {
  const root = tmpDir();
  const bat = touch(path.join(root, "gradlew.bat"));
  const [inv] = OPS["gradle.tasks"].invocations({ tasks: ["build"] }, { cwd: root, platform: "win32" });
  assert.equal(inv.cmd, bat);
});

test("gradle.tasks: device coupling and split notice", () => {
  const op = OPS["gradle.tasks"];
  assert.equal(op.deviceCoupled({ tasks: ["assembleDebug"] }), false);
  assert.equal(op.deviceCoupled({ tasks: [":app:connectedDebugAndroidTest"] }), true);
  const notices = op.notices({ tasks: ["assembleDebug", "connectedDebugAndroidTest"] });
  assert.equal(notices.length, 1);
  assert.match(notices[0].fix, /Split/);
  assert.deepEqual(op.notices({ tasks: ["connectedDebugAndroidTest"] }), []);
  // Caller flags make the build cold for admission; the agent is told why and how to avoid it.
  const flagNotices = op.notices({ tasks: ["build"], flags: ["--priority=low"] });
  assert.equal(flagNotices.length, 1);
  assert.match(flagNotices[0].consequence, /full build RAM/);
  assert.ok(flagNotices[0].assumption && flagNotices[0].fix);
  assert.equal(op.notices({ tasks: ["assembleDebug", "connectedDebugAndroidTest"], flags: ["--scan"] }).length, 2);
  assert.deepEqual(op.notices({ tasks: ["build"], excludeTasks: ["lint"] }), [], "typed params alone are not a notice");
});

test("bazel: prefers bazelw, then bazelisk, then bazel", () => {
  const root = tmpDir();
  touch(path.join(root, "MODULE.bazel"), 0o644);
  const ctx = { cwd: root, platform: "darwin", which: () => null };
  assert.deepEqual(OPS["bazel.build"].invocations({ targets: ["//..."], configs: ["ci"], keepGoing: true }, ctx), [
    { cmd: "bazel", args: ["build", "--config=ci", "--keep_going", "//..."], cwd: root },
  ]);
  const withIsk = { ...ctx, which: (n) => (n === "bazelisk" ? "/opt/bin/bazelisk" : null) };
  assert.equal(OPS["bazel.test"].invocations({ targets: ["//a:t"] }, withIsk)[0].cmd, "/opt/bin/bazelisk");
  const bazelw = touch(path.join(root, "bazelw"));
  assert.equal(OPS["bazel.test"].invocations({ targets: ["//a:t"] }, withIsk)[0].cmd, bazelw);
});

test("bazel: missing workspace is a clear error", () => {
  assert.throws(
    () => OPS["bazel.build"].invocations({ targets: ["//..."] }, { cwd: tmpDir(), which: () => null }),
    (e) => e.code === "bazel_workspace_not_found",
  );
});

test("bazel.series: one invocation per entry, clean with expunge", () => {
  const root = tmpDir();
  touch(path.join(root, "WORKSPACE"), 0o644);
  const inv = OPS["bazel.series"].invocations(
    { series: [{ command: "clean", expunge: true }, { command: "build", targets: ["//a"] }, { command: "test", targets: ["//a:t"], configs: ["ci"] }] },
    { cwd: root, which: () => null },
  );
  assert.deepEqual(
    inv.map((i) => i.args),
    [["clean", "--expunge"], ["build", "//a"], ["test", "--config=ci", "//a:t"]],
  );
});

test("bazel.query and bazel.cquery: literal argv, allowlisted output, no flag escape", () => {
  const root = tmpDir();
  touch(path.join(root, "MODULE.bazel"), 0o644);
  const ctx = { cwd: root, which: () => null };
  const expr = "kind('source file|generated file', deps(//:main))";
  const [q] = OPS["bazel.query"].invocations(
    { query: expr, output: "label_kind", outputFile: "out/main-sources.txt", keepGoing: true },
    ctx,
  );
  assert.deepEqual(q.args, ["query", "--output=label_kind", "--keep_going", expr]);
  assert.equal(q.args.filter((a) => a === expr).length, 1, "expression is one argv element");
  assert.equal(q.cwd, root);
  const [c] = OPS["bazel.cquery"].invocations(
    { query: "deps(//:main)", output: "label", outputFile: "out/configured.txt" },
    ctx,
  );
  assert.deepEqual(c.args, ["cquery", "--output=label", "deps(//:main)"]);

  const badFormat = validateOpParams("bazel.query", { query: "deps(//:main)", output: "json", outputFile: "out/x" });
  assert.ok(badFormat.errors.some((e) => e.path === "/output" && e.code === "enum"));
  const transitions = validateOpParams("bazel.cquery", { query: "deps(//:main)", output: "transitions", outputFile: "out/x" });
  assert.ok(transitions.errors.some((e) => e.path === "/output" && e.code === "enum"), "transitions needs a companion flag ATC will not emit");
  const cqueryXml = validateOpParams("bazel.cquery", { query: "deps(//:main)", output: "xml", outputFile: "out/x" });
  assert.ok(cqueryXml.errors.some((e) => e.code === "enum"), "cquery does not implement xml");
  const cqueryGraph = validateOpParams("bazel.cquery", { query: "deps(//:main)", output: "graph", outputFile: "out/x" });
  assert.deepEqual(cqueryGraph.errors, []);
  const cqueryLabel = validateOpParams("bazel.cquery", { query: "deps(//:main)", output: "label", outputFile: "out/x" });
  assert.deepEqual(cqueryLabel.errors, []);
  const queryXml = validateOpParams("bazel.query", { query: "kind('rule', deps(//:main))", output: "xml", outputFile: "out/rules.xml" });
  assert.deepEqual(queryXml.errors, []);
  const unknown = validateOpParams("bazel.query", { query: "deps(//:main)", output: "label", outputFile: "out/x", extraArgs: ["--output_base=/tmp"] });
  assert.ok(unknown.errors.some((e) => e.code === "unknown_field"));
  const shellish = validateOpParams("bazel.query", { query: "deps(//:main); rm -rf /", output: "label", outputFile: "out/x" });
  assert.ok(shellish.errors.some((e) => e.code === "pattern_mismatch" && e.forceable === false));
  const forced = validateOpParams("bazel.query", { query: "deps(//:main); touch /tmp/pwned", output: "label", outputFile: "out/x" }, { force: true });
  assert.ok(forced.errors.some((e) => e.path === "/query"));
  const abs = validateOpParams("bazel.query", { query: "deps(//:main)", output: "label", outputFile: "/tmp/out.txt" });
  assert.equal(abs.errors[0].code, "unsafe_output");
  const climb = validateOpParams("bazel.cquery", { query: "deps(//:main)", output: "label", outputFile: "out/../../etc/passwd" });
  assert.equal(climb.errors[0].code, "unsafe_output");
  const missing = validateOpParams("bazel.query", { query: "deps(//:main)", output: "label_kind" });
  assert.ok(missing.errors.some((e) => e.path === "/outputFile" && e.code === "required"));
});

test("bazel.query isolation: startup flags before the verb, private paths, no shell", () => {
  const root = tmpDir();
  touch(path.join(root, "MODULE.bazel"), 0o644);
  const scratch = tmpDir();
  const home = tmpDir();
  const ctx = { cwd: root, which: () => null, env: { HOME: home } };
  const expr = "kind('rule', deps(//:main))";
  const [inv] = OPS["bazel.query"].invocations({
    query: expr,
    output: "xml",
    outputFile: "out/rules.xml",
    noSystemRc: true,
    noHomeRc: true,
    bazelrc: "/dev/null",
    outputUserRoot: path.join(scratch, "user"),
    outputBase: path.join(scratch, "user", "main"),
    serverJavabase: path.join(scratch, "jdk"),
    hostJvmArgs: ["-Xmx6g", "-Djava.io.tmpdir=/private/tmp"],
    repositoryCache: path.join(scratch, "repo"),
    diskCache: path.join(scratch, "disk"),
    lockfileMode: "error",
    repoEnv: ["HTTP_PROXY="],
    remoteCache: "",
    remoteExecutor: "",
    besBackend: "",
    remoteUploadLocalResults: false,
    showProgress: false,
  }, ctx);
  const verb = inv.args.indexOf("query");
  assert.deepEqual(inv.args.slice(0, verb), [
    "--nosystem_rc",
    "--nohome_rc",
    "--bazelrc=/dev/null",
    `--output_user_root=${path.join(fs.realpathSync(scratch), "user")}`,
    `--output_base=${path.join(fs.realpathSync(scratch), "user", "main")}`,
    `--server_javabase=${path.join(fs.realpathSync(scratch), "jdk")}`,
    "--host_jvm_args=-Xmx6g",
    "--host_jvm_args=-Djava.io.tmpdir=/private/tmp",
  ]);
  assert.ok(inv.args.indexOf("query") < inv.args.indexOf("--lockfile_mode=error"));
  assert.ok(!inv.args.includes("--symlink_prefix=/"));
  assert.ok(inv.args.includes("--remote_cache="));
  assert.ok(inv.args.includes("--remote_executor="));
  assert.ok(inv.args.includes("--bes_backend="));
  assert.ok(inv.args.indexOf("query") < inv.args.indexOf("--remote_executor="));
  assert.ok(inv.args.includes("--noremote_upload_local_results"));
  const querySymlinks = validateOpParams("bazel.query", { query: expr, output: "xml", outputFile: "out/x", noWorkspaceSymlinks: true });
  assert.ok(querySymlinks.errors.some((e) => e.path === "/noWorkspaceSymlinks"));
  const [cquery] = OPS["bazel.cquery"].invocations({
    query: "deps(//:main)",
    output: "label",
    outputFile: "out/configured.txt",
    noWorkspaceSymlinks: true,
    experimentalScaleTimeouts: 4,
    distdir: path.join(scratch, "distdir"),
  }, ctx);
  assert.ok(cquery.args.indexOf("cquery") < cquery.args.indexOf("--symlink_prefix=/"));
  assert.ok(cquery.args.includes("--experimental_scale_timeouts=4"));
  assert.ok(inv.args.includes("--repo_env=HTTP_PROXY="));
  assert.equal(inv.args.at(-1), expr);
  assert.equal(inv.cwd, root);

  const hostHome = os.userInfo().homedir;
  const savedHome = process.env.HOME;
  process.env.HOME = path.join(scratch, "home");
  try {
    if (process.platform !== "win32") assert.notEqual(os.homedir(), hostHome);
    else assert.equal(os.homedir(), hostHome);
    assert.throws(
      () => OPS["bazel.query"].invocations({
        query: expr,
        output: "xml",
        outputFile: "out/x",
        diskCache: path.join(hostHome, "Library", "Caches", "JetBrains", "shared"),
      }, { ...ctx, env: { HOME: path.join(scratch, "home") } }),
      (e) => e.code === "unsafe_output" && /JetBrains/.test(e.message),
    );
  } finally {
    if (savedHome === undefined) delete process.env.HOME;
    else process.env.HOME = savedHome;
  }
  const alias = path.join(scratch, "alias");
  fs.symlinkSync(path.join(hostHome, "Library", "Caches", "JetBrains"), alias);
  assert.throws(
    () => OPS["bazel.query"].invocations({
      query: expr,
      output: "xml",
      outputFile: "out/x",
      outputUserRoot: path.join(alias, "output"),
    }, ctx),
    (e) => e.code === "unsafe_output",
  );
  assert.throws(
    () => OPS["bazel.cquery"].invocations({
      query: "deps(//:main)",
      output: "label",
      outputFile: "out/x",
      outputBase: path.join(root, "inside"),
    }, ctx),
    (e) => e.code === "unsafe_output",
  );
  const cleared = validateOpParams("bazel.query", {
    query: expr,
    output: "xml",
    outputFile: "out/x",
    remoteCache: "",
    remoteExecutor: "",
    besBackend: "",
  });
  assert.deepEqual(cleared.errors, []);
  const parsed = parseOpArgv([
    "bazel", "query", expr,
    "--output", "xml",
    "--output-file", "out/x",
    "--remote-cache", "",
    "--remote-executor=",
    "--bes-backend", "",
  ]);
  assert.deepEqual(parsed.errors, []);
  assert.equal(parsed.params.remoteCache, "");
  assert.equal(parsed.params.remoteExecutor, "");
  assert.equal(parsed.params.besBackend, "");
  assert.throws(
    () => OPS["bazel.query"].invocations({
      query: expr,
      output: "xml",
      outputFile: "out/x",
      outputBase: path.join(scratch, "orphan-base"),
    }, ctx),
    (e) => e.code === "unsafe_output" && /outputUserRoot/.test(e.message),
  );
  const relative = validateOpParams("bazel.query", {
    query: expr,
    output: "xml",
    outputFile: "out/x",
    outputUserRoot: "scratch/user",
  });
  assert.ok(relative.errors.some((e) => e.path === "/outputUserRoot" && e.code === "unsafe_output"));
  const shellEnv = validateOpParams("bazel.query", {
    query: expr,
    output: "xml",
    outputFile: "out/x",
    repoEnv: ["PATH=$(id)"],
  });
  assert.ok(shellEnv.errors.some((e) => e.code === "pattern_mismatch" && e.forceable === false));
});

test("private Bazel path: only macOS /var -> /private/var is a root symlink exception", { skip: process.platform === "win32" }, () => {
  const root = process.platform === "win32" ? "C:\\" : "/";
  const entries = new Map([
    ["/", { dir: true }],
    ["/alias", { link: "/private/scratch" }],
    ["/private", { dir: true }],
    ["/private/scratch", { dir: true }],
    ["/var", { link: "/private/var" }],
    ["/private/var", { dir: true }],
    ["/private/var/folders", { dir: true }],
  ]);
  const fsImpl = {
    lstatSync(p) {
      const hit = entries.get(p);
      if (!hit) {
        const err = new Error("missing");
        err.code = "ENOENT";
        throw err;
      }
      return { isSymbolicLink: () => Boolean(hit.link) };
    },
    realpathSync(p) {
      const hit = entries.get(p);
      if (hit?.link) return hit.link;
      if (hit) return p;
      throw new Error(`unmapped ${p}`);
    },
  };
  const saved = process.platform;
  Object.defineProperty(process, "platform", { value: "darwin" });
  try {
    assert.throws(
      () => _canonicalPrivatePathForTest("/alias/output", "outputUserRoot", fsImpl),
      (e) => e.code === "unsafe_output" && /symlink/.test(e.message),
    );
    assert.equal(
      _canonicalPrivatePathForTest("/var/folders/scratch", "outputUserRoot", fsImpl),
      "/private/var/folders/scratch",
    );
  } finally {
    Object.defineProperty(process, "platform", { value: saved });
  }
  assert.ok(root);
});

test("bazel.run: timeout required and run args after --", () => {
  const root = tmpDir();
  touch(path.join(root, "MODULE.bazel"), 0o644);
  const { errors } = validateOpParams("bazel.run", { target: "//tools:gen" });
  assert.ok(errors.some((e) => e.path === "/timeoutSec" && e.code === "required"));
  const [inv] = OPS["bazel.run"].invocations({ target: "//tools:gen", runArgs: ["--out=x"], timeoutSec: 60 }, { cwd: root, which: () => null });
  assert.deepEqual(inv.args, ["run", "//tools:gen", "--", "--out=x"]);
  assert.equal(inv.timeoutSec, 60);
});

// ---------------------------------------------------------------- flags and exclusions

test("patterns: bazel and gradle flags are one shape-checked token", () => {
  for (const ok of ["--keep_going", "--nokeep_going", "--test_output=errors", "--copt=-O2", "--define=x=y", "--remote_cache=", "--platforms=//p:arm64", "--test_tag_filters=-flaky,smoke", "--run_under=//tools:wrap"]) {
    assert.ok(checkPattern("bazelFlag", ok), ok);
  }
  for (const bad of ["--", "-k", "build", "//...", "--Foo", "--x y", "--x=a b", "--x=$(id)", "--x=`id`", "--x=\"q\"", "--x=a;b", "---x"]) {
    assert.ok(!checkPattern("bazelFlag", bad), bad);
  }
  for (const ok of ["--scan", "--build-cache", "--console=plain", "--warning-mode=all", "-Dorg.gradle.caching=true", "-Dfoo", "--init-script=ci/init.gradle"]) {
    assert.ok(checkPattern("gradleFlag", ok), ok);
  }
  for (const bad of ["--", "-x", "-t", "assemble", "-Pfoo=bar", "--x=a b", "-D", "-Dfoo bar", "--exclude-task foo"]) {
    assert.ok(!checkPattern("gradleFlag", bad), bad);
  }
  assert.equal(PATTERNS.bazelFlag.forceable, false);
  assert.equal(PATTERNS.gradleFlag.forceable, false);
});

test("bazel flags and excludeTargets: placement, owned flags and forced-run accounting", () => {
  const root = tmpDir();
  touch(path.join(root, "MODULE.bazel"), 0o644);
  const ctx = { cwd: root, platform: "darwin", which: () => null };
  // Configs, then caller flags (explicit flags win over a config), then targets. Exclusions are
  // negative patterns after "--" so "-//x" is never read as an option.
  assert.deepEqual(
    OPS["bazel.test"].invocations({ targets: ["//..."], excludeTargets: ["//slow/...", "@ext//x:y"], configs: ["ci"], flags: ["--test_output=errors"] }, ctx)[0].args,
    ["test", "--config=ci", "--test_output=errors", "//...", "--", "-//slow/...", "-@ext//x:y"],
  );
  assert.deepEqual(OPS["bazel.build"].invocations({ targets: ["//a"] }, ctx)[0].args, ["build", "//a"], "no -- without exclusions");
  assert.deepEqual(
    OPS["bazel.run"].invocations({ target: "//tools:gen", flags: ["--run_under=//tools:wrap"], runArgs: ["--x"], timeoutSec: 5 }, ctx)[0].args,
    ["run", "--run_under=//tools:wrap", "//tools:gen", "--", "--x"],
  );
  assert.deepEqual(
    OPS["bazel.series"].invocations(
      { series: [{ command: "clean", flags: ["--async"] }, { command: "test", targets: ["//..."], excludeTargets: ["//slow/..."], flags: ["--flaky_test_attempts=2"] }] },
      ctx,
    ).map((i) => i.args),
    [["clean", "--async"], ["test", "--flaky_test_attempts=2", "//...", "--", "-//slow/..."]],
  );
  assert.deepEqual(OPS["bazel.clean"].invocations({ expunge: true, flags: ["--async"] }, ctx)[0].args, ["clean", "--expunge", "--async"]);

  const ok = validateOpParams("bazel.test", { targets: ["//..."], flags: ["--test_output=errors", "--run_under=//tools:wrap"] });
  assert.deepEqual(ok.errors, []);
  assert.deepEqual(ok.overridden, [{ path: "/flags", check: "custom_flags", value: "--test_output=errors --run_under=//tools:wrap" }]);

  const owned = validateOpParams("bazel.build", { targets: ["//..."], flags: ["--jobs=64", "--local_resources=memory=99999", "--local_ram_resources=1", "--nojobs", "--config=ci"] });
  assert.deepEqual(owned.errors.map((e) => [e.path, e.code]), [
    ["/flags/0", "flag_owned_by_atc"],
    ["/flags/1", "flag_owned_by_atc"],
    ["/flags/2", "flag_owned_by_atc"],
    ["/flags/3", "flag_owned_by_atc"],
    ["/flags/4", "flag_has_param"],
  ]);
  assert.deepEqual(owned.overridden, [], "a refused flag list is not recorded as overridden");
  assert.equal(validateOpParams("bazel.build", { targets: ["//..."], flags: ["--ram_utilization_factor=400"] }).errors[0].code, "flag_owned_by_atc");
  const forcedOwned = validateOpParams("bazel.build", { targets: ["//..."], flags: ["--jobs=64"] }, { force: true });
  assert.equal(forcedOwned.errors[0].code, "flag_owned_by_atc", "--force never unlocks an ATC-owned flag");
  assert.deepEqual(forcedOwned.overridden, []);
  const badShape = validateOpParams("bazel.build", { targets: ["//..."], flags: ["--x=a b"] }, { force: true });
  assert.equal(badShape.errors[0].code, "pattern_mismatch");
  assert.deepEqual(badShape.overridden, [], "a rejected flag list is not recorded as overridden");

  const series = validateOpParams("bazel.series", {
    series: [{ command: "build", targets: ["//a"], flags: ["--keep_going"] }, { command: "clean", excludeTargets: ["//b"] }, { command: "test", targets: ["//t"], flags: ["--local_cpu_resources=1"] }],
  });
  assert.deepEqual(series.errors.map((e) => [e.path, e.code]), [
    ["/series/1/excludeTargets", "not_allowed"],
    ["/series/2/flags/0", "flag_owned_by_atc"],
  ]);
  assert.ok(series.overridden.some((o) => o.path === "/series/0/flags" && o.check === "custom_flags"));
});

test("gradle flags and excludeTasks: argv, owned flags and forced-run accounting", () => {
  const root = tmpDir();
  const wrapper = touch(path.join(root, "gradlew"));
  const [inv] = OPS["gradle.tasks"].invocations(
    { tasks: ["build"], excludeTasks: ["lint", ":app:test"], flags: ["--scan", "-Dorg.gradle.caching=true"], properties: { a: "b" } },
    { cwd: root, platform: "darwin" },
  );
  // Caller flags last, after the tasks, so task options such as --tests follow their task.
  assert.deepEqual(inv, { cmd: wrapper, args: ["build", "-Pa=b", "--exclude-task", "lint", "--exclude-task", ":app:test", "--scan", "-Dorg.gradle.caching=true"], cwd: root });
  assert.deepEqual(
    OPS["gradle.tasks"].invocations({ tasks: ["test"], flags: ["--tests=example.Test"] }, { cwd: root, platform: "darwin" })[0].args,
    ["test", "--tests=example.Test"],
  );

  const ok = validateOpParams("gradle.tasks", { tasks: ["build"], excludeTasks: ["lint"], flags: ["--scan"] });
  assert.deepEqual(ok.errors, []);
  assert.deepEqual(ok.overridden, [{ path: "/flags", check: "custom_flags", value: "--scan" }]);
  assert.deepEqual(validateOpParams("gradle.tasks", { tasks: ["build"], excludeTasks: ["lint"] }).overridden, [], "exclusions alone are not a forced run");

  const owned = validateOpParams("gradle.tasks", {
    tasks: ["build"],
    flags: ["--max-workers=64", "-Dorg.gradle.workers.max=64", "--no-daemon", "--stop", "--continuous", "-Dorg.gradle.jvmargs=-Xmx64g", "--project-dir=/x", "--settings-file=other/settings.gradle.kts", "--build-file=/other/build.gradle", "--include-build=../lib", "--gradle-user-home=/y", "--exclude-task=lint"],
  });
  assert.deepEqual(
    owned.errors.map((e) => e.code),
    [...new Array(11).fill("flag_owned_by_atc"), "flag_has_param"],
  );
  // Long aliases for -D/-P are refused, so every ATC check sees one spelling
  // (e.g. --system-prop=org.gradle.java.home must not dodge warm-daemon detection).
  const aliases = validateOpParams("gradle.tasks", { tasks: ["build"], flags: ["--system-prop=org.gradle.java.home=/jdk", "--system-prop=org.gradle.caching=true", "--system-prop", "--project-prop=a=b"] });
  assert.deepEqual(aliases.errors.map((e) => e.code), ["flag_alias", "flag_alias", "flag_alias", "flag_alias"]);
  assert.match(aliases.errors[0].hint, /-Dkey=value/);
  assert.deepEqual(validateOpParams("gradle.tasks", { tasks: ["build"], flags: ["-Dorg.gradle.caching=true"] }).errors, [], "the -D spelling stays allowed");
  assert.deepEqual(
    validateOpParams("gradle.tasks", { tasks: ["build"], flags: ["-Dorg.gradle.daemon.idletimeout=1", "-Dorg.gradle.daemon.registry.base=/tmp/r"] }).errors.map((e) => e.code),
    ["flag_owned_by_atc", "flag_owned_by_atc"],
  );
  assert.deepEqual(owned.overridden, []);
  assert.ok(owned.errors.every((e) => e.hint));
  assert.ok(validateOpParams("gradle.tasks", { tasks: ["build"], excludeTasks: ["-x"] }).errors.length > 0, "excluded tasks use the task pattern");
});

test("parseOpArgv: repeated --flag takes dash-leading values; exclusions map to plural params", () => {
  const b = parseOpArgv(["bazel", "test", "//...", "--flag", "--test_output=errors", "--flag=--copt=-O2", "--exclude-target", "//slow/..."]);
  assert.deepEqual(b.errors, []);
  assert.deepEqual(b.params.flags, ["--test_output=errors", "--copt=-O2"]);
  assert.deepEqual(b.params.excludeTargets, ["//slow/..."]);
  const g = parseOpArgv(["gradle", "tasks", "build", "--exclude-task", "lint", "--flag", "--scan"]);
  assert.deepEqual(g.errors, []);
  assert.deepEqual(g.params.excludeTasks, ["lint"]);
  assert.deepEqual(g.params.flags, ["--scan"]);

  // A dash-leading value that is itself an atc option is a missing value, not a flag.
  for (const next of ["--json", "--force", "--session", "--no-brief", "--config", "--flag", "--ram-mb=4"]) {
    const amb = parseOpArgv(["bazel", "test", "//...", "--flag", next, "x"]);
    assert.equal(amb.errors[0]?.code, "ambiguous_value", next);
    assert.match(amb.errors[0].hint, /--flag=/);
  }
  assert.deepEqual(parseOpArgv(["bazel", "test", "//...", "--flag=--json"]).params.flags, ["--json"], "the attached form is always taken literally");
  assert.deepEqual(parseOpArgv(["bazel", "test", "//...", "--flag", "--json_trace_compression"]).params.flags, ["--json_trace_compression"]);
  assert.equal(parseOpArgv(["bazel", "test", "//...", "--flag"]).errors[0].code, "missing_value");
});

test("flags satisfy the Windows batch-argument contract by construction", () => {
  for (const f of ["--test_output=errors", "--copt=-O2", "--define=a=b", "--remote_cache=", "-Dorg.gradle.caching=true", "--init-script=C:/ci/init.gradle"]) {
    assert.ok(WINDOWS_BATCH_ARG_RE.test(f), f);
  }
  for (const f of ["--x=%PATH%", "--x=a!b", "--x=a^b", "--x=\"q\"", "--x=a&b"]) {
    assert.ok(!checkPattern("bazelFlag", f) && !checkPattern("gradleFlag", f), f);
  }
});

test("xcode: destination only for test actions on the leased simulator", () => {
  const op = OPS["xcode.test"];
  const ctx = { cwd: "/w", lease: iosLease };
  const [inv] = op.invocations({ scheme: "App", project: "App.xcodeproj" }, ctx);
  assert.deepEqual(inv.args, ["-project", path.resolve("/w", "App.xcodeproj"), "-scheme", "App", "test", "-destination", `id=${iosLease.serial}`]);
  assert.equal(op.deviceCoupled({ scheme: "App" }), true);
  assert.equal(op.deviceCoupled({ scheme: "App", testDestination: "macos" }), false);
  const [mac] = op.invocations({ scheme: "App", testDestination: "macos" }, { cwd: "/w" });
  assert.deepEqual(mac.args.slice(-2), ["-destination", "platform=macOS"]);
  const [build] = OPS["xcode.build"].invocations({ scheme: "App" }, ctx);
  assert.ok(!build.args.includes("-destination"));
  assert.equal(OPS["xcode.build"].deviceCoupled({ scheme: "App" }), false);
});

test("android ops: adb -s <serial> with single-quoted remote values", () => {
  const ctx = { cwd: "/w", lease: androidLease };
  assert.deepEqual(OPS["android.install"].invocations({ apk: "app.apk", replace: true }, ctx), [
    { cmd: "adb", args: ["-s", "emulator-5554", "install", "-r", path.resolve("/w", "app.apk")] },
  ]);
  assert.deepEqual(OPS["android.launch"].invocations({ package: "com.ex.app", activity: ".Main" }, ctx)[0].args, [
    "-s",
    "emulator-5554",
    "shell",
    "am start -n 'com.ex.app/.Main'",
  ]);
  assert.equal(
    OPS["android.permission"].invocations({ package: "com.ex", permission: "android.permission.CAMERA", action: "grant" }, ctx)[0].args[3],
    "pm grant 'com.ex' 'android.permission.CAMERA'",
  );
  assert.equal(OPS["android.prop.set"].invocations({ key: "debug.x", value: "1" }, ctx)[0].args[3], "setprop 'debug.x' '1'");
  assert.equal(OPS["android.prop.get"].invocations({ key: "ro.build.version.sdk" }, ctx)[0].args[3], "getprop 'ro.build.version.sdk'");
  assert.deepEqual(OPS["android.logcat"].invocations({ lines: 50, filters: ["*:E"] }, ctx)[0].args, ["-s", "emulator-5554", "logcat", "-d", "-t", "50", "*:E"]);
  assert.equal(OPS["android.screenshot"].invocations({ output: "s.png" }, ctx).length, 3);
});

test("device ops without a lease fail with claim_required", () => {
  assert.throws(() => OPS["android.uninstall"].invocations({ package: "com.ex" }, { cwd: "/w" }), (e) => e.code === "claim_required");
  assert.throws(() => OPS["ios.terminate"].invocations({ bundleId: "com.ex" }, { cwd: "/w" }), (e) => e.code === "claim_required");
});

test("ios ops: xcrun simctl <verb> <udid>", () => {
  const ctx = { cwd: "/w", lease: iosLease };
  assert.deepEqual(OPS["ios.launch"].invocations({ bundleId: "com.ex.App", launchArgs: ["-flag"].slice(0, 0) }, ctx)[0], {
    cmd: "xcrun",
    args: ["simctl", "launch", iosLease.serial, "com.ex.App"],
  });
  assert.deepEqual(OPS["ios.privacy"].invocations({ bundleId: "com.ex.App", service: "camera", action: "grant" }, ctx)[0].args, [
    "simctl",
    "privacy",
    iosLease.serial,
    "grant",
    "camera",
    "com.ex.App",
  ]);
  assert.deepEqual(OPS["ios.screenshot"].invocations({ output: "a.png" }, ctx)[0].args, ["simctl", "io", iosLease.serial, "screenshot", path.resolve("/w", "a.png")]);
});

// ---------------------------------------------------------------- validateOpParams

test("validateOpParams: collects all errors at once", () => {
  const { errors } = validateOpParams("gradle.tasks", { tasks: ["ok", "bad;task", "-x"], bogus: 1, offline: "yes" });
  const codes = errors.map((e) => `${e.path}:${e.code}`).sort();
  assert.deepEqual(codes, ["/bogus:unknown_field", "/offline:type", "/tasks/1:pattern_mismatch", "/tasks/2:pattern_mismatch"].sort());
  for (const e of errors) assert.ok(e.message);
});

test("validateOpParams: force overrides forceable patterns only", () => {
  const forced = validateOpParams("gradle.tasks", { tasks: ["weird+task"] }, { force: true });
  assert.deepEqual(forced.errors, []);
  assert.equal(forced.overridden.length, 1);
  assert.equal(forced.overridden[0].check, "pattern:gradleTask");
  const notForceable = validateOpParams("android.uninstall", { package: "com.ex;reboot" }, { force: true });
  assert.equal(notForceable.errors.length, 1);
  assert.equal(notForceable.errors[0].forceable, false);
  assert.match(notForceable.errors[0].hint, /github\.com\/rock3r\/atc\/issues/);
  const transport = validateOpParams("android.prop.set", { key: "a", value: "x y" }, { force: true });
  assert.equal(transport.errors.length, 1);
});

test("validateOpParams: unknown op, enum suggestion, conflicts, buildOnly", () => {
  const unknown = validateOpParams("gradle.task", {});
  assert.equal(unknown.errors[0].code, "unknown_op");
  assert.match(unknown.errors[0].hint, /gradle\.tasks/);
  const en = validateOpParams("android.permission", { package: "com.ex", permission: "a.b", action: "grnat" });
  assert.equal(en.errors[0].code, "enum");
  assert.match(en.errors[0].hint, /grant/);
  const conflict = validateOpParams("xcode.build", { scheme: "App", project: "a.xcodeproj", workspaceFile: "a.xcworkspace" });
  assert.ok(conflict.errors.some((e) => e.code === "conflict"));
  const bo = validateOpParams("gradle.tasks", { tasks: ["connectedCheck"], buildOnly: true });
  assert.ok(bo.errors.some((e) => e.code === "build_only_device"));
});

test("validateOpParams: bazel.series semantic checks", () => {
  const { errors } = validateOpParams("bazel.series", {
    series: [{ command: "build" }, { command: "clean", targets: ["//a"] }, { command: "test", targets: ["//a"], expunge: true }],
  });
  assert.deepEqual(errors.map((e) => e.path), ["/series/0/targets", "/series/1/targets", "/series/2/expunge"]);
});

test("suggest and formatErrors", () => {
  assert.equal(suggest("gradel", ["gradle", "bazel"]), "gradle");
  assert.equal(suggest("zzzzzz", ["gradle"]), null);
  const text = formatErrors([{ path: "/a", message: "bad", hint: "fix it" }]);
  assert.match(text, /\/a: bad/);
  assert.match(text, /fix it/);
});

// ---------------------------------------------------------------- parseOpArgv

test("parseOpArgv: positionals, flags, kebab-case, repeated arrays", () => {
  const r = parseOpArgv(["gradle", "tasks", ":app:assembleDebug", "lint", "--offline", "--property", "a=b", "--brief", "--json"]);
  assert.deepEqual(r.errors, []);
  assert.equal(r.opName, "gradle.tasks");
  assert.deepEqual(r.params, { tasks: [":app:assembleDebug", "lint"], offline: true, properties: { a: "b" }, brief: true });
  assert.deepEqual(r.execFlags, { json: true });
  const x = parseOpArgv(["xcode", "build-for-testing", "--scheme", "My App", "--only-testing", "T/A", "--only-testing=T/B"]);
  assert.equal(x.opName, "xcode.buildForTesting");
  assert.deepEqual(x.params, { scheme: "My App", onlyTesting: ["T/A", "T/B"] });
});

test("parseOpArgv: two-word verbs", () => {
  const r = parseOpArgv(["android", "prop", "get", "ro.product.model", "--serial", "emulator-5554"]);
  assert.deepEqual(r.errors, []);
  assert.equal(r.opName, "android.prop.get");
  assert.deepEqual(r.params, { key: "ro.product.model" });
  assert.deepEqual(r.execFlags, { serial: "emulator-5554" });
});

test("parseOpArgv: integers are parsed", () => {
  const r = parseOpArgv(["android", "logcat", "--lines", "200"]);
  assert.deepEqual(r.params, { lines: 200 });
});

test("parseOpArgv: raw commands are refused with an alternative", () => {
  const r = parseOpArgv(["--", "./gradlew", "assembleDebug"]);
  assert.equal(r.errors[0].code, "unsupported_raw_command");
  assert.match(r.errors[0].hint, /atc exec gradle tasks/);
});

test("parseOpArgv: unknown system/verb/flag and batch-only flags", () => {
  assert.equal(parseOpArgv(["git", "status"]).errors[0].code, "unknown_system");
  assert.match(parseOpArgv(["gradel", "tasks"]).errors[0].hint, /gradle/);
  assert.equal(parseOpArgv(["gradle", "run"]).errors[0].code, "unknown_op");
  assert.equal(parseOpArgv(["gradle"]).errors[0].code, "required");
  const f = parseOpArgv(["gradle", "tasks", "build", "--bogus", "--cwd", "/x", "--env", "A=B"]);
  assert.deepEqual(f.errors.map((e) => e.code).sort(), ["batch_only", "batch_only", "unknown_flag"]);
  const s = parseOpArgv(["bazel", "series", "--series", "x"]);
  assert.equal(s.errors[0].code, "batch_only");
  const pos = parseOpArgv(["snapshot", "list", "extra"]);
  assert.equal(pos.errors[0].code, "unexpected_argument");
  const two = parseOpArgv(["android", "install", "a.apk", "b.apk"]);
  assert.equal(two.errors[0].code, "unexpected_argument");
  const miss = parseOpArgv(["android", "launch", "--package"]);
  assert.equal(miss.errors[0].code, "missing_value");
});

test("parseOpArgv: --no-<bool> negation and force flags", () => {
  const r = parseOpArgv(["gradle", "tasks", "build", "--no-offline", "--force", "--reason", "custom task naming"]);
  assert.equal(r.params.offline, false);
  assert.deepEqual(r.execFlags, { force: true, reason: "custom task naming" });
});

// ---------------------------------------------------------------- validateBatchPlan

const okPlan = () => ({
  version: 1,
  steps: [
    { id: "assemble", op: "gradle.tasks", tasks: [":app:assembleDebug"] },
    { id: "install", op: "android.install", apk: "app/build/outputs/apk/debug/app-debug.apk", dependsOn: ["assemble"], claim: { platform: "android" } },
    { id: "launch", op: "android.launch", package: "com.ex.app", activity: ".Main", dependsOn: ["install"], claim: { reuse: "install" } },
  ],
});

test("validateBatchPlan: valid plan yields topological order", () => {
  const r = validateBatchPlan(okPlan());
  assert.deepEqual(r.errors, []);
  assert.deepEqual(r.order, ["assemble", "install", "launch"]);
});

test("validateBatchPlan: structure errors collected together", () => {
  const r = validateBatchPlan({ version: 2, extra: true, steps: [{ id: "a b", op: "gradle.tasks", tasks: ["x"] }, { id: "c", op: "shell.run" }, { id: "c", op: "gradle.tasks", tasks: ["y"] }] });
  const codes = r.errors.map((e) => e.code);
  for (const c of ["unknown_field", "version", "pattern_mismatch", "unknown_op", "duplicate_id"]) assert.ok(codes.includes(c), c);
  assert.deepEqual(r.order, []);
  assert.equal(validateBatchPlan([]).errors[0].code, "type");
  assert.equal(validateBatchPlan({ version: 1, steps: [] }).errors[0].code, "required");
});

test("validateBatchPlan: dependency errors and cycles", () => {
  const r = validateBatchPlan({
    version: 1,
    steps: [
      { id: "a", op: "gradle.tasks", tasks: ["x"], dependsOn: ["b"] },
      { id: "b", op: "gradle.tasks", tasks: ["y"], dependsOn: ["a"] },
    ],
  });
  assert.ok(r.errors.some((e) => e.code === "cycle"));
  const self = validateBatchPlan({ version: 1, steps: [{ id: "a", op: "gradle.tasks", tasks: ["x"], dependsOn: ["a", "zz"] }] });
  assert.deepEqual(self.errors.map((e) => e.code).sort(), ["self_dependency", "unknown_dependency"]);
});

test("validateBatchPlan: step fields", () => {
  const r = validateBatchPlan(
    {
      version: 1,
      steps: [
        {
          id: "a",
          op: "gradle.tasks",
          tasks: ["x"],
          cwd: "missing-dir",
          env: { "BAD-KEY": "v", OK: "a b", SHELL: "a$(id)" },
          timeoutSec: 0,
          continueOnError: "yes",
          phase: "whatever",
          force: { reason: "" },
        },
      ],
    },
    { cwd: "/", existsDir: () => false },
  );
  const codes = r.errors.map((e) => `${e.path}:${e.code}`);
  for (const c of [
    "/steps/0/cwd:not_found",
    "/steps/0/env/BAD-KEY:pattern_mismatch",
    "/steps/0/env/SHELL:pattern_mismatch",
    "/steps/0/timeoutSec:range",
    "/steps/0/continueOnError:type",
    "/steps/0/phase:unknown_field",
    "/steps/0/force:force_reason_required",
  ]) {
    assert.ok(codes.includes(c), `${c} in ${codes.join(", ")}`);
  }
  assert.ok(!codes.some((c) => c.startsWith("/steps/0/env/OK:")), codes.join(", "));
});

test("validateBatchPlan: step force overrides forceable patterns and is recorded", () => {
  const r = validateBatchPlan({ version: 1, steps: [{ id: "a", op: "gradle.tasks", tasks: ["odd+name"], force: { reason: "vendor plugin task" } }] });
  assert.deepEqual(r.errors, []);
  assert.equal(r.overridden[0].stepId, "a");
});

test("validateBatchPlan: claim rules", () => {
  const missing = validateBatchPlan({ version: 1, steps: [{ id: "i", op: "android.install", apk: "a.apk" }] });
  assert.equal(missing.errors[0].code, "claim_required");
  const withSession = validateBatchPlan({ version: 1, steps: [{ id: "i", op: "android.install", apk: "a.apk" }] }, { sessionHasLease: (p) => p === "android" });
  assert.deepEqual(withSession.errors, []);
  const unused = validateBatchPlan({ version: 1, steps: [{ id: "b", op: "gradle.tasks", tasks: ["assembleDebug"], claim: { platform: "android" } }] });
  assert.equal(unused.errors[0].code, "claim_unused");
  const mismatch = validateBatchPlan({ version: 1, steps: [{ id: "i", op: "ios.install", app: "A.app", claim: { platform: "android" } }] });
  assert.equal(mismatch.errors[0].code, "platform_mismatch");
  const badProfile = validateBatchPlan({ version: 1, steps: [{ id: "i", op: "android.install", apk: "a.apk", claim: { platform: "android", api: "3 4", color: "red" } }] });
  assert.deepEqual(badProfile.errors.map((e) => e.code).sort(), ["pattern_mismatch", "unknown_field"]);
});

test("validateBatchPlan: claim reuse must reference a claiming ancestor", () => {
  const plan = okPlan();
  plan.steps[2].dependsOn = ["assemble"];
  assert.equal(validateBatchPlan(plan).errors[0].code, "claim_reuse_not_ancestor");
  const plan2 = okPlan();
  plan2.steps[2].claim = { reuse: "assemble" };
  assert.equal(validateBatchPlan(plan2).errors[0].code, "claim_reuse_invalid");
  const plan3 = okPlan();
  plan3.steps[2] = { id: "launch", op: "ios.launch", bundleId: "com.ex.App", dependsOn: ["install"], claim: { reuse: "install" } };
  assert.equal(validateBatchPlan(plan3).errors[0].code, "platform_mismatch");
  const plan4 = okPlan();
  plan4.steps[2].claim = { reuse: "install", platform: "android" };
  assert.equal(validateBatchPlan(plan4).errors[0].code, "unknown_field");
});

test("validateBatchPlan: device-coupled builds need a claim", () => {
  const r = validateBatchPlan({ version: 1, steps: [{ id: "t", op: "gradle.tasks", tasks: ["connectedDebugAndroidTest"] }] });
  assert.equal(r.errors[0].code, "claim_required");
  const ok = validateBatchPlan({ version: 1, steps: [{ id: "t", op: "gradle.tasks", tasks: ["connectedDebugAndroidTest"], claim: { platform: "android" } }] });
  assert.deepEqual(ok.errors, []);
});

// ---------------------------------------------------------------- documented CLI examples

test("documented CLI translations (docs/migration-3.0.md, guides) parse and validate", () => {
  const A = ["andr", "oid"].join("");
  const cases = [
    [["gradle", "tasks", ":app:assembleDebug", "--offline"], "gradle.tasks"],
    [["gradle", "tasks", "test", "--property", "flavor=free"], "gradle.tasks"],
    [["gradle", "tasks", "connectedDebugAndroidTest", "--claim", "--type", "phone", "--api", ">=35"], "gradle.tasks"],
    [["bazel", "build", "//app:main", "--config", "ci"], "bazel.build"],
    [["bazel", "test", "//app:tests", "--config", "ci", "--keep-going"], "bazel.test"],
    [["bazel", "clean", "--expunge"], "bazel.clean"],
    [["bazel", "run", "//tools:gen", "--run-arg=--out=x", "--timeout-sec", "300"], "bazel.run"],
    [["bazel", "query", "kind('source file', deps(//:main))", "--output", "label_kind", "--output-file", "out/main-sources.txt"], "bazel.query"],
    [["bazel", "cquery", "deps(//:main)", "--output", "label", "--output-file", "out/configured.txt"], "bazel.cquery"],
    [["xcode", "test", "--scheme", "App"], "xcode.test"],
    [["xcode", "build-for-testing", "--scheme", "App", "--project", "App.xcodeproj"], "xcode.buildForTesting"],
    [["xcode", "test", "--scheme", "App", "--project", "App.xcodeproj", "--only-testing", "AppTests/LoginTests"], "xcode.test"],
    [[A, "install", "app.apk", "--replace"], `${A}.install`],
    [[A, "launch", "--package", "com.ex", "--activity", ".Main"], `${A}.launch`],
    [[A, "clear-data", "com.ex"], `${A}.clearData`],
    [[A, "permission", "--package", "com.ex", "--permission", `${A}.permission.CAMERA`, "--action", "grant"], `${A}.permission`],
    [[A, "prop", "get", "ro.product.model"], `${A}.prop.get`],
    [[A, "prop", "set", "debug.layout", "true"], `${A}.prop.set`],
    [[A, "prop", "set", "a", "b", "c"], null],
    [[A, "logcat", "--lines", "200", "--filter", "MyTag:D", "--filter", "*:S"], `${A}.logcat`],
    [["ios", "launch", "com.ex.App"], "ios.launch"],
    [["ios", "open-url", "myapp://settings"], "ios.openUrl"],
    [["ios", "privacy", "--bundle-id", "com.ex.App", "--service", "camera", "--action", "grant"], "ios.privacy"],
    [["ios", "delete", "11111111-2222-4333-8444-555555555555"], "ios.delete"],
    [["snapshot", "save", "clean"], "snapshot.save"],
  ];
  for (const [argv, expected] of cases) {
    const r = parseOpArgv(argv);
    if (expected === null) {
      // too many positionals
      assert.ok(r.errors.length > 0, argv.join(" "));
      continue;
    }
    assert.deepEqual(r.errors, [], argv.join(" "));
    assert.equal(r.opName, expected, argv.join(" "));
    assert.deepEqual(validateOpParams(r.opName, r.params).errors, [], argv.join(" "));
  }
});

// ---------------------------------------------------------------- review fixes

test("ios.delete targets only the leased simulator and refuses a foreign UDID", () => {
  const leased = "11111111-2222-4333-8444-555555555555";
  const foreign = "99999999-8888-4777-8666-555555555555";
  const ctx = { cwd: "/", lease: { serial: leased, kind: "emulator", platform: "ios" } };
  assert.equal(resolveOpName("ios", "delete"), "ios.delete");
  assert.deepEqual(OPS["ios.delete"].invocations({ udid: leased }, ctx)[0], {
    cmd: "xcrun",
    args: ["simctl", "delete", leased],
  });
  assert.throws(
    () => OPS["ios.delete"].invocations({ udid: foreign }, ctx),
    /not the simulator leased by this session/,
  );
  assert.throws(
    () => OPS["ios.delete"].invocations({}, { cwd: "/", lease: { serial: leased, kind: "physical" } }),
    /physical device/,
  );
  const parsed = parseOpArgv(["ios", "delete", leased]);
  assert.deepEqual(parsed.errors, []);
  assert.deepEqual(validateOpParams(parsed.opName, parsed.params).errors, []);
});

test("parseOpArgv: separated leading-dash passthrough values are consumed for runArgs and launchArgs", () => {
  const b = parseOpArgv(["bazel", "run", "//tools:gen", "--run-arg", "--verbose", "--run-arg", "-n=1", "--timeout-sec", "30"]);
  assert.deepEqual(b.errors, []);
  assert.equal(b.opName, "bazel.run");
  assert.deepEqual(b.params, { target: "//tools:gen", runArgs: ["--verbose", "-n=1"], timeoutSec: 30 });
  assert.deepEqual(validateOpParams(b.opName, b.params).errors, []);

  const i = parseOpArgv(["ios", "launch", "com.example.App", "--launch-arg", "--uitesting", "--launch-arg=-AppleLanguages"]);
  assert.deepEqual(i.errors, []);
  assert.equal(i.opName, "ios.launch");
  assert.deepEqual(i.params, { bundleId: "com.example.App", launchArgs: ["--uitesting", "-AppleLanguages"] });
  assert.deepEqual(validateOpParams(i.opName, i.params).errors, []);
});


test("parseOpArgv: --help is help as an option of its own, not as a passthrough value", () => {
  assert.equal(parseOpArgv(["bazel", "run", "//tools:gen", "--help"]).help, true);
  const r = parseOpArgv(["bazel", "run", "//tools:gen", "--run-arg", "--help", "--run-arg=-h"]);
  assert.equal(r.help, undefined);
  assert.deepEqual(r.errors, []);
  assert.deepEqual(r.params.runArgs, ["--help", "-h"]);
});

test("parseOpArgv: --no-<flag> negates exec-level boolean selectors", () => {
  const r = parseOpArgv(["gradle", "tasks", "connectedCheck", "--claim", "--no-play"]);
  assert.deepEqual(r.errors, []);
  assert.deepEqual(r.execFlags, { claim: true, play: false });
});

test("xcode ops run from and resolve paths against the workspace param", () => {
  const repo = tmpDir();
  fs.mkdirSync(path.join(repo, "ios"));
  const ctx = { cwd: repo, lease: null };
  const [inv] = OPS["xcode.build"].invocations({ scheme: "App", workspace: "ios", project: "App.xcodeproj", derivedDataPath: "dd" }, ctx);
  assert.equal(inv.cwd, path.join(repo, "ios"));
  assert.deepEqual(inv.args, ["-project", path.join(repo, "ios", "App.xcodeproj"), "-scheme", "App", "-derivedDataPath", path.join(repo, "ios", "dd"), "build"]);
  const [plain] = OPS["xcode.actions"].invocations({ scheme: "App", actions: ["clean", "build"] }, ctx);
  assert.equal(plain.cwd, repo);
});

test("build ops refuse a nonexistent workspace instead of walking up to a parent project", () => {
  const repo = tmpDir();
  touch(path.join(repo, "gradlew"));
  touch(path.join(repo, "MODULE.bazel"), 0o644);
  for (const [op, params] of [
    ["gradle.tasks", { tasks: ["build"], workspace: "does-not-exist" }],
    ["bazel.build", { targets: ["//..."], workspace: "does-not-exist" }],
    ["xcode.build", { scheme: "App", workspace: "does-not-exist" }],
  ]) {
    assert.throws(() => OPS[op].invocations(params, { cwd: repo, platform: "darwin", which: () => null }), (e) => e.code === "workspace_not_found", op);
  }
});

test("validateBatchPlan: wrong param types are reported, never thrown", () => {
  const r = validateBatchPlan({
    version: 1,
    steps: [
      { id: "a", op: "gradle.tasks", tasks: "assemble", claim: { platform: "android" } },
      { id: "b", op: "xcode.actions", scheme: "App", actions: "test" },
    ],
  });
  const codes = r.errors.map((e) => `${e.path}:${e.code}`);
  assert.ok(codes.includes("/steps/0/tasks:type"), codes.join(", "));
  assert.ok(codes.includes("/steps/1/actions:type"), codes.join(", "));
  assert.ok(!codes.some((c) => c.includes("claim_unused")), "no spurious claim errors on invalid params");
});

test("bazel.clean accepts the shared build params", () => {
  assert.deepEqual(validateOpParams("bazel.clean", { expunge: true, ramMb: 4096, buildOnly: true, brief: true, workspace: "." }).errors, []);
});

test("validateBatchPlan: claim version selectors accept the atc claim grammar", () => {
  for (const api of ["36", ">=35", "34..36", "android-35"]) {
    const r = validateBatchPlan({ version: 1, steps: [{ id: "i", op: "android.install", apk: "a.apk", claim: { platform: "android", api } }] });
    assert.deepEqual(r.errors, [], api);
  }
  const ios = validateBatchPlan({ version: 1, steps: [{ id: "i", op: "ios.install", app: "A.app", claim: { platform: "ios", os: ">=18.0" } }] });
  assert.deepEqual(ios.errors, []);
  const bad = validateBatchPlan({ version: 1, steps: [{ id: "i", op: "android.install", apk: "a.apk", claim: { platform: "android", api: ">=35;rm" } }] });
  assert.equal(bad.errors[0].code, "pattern_mismatch");
});

test("ios ops refuse physical leases (simctl is simulator-only)", () => {
  assert.throws(
    () => OPS["ios.launch"].invocations({ bundleId: "com.ex.App" }, { cwd: "/", lease: { serial: "00008120-000464CE2E44C01E", kind: "physical" } }),
    (e) => e.code === "simulator_only",
  );
});

test("xcode test actions refuse a physical iOS lease unless targeting macOS", () => {
  const physical = { cwd: "/", lease: { serial: "00008120-000464CE2E44C01E", kind: "physical" } };
  for (const [op, params] of [
    ["xcode.test", { scheme: "App" }],
    ["xcode.testWithoutBuilding", { scheme: "App", testDestination: "simulator" }],
    ["xcode.actions", { scheme: "App", actions: ["build", "test"] }],
  ]) {
    assert.throws(() => OPS[op].invocations(params, physical), (e) => e.code === "simulator_only", op);
  }
  assert.deepEqual(OPS["xcode.test"].invocations({ scheme: "App", testDestination: "macos" }, physical)[0].args.slice(-2), ["-destination", "platform=macOS"]);
  assert.equal(OPS["xcode.build"].invocations({ scheme: "App" }, physical).length, 1, "pure builds don't touch the lease");
});

test("validateBatchPlan: several session leases on the platform require an explicit claim", () => {
  const plan = { version: 1, steps: [{ id: "i", op: "android.install", apk: "a.apk" }] };
  const two = validateBatchPlan(plan, { sessionLeaseCount: () => 2 });
  assert.equal(two.errors[0].code, "claim_ambiguous");
  assert.deepEqual(validateBatchPlan(plan, { sessionLeaseCount: () => 1 }).errors, []);
  assert.equal(validateBatchPlan(plan, { sessionLeaseCount: () => 0 }).errors[0].code, "claim_required");
});

test("executable: gradle and bazel ops accept custom executable and record custom_executable override", () => {
  const root = tmpDir();
  touch(path.join(root, "MODULE.bazel"), 0o644);
  touch(path.join(root, "settings.gradle.kts"), 0o644);
  const bazelCmd = touch(path.join(root, "bazel.cmd"));
  const customGradle = touch(path.join(root, "tools", "my-gradlew"));
  const sub = path.join(root, "platform", "jewel");
  fs.mkdirSync(sub, { recursive: true });

  // From a subdirectory, ./bazel.cmd and bazel.cmd resolve against the Bazel workspace root
  for (const execVal of ["./bazel.cmd", "bazel.cmd"]) {
    const [inv] = OPS["bazel.build"].invocations({ targets: ["//platform/jewel/..."], executable: execVal }, { cwd: sub, platform: "darwin" });
    assert.equal(inv.cmd, bazelCmd);
    assert.equal(inv.cwd, root);
  }

  // External / nested custom Gradle executable still runs in the Gradle project root
  const [gInv] = OPS["gradle.tasks"].invocations({ tasks: ["assemble"], executable: "../tools/my-gradlew" }, { cwd: path.join(root, "platform"), platform: "darwin" });
  assert.equal(gInv.cmd, customGradle);
  assert.equal(gInv.cwd, root);

  // Validation records custom_executable in overridden without needing force: true
  for (const [opName, params] of [
    ["gradle.tasks", { tasks: ["assemble"], executable: "./gradlew-custom" }],
    ["bazel.build", { targets: ["//..."], executable: "./bazel.cmd" }],
    ["bazel.test", { targets: ["//..."], executable: "bazel.cmd" }],
    ["bazel.coverage", { targets: ["//..."], executable: "bazel.cmd" }],
    ["bazel.run", { target: "//a:b", timeoutSec: 30, executable: "bazel.cmd" }],
    ["bazel.series", { series: [{ command: "build", targets: ["//..."] }], executable: "bazel.cmd" }],
    ["bazel.clean", { expunge: true, executable: "bazel.cmd" }],
  ]) {
    const v = validateOpParams(opName, params);
    assert.deepEqual(v.errors, [], opName);
    assert.deepEqual(v.overridden, [{ path: "/executable", check: "custom_executable", value: params.executable }], opName);
  }

  // Missing custom executable fails clearly
  assert.throws(
    () => OPS["gradle.tasks"].invocations({ tasks: ["build"], executable: "./no-such-gradlew" }, { cwd: root, platform: "darwin" }),
    (e) => e instanceof OpError && e.code === "executable_not_found",
  );
  assert.throws(
    () => OPS["bazel.build"].invocations({ targets: ["//..."], executable: "./no-such-bazel" }, { cwd: root, platform: "darwin" }),
    (e) => e instanceof OpError && e.code === "executable_not_found",
  );
});

