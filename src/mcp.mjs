import readline from "node:readline";
import { cmdBatch, cmdClaim, cmdFree, cmdRenew, cmdSnapshot, cmdStatus, execDeps } from "./cli.mjs";
import { execOp } from "./exec.mjs";
import { GUIDE_TOPICS, cmdGuide } from "./guide.mjs";
import { listOps } from "./ops/catalog.mjs";
import { FEATURE_REQUEST_URL } from "./ops/patterns.mjs";
import { consumePendingMcpHookSession, withStateTransaction } from "./state.mjs";

const inflightMcpCalls = new Map();

function abortInflightMcpCalls() {
  for (const job of inflightMcpCalls.values()) {
    try {
      job.abortController.abort();
    } catch {
      // Ignore controllers that are already aborted
    }
  }
}

function abandonSessionQueue(stateDir, sessionId, options = {}) {
  if (!sessionId) return;
  try {
    withStateTransaction(
      stateDir,
      (state) => {
        const before = (state.queue || []).length;
        state.queue = (state.queue || []).filter((t) => t.sessionId !== sessionId);
        return { mutated: before !== (state.queue || []).length };
      },
      options,
    );
  } catch {
    // Best-effort: a later GC pass still expires tickets that stop heartbeating
  }
}

function mcpToolReply(id, res) {
  return {
    jsonrpc: "2.0",
    id,
    result: {
      isError: res.exitCode !== 0,
      content: [{ type: "text", text: JSON.stringify(res, null, 2) }],
    },
  };
}

function sleepAbortable(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      const err = new Error("Claim wait cancelled.");
      err.code = "ABORT_ERR";
      reject(err);
      return;
    }
    const timer = setTimeout(() => {
      if (signal && typeof signal.removeEventListener === "function") {
        signal.removeEventListener("abort", onAbort);
      }
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      const err = new Error("Claim wait cancelled.");
      err.code = "ABORT_ERR";
      reject(err);
    };
    if (signal && typeof signal.addEventListener === "function") {
      signal.addEventListener("abort", onAbort, { once: true });
    }
  });
}

async function runMcpClaim(stateDir, id, args, callOptions) {
  const waitSec = Number(args.waitSec ?? args.wait ?? 0) || 0;
  const flags = {
    ...args,
    ttl: args.ttlSec,
    wait: waitSec,
    reorderWindow: args.reorderWindowSec,
  };
  const ac = new AbortController();
  if (callOptions.signal?.aborted) {
    ac.abort();
  } else if (callOptions.signal && typeof callOptions.signal.addEventListener === "function") {
    callOptions.signal.addEventListener("abort", () => ac.abort(), { once: true });
  }
  inflightMcpCalls.set(id, {
    abortController: ac,
    stateDir,
    sessionId: callOptions.sessionId,
    callOptions,
  });
  const claimOpts = { ...callOptions, signal: ac.signal, yieldOnQueue: waitSec > 0 };
  const startedAtMs = Date.now();
  let retainedTicketTiming = null;
  try {
    while (!ac.signal.aborted) {
      const remainingMs = waitSec * 1000 - (Date.now() - startedAtMs);
      if (waitSec > 0 && remainingMs <= 0) {
        abandonSessionQueue(stateDir, callOptions.sessionId, callOptions);
        return mcpToolReply(id, cmdClaim(stateDir, { ...flags, wait: 0 }, callOptions));
      }
      const res = cmdClaim(
        stateDir,
        { ...flags, wait: waitSec > 0 ? Math.max(remainingMs / 1000, 0.001) : 0 },
        { ...claimOpts, retainedTicketTiming },
      );
      if (res.status !== "queued") {
        return mcpToolReply(id, res);
      }
      if (res.ticket) {
        retainedTicketTiming = {
          ticketId: res.ticket.ticketId,
          enqueuedAtMs: res.ticket.enqueuedAtMs,
          starvationDeadlineMs: res.ticket.starvationDeadlineMs,
          queueSeq: res.ticket.queueSeq,
        };
      }
      const hbMs = Math.max(100, Math.floor(((res.hbTimeoutSec || 10) * 1000) / 4));
      const sleepMs = Math.min(900 + Math.floor(Math.random() * 200), hbMs, Math.max(0, remainingMs));
      try {
        await sleepAbortable(sleepMs, ac.signal);
      } catch {
        break;
      }
    }
    abandonSessionQueue(stateDir, callOptions.sessionId, callOptions);
    return mcpToolReply(id, { exitCode: 1, error: "Claim wait cancelled." });
  } finally {
    inflightMcpCalls.delete(id);
  }
}

