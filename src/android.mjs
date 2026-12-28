import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { computeUnaccountedBuildRamMb } from "./build.mjs";
import { runCommandSync } from "./spawn.mjs";
import { DEFAULT_CONFIG, avdHasRuntimeLockFiles, normalizeApiLevel } from "./state.mjs";

export class ResourceError extends Error {
  constructor(exitCode, message) {
    super(message);
    this.name = "ResourceError";
    this.exitCode = exitCode;
  }
}

export function parseSizeMb(val, fallbackMb, defaultUnit = "M") {
  if (val === undefined || val === null || val === "") return fallbackMb;
  const s = String(val).trim().toUpperCase();
  const m = s.match(/^(\d+(?:\.\d+)?)\s*(B|K|KB|M|MB|G|GB)?$/);
  if (!m) return fallbackMb;
  const num = Number(m[1]);
  if (num === 0) return 0;
  const unit = m[2] || defaultUnit.toUpperCase();
  if (unit.startsWith("G")) return Math.round(num * 1024);
  if (unit.startsWith("K")) return Math.max(1, Math.round(num / 1024));
  if (unit === "B") return Math.max(1, Math.round(num / (1024 * 1024)));
  return Math.round(num);
}

export function parseIniFile(content) {
  const map = {};
  for (const rawLine of String(content).split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#") || line.startsWith(";")) continue;
    const eqIdx = line.indexOf("=");
    if (eqIdx === -1) continue;
    const key = line.slice(0, eqIdx).trim();
    const val = line.slice(eqIdx + 1).trim();
    map[key] = val;
  }
  return map;
}

export function inferDeviceType(deviceName = "", sysDir = "", tagId = "") {
  const combined = `${deviceName} ${sysDir} ${tagId}`.toLowerCase();
  if (combined.includes("xr") || combined.includes("glasses")) return "xr";
  if (
    combined.includes("wear") ||
    /(?:^|[\s,/_\\-])watch(?:$|[\s,/_\\-])/.test(combined)
  ) {
    return "watch";
  }
  if (combined.includes("tv") || combined.includes("atv")) return "tv";
  if (/(?:^|[\s,/_\\-])(automotive|auto|car)(?:$|[\s,/_\\-])/.test(combined)) {
    return "automotive";
  }
  if (combined.includes("desktop")) return "desktop";
  if (combined.includes("fold")) return "foldable";
  if (combined.includes("tablet") || combined.includes("pixel_c")) return "tablet";
  if (combined.includes("resizable")) return "resizable";
  return "phone";
}

export function inferServices(playStoreEnabled, sysDir = "", tagId = "") {
  const isPlay =
    String(playStoreEnabled).toLowerCase() === "true" ||
    String(playStoreEnabled) === "1" ||
    sysDir.toLowerCase().includes("playstore") ||
    tagId.toLowerCase().includes("playstore") ||
    tagId.toLowerCase().includes("wear-signed");
  if (isPlay) {
    return { services: "play", playStore: true };
  }
  if (sysDir.toLowerCase().includes("google_apis") || tagId.toLowerCase().includes("google_apis")) {
    return { services: "google_apis", playStore: false };
  }
  return { services: "aosp", playStore: false };
}

export function resolveAvdHome(env = process.env) {
  if (env.ANDROID_AVD_HOME) return env.ANDROID_AVD_HOME;
  if (env.ANDROID_USER_HOME) return path.join(env.ANDROID_USER_HOME, "avd");
  if (env.ANDROID_EMULATOR_HOME) return path.join(env.ANDROID_EMULATOR_HOME, "avd");
  if (env.ANDROID_PREFS_ROOT) return path.join(env.ANDROID_PREFS_ROOT, ".android", "avd");
  if (env.ANDROID_SDK_HOME) return path.join(env.ANDROID_SDK_HOME, ".android", "avd");
  return path.join(os.homedir(), ".android", "avd");
}

