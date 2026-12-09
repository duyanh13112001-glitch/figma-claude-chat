// End-to-end smoke test in headless Chrome: dist/code.js runs against a small
// fake `figma` object, dist/ui.html runs in an iframe as in Figma, and the
// local bridge runs bridge/session.mjs with a scripted stand-in for Claude Code.
//   node test/e2e.mjs
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import http from "node:http";
import { createRequire } from "node:module";
const require = createRequire(import.meta.url);
let pw;
try { pw = require("playwright"); } catch { pw = require("/opt/node22/lib/node_modules/playwright"); }

const ui = readFileSync(new URL("../dist/ui.html", import.meta.url), "utf8");
const code = readFileSync(new URL("../dist/code.js", import.meta.url), "utf8");

const harness = `<!doctype html><html><body>
<iframe id="ui" style="width:420px;height:680px;border:0"></iframe>
<script>
const frame = document.getElementById('ui');
const listeners = {};
const card = { id: '1:2', name: 'Card', type: 'FRAME', width: 320, height: 200, x: 0, y: 0, fills: [], children: [] };
const page = { id: '0:1', name: 'Page 1', type: 'PAGE', selection: [card], children: [card], findAllWithCriteria: () => [], findAll: () => [card] };
window.__html__ = '';
window.figma = {
  editorType: 'figma', fileKey: 'FILEKEY123', root: { name: 'Test file', children: [page] }, currentPage: page,
  showUI() {}, notify() {}, viewport: { scrollAndZoomIntoView() {} },
  ui: { onmessage: null, resize() {}, postMessage(m) { if (window.__uiReady) frame.contentWindow.postMessage({ pluginMessage: m }, '*'); else (window.__queue = window.__queue || []).push(m); } },
  clientStorage: { s: {}, async getAsync(k) { return this.s[k]; }, async setAsync(k, v) { this.s[k] = v; }, async deleteAsync(k) { delete this.s[k]; } },
  on(e, fn) { listeners[e] = fn; }, loadAllPagesAsync: async () => {},
  getNodeByIdAsync: async (id) => (id === card.id ? card : id === page.id ? page : null),
  variables: { getLocalVariablesAsync: async () => [], getLocalVariableCollectionsAsync: async () => [] },
  getLocalPaintStylesAsync: async () => [], getLocalTextStylesAsync: async () => [], getLocalEffectStylesAsync: async () => [],
};
window.addEventListener('message', (e) => {
  if (e.source === frame.contentWindow && e.data && e.data.pluginMessage && figma.ui.onmessage) figma.ui.onmessage(e.data.pluginMessage);
});
// As in Figma: the main thread starts first; messages wait until the UI has loaded.
frame.addEventListener('load', () => { window.__uiReady = true; (window.__queue || []).forEach((m) => figma.ui.postMessage(m)); });
const s = document.createElement('script'); s.src = '/code.js'; s.onload = () => { frame.src = '/ui.html'; }; document.body.appendChild(s);
</script></body></html>`;

// ---- Fake local bridge: the real bridge/session.mjs, with Claude Code replaced by a
// scripted query() that drives the in-process MCP server like Claude Code would.
const bridgeRequire = createRequire(new URL("../bridge/package.json", import.meta.url));
const imp = (spec) => import(pathToFileURL(bridgeRequire.resolve(spec)).href);
const wsMod = await imp("ws");
const WebSocketServer = wsMod.WebSocketServer ?? wsMod.default.Server;
const { Client } = await imp("@modelcontextprotocol/sdk/client/index.js");
const { InMemoryTransport } = await imp("@modelcontextprotocol/sdk/inMemory.js");
const { createSession } = await import("../bridge/session.mjs");