const OP_FAMILIES = ["gradle", "bazel", "xcode", "android", "ios"];

function describeParams(op) {
  return Object.entries(op.params)
    .map(([k, s]) => {
      let t = s.type;
      if (s.type === "enum" || s.type === "enum[]") t = `${s.type === "enum[]" ? "array of " : ""}${s.values.join("|")}`;
      if (s.type === "objectList") t = `array of {${Object.keys(s.item).join(", ")}}`;
      if (s.type === "map") t = "object of string values";
      return `${k}${s.required ? "" : "?"}: ${t}`;
    })
    .join("; ");
}

function opFamilyTool(system) {
  const ops = listOps(system);
  const verbs = ops.map((o) => o.name.slice(system.length + 1));
  return {
    name: `atc_${system}`,
    description:
      `Run an allowlisted ${system} operation through ATC (never a shell command). ` +
      `Operations: ${ops.map((o) => `${o.name.slice(system.length + 1)} {${describeParams(o)}}`).join(" | ")}. ` +
      `Invalid params are rejected with all problems listed. Missing something? ${FEATURE_REQUEST_URL}`,
    inputSchema: {
      type: "object",
      properties: {
        operation: { type: "string", enum: verbs, description: `One of: ${verbs.join(", ")}` },
        params: { type: "object", description: "Operation parameters (see tool description)." },
        claim: { type: "boolean", description: "Claim a device for the duration of a device-coupled build" },
        serial: { type: "string", description: "Use this leased Android serial" },
        udid: { type: "string", description: "Use this leased iOS simulator UDID" },
        waitSec: { type: "number", description: "Max seconds to wait for a build slot/device" },
        force: { type: "boolean", description: "Override forceable validation; requires reason. Never unlocks shell, unknown ops or extra args." },
        reason: { type: "string", description: "Why you take responsibility for a forced run" },
        session: { type: "string", description: "Optional explicit session ID override" },
      },
      required: ["operation"],
    },
  };
}

