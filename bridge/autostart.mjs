#!/usr/bin/env node
// Start the bridge automatically when you sign in to Windows (or macOS), so it is
// already waiting whenever you open Figma. On Windows it first updates the plugin
// from GitHub (update.mjs) when there is a new version. It uses almost no CPU or memory while idle.
//
//   node autostart.mjs install     add to startup and start the bridge now
//   node autostart.mjs uninstall   remove from startup and stop the bridge
//   node autostart.mjs status      show whether it is installed and running

import { writeFileSync, rmSync, existsSync, mkdirSync } from "node:fs";
import { spawn, execFileSync } from "node:child_process";
import { homedir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import net from "node:net";

const here = dirname(fileURLToPath(import.meta.url));
const server = join(here, "server.mjs");
const node = process.execPath;
const PORT = Number(process.env.FIGMA_CLAUDE_PORT || 3923);
const NAME = "figma-claude-bridge";

export function startupFile() {
	if (process.platform === "win32") {
		const appData = process.env.APPDATA || join(homedir(), "AppData", "Roaming");
		return join(appData, "Microsoft", "Windows", "Start Menu", "Programs", "Startup", `${NAME}.vbs`);
	}
	if (process.platform === "darwin") return join(homedir(), "Library", "LaunchAgents", `com.local.${NAME}.plist`);
	return join(homedir(), ".config", "autostart", `${NAME}.desktop`);
}

export function startupContent() {
	if (process.platform === "win32") {
		// VBScript doubles quotes inside strings; window style 0 = hidden, no console window.
		const q = (s) => `""${s}""`;
		// At sign-in: update from GitHub if there is a new version, then start the bridge.
		return `' Updates and starts the Claude bridge for Figma in the background (created by ${NAME}).\r\nCreateObject("WScript.Shell").Run "${q(node)} ${q(join(here, "update.mjs"))} --quiet", 0, False\r\n`;
	}
	if (process.platform === "darwin") {
		return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>Label</key><string>com.local.${NAME}</string>
  <key>ProgramArguments</key><array><string>${node}</string><string>${server}</string></array>
  <key>RunAtLoad</key><true/>
</dict></plist>
`;
	}
	return `[Desktop Entry]\nType=Application\nName=${NAME}\nExec="${node}" "${server}"\nX-GNOME-Autostart-enabled=true\n`;
}

function isRunning() {
	return new Promise((resolve) => {
		const sock = net.connect({ host: "127.0.0.1", port: PORT });
		sock.once("connect", () => {
			sock.destroy();
			resolve(true);
		});
		sock.once("error", () => resolve(false));
		sock.setTimeout(1000, () => {
			sock.destroy();
			resolve(false);
		});
	});
}

function startNow() {
	const child = spawn(node, [server], { detached: true, stdio: "ignore", windowsHide: true, cwd: here });
	child.unref();
}

function stopRunning() {
	try {
		if (process.platform === "win32") {
			// Stop only node processes whose command line runs this server.mjs.
			const ps = `Get-CimInstance Win32_Process -Filter "Name='node.exe'" | Where-Object { $_.CommandLine -like '*${server.replace(/'/g, "''")}*' } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force }`;
			execFileSync("powershell.exe", ["-NoProfile", "-Command", ps], { stdio: "ignore" });
		} else {
			execFileSync("pkill", ["-f", server], { stdio: "ignore" });
		}
	} catch {}
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function main() {
	const cmd = process.argv[2] || "status";
	const file = startupFile();
	if (cmd === "install") {
		mkdirSync(dirname(file), { recursive: true });
		writeFileSync(file, startupContent());
		console.log(`Đã thêm vào khởi động cùng máy: ${file}`);
		if (await isRunning()) {
			console.log(`Cầu nối đã đang chạy ở cổng ${PORT}.`);
		} else {
			startNow();
			await sleep(1500);
			console.log((await isRunning()) ? `Cầu nối đã chạy ở ws://localhost:${PORT}.` : `Chưa thấy cầu nối chạy. Xem log ở ${join(homedir(), ".figma-claude-bridge", "bridge.log")}.`);
		}
		console.log("Từ giờ mỗi lần đăng nhập máy, cầu nối tự chạy ngầm; mở Figma là dùng được.");
	} else if (cmd === "uninstall") {
		if (existsSync(file)) rmSync(file);
		stopRunning();
		console.log("Đã gỡ khỏi khởi động và dừng cầu nối.");
	} else if (cmd === "status") {
		console.log(`Khởi động cùng máy: ${existsSync(file) ? "có" : "không"} (${file})`);
		console.log(`Đang chạy: ${(await isRunning()) ? "có" : "không"} (cổng ${PORT})`);
	} else {
		console.log("Dùng: node autostart.mjs install | uninstall | status");
		process.exitCode = 1;
	}
}

if (process.argv[1] && fileURLToPath(import.meta.url) === (await import("node:path")).resolve(process.argv[1])) main();