const captured = { users: [], options: null, toolCount: 0, result: null, hello: null };
const se = (event) => ({ type: "stream_event", parent_tool_use_id: null, event });
const resetIso = new Date(Date.now() + 2 * 3600_000).toISOString();
const usageReport = {
	session: { total_cost_usd: 0 },
	rate_limits: {
		limits: [
			{ kind: "session", group: "session", percent: 42, resets_at: resetIso, severity: "normal", is_active: true },
			{ kind: "weekly_all", group: "weekly", percent: 86, resets_at: new Date(Date.now() + 3 * 86400_000).toISOString(), severity: "warning", is_active: false },
			{ kind: "weekly_scoped", group: "weekly", percent: 12, resets_at: null, scope: { model: { display_name: "Opus" } }, severity: "normal", is_active: false },
		],
		extra_usage: null,
	},
};
captured.usageProbes = 0;
let rateLimitNext = null;
function fakeQuery({ prompt, options }) {
	captured.options = options;
	const gen = (async function* () {
		const client = new Client({ name: "fake-claude-code", version: "1.0.0" });
		const [a, b] = InMemoryTransport.createLinkedPair();
		await options.mcpServers.figma.instance.connect(a);
		await client.connect(b);
		yield { type: "system", subtype: "init", session_id: "sess_1", model: "claude-test", apiKeySource: "none", mcp_servers: [{ name: "figma", status: "connected" }] };
		for await (const user of prompt) {
			if (user.message.content === "/usage") {
				captured.usageProbes++;
				yield { type: "assistant", message: { role: "assistant", model: "<synthetic>", content: [{ type: "text", text: "usage" }] }, usage_report: usageReport };
				yield { type: "result", subtype: "success", usage: {}, duration_ms: 1 };
				continue;
			}
			captured.users.push(user);
			if (rateLimitNext) {
				yield { type: "rate_limit_event", rate_limit_info: rateLimitNext };
				rateLimitNext = null;
			}
			yield se({ type: "message_start" });
			yield se({ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } });
			yield se({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Let me look at your selection." } });
			yield se({ type: "content_block_start", index: 1, content_block: { type: "tool_use", id: "toolu_1", name: "mcp__figma__figma_get_selection", input: {} } });
			captured.toolCount = (await client.listTools()).tools.length;
			captured.result = await client.callTool({ name: "figma_get_selection", arguments: {} });
			yield se({ type: "message_start" });
			yield se({ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } });
			yield se({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "You selected **Card**. Done." } });
			yield { type: "result", subtype: "success", usage: { input_tokens: 10, output_tokens: 20 }, duration_ms: 5 };
		}
	})();
	gen.supportedCommands = async () => [
		{ name: "compact", description: "built in", argumentHint: "", builtin: true },
		{ name: "brand-guidelines", description: "Apply the brand colors and type", argumentHint: "" },
		{ name: "figma-use", description: "How to use the Figma Plugin API", argumentHint: "" },
	];
	gen.interrupt = async () => {};
	return gen;
}
const bridgeLog = [];
let wss;
function startBridge() {
	wss = new WebSocketServer({ host: "127.0.0.1", port: 3923 });
	wss.on("connection", (ws) => {
		const send = (m) => ws.readyState === ws.OPEN && ws.send(JSON.stringify(m));
		const session = createSession({ send, log: (...x) => bridgeLog.push(x.join(" ")), workDir: process.cwd(), version: "test", queryFn: fakeQuery });
		ws.on("message", (raw) => {
			const msg = JSON.parse(String(raw));
			if (msg.type === "hello") captured.hello = msg;
			session.handle(msg);
		});
		ws.on("close", () => session.dispose());
	});
}

// A real local web server: Chrome refuses a routed (fake) origin access to localhost.
const web = http.createServer((req, res) => {
	const url = req.url || "/";
	if (url.endsWith("/ui.html")) return res.writeHead(200, { "content-type": "text/html" }).end(ui);
	if (url.endsWith("/code.js")) return res.writeHead(200, { "content-type": "application/javascript" }).end(code);
	res.writeHead(200, { "content-type": "text/html" }).end(harness);
});
await new Promise((r) => web.listen(0, "127.0.0.1", r));
const base = `http://127.0.0.1:${web.address().port}/`;
const browser = await pw.chromium.launch();
const ctx = await browser.newContext();
const errors = [];
const page = await ctx.newPage();
// Tool modules log their own handled failures with console.error; only uncaught errors count.
page.on("pageerror", (e) => errors.push(String(e)));
await page.goto(base);
const f = page.frameLocator("#ui");
const frame = page.frames().find((x) => x.url().endsWith("/ui.html"));