export const MCP_TOOLS = [
  {
    name: "atc_claim",
    description:
      "Claim an exclusive Android emulator, iOS Simulator, or physical device lease by hardware/OS profile, snapshot/wipe state, and host RAM/disk budget.",
    inputSchema: {
      type: "object",
      properties: {
        platform: { type: "string", enum: ["android", "ios"], description: "Target platform: android or ios" },
        ios: { type: "boolean", description: "Shorthand for platform: ios" },
        android: { type: "boolean", description: "Shorthand for platform: android" },
        type: { type: "string", description: "Form factor: phone, tablet, foldable, desktop, watch (alias: wear), xr, tv, automotive, resizable" },
        api: { type: "string", description: "Android API spec: e.g. 36, >=35, 34..36" },
        os: { type: "string", description: "OS version spec: e.g. 18.2, >=18.0, 17.5..18.2 (or Android API level)" },
        services: { type: "string", enum: ["play", "google_apis", "aosp"] },
        play: { type: "boolean", description: "Require Google Play Store (Android)" },
        abi: { type: "string" },
        avd: { type: "string", description: "Android AVD name or iOS Simulator name/UDID" },
        udid: { type: "string", description: "iOS Simulator or physical device UDID" },
        serial: { type: "string" },
        kind: { type: "string", enum: ["emulator", "physical", "any"] },
        createIfMissing: { type: "boolean" },
        snapshotLoad: { type: "string" },
        snapshotSaveOnFree: { type: "string" },
        wipeData: { type: "boolean" },
        cold: { type: "boolean" },
        resetApp: { type: "string" },
        headless: { type: "boolean" },
        force: { type: "boolean" },
        ttlSec: { type: "number" },
        waitSec: { type: "number" },
        reorderWindowSec: { type: "number" },
        reason: { type: "string" },
        session: { type: "string", description: "Optional explicit session ID override" },
      },
    },
  },
  {
    name: "atc_free",
    description: "Release an active device lease with optional snapshot-save, snapshot-load, or emulator/simulator shutdown.",
    inputSchema: {
      type: "object",
      properties: {
        target: { type: "string", description: "Lease ID, serial/UDID, or AVD/Simulator name (omit to free all leases owned by this session)" },
        platform: { type: "string", enum: ["android", "ios"], description: "Optional platform filter (android or ios) when freeing without target" },
        ios: { type: "boolean", description: "Shorthand for platform: ios" },
        android: { type: "boolean", description: "Shorthand for platform: android" },
        snapshotSave: { type: "string" },
        snapshotLoad: { type: "string" },
        stop: { type: "boolean" },
        force: { type: "boolean" },
        session: { type: "string", description: "Optional explicit session ID override" },
      },
    },
  },
  {
    name: "atc_renew",
    description: "Extend the TTL expiration of an active device lease.",
    inputSchema: {
      type: "object",
      properties: {
        target: { type: "string" },
        platform: { type: "string", enum: ["android", "ios"], description: "Optional platform filter (android or ios) when renewing in a dual-lease KMP session" },
        ios: { type: "boolean", description: "Shorthand for platform: ios" },
        android: { type: "boolean", description: "Shorthand for platform: android" },
        ttlSec: { type: "number" },
        session: { type: "string", description: "Optional explicit session ID override" },
      },
    },
  },
  {
    name: "atc_snapshot",
    description: "List, save, load, or delete QEMU or APFS Copy-on-Write snapshots on a leased emulator or iOS Simulator.",
    inputSchema: {
      type: "object",
      properties: {
        action: { type: "string", enum: ["list", "save", "load", "delete"] },
        name: { type: "string" },
        platform: { type: "string", enum: ["android", "ios"] },
        ios: { type: "boolean" },
        android: { type: "boolean" },
        avd: { type: "string" },
        udid: { type: "string" },
        serial: { type: "string" },
        force: { type: "boolean" },
        replace: { type: "boolean", description: "Replace the existing label on this store. Without it, an existing name fails and changes nothing." },
        keep: { type: "boolean", description: "Pin the saved snapshot. Pins are inside the byte budget." },
        session: { type: "string", description: "Optional explicit session ID override" },
      },
      required: ["action"],
    },
  },
  {
    name: "atc_status",
    description: "Inspect 3-tier fleet capacity (running, offline, creatable), host RAM/disk budget, active leases, and wait queue across Android and iOS.",
    inputSchema: {
      type: "object",
      properties: {
        platform: { type: "string", enum: ["android", "ios"] },
        ios: { type: "boolean" },
        android: { type: "boolean" },
        type: { type: "string" },
        api: { type: "string" },
        os: { type: "string" },
        services: { type: "string" },
        play: { type: "boolean" },
      },
    },
  },
  {
    name: "atc_guide",
    description:
      "Read built-in Agent Traffic Control (atc) guides on workflow, profile matching, snapshots, multi-agent coordination, and troubleshooting traps.",
    inputSchema: {
      type: "object",
      properties: {
        topic: {
          type: "string",
          enum: [...GUIDE_TOPICS],
          description: "Guide topic: workflow (default), profiles, snapshots, multi-agent, or traps",
        },
      },
    },
  },
  ...OP_FAMILIES.map(opFamilyTool),
  {
    name: "atc_batch",
    description:
      "Run a JSON plan (DAG) of typed ATC operations: {version: 1, steps: [{id, op, ...params, dependsOn?, cwd?, env?, claim?, timeoutSec?, continueOnError?, force?}]}. " +
      'Use claim: {platform, ...profile} to claim a device for a step and claim: {reuse: "<stepId>"} to reuse it downstream. ' +
      "The whole plan is validated before anything runs. Set validate: true for a dry run that returns exact invocations.",
    inputSchema: {
      type: "object",
      properties: {
        plan: { type: "object", description: "The batch plan" },
        validate: { type: "boolean", description: "Validate and show invocations without running" },
        session: { type: "string", description: "Optional explicit session ID override" },
      },
      required: ["plan"],
    },
  },
];

const EXEC_TOOL_NAMES = new Set([...OP_FAMILIES.map((s) => `atc_${s}`), "atc_batch"]);

async function handleExecTool(stateDir, id, toolName, args, callOptions) {
  let res;
  const opts = { ...callOptions, json: true, stdio: undefined };
  if (toolName === "atc_batch") {
    res = await cmdBatch(stateDir, { session: callOptions.sessionId, json: true, validate: Boolean(args.validate) }, { ...opts, plan: args.plan });
  } else {
    const system = toolName.slice("atc_".length);
    const flags = { json: true, session: args.session || callOptions.sessionId };
    for (const k of ["claim", "serial", "udid", "force", "reason"]) if (args[k] !== undefined) flags[k] = args[k];
    if (args.waitSec !== undefined) flags.wait = String(args.waitSec);
    res = await execOp(
      stateDir,
      { op: `${system}.${args.operation}`, params: args.params && typeof args.params === "object" ? args.params : {}, flags },
      execDeps(stateDir, { ...opts, flags: { session: flags.session } }),
      opts,
    );
  }
  return {
    jsonrpc: "2.0",
    id,
    result: {
      isError: res.exitCode !== 0,
      content: [{ type: "text", text: JSON.stringify(res, null, 2) }],
    },
  };
}