export function readLocalAvdMetadata(
  avdId,
  avdHome = resolveAvdHome(),
  cfg = DEFAULT_CONFIG,
  livenessCheck = undefined,
) {
  const iniPath = path.join(avdHome, `${avdId}.ini`);
  let avdPath = path.join(avdHome, `${avdId}.avd`);
  let targetApi = null;

  if (fs.existsSync(iniPath)) {
    try {
      const rootIni = parseIniFile(fs.readFileSync(iniPath, "utf8"));
      if (rootIni.path && (fs.existsSync(rootIni.path) || !fs.existsSync(avdPath))) {
        avdPath = rootIni.path;
      } else if (rootIni["path.rel"] && !fs.existsSync(avdPath)) {
        avdPath = path.resolve(avdHome, rootIni["path.rel"]);
      }
      if (rootIni.target) {
        targetApi = normalizeApiLevel(rootIni.target);
      }
    } catch {
      // Fallback to default .avd path
    }
  }

  const configPath = path.join(avdPath, "config.ini");
  let configIni = {};
  if (fs.existsSync(configPath)) {
    try {
      configIni = parseIniFile(fs.readFileSync(configPath, "utf8"));
    } catch {
      // Ignore parse error
    }
  }

  const sysDir = configIni["image.sysdir.1"] || "";
  const sdkRoot = resolveSdkRoot();
  const sysImagesRoot = sdkRoot ? path.join(sdkRoot, "system-images") : null;
  const systemImagePresent =
    !sysDir || !sysImagesRoot || !fs.existsSync(sysImagesRoot)
      ? true
      : fs.existsSync(path.join(sdkRoot, sysDir));
  const apiMatch = sysDir.match(/android-(\d+)/i);
  const apiLevel = apiMatch ? `android-${apiMatch[1]}` : targetApi || "unknown";
  const tagId = configIni["tag.id"] || "";
  const deviceName = configIni["hw.device.name"] || avdId;
  const deviceType = inferDeviceType(deviceName, sysDir, tagId);
  const { services, playStore } = inferServices(configIni["PlayStore.enabled"], sysDir, tagId);
  const abi = configIni["abi.type"] || "arm64-v8a";
  const ramSizeMb = parseSizeMb(configIni["hw.ramSize"], 2048);
  const cpuCores = Number(configIni["hw.cpu.ncore"]) || 4;
  const dataPartitionMb = parseSizeMb(configIni["disk.dataPartition.size"], 6144, "B");
  const sdcardMb = parseSizeMb(configIni["sdcard.size"], 512, "B");
  const dataDiskMb = dataPartitionMb + sdcardMb;
  const requiredRamMb = ramSizeMb + (cfg.qemuOverheadRamMb ?? 1024);
  const diskInfo = readDiskVolumeInfo(avdPath, avdHome);

  let snapshots = [];
  const snapDir = path.join(avdPath, "snapshots");
  if (fs.existsSync(snapDir)) {
    try {
      snapshots = fs
        .readdirSync(snapDir, { withFileTypes: true })
        .filter((d) => d.isDirectory())
        .map((d) => d.name)
        .sort();
    } catch {
      // Ignore snapshot read error
    }
  }

  return {
    platform: "android",
    avd: avdId,
    avdPath,
    exists: fs.existsSync(avdPath) || fs.existsSync(iniPath),
    systemImagePresent,
    hasLockFiles: avdHasRuntimeLockFiles(avdId, avdHome, livenessCheck),
    profile: {
      deviceType,
      deviceName,
      apiLevel,
      services,
      playStore,
      abi,
    },
    ramSizeMb,
    requiredRamMb,
    cpuCores,
    dataDiskMb,
    freeDiskMb: diskInfo.freeDiskMb,
    fsDev: diskInfo.fsDev,
    snapshots,
  };
}

export function wipeAvdUserData(
  avdId,
  avdHome = resolveAvdHome(),
  cfg = DEFAULT_CONFIG,
  livenessCheck = undefined,
) {
  const meta = readLocalAvdMetadata(avdId, avdHome, cfg, livenessCheck);
  const avdPath = meta.avdPath;
  if (!avdPath || !fs.existsSync(avdPath)) {
    return;
  }
  if (avdHasRuntimeLockFiles(avdId, avdHome, livenessCheck)) {
    throw new Error(
      `Cannot wipe AVD ${avdId}: emulator runtime lock files are still present in ${avdPath}`,
    );
  }
  const filesToRemove = [
    "userdata-qemu.img",
    "userdata-qemu.img.qcow2",
    "cache.img",
    "cache.img.qcow2",
    "encryptionkey.img",
    "encryptionkey.img.qcow2",
  ];
  for (const name of filesToRemove) {
    fs.rmSync(path.join(avdPath, name), { force: true });
  }
  fs.rmSync(path.join(avdPath, "snapshots", "default_boot"), { recursive: true, force: true });
}

