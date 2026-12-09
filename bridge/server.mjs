#!/usr/bin/env node
// Figma ↔ Claude Code bridge.
//
// The Figma plugin connects here over a local WebSocket. For each open plugin
// (one per Figma file) the bridge runs a Claude Code session through the Claude
// Agent SDK, signed in with your own Claude Code login (Pro/Max), so no API key.
// The plugin's 141 Figma tools are handed to that session as an in-process MCP
// server: when Claude calls a tool, the call travels back over the WebSocket and
// runs inside the plugin, against the Figma Plugin API.
//
//   node server.mjs            start (stays running; idle until a plugin connects)
//   FIGMA_CLAUDE_PORT=3923     port to listen on (default 3923)
import { WebSocketServer } from "ws";
import { mkdirSync, appendFileSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { createSession } from "./session.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const VERSION = JSON.parse(readFileSync(join(here, "package.json"), "utf8")).version;
const PORT = Number(process.env.FIGMA_CLAUDE_PORT || 3923);
const HOME = join(homedir(), ".figma-claude-bridge");
mkdirSync(join(HOME, "work"), { recursive: true });
const LOG = join(HOME, "bridge.log");

export function log(...parts) {
	const line = `${new Date().toISOString()} ${parts.map((p) => (typeof p === "string" ? p : JSON.stringify(p))).join(" ")}`;
	console.log(line);
	try {
		appendFileSync(LOG, `${line}\n`);
	} catch {}
}

const [major] = process.versions.node.split(".").map(Number);
if (major < 20) {
	log(`Node ${process.versions.node} is too old; install Node 20 or newer (22 LTS recommended).`);
	process.exit(1);
}

// Web pages can open ws://localhost too. Only the Figma plugin may connect: its
// UI iframe has an opaque ("null") origin, or a figma.com one in some builds.
function originAllowed(origin) {
	if (!origin || origin === "null") return true;
	try {
		const host = new URL(origin).hostname;
		return host === "figma.com" || host.endsWith(".figma.com");
	} catch {
		return false;
	}
}

function onConnection(ws) {
	const send = (msg) => {
		if (ws.readyState === ws.OPEN) ws.send(JSON.stringify(msg));
	};
	const session = createSession({ send, log, workDir: join(HOME, "work"), version: VERSION });
	ws.on("message", (raw) => {
		let msg;
		try {
			msg = JSON.parse(String(raw));
		} catch {
			return;
		}
		session.handle(msg).catch((err) => {
			log("handler error", String(err?.stack || err));
			send({ type: "notice", level: "error", text: String(err?.message || err) });
		});
	});
	ws.on("close", () => session.dispose());
	// Keep the connection alive through Figma's idle periods.
	const ping = setInterval(() => ws.readyState === ws.OPEN && ws.ping(), 20000);
	ws.on("close", () => clearInterval(ping));
}

function listen(host, required) {
	const wss = new WebSocketServer({
		host,
		port: PORT,
		maxPayload: 64 * 1024 * 1024,
		verifyClient: ({ origin }, cb) => {
			if (originAllowed(origin)) return cb(true);
			log(`refused connection from origin ${origin}`);
			cb(false, 403, "Forbidden");
		},
	});
	wss.on("listening", () => log(`figma-claude-bridge ${VERSION} listening on ws://${host.includes(":") ? `[${host}]` : host}:${PORT} (log: ${LOG})`));
	wss.on("error", (err) => {
		if (!required) return log(`could not listen on ${host}: ${err.code || err}`);
		if (err.code === "EADDRINUSE") {
			log(`port ${PORT} is already in use: the bridge is probably running already. Exiting.`);
			process.exit(0);
		}
		log("server error", String(err));
		process.exit(1);
	});
	wss.on("connection", onConnection);
	return wss;
}

// "localhost" can resolve to ::1 on Windows, so listen on both loopbacks.
listen("127.0.0.1", true);
listen("::1", false);

process.on("uncaughtException", (err) => log("uncaught", String(err?.stack || err)));
process.on("unhandledRejection", (err) => log("unhandled rejection", String(err?.stack || err)));