function resolveMcpCallOptions(sessionOptions = {}, toolArgs = {}) {
  const hostAgentPid = sessionOptions.ppid ?? process.ppid;
  const mcpPid = sessionOptions.pid ?? process.pid;
  const baseEnv = sessionOptions.env || process.env;
  const argSession =
    typeof toolArgs?.session === "string" && toolArgs.session.trim()
      ? toolArgs.session.trim()
      : typeof toolArgs?.role === "string" && toolArgs.role.trim()
        ? toolArgs.role.trim()
        : null;
  const explicitSession =
    argSession ||
    sessionOptions.sessionId ||
    sessionOptions.flags?.session ||
    sessionOptions.flags?.role ||
    null;
  const explicitAnchorPid =
    sessionOptions.anchorPid ?? sessionOptions.flags?.anchorPid ?? null;
  const ambientSessionId =
    explicitSession ||
    baseEnv.ATC_SESSION_ID ||
    baseEnv.CODEX_SESSION_ID ||
    baseEnv.PI_SESSION_ID ||
    baseEnv.CURSOR_TRACE_ID ||
    baseEnv.CURSOR_SESSION_ID ||
    baseEnv.ANTIGRAVITY_CONVERSATION_ID ||
    baseEnv.GEMINI_SESSION_ID ||
    baseEnv.CLAUDE_SESSION_ID ||
    baseEnv.COPILOT_SESSION_ID ||
    baseEnv.GITHUB_COPILOT_SESSION_ID ||
    baseEnv.CONVERSATION_ID ||
    null;
  const fallbackSessionId = `mcp-${mcpPid}`;
  const defaultSessionId = ambientSessionId || fallbackSessionId;
  const mcpEnv = {
    ...baseEnv,
    ATC_MCP_DEFAULT_SESSION_ID: fallbackSessionId,
    ATC_ANCHOR_PID:
      explicitAnchorPid !== null && explicitAnchorPid !== undefined
        ? String(explicitAnchorPid)
        : baseEnv.ATC_ANCHOR_PID || String(mcpPid),
  };
  if (ambientSessionId) {
    mcpEnv.ATC_SESSION_ID = ambientSessionId;
  } else {
    delete mcpEnv.ATC_SESSION_ID;
  }
  return {
    ...sessionOptions,
    sessionId: defaultSessionId,
    hasExplicitOrAmbientSession: Boolean(ambientSessionId),
    anchorPid: explicitAnchorPid,
    env: mcpEnv,
    ppid: hostAgentPid,
  };
}