let failures = 0;
const check = (ok, label, extra) => { console.log(`${ok ? "PASS" : "FAIL"} ${label}${extra ? ` ${extra}` : ""}`); if (!ok) failures++; };

// No bridge yet: the banner explains how to start it. Then the bridge comes up and the plugin reconnects.
await f.locator("#bridge-banner:not(.hidden)").waitFor({ timeout: 10000 });
check(true, "banner shown while the bridge is down");
startBridge();
await f.locator("#bridge-dot.on").waitFor({ timeout: 10000 });
check(await f.locator("#bridge-banner.hidden").count() === 1, "plugin connects to the bridge and hides the banner");
check(captured.hello?.tools?.length >= 140 && captured.hello.file?.fileKey === "FILEKEY123", "hello carries tools and file", `(${captured.hello?.tools?.length})`);

// Tools registered and callable directly.
const toolCount = await frame.evaluate(() => window.__claudeTools.size);
check(toolCount >= 140, "tools registered", `(${toolCount})`);
const run = (name, args) => frame.evaluate(([n, a]) => window.__claudeTools.get(n).run(a), [name, args]);
const status = await run("figma_get_status", { probe: true });
check(status.content[0].text.includes("FILEKEY123") && status.content[0].text.includes('"success": true'), "figma_get_status probes the main thread");
const exec = await run("figma_execute", { code: "console.log('hello from test'); return figma.root.name" });
check(exec.content[0].text.includes("Test file"), "figma_execute runs in the main thread", exec.isError ? exec.content[0].text.slice(0, 200) : "");
const logs = await run("figma_get_console_logs", {});
check(logs.content[0].text.includes("hello from test"), "console capture reaches figma_get_console_logs");
const selection = await run("figma_get_selection", {});
check(selection.content[0].text.includes("Card"), "figma_get_selection");
const nav = await run("figma_navigate", { url: "https://www.figma.com/design/OTHER/x?node-id=1-2" });
check(nav.isError === true, "figma_navigate refuses another file");
const a11y = await run("figma_scan_code_accessibility", { html: '<img src="data:,"><button></button>' });
check(!a11y.isError && /image-alt|button-name/.test(a11y.content[0].text), "figma_scan_code_accessibility runs axe-core in a sandboxed frame", a11y.isError ? a11y.content[0].text.slice(0, 300) : "");
const rest = await run("figma_get_comments", {});
check(rest.isError === true && /token|Settings/i.test(rest.content[0].text), "REST tools ask for a Figma token", rest.content[0].text.slice(0, 120));

// Chat round trip with a tool call.
await f.locator("#input").fill("What did I select?");
await f.locator("#input").press("Enter");
await f.locator(".tool.ok").waitFor({ timeout: 15000 });
await f.locator("text=You selected").waitFor({ timeout: 15000 });
check(captured.toolCount >= 140, "Claude Code sees every tool over MCP", `(${captured.toolCount})`);
check(JSON.stringify(captured.result ?? {}).includes("Card") && !captured.result?.isError, "MCP tool call runs in the plugin and returns");
const userText = JSON.stringify(captured.users[0]?.message?.content ?? "");
check(userText.includes("<figma_context>") && userText.includes("Card"), "selection context in user turn");
check(!captured.options?.env?.ANTHROPIC_API_KEY, "no API key passed to Claude Code");
check(captured.options?.allowedTools?.includes("mcp__figma") && captured.options?.permissionMode === "dontAsk", "only Figma tools allowed");

