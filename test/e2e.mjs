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
function fakeQuery({ prompt, options }) {
	captured.options = options;
	return (async function* () {
		const client = new Client({ name: "fake-claude-code", version: "1.0.0" });
		const [a, b] = InMemoryTransport.createLinkedPair();
		await options.mcpServers.figma.instance.connect(a);
		await client.connect(b);
		yield { type: "system", subtype: "init", session_id: "sess_1", model: "claude-test", apiKeySource: "none", mcp_servers: [{ name: "figma", status: "connected" }] };
		for await (const user of prompt) {
			captured.users.push(user);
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
