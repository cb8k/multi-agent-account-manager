import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const coreRoot = path.resolve(scriptDir, "..");

function resolveProRoot() {
  const candidates = [];
  if (process.env.DIEHAO_PRO_DIR?.trim()) {
    candidates.push(path.resolve(process.env.DIEHAO_PRO_DIR.trim()));
  }
  candidates.push(path.join(coreRoot, ".pro-overlay"));
  candidates.push(path.resolve(coreRoot, "..", "diehao-pro"));

  for (const dir of candidates) {
    if (fs.existsSync(path.join(dir, "scripts", "apply-pro.mjs"))) {
      return dir;
    }
  }
  console.error(
    `[tauri-pro] 未找到 diehao-pro 仓库（已检查: ${candidates.join(", ")}）。\n` +
      `请通过 DIEHAO_PRO_DIR 环境变量指定路径，或将其放在与当前仓库同级的 ../diehao-pro。`
  );
  process.exit(1);
}

function hostTargetTriple() {
  if (process.platform === "darwin") {
    return process.arch === "arm64" ? "aarch64-apple-darwin" : "x86_64-apple-darwin";
  }
  if (process.platform === "win32") {
    return process.arch === "arm64" ? "aarch64-pc-windows-msvc" : "x86_64-pc-windows-msvc";
  }
  if (process.platform === "linux") {
    return process.arch === "arm64"
      ? "aarch64-unknown-linux-gnu"
      : "x86_64-unknown-linux-gnu";
  }
  return "";
}

function resolveTargetsFromArgs(args) {
  for (let i = 0; i < args.length; i++) {
    let raw = null;
    if (args[i] === "--target" && args[i + 1]) {
      raw = args[i + 1];
    } else if (args[i].startsWith("--target=")) {
      raw = args[i].slice("--target=".length);
    }
    if (raw) {
      if (raw === "universal-apple-darwin") {
        return ["aarch64-apple-darwin", "x86_64-apple-darwin"];
      }
      return [raw];
    }
  }
  const host = hostTargetTriple();
  return host ? [host] : [];
}

function latestMtimeMs(dir, skipNames = new Set()) {
  if (!fs.existsSync(dir)) return 0;
  let max = 0;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (skipNames.has(entry.name)) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      const sub = latestMtimeMs(full, skipNames);
      if (sub > max) max = sub;
    } else if (entry.isFile()) {
      const mt = fs.statSync(full).mtimeMs;
      if (mt > max) max = mt;
    }
  }
  return max;
}

function runNode(scriptPath, args = [], cwd = coreRoot) {
  const res = spawnSync(process.execPath, [scriptPath, ...args], {
    cwd,
    stdio: "inherit",
    env: process.env,
  });
  if (res.status !== 0) {
    process.exit(res.status ?? 1);
  }
}

function bridgeBinaryExists(targets) {
  const binDir = path.join(coreRoot, "src-tauri", "binaries");
  if (targets.length === 0) return false;
  return targets.every((t) => {
    const outName = t.includes("windows")
      ? `diehao-social-bridge-${t}.exe`
      : `diehao-social-bridge-${t}`;
    return fs.existsSync(path.join(binDir, outName));
  });
}

function ensureSidecars(proRoot, targets, rebuildBridge, skipBridge, strictBridge) {
  const binDir = path.join(coreRoot, "src-tauri", "binaries");
  fs.mkdirSync(binDir, { recursive: true });

  const supportedTargets = targets.filter((t) =>
    [
      "aarch64-apple-darwin",
      "x86_64-apple-darwin",
      "x86_64-pc-windows-msvc",
      "x86_64-unknown-linux-gnu",
      "aarch64-unknown-linux-gnu",
    ].includes(t)
  );
  if (supportedTargets.length === 0) return false;

  const fetchSingBox = path.join(coreRoot, "scripts", "fetch-sing-box.mjs");
  if (fs.existsSync(fetchSingBox)) {
    runNode(fetchSingBox, ["--targets", supportedTargets.join(",")]);
  }

  if (skipBridge) {
    console.log("[tauri-pro] skipped diehao-social-bridge (--skip-bridge)");
    return bridgeBinaryExists(supportedTargets);
  }

  const buildBridgeScript = path.join(proRoot, "scripts", "build-social-bridge.mjs");
  const bridgeDir = path.join(proRoot, "social-bridge");
  if (!fs.existsSync(buildBridgeScript) || !fs.existsSync(bridgeDir)) {
    return bridgeBinaryExists(supportedTargets);
  }

  const srcMtime = latestMtimeMs(bridgeDir, new Set(["bin", ".git"]));
  const needsBuild = rebuildBridge || supportedTargets.some((t) => {
    const outName = t.includes("windows")
      ? `diehao-social-bridge-${t}.exe`
      : `diehao-social-bridge-${t}`;
    const binPath = path.join(binDir, outName);
    if (!fs.existsSync(binPath)) return true;
    return fs.statSync(binPath).mtimeMs < srcMtime;
  });

  if (needsBuild) {
    console.log(`[tauri-pro] building diehao-social-bridge (${supportedTargets.join(", ")})...`);
    const res = spawnSync(
      process.execPath,
      [buildBridgeScript, "--targets", supportedTargets.join(","), "--out-dir", binDir],
      { cwd: coreRoot, stdio: "inherit", env: process.env }
    );
    if (res.status !== 0) {
      if (strictBridge) {
        process.exit(res.status ?? 1);
      }
      console.warn(
        "[tauri-pro] diehao-social-bridge 构建失败，将改用 tauri.desktop.conf.json（Pro 其余功能仍可正常调试，如需社交桥接请安装 Go 1.26 或检查 GOPROXY 后重试）"
      );
      return false;
    }
  } else {
    console.log(`[tauri-pro] diehao-social-bridge up to date (${supportedTargets.join(", ")})`);
  }
  return bridgeBinaryExists(supportedTargets);
}