export function handleMcpRequest(stateDir, msg, sessionOptions = {}) {
  if (!msg || typeof msg !== "object") return null;
  const { id, method, params } = msg;
  const rawArgs =
    params?.arguments && typeof params.arguments === "object" ? params.arguments : {};
  let args = rawArgs;
  let callOptions = resolveMcpCallOptions(sessionOptions, args);

  if (method === "initialize") {
    return {
      jsonrpc: "2.0",
      id,
      result: {
        protocolVersion: "2024-11-05",
        capabilities: { tools: {} },
        serverInfo: {
          name: "android-traffic-control",
          version: "3.6.1",
        },
      },
    };
  }

  if (method === "notifications/initialized") {
    return null;
  }

  if (method === "notifications/cancelled") {
    const requestId = params?.requestId;
    const job = inflightMcpCalls.get(requestId);
    if (job) {
      job.abortController.abort();
      abandonSessionQueue(job.stateDir, job.sessionId, job.callOptions);
    }
    return null;
  }

  if (method === "tools/list") {
    return {
      jsonrpc: "2.0",
      id,
      result: { tools: MCP_TOOLS },
    };
  }

  if (method === "tools/call") {
    const toolName = params?.name;
    if (
      toolName === "atc_claim" ||
      toolName === "atc_free" ||
      toolName === "atc_renew" ||
      toolName === "atc_snapshot" ||
      toolName === "atc_status" ||
      toolName === "atc_guide" ||
      EXEC_TOOL_NAMES.has(toolName)
    ) {
      const pendingHook = consumePendingMcpHookSession(stateDir, {
        ...callOptions,
        toolName,
        args,
        ppid: callOptions.ppid,
        cwd: callOptions.cwd || process.cwd(),
        ancestorPids: callOptions.ancestorPids,
        explicitSession: callOptions.hasExplicitOrAmbientSession ? callOptions.sessionId : null,
      });
      if (
        pendingHook?.error &&
        (toolName === "atc_claim" ||
          toolName === "atc_free" ||
          toolName === "atc_renew" ||
          toolName === "atc_snapshot" ||
          EXEC_TOOL_NAMES.has(toolName))
      ) {
        const errRes = {
          exitCode: 1,
          code: "AmbiguousSessionError",
          error: pendingHook.error,
        };
        return {
          jsonrpc: "2.0",
          id,
          result: {
            isError: true,
            content: [{ type: "text", text: JSON.stringify(errRes, null, 2) }],
          },
        };
      }
      if (pendingHook?.sessionId && !args.session && !args.role) {
        args = { ...args, session: pendingHook.sessionId };
        callOptions = resolveMcpCallOptions(sessionOptions, args);
      }
    }

    let res;
    if (EXEC_TOOL_NAMES.has(toolName)) {
      // Async: returns a Promise resolved by startMcpServer.
      return handleExecTool(stateDir, id, toolName, args, callOptions);
    }
    if (toolName === "atc_claim") {
      const waitSec = Number(args.waitSec ?? args.wait ?? 0) || 0;
      if (waitSec > 0 || sessionOptions.signal) {
        return runMcpClaim(stateDir, id, args, callOptions);
      }
      res = cmdClaim(
        stateDir,
        {
          ...args,
          ttl: args.ttlSec,
          wait: args.waitSec ?? 0,
          reorderWindow: args.reorderWindowSec,
        },
        callOptions,
      );
    } else if (toolName === "atc_free") {
      res = cmdFree(stateDir, args.target || null, args, callOptions);
    } else if (toolName === "atc_renew") {
      res = cmdRenew(
        stateDir,
        args.target || null,
        { ...args, ttl: args.ttlSec },
        callOptions,
      );
    } else if (toolName === "atc_snapshot") {
      res = cmdSnapshot(stateDir, args.action, args.name || null, args, callOptions);
    } else if (toolName === "atc_status") {
      res = cmdStatus(stateDir, args, callOptions);
    } else if (toolName === "atc_guide") {
      res = cmdGuide(args.topic || "workflow");
    } else {
      return {
        jsonrpc: "2.0",
        id,
        error: { code: -32601, message: `Unknown tool: ${toolName}` },
      };
    }

    const isError = res.exitCode !== 0;
    return {
      jsonrpc: "2.0",
      id,
      result: {
        isError,
        content: [
          {
            type: "text",
            text: JSON.stringify(res, null, 2),
          },
        ],
      },
    };
  }

  if (id !== undefined) {
    return {
      jsonrpc: "2.0",
      id,
      error: { code: -32601, message: `Method not found: ${method}` },
    };
  }
  return null;
}

export function startMcpServer(stateDir, sessionOptions = {}) {
  const serverOptions = resolveMcpCallOptions(sessionOptions);
  return new Promise((resolve) => {
    const rl = readline.createInterface({
      input: sessionOptions.stdin || process.stdin,
      terminal: false,
    });
    rl.on("line", async (line) => {
      if (!line.trim()) return;
      let msg;
      try {
        msg = JSON.parse(line);
      } catch {
        // Ignore malformed JSON-RPC lines
        return;
      }
      try {
        const reply = await handleMcpRequest(stateDir, msg, sessionOptions);
        if (reply) {
          (sessionOptions.stdout || process.stdout).write(JSON.stringify(reply) + "\n");
        }
      } catch (err) {
        if (msg && msg.id !== undefined) {
          (sessionOptions.stdout || process.stdout).write(
            JSON.stringify({
              jsonrpc: "2.0",
              id: msg.id,
              error: {
                code: -32603,
                message: err?.message || "Internal MCP error",
              },
            }) + "\n",
          );
        }
      }
    });
    rl.on("close", () => {
      abortInflightMcpCalls();
      try {
        cmdFree(
          stateDir,
          null,
          serverOptions.sessionId ? { session: serverOptions.sessionId } : {},
          serverOptions,
        );
      } catch {
        // Best-effort lease cleanup on MCP transport close
      }
      resolve();
    });
  });
}