export function parseAdbDevicesOutput(stdout) {
  const results = [];
  const lines = String(stdout).split(/\r?\n/);
  for (const raw of lines) {
    const line = raw.trim();
    if (!line || line.startsWith("List of devices")) continue;
    const parts = line.split(/\s+/);
    if (parts.length < 2) continue;
    const [serial, state] = parts;
    if (state !== "device") continue;
    const isEmulator = /^emulator-\d+$/.test(serial);
    results.push({
      serial,
      kind: isEmulator ? "emulator" : "physical",
    });
  }
  return results;
}

export function parseAdbGetpropOutput(stdout) {
  const props = {};
  for (const rawLine of String(stdout || "").split(/\r?\n/)) {
    const m = rawLine.trim().match(/^\[([^\]]+)\]:\s*\[(.*)\]$/);
    if (m) {
      props[m[1].trim()] = m[2].trim();
    }
  }
  return props;
}

export function parseAndroidEmulatorListOutput(stdout) {
  const avds = [];
  const lines = String(stdout).split(/\r?\n/);
  let hasLongHeader = false;
  for (const raw of lines) {
    const line = raw.trim();
    if (/^AVD\s+ID\s+AVD\s+NAME\b/i.test(line)) {
      hasLongHeader = true;
      continue;
    }
    if (
      !line ||
      /^AVD(?:\s+(?:ID|NAME))*\s+(?:AVD\s+NAME\s+)?(?:API(?:\s+LEVEL)?|STATUS|STATE|SERIAL)\b/i.test(line) ||
      /^AVD(?:\s+(?:ID|NAME))?$/i.test(line) ||
      line.startsWith("---") ||
      line.startsWith("No ")
    ) {
      continue;
    }
    const tokens = line.split(/\s+/).filter(Boolean);
    if (
      /^\s+/.test(raw) &&
      avds.length > 0 &&
      /^(online|offline)$/i.test(tokens[0] || "")
    ) {
      const prev = avds[avds.length - 1];
      prev.online = tokens[0].toLowerCase() === "online";
      const serialMatch = line.match(/\b(emulator-\d+)\b/);
      if (serialMatch) {
        prev.serial = serialMatch[1];
      }
      continue;
    }
    if (tokens.length === 1 && /^[A-Za-z0-9._-]+$/.test(tokens[0])) {
      avds.push({ avd: tokens[0], online: false, serial: null, apiLevel: null });
      continue;
    }
    if (tokens.length >= 2) {
      let avd = tokens[0];
      const secondIsApiOrStatus =
        /^(?:online|offline|android-[A-Za-z0-9._-]+|\d{2})$/i.test(tokens[1] || "");
      if (
        hasLongHeader &&
        secondIsApiOrStatus &&
        avd.length % 2 === 0 &&
        avd.length >= 50
      ) {
        const half = avd.length / 2;
        if (avd.slice(0, half) === avd.slice(half)) {
          avd = avd.slice(0, half);
        }
      }
      const secondLast =
        tokens.length >= 4 ? tokens[tokens.length - 2].toLowerCase() : "";
      const second = tokens[1].toLowerCase();
      let statusToken = second;
      if (secondLast === "online" || secondLast === "offline") {
        statusToken = secondLast;
      } else if (second !== "online" && second !== "offline") {
        for (let i = tokens.length - 1; i >= 1; i--) {
          const t = tokens[i].toLowerCase();
          if (t === "online" || t === "offline") {
            statusToken = t;
            break;
          }
        }
      }
      const online = statusToken === "online";
      const restOfLine = tokens.slice(1).join(" ");
      const serialMatch = restOfLine.match(/\b(emulator-\d+)\b/);
      const apiMatch =
        restOfLine.match(/\b(?:android-)?(\d{2})\b/i) || line.match(/\b(?:android-)?(\d{2})\b/i);
      avds.push({
        avd,
        online,
        serial: serialMatch ? serialMatch[1] : null,
        apiLevel: apiMatch ? `android-${apiMatch[1]}` : null,
      });
    }
  }
  return avds;
}

export function resolveSdkRoot(env = process.env) {
  if (env.ANDROID_HOME) return env.ANDROID_HOME;
  if (env.ANDROID_SDK_ROOT) return env.ANDROID_SDK_ROOT;
  if (process.platform === "darwin") {
    return path.join(os.homedir(), "Library", "Android", "sdk");
  }
  if (process.platform === "win32") {
    const localAppData = env.LOCALAPPDATA || path.join(os.homedir(), "AppData", "Local");
    return path.join(localAppData, "Android", "Sdk");
  }
  return path.join(os.homedir(), "Android", "Sdk");
}