function applyOverlay(proRoot, targets, rebuildBridge, skipBridge, strictBridge) {
  runNode(path.join(proRoot, "scripts", "apply-pro.mjs"), [coreRoot]);
  return ensureSidecars(proRoot, targets, rebuildBridge, skipBridge, strictBridge);
}

function cleanOverlay(proRoot) {
  runNode(path.join(proRoot, "scripts", "clean-pro.mjs"), [coreRoot]);
}

function syncDir(srcDir, dstDir) {
  fs.rmSync(dstDir, { recursive: true, force: true });
  fs.mkdirSync(dstDir, { recursive: true });
  fs.cpSync(srcDir, dstDir, { recursive: true });
}

function startProWatchers(proRoot) {
  const watchers = [];
  const pairs = [
    {
      label: "pro-core/src",
      src: path.join(proRoot, "pro-core", "src"),
      dst: path.join(coreRoot, "src-tauri", "src", "extensions_local"),
      extraCopy: [
        {
          from: path.join(proRoot, "pro-core", "commands.txt"),
          to: path.join(coreRoot, "src-tauri", "src", "extensions_local", "commands.txt"),
        },
        {
          from: path.join(proRoot, "pro-core", "pro.env"),
          to: path.join(coreRoot, "src-tauri", "src", "extensions_local", "pro.env"),
        },
      ],
    },
    {
      label: "pro-ui",
      src: path.join(proRoot, "pro-ui"),
      dst: path.join(coreRoot, "src", "extensions", "local"),
      extraCopy: [],
    },
  ];

  for (const pair of pairs) {
    if (!fs.existsSync(pair.src)) continue;
    let timer = null;
    try {
      const watcher = fs.watch(pair.src, { recursive: true }, () => {
        if (timer) clearTimeout(timer);
        timer = setTimeout(() => {
          try {
            syncDir(pair.src, pair.dst);
            for (const extra of pair.extraCopy) {
              if (fs.existsSync(extra.from)) {
                fs.copyFileSync(extra.from, extra.to);
              }
            }
            console.log(`[tauri-pro] synced ${pair.label} -> overlay`);
          } catch (err) {
            console.warn(`[tauri-pro] sync ${pair.label} failed:`, err);
          }
        }, 150);
      });
      watchers.push({ watcher, clear: () => timer && clearTimeout(timer) });
    } catch (err) {
      console.warn(`[tauri-pro] watch ${pair.label} skipped:`, err);
    }
  }

  return () => {
    for (const w of watchers) {
      w.clear();
      w.watcher.close();
    }
  };
}

function ensureConfigArg(args, hasBridgeBinary) {
  const hasConfig = args.some((a) => a === "--config" || a === "-c" || a.startsWith("--config="));
  if (hasConfig) return args;
  const cfg = hasBridgeBinary
    ? "src-tauri/tauri.desktop.pro.conf.json"
    : "src-tauri/tauri.desktop.conf.json";
  return ["--config", cfg, ...args];
}

function main() {
  const rawArgs = process.argv.slice(2);
  const cmd = rawArgs[0] || "dev";
  const rest = rawArgs.slice(1);

  const rebuildBridge = rest.includes("--rebuild-bridge");
  const skipBridge = rest.includes("--skip-bridge");
  const keepOverlay = rest.includes("--keep");
  const cleanAfter = rest.includes("--clean");
  const passthrough = rest.filter(
    (a) => a !== "--rebuild-bridge" && a !== "--skip-bridge" && a !== "--keep" && a !== "--clean"
  );

  const proRoot = resolveProRoot();
  const targets = resolveTargetsFromArgs(passthrough);

  if (cmd === "clean") {
    cleanOverlay(proRoot);
    return;
  }

  if (cmd === "apply") {
    applyOverlay(proRoot, targets, rebuildBridge, skipBridge, false);
    return;
  }

  if (cmd !== "dev" && cmd !== "build") {
    console.error(`[tauri-pro] 未知子命令: ${cmd}（支持 apply / clean / dev / build）`);
    process.exit(1);
  }

  const hasBridge = applyOverlay(proRoot, targets, rebuildBridge, skipBridge, cmd === "build" && !skipBridge);

  const npmCmd = process.platform === "win32" ? "npm.cmd" : "npm";
  const tauriArgs = ensureConfigArg(passthrough, hasBridge);
  const env = {
    ...process.env,
    DIEHAO_EDITION: process.env.DIEHAO_EDITION || "official",
  };

  if (cmd === "build") {
    let exitCode = 0;
    try {
      const res = spawnSync(npmCmd, ["run", "tauri", "--", "build", ...tauriArgs], {
        cwd: coreRoot,
        stdio: "inherit",
        env,
      });
      exitCode = res.status ?? 1;
    } finally {
      if (!keepOverlay) {
        cleanOverlay(proRoot);
      }
    }
    process.exit(exitCode);
  }

  // dev mode with live watcher syncing diehao-pro edits into the overlay
  const stopWatchers = startProWatchers(proRoot);
  const child = spawn(npmCmd, ["run", "tauri", "--", "dev", ...tauriArgs], {
    cwd: coreRoot,
    stdio: "inherit",
    env,
  });

  const cleanup = () => {
    stopWatchers();
    if (cleanAfter) {
      cleanOverlay(proRoot);
    }
  };

  for (const sig of ["SIGINT", "SIGTERM"]) {
    process.on(sig, () => {
      if (!child.killed) {
        child.kill(sig);
      }
    });
  }

  child.on("exit", (code) => {
    cleanup();
    process.exit(code ?? 0);
  });
}

main();
