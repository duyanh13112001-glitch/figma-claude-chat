#!/usr/bin/env node
// Update this copy of the plugin to the latest version on GitHub, then restart the bridge.
//
//   node update.mjs            update now (git pull if this folder is a git clone,
//                              otherwise download the latest zip from GitHub)
//   node update.mjs --quiet    same, without output (used at Windows sign-in)
//
// Your own settings live in Figma (clientStorage) and in ~/.figma-claude-bridge, so
// nothing of yours is overwritten. bridge/node_modules is kept.

import { existsSync, mkdtempSync, readdirSync, statSync, cpSync, rmSync, readFileSync, appendFileSync, mkdirSync } from "node:fs";
import { execFileSync, spawn } from "node:child_process";
import { tmpdir, homedir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import net from "node:net";

const REPO = "duyanh13112001-glitch/figma-claude-chat";
const here = dirname(fileURLToPath(import.meta.url));
const root = dirname(here);
const quiet = process.argv.includes("--quiet");
const PORT = Number(process.env.FIGMA_CLAUDE_PORT || 3923);
const logDir = join(homedir(), ".figma-claude-bridge");
mkdirSync(logDir, { recursive: true });
const say = (...a) => {
	const line = a.join(" ");
	if (!quiet) console.log(line);
	try {
		appendFileSync(join(logDir, "update.log"), `${new Date().toISOString()} ${line}\n`);
	} catch {}
};
const run = (cmd, args, opts = {}) => execFileSync(cmd, args, { stdio: quiet ? "ignore" : "inherit", shell: process.platform === "win32" && cmd === "npm", ...opts });
const hash = (p) => (existsSync(p) ? readFileSync(p, "utf8") : "");

function gitUpdate() {
	const before = execFileSync("git", ["rev-parse", "HEAD"], { cwd: root }).toString().trim();
	run("git", ["pull", "--ff-only"], { cwd: root });
	const after = execFileSync("git", ["rev-parse", "HEAD"], { cwd: root }).toString().trim();
	return before !== after;
}

async function zipUpdate() {
	const url = `https://codeload.github.com/${REPO}/zip/refs/heads/main`;
	const res = await fetch(url);
	if (res.status === 404) throw new Error("Không tải được từ GitHub: repo đang để private. Đổi repo sang public, hoặc dùng bản git clone (git pull dùng đăng nhập GitHub của máy).");
	if (!res.ok) throw new Error(`GitHub trả về ${res.status}`);
	const tmp = mkdtempSync(join(tmpdir(), "figma-claude-"));
	const zip = join(tmp, "main.zip");
	const { writeFileSync } = await import("node:fs");
	writeFileSync(zip, Buffer.from(await res.arrayBuffer()));
	// Windows 10 1803+ ships bsdtar, which reads zip files.
	if (process.platform === "win32") execFileSync("tar", ["-xf", zip, "-C", tmp]);
	else execFileSync("unzip", ["-q", zip, "-d", tmp]);
	const top = readdirSync(tmp).map((n) => join(tmp, n)).find((p) => statSync(p).isDirectory());
	if (!top || !existsSync(join(top, "manifest.json"))) throw new Error("File tải về không đúng cấu trúc.");
	const changed = hash(join(top, "dist", "ui.html")) !== hash(join(root, "dist", "ui.html")) || hash(join(top, "bridge", "session.mjs")) !== hash(join(here, "session.mjs"));
	cpSync(top, root, { recursive: true, force: true, filter: (src) => !/[\\/]node_modules([\\/]|$)/.test(src) });
	rmSync(tmp, { recursive: true, force: true });
	return changed;
}

function isRunning() {
	return new Promise((resolve) => {
		const s = net.connect({ host: "127.0.0.1", port: PORT });
		s.once("connect", () => (s.destroy(), resolve(true)));
		s.once("error", () => resolve(false));
		s.setTimeout(1000, () => (s.destroy(), resolve(false)));
	});
}

async function restartBridge() {
	try {
		if (process.platform === "win32") {
			const server = join(here, "server.mjs").replace(/'/g, "''");
			const ps = `Get-CimInstance Win32_Process -Filter "Name='node.exe'" | Where-Object { $_.CommandLine -like '*${server}*' } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force }`;
			execFileSync("powershell.exe", ["-NoProfile", "-Command", ps], { stdio: "ignore" });
		} else execFileSync("pkill", ["-f", join(here, "server.mjs")], { stdio: "ignore" });
	} catch {}
	await new Promise((r) => setTimeout(r, 800));
	spawn(process.execPath, [join(here, "server.mjs")], { detached: true, stdio: "ignore", windowsHide: true, cwd: here }).unref();
	await new Promise((r) => setTimeout(r, 1500));
	return isRunning();
}

async function main() {
	const pkgBefore = hash(join(here, "package.json"));
	let changed;
	try {
		changed = existsSync(join(root, ".git")) ? gitUpdate() : await zipUpdate();
	} catch (err) {
		say(`Cập nhật lỗi: ${err.message || err}`);
		if (quiet) {
			// At sign-in: still make sure the bridge runs.
			if (!(await isRunning())) await restartBridge();
			return;
		}
		process.exitCode = 1;
		return;
	}
	if (hash(join(here, "package.json")) !== pkgBefore || !existsSync(join(here, "node_modules"))) {
		say("Cài lại thư viện của cầu nối…");
		run("npm", ["install", "--omit=dev"], { cwd: here });
	}
	// Keep the sign-in entry pointing at the current scripts.
	try {
		const { startupFile, startupContent } = await import(`./autostart.mjs?${Date.now()}`);
		const { writeFileSync } = await import("node:fs");
		if (existsSync(startupFile())) writeFileSync(startupFile(), startupContent());
	} catch {}
	if (changed) say("Đã cập nhật lên bản mới nhất.");
	else say("Đang là bản mới nhất.");
	const ok = changed || !(await isRunning()) ? await restartBridge() : true;
	say(ok ? "Cầu nối đang chạy. Trong Figma, đóng rồi mở lại plugin để dùng bản mới." : "Cầu nối chưa chạy được, xem bridge.log.");
}

main();