export function readInstalledSystemImages(sdkRoot = resolveSdkRoot()) {
  const images = [];
  if (!sdkRoot) return images;
  const sysImagesDir = path.join(sdkRoot, "system-images");
  if (!fs.existsSync(sysImagesDir)) return images;
  try {
    for (const apiDir of fs.readdirSync(sysImagesDir, { withFileTypes: true })) {
      if (!apiDir.isDirectory()) continue;
      const apiMatch = apiDir.name.match(/android-(\d+)/i);
      const apiLevel = apiMatch ? `android-${apiMatch[1]}` : apiDir.name;
      const apiPath = path.join(sysImagesDir, apiDir.name);
      for (const tagDir of fs.readdirSync(apiPath, { withFileTypes: true })) {
        if (!tagDir.isDirectory()) continue;
        const tagId = tagDir.name;
        const tagPath = path.join(apiPath, tagId);
        for (const abiDir of fs.readdirSync(tagPath, { withFileTypes: true })) {
          if (!abiDir.isDirectory()) continue;
          const abi = abiDir.name.toLowerCase();
          const sysDirRel = `system-images/${apiDir.name}/${tagId}/${abiDir.name}/`;
          const { services, playStore } = inferServices(false, sysDirRel, tagId);
          images.push({
            apiLevel,
            tagId,
            services,
            playStore,
            abi,
          });
        }
      }
    }
  } catch {
    // Ignore unreadable system-images directory
  }
  return images;
}

export function parseCreatableProfilesOutput(stdout) {
  const profiles = [];
  const lines = String(stdout).split(/\r?\n/);
  for (const raw of lines) {
    const line = raw.trim();
    if (
      !line ||
      line.startsWith("Profile") ||
      line.startsWith("Device") ||
      line.startsWith("ID") ||
      line.startsWith("---") ||
      line.startsWith("No ")
    ) {
      continue;
    }
    const cols = line
      .split(/\s{2,}|\s+/)
      .map((c) => c.trim())
      .filter(Boolean);
    const deviceName = cols[0];
    if (!deviceName || !/^[A-Za-z0-9._-]+$/.test(deviceName)) continue;

    const apiMatch = line.match(/\b(?:android-)?(\d{2})\b/i);
    const apiLevel = apiMatch ? `android-${apiMatch[1]}` : null;
    const abiMatch = line.match(/\b(arm64-v8a|x86_64|x86|armeabi-v7a)\b/i);
    const abi = abiMatch ? abiMatch[1].toLowerCase() : null;
    const hasServiceToken = /\b(playstore|play|google_apis|aosp|wear-signed)\b/i.test(line);
    const { services, playStore } = hasServiceToken
      ? inferServices(line.toLowerCase().includes("play"), line, line)
      : { services: null, playStore: null };
    const deviceType = inferDeviceType(deviceName, line, line);

    profiles.push({
      platform: "android",
      kind: "emulator",
      deviceName,
      profile: {
        deviceType,
        deviceName,
        apiLevel,
        services,
        playStore,
        abi,
      },
    });
  }
  return profiles;
}

function resolveExistingDiskTarget(targetPath, fallbackDir = os.homedir()) {
  let cur = targetPath ? path.resolve(String(targetPath)) : "";
  while (cur) {
    if (fs.existsSync(cur)) {
      return cur;
    }
    const parent = path.dirname(cur);
    if (!parent || parent === cur) break;
    cur = parent;
  }
  if (fallbackDir && fs.existsSync(fallbackDir)) {
    return fallbackDir;
  }
  return os.homedir();
}

export function readDiskVolumeInfo(targetPath = resolveAvdHome(), fallbackDir = os.homedir()) {
  let freeDiskMb = 16384;
  let fsDev = null;
  try {
    const targetDir = resolveExistingDiskTarget(targetPath, fallbackDir);
    const stat = fs.statfsSync(targetDir);
    freeDiskMb = Math.round((Number(stat.bavail) * Number(stat.bsize)) / (1024 * 1024));
    const dirStat = fs.statSync(targetDir);
    if (dirStat && (typeof dirStat.dev === "number" || typeof dirStat.dev === "bigint")) {
      fsDev = String(dirStat.dev);
    }
  } catch {
    // Fallback
  }
  return { freeDiskMb, fsDev };
}

export function readFreeDiskMb(avdHome = resolveAvdHome()) {
  return readDiskVolumeInfo(avdHome).freeDiskMb;
}