// Plan usage meter: filled from /usage when the plugin connects, and after each reply.
await f.locator(".usage-summary").waitFor({ timeout: 10000 });
const summary = await f.locator(".usage-summary").innerText();
check(/5 giờ/.test(summary) && /42%/.test(summary) && /86%/.test(summary), "usage bar shows session and weekly meters", JSON.stringify(summary));
check(await f.locator(".usage-alert.warn").count() === 1, "warning shown above 80%");
await f.locator(".usage-summary").click();
check((await f.locator(".usage-detail .u-row").count()) === 3 && /Opus/.test(await f.locator(".usage-detail").innerText()), "usage details list every meter");
for (let i = 0; i < 30 && captured.usageProbes < 2; i++) await new Promise((r) => setTimeout(r, 100));
check(captured.usageProbes >= 2, "usage refreshed after the reply", `(${captured.usageProbes})`);

// Attach a skill and files, then send.
await f.locator("#btn-skill").click();
await f.locator(".sp-item").first().waitFor({ timeout: 5000 });
const skillNames = await f.locator(".sp-item b").allInnerTexts();
check(skillNames.length === 2 && !skillNames.join().includes("compact"), "skill picker lists user skills, not built-in commands", JSON.stringify(skillNames));
await f.locator('.sp-item[data-name="brand-guidelines"]').click();
await f.locator(".sp-close").click();
const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==", "base64");
await f.locator("#file-input").setInputFiles([
	{ name: "brief.md", mimeType: "text/markdown", buffer: Buffer.from("# Brief\nPrimary color is teal.") },
	{ name: "ref.png", mimeType: "image/png", buffer: png },
	{ name: "spec.pdf", mimeType: "application/pdf", buffer: Buffer.from("%PDF-1.4 fake") },
	{ name: "tool.exe", mimeType: "application/octet-stream", buffer: Buffer.from("MZ") },
]);
await f.locator(".attachments .chip.file").nth(1).waitFor({ timeout: 5000 });
check((await f.locator(".attachments .chip").count()) === 3 && (await f.locator(".attachments .att img").count()) === 1, "skill, file and image chips in the composer");
check(await f.locator(".notice.warn", { hasText: "tool.exe" }).count() === 1, "unsupported file type refused");
await f.locator("#input").fill("Làm theo brief");
await f.locator("#input").press("Enter");
await f.locator(".msg.user .chip.skill").waitFor({ timeout: 5000 });
await f.locator("text=You selected").nth(1).waitFor({ timeout: 15000 });
const turn = captured.users[1]?.message?.content ?? [];
check(turn.some((b) => b.type === "document" && b.source.type === "text" && b.source.data.includes("teal") && b.title === "brief.md"), "text file sent as a document block");
check(turn.some((b) => b.type === "document" && b.source.media_type === "application/pdf"), "PDF sent as a document block");
check(turn.some((b) => b.type === "image" && b.source.media_type === "image/png"), "image sent");
check(turn.some((b) => b.type === "text" && b.text.includes("brand-guidelines") && /Skill tool/.test(b.text)), "attached skill named in the turn");
check(captured.options?.skills === "all" && captured.options?.settingSources?.includes("user") && captured.options?.allowedTools?.includes("Skill"), "Claude Code started with the user's skills");
check(await f.locator(".attachments .chip").count() === 0, "composer cleared after sending");

// Out of plan usage: the send button locks until the reset time.
rateLimitNext = { status: "rejected", rateLimitType: "five_hour", resetsAt: Math.floor(Date.now() / 1000) + 3600 };
await f.locator("#input").fill("thêm nữa");
await f.locator("#input").press("Enter");
await f.locator(".usage-alert.crit").waitFor({ timeout: 10000 });
check(await f.locator("#btn-send").isDisabled(), "send locked when the plan limit is reached", await f.locator(".usage-alert.crit").innerText());

// Stop button and a new chat do not break the connection.
await f.locator("#btn-new").click();
check(await f.locator("#bridge-dot.on").count() === 1, "new chat keeps the bridge connection");

const realErrors = errors.filter((e) => !/favicon/.test(e));
check(realErrors.length === 0, "no page errors", realErrors.slice(0, 5).join(" | "));
await page.screenshot({ path: new URL("../test/screenshot.png", import.meta.url).pathname });
await browser.close();
wss?.close();
web.close();
console.log(failures ? `\n${failures} check(s) failed` : "\nall checks passed");
process.exit(failures ? 1 : 0);