export function readHostResources(avdHome = resolveAvdHome()) {
  const totalRamMb = Math.round(os.totalmem() / (1024 * 1024));
  let availableRamMb = Math.round(os.freemem() / (1024 * 1024));

  if (process.platform === "linux" && fs.existsSync("/proc/meminfo")) {
    try {
      const meminfo = fs.readFileSync("/proc/meminfo", "utf8");
      const m = meminfo.match(/MemAvailable:\s+(\d+)\s+kB/i);
      if (m) {
        availableRamMb = Math.round(Number(m[1]) / 1024);
      }
    } catch {
      // Fallback to os.freemem()
    }
  } else if (process.platform === "darwin") {
    try {
      const vm = runCommandSync("vm_stat", [], { timeoutMs: 2000 });
      if (vm.status === 0 && vm.stdout) {
        const pageSizeMatch = vm.stdout.match(/page size of (\d+) bytes/i);
        const pageSize = pageSizeMatch ? Number(pageSizeMatch[1]) : 16384;
        const readPages = (label) => {
          const m = vm.stdout.match(new RegExp(`${label}:\\s+(\\d+)`, "i"));
          return m ? Number(m[1]) : 0;
        };
        const reclaimablePages =
          readPages("Pages free") +
          readPages("Pages inactive") +
          readPages("Pages speculative") +
          readPages("Pages purgeable");
        if (reclaimablePages > 0) {
          availableRamMb = Math.round((reclaimablePages * pageSize) / (1024 * 1024));
        }
      }
    } catch {
      // Fallback to os.freemem()
    }
  }

  const diskInfo = readDiskVolumeInfo(avdHome);
  return {
    totalRamMb,
    availableRamMb,
    freeDiskMb: diskInfo.freeDiskMb,
    fsDev: diskInfo.fsDev,
    cpuCores: os.availableParallelism(),
    sampledAtMs: Date.now(),
  };
}

export function checkResourceAdmission(
  candidate,
  host,
  state,
  inventory,
  { replacingAvd = null, wipeOrCreate = false, force = false, now = Date.now() } = {},
) {
  if (force) return { ok: true };
  const cfg = state.config || DEFAULT_CONFIG;
  const candidatePlatform = candidate.platform || "android";
  const overheadMb =
    candidatePlatform === "ios"
      ? (cfg.simOverheadRamMb ?? 1280)
      : (cfg.qemuOverheadRamMb ?? 1024);
  const neededRamMb =
    candidatePlatform === "ios"
      ? candidate.requiredRamMb || overheadMb
      : typeof candidate.ramSizeMb === "number" && candidate.ramSizeMb > 0
        ? candidate.ramSizeMb + overheadMb
        : candidate.requiredRamMb || 2048 + overheadMb;
  const neededDiskMb = wipeOrCreate
    ? candidate.dataDiskMb || (candidatePlatform === "ios" ? 2048 : 6656)
    : candidate.ramSizeMb || (candidatePlatform === "ios" ? 1024 : 2048);

  const candidateDiskInfo =
    typeof candidate.freeDiskMb === "number"
      ? { freeDiskMb: candidate.freeDiskMb, fsDev: candidate.fsDev ?? host?.fsDev ?? null }
      : candidate.avdPath
        ? readDiskVolumeInfo(candidate.avdPath, inventory?.avdHome || resolveAvdHome())
        : { freeDiskMb: host?.freeDiskMb ?? 16384, fsDev: candidate.fsDev ?? host?.fsDev ?? null };
  const candidateFsKey = candidateDiskInfo.fsDev || candidate.avdPath || "default";

  const onlineAvds = new Set();
  for (const d of inventory?.running || []) {
    if (d.kind === "emulator") {
      if (d.avd) onlineAvds.add(d.avd);
      if (d.udid) onlineAvds.add(d.udid);
      if (d.deviceKey) onlineAvds.add(d.deviceKey);
    }
  }
  let unaccountedRamMb = 0;
  let unaccountedDiskMb = 0;
  for (const lease of Object.values(state.leases || {})) {
    if (lease.kind !== "emulator") continue;
    if (
      (candidate.deviceKey && lease.deviceKey === candidate.deviceKey) ||
      (candidate.avd && lease.avd === candidate.avd && (lease.platform || "android") === candidatePlatform)
    ) {
      continue;
    }
    const leaseOnline =
      (lease.avd && onlineAvds.has(lease.avd)) ||
      (lease.udid && onlineAvds.has(lease.udid)) ||
      (lease.deviceKey && onlineAvds.has(lease.deviceKey));
    const isStarting = lease.state === "starting" && !leaseOnline;
    const isRecentlyActivated =
      lease.state === "active" &&
      lease.firstSeenOfflineAtMs == null &&
      !leaseOnline &&
      typeof lease.activatedAtMs === "number" &&
      now - lease.activatedAtMs < 30_000;
    const leaseOverheadMb =
      (lease.platform || "android") === "ios"
        ? (cfg.simOverheadRamMb ?? 1280)
        : (cfg.qemuOverheadRamMb ?? 1024);
    if (isStarting || isRecentlyActivated) {
      unaccountedRamMb +=
        lease.requiredRamMb ||
        ((lease.platform || "android") === "ios" ? leaseOverheadMb : 2048 + leaseOverheadMb);
    }
    const leaseFsKey = lease.fsDev || host?.fsDev || lease.avdPath || "default";
    if (leaseFsKey === candidateFsKey) {
      if (
        (isStarting || lease.state === "stopping") &&
        typeof lease.requiredDiskMb === "number" &&
        lease.requiredDiskMb > 0
      ) {
        unaccountedDiskMb += lease.requiredDiskMb;
      } else if (
        typeof lease.pendingSnapshotDiskMb === "number" &&
        lease.pendingSnapshotDiskMb > 0
      ) {
        unaccountedDiskMb += lease.pendingSnapshotDiskMb;
      }
    }
  }

  const replacingOverheadMb =
    replacingAvd && (replacingAvd.platform || "android") === "ios"
      ? (cfg.simOverheadRamMb ?? 1280)
      : (cfg.qemuOverheadRamMb ?? 1024);
  const replacingCreditMb = replacingAvd
    ? (replacingAvd.platform || "android") === "ios"
      ? replacingAvd.requiredRamMb || replacingOverheadMb
      : typeof replacingAvd.ramSizeMb === "number" && replacingAvd.ramSizeMb > 0
        ? replacingAvd.ramSizeMb + replacingOverheadMb
        : replacingAvd.requiredRamMb || 2048 + replacingOverheadMb
    : 0;
  unaccountedRamMb += computeUnaccountedBuildRamMb(state, host?.sampledAtMs, now);
  const projectedAvailableRamMb =
    (host.availableRamMb ?? 4096) + replacingCreditMb - unaccountedRamMb;

  const targetLabel =
    candidatePlatform === "ios"
      ? `Simulator "${candidate.avd || candidate.udid}"`
      : `AVD "${candidate.avd}"`;

  if (projectedAvailableRamMb < neededRamMb + (cfg.minFreeRamMb ?? 2048)) {
    throw new ResourceError(
      5,
      `Insufficient host RAM for ${targetLabel}: needs ${neededRamMb}MB (+${cfg.minFreeRamMb ?? 2048}MB reserve), projected available is ${projectedAvailableRamMb}MB. Pass --force to bypass.`,
    );
  }

  const projectedFreeDiskMb = (candidateDiskInfo.freeDiskMb ?? 16384) - unaccountedDiskMb;
  if (projectedFreeDiskMb < neededDiskMb + (cfg.minFreeDiskMb ?? 2048)) {
    throw new ResourceError(
      5,
      `Insufficient disk space for ${targetLabel}: needs ${neededDiskMb}MB (+${cfg.minFreeDiskMb ?? 2048}MB reserve), only ${projectedFreeDiskMb}MB free. Pass --force to bypass.`,
    );
  }

  return { ok: true, projectedAvailableRamMb, projectedFreeDiskMb };
}

export function isAndroidEmulatorCliUnavailable(res, platform = process.platform) {
  if (!res || res.status === 0) return false;
  if (platform === "win32") return true;
  if (res.error && res.error.code === "ENOENT") return true;
  if (res.status === 127 || res.status === 9009) return true;
  const combined = `${res.stderr || ""} ${res.stdout || ""}`;
  return /(?:not recognized|command not found|not supported|unsupported|unknown command|no such file)/i.test(
    combined,
  );
}

export function discoverFleet({
  avdHome = resolveAvdHome(),
  cfg = DEFAULT_CONFIG,
  runner = runCommandSync,
  platform = process.platform,
  onProgress = null,
  livenessCheck = undefined,
} = {}) {
  const notifyProgress = () => {
    if (typeof onProgress === "function") {
      try {
        onProgress();
      } catch {
        // Ignore progress callback failure
      }
    }
  };
  const discoveredAtMs = Date.now();
  const host = readHostResources(avdHome);
  const knownAvds = new Map();

  // 1. Discover local .ini files in ~/.android/avd
  if (fs.existsSync(avdHome)) {
    try {
      for (const entry of fs.readdirSync(avdHome)) {
        if (entry.endsWith(".ini")) {
          const avdId = entry.slice(0, -4);
          knownAvds.set(avdId, {
            ...readLocalAvdMetadata(avdId, avdHome, cfg, livenessCheck),
            platform: "android",
            deviceKey: `avd:${avdId}`,
            kind: "emulator",
            online: false,
            serial: null,
          });
        }
      }
    } catch {
      // Ignore unreadable avdHome
    }
  }

  // 2. Query android emulator list --long (or SDK emulator -list-avds fallback when android CLI emulator subcommand is unavailable)
  notifyProgress();
  const emuListRes = runner("android", ["emulator", "list", "--long"], { timeoutMs: 8000 });
  notifyProgress();
  let emulatorListOk = emuListRes.status === 0;
  const androidCliOk = !isAndroidEmulatorCliUnavailable(emuListRes, platform);
  let emulatorListErrorCode = emuListRes.error?.code || null;
  let emulatorListStderr = `${emuListRes.stderr || ""} ${emuListRes.stdout || ""}`.trim();
  const onlineSerials = new Set();
  if (emulatorListOk && emuListRes.stdout) {
    for (const item of parseAndroidEmulatorListOutput(emuListRes.stdout)) {
      const existing = knownAvds.get(item.avd) || {
        ...readLocalAvdMetadata(item.avd, avdHome, cfg, livenessCheck),
        platform: "android",
        deviceKey: `avd:${item.avd}`,
        kind: "emulator",
      };
      if (item.apiLevel && existing.profile.apiLevel === "unknown") {
        existing.profile.apiLevel = item.apiLevel;
      }
      existing.online = Boolean(item.online);
      if (item.serial) {
        existing.serial = item.serial;
        if (existing.online) onlineSerials.add(item.serial);
      }
      knownAvds.set(item.avd, existing);
    }
  } else if (isAndroidEmulatorCliUnavailable(emuListRes, platform)) {
    const sdkListRes = runner("emulator", ["-list-avds"], { timeoutMs: 8000 });
    notifyProgress();
    if (sdkListRes.status === 0) {
      emulatorListOk = true;
      for (const rawLine of String(sdkListRes.stdout || "").split(/\r?\n/)) {
        const avdId = rawLine.trim();
        if (!avdId || !/^[A-Za-z0-9._-]+$/.test(avdId)) continue;
        if (!knownAvds.has(avdId)) {
          knownAvds.set(avdId, {
            ...readLocalAvdMetadata(avdId, avdHome, cfg, livenessCheck),
            platform: "android",
            deviceKey: `avd:${avdId}`,
            kind: "emulator",
            online: false,
            serial: null,
          });
        }
      }
    } else if (sdkListRes.error?.code) {
      emulatorListErrorCode = emulatorListErrorCode || sdkListRes.error.code;
    }
  }

  // 3. Query adb devices for online emulators and physical USB/Wi-Fi devices
  const physicalDevices = [];
  const unmappedEmulators = [];
  const adbRes = runner("adb", ["devices"], { timeoutMs: 8000 });
  notifyProgress();
  const adbDevicesOk = adbRes.status === 0;
  const adbDevicesErrorCode = adbRes.error?.code || null;
  const adbDevicesStderr = `${adbRes.stderr || ""} ${adbRes.stdout || ""}`.trim();
  if (adbDevicesOk && adbRes.stdout) {
    for (const dev of parseAdbDevicesOutput(adbRes.stdout)) {
      if (dev.serial) onlineSerials.add(dev.serial);
      if (dev.kind === "emulator") {
        const alreadyMapped = Array.from(knownAvds.values()).find((a) => a.serial === dev.serial);
        if (alreadyMapped) {
          alreadyMapped.online = true;
          continue;
        }
        const nameRes = runner("adb", ["-s", dev.serial, "emu", "avd", "name"], { timeoutMs: 4000 });
        notifyProgress();
        const avdId =
          nameRes.status === 0 && nameRes.stdout
            ? nameRes.stdout.split(/\r?\n/)[0].trim()
            : "";
        if (avdId && avdId !== "OK") {
          const existing = knownAvds.get(avdId) || {
            ...readLocalAvdMetadata(avdId, avdHome, cfg, livenessCheck),
            platform: "android",
            deviceKey: `avd:${avdId}`,
            kind: "emulator",
          };
          existing.online = true;
          existing.serial = dev.serial;
          knownAvds.set(avdId, existing);
        } else {
          unmappedEmulators.push({
            platform: "android",
            deviceKey: `serial:${dev.serial}`,
            kind: "emulator",
            avd: null,
            serial: dev.serial,
            online: true,
            unknownAvd: true,
            profile: {
              deviceType: null,
              deviceName: dev.serial,
              apiLevel: null,
              services: null,
              playStore: null,
              abi: null,
            },
            ramSizeMb: 2048,
            requiredRamMb: 2048 + (cfg.qemuOverheadRamMb ?? 1024),
            dataDiskMb: 0,
            snapshots: [],
          });
        }
      } else {
        const propRes = runner("adb", ["-s", dev.serial, "shell", "getprop"], { timeoutMs: 4000 });
        notifyProgress();
        const props =
          propRes.status === 0 && propRes.stdout ? parseAdbGetpropOutput(propRes.stdout) : {};
        const sdk = props["ro.build.version.sdk"];
        const cpuAbi =
          props["ro.product.cpu.abi"] || props["ro.product.cpu.abilist"]?.split(",")[0];
        const model = props["ro.product.model"] || "";
        const characteristics = props["ro.build.characteristics"] || "";
        const gmsVersion =
          props["ro.com.google.gmsversion"] ||
          props["ro.com.google.clientidbase"] ||
          (props["ro.error.receiver.system.apps"]?.includes("com.google.android.gms")
            ? "gms"
            : "") ||
          (props["ro.atrace.core.services"]?.includes("com.google.android.gms") ? "gms" : "");
        const hasProps = Object.keys(props).length > 0;
        physicalDevices.push({
          platform: "android",
          deviceKey: `serial:${dev.serial}`,
          kind: "physical",
          avd: null,
          serial: dev.serial,
          online: true,
          profile: {
            deviceType: hasProps ? inferDeviceType(model, characteristics, characteristics) : null,
            deviceName: model || dev.serial,
            apiLevel: sdk && /^\d+$/.test(sdk) ? `android-${sdk}` : null,
            services: gmsVersion ? "play" : hasProps ? "aosp" : null,
            playStore: gmsVersion ? true : hasProps ? false : null,
            abi: cpuAbi ? cpuAbi.toLowerCase() : null,
          },
          ramSizeMb: 0,
          requiredRamMb: 0,
          dataDiskMb: 0,
          snapshots: [],
        });
      }
    }
  }

  // 4. Query creatable profiles via android emulator create --list-profiles
  let creatable = [];
  const profRes = runner("android", ["emulator", "create", "--list-profiles"], {
    timeoutMs: 8000,
  });
  if (profRes.status === 0 && profRes.stdout) {
    creatable = parseCreatableProfilesOutput(profRes.stdout);
  }

  const running = [];
  const offline = [];
  for (const avd of knownAvds.values()) {
    if (avd.online) {
      running.push(avd);
    } else {
      offline.push(avd);
    }
  }
  running.push(...unmappedEmulators, ...physicalDevices);

  return {
    host,
    avdHome,
    discoveredAtMs,
    queriedPlatforms: ["android"],
    running,
    offline,
    creatable,
    onlineSerials: Array.from(onlineSerials),
    probes: {
      emulatorListOk,
      emulatorListErrorCode,
      emulatorListStderr,
      androidCliOk,
      adbDevicesOk,
      adbDevicesErrorCode,
      adbDevicesStderr,
    },
  };
}

export function deterministicCreatedAvdId(req) {
  const sanitize = (s, fallback) =>
    String(s || fallback)
      .toLowerCase()
      .replace(/[^a-z0-9_-]/g, "_");
  const typeSlug = sanitize(req.deviceType, "phone");
  const apiSlug = sanitize(normalizeApiLevel(req.apiSpec || "36"), "android-36");
  const svcSlug = sanitize(
    req.services || (req.play === false ? "aosp" : "play"),
    "play",
  );
  const abiSlug = sanitize(req.abi, process.arch === "arm64" ? "arm64-v8a" : "x86_64");
  return `atc_${typeSlug}_${apiSlug}_${svcSlug}_${abiSlug}`;
}
