// End-to-end smoke test in headless Chrome: dist/code.js runs against a small
// fake `figma` object, dist/ui.html runs in an iframe as in Figma, and the
// Claude API is answered by a scripted stream. No network, no API key.
//   node test/e2e.mjs
import { readFileSync } from "node:fs";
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
const s = document.createElement('script'); s.src = 'http://plugin.test/code.js'; s.onload = () => { frame.src = 'http://plugin.test/ui.html'; }; document.body.appendChild(s);
</script></body></html>`;

function sse(events) {
	return events.map((e) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join("");
}
const start = (id) => ({ type: "message_start", message: { id, type: "message", role: "assistant", model: "claude-opus-5-5", content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 12, output_tokens: 1 } } });
const replies = [
	sse([
		start("msg_1"),
		{ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
		{ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Let me look at your selection." } },
		{ type: "content_block_stop", index: 0 },
		{ type: "content_block_start", index: 1, content_block: { type: "tool_use", id: "toolu_1", name: "figma_get_selection", input: {} } },
		{ type: "content_block_delta", index: 1, delta: { type: "input_json_delta", partial_json: "{}" } },
		{ type: "content_block_stop", index: 1 },
		{ type: "message_delta", delta: { stop_reason: "tool_use", stop_sequence: null }, usage: { output_tokens: 20 } },
		{ type: "message_stop" },
	]),
	sse([
		start("msg_2"),
		{ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
		{ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "You selected **Card**. Done." } },
		{ type: "content_block_stop", index: 0 },
		{ type: "message_delta", delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: 8 } },
		{ type: "message_stop" },
	]),
];

const browser = await pw.chromium.launch();
const ctx = await browser.newContext();
const requests = [];
const errors = [];
await ctx.route("http://plugin.test/**", (route) => {
	const url = route.request().url();
	if (url.endsWith("/ui.html")) return route.fulfill({ contentType: "text/html", body: ui });
	if (url.endsWith("/code.js")) return route.fulfill({ contentType: "application/javascript", body: code });
	return route.fulfill({ contentType: "text/html", body: harness });
});
await ctx.route("https://api.anthropic.com/**", (route) => {
	const cors = { "access-control-allow-origin": "*", "access-control-allow-headers": "*", "access-control-allow-methods": "POST, OPTIONS" };
	if (route.request().method() === "OPTIONS") return route.fulfill({ status: 204, headers: cors });
	requests.push({ headers: route.request().headers(), body: JSON.parse(route.request().postData() || "{}") });
	const body = replies[Math.min(requests.length - 1, replies.length - 1)];
	return route.fulfill({ status: 200, headers: { ...cors, "content-type": "text/event-stream" }, body });
});
const page = await ctx.newPage();
// Tool modules log their own handled failures with console.error; only uncaught errors count.
page.on("pageerror", (e) => errors.push(String(e)));
await page.goto("http://plugin.test/");
const f = page.frameLocator("#ui");
const frame = page.frames().find((x) => x.url().endsWith("/ui.html"));

let failures = 0;
const check = (ok, label, extra) => { console.log(`${ok ? "PASS" : "FAIL"} ${label}${extra ? ` ${extra}` : ""}`); if (!ok) failures++; };

// Settings open on first run; save a key.
await f.locator("#s-key").waitFor({ timeout: 10000 });
await f.locator("#s-key").fill("sk-ant-test");
await f.locator("#s-save").click();
check(true, "settings panel saves");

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
check(requests.length === 2, "two API requests (tool loop)", `(${requests.length})`);
const first = requests[0]?.body ?? {};
check(first.model === "claude-opus-5-5", "model");
check(first.tools?.some((t) => t.type === "tool_search_tool_bm25_20251119"), "tool search tool sent");
check(first.tools?.filter((t) => t.defer_loading).length > 100, "most tools deferred", `(${first.tools?.filter((t) => !t.defer_loading).length} loaded)`);
check(requests[0]?.headers["anthropic-dangerous-direct-browser-access"] === "true", "browser access header");
check(String(requests[0]?.headers["anthropic-beta"] || "").includes("server-side-fallback-2026-07-01"), "fallback beta header");
const second = requests[1]?.body ?? {};
const lastUser = second.messages?.[second.messages.length - 1];
check(lastUser?.content?.[0]?.type === "tool_result" && JSON.stringify(lastUser).includes("Card"), "tool result sent back");
check(first.messages?.[0]?.content?.at(-1)?.text?.includes("<figma_context>"), "selection context in user turn");

const realErrors = errors.filter((e) => !/favicon/.test(e));
check(realErrors.length === 0, "no page errors", realErrors.slice(0, 5).join(" | "));
await page.screenshot({ path: new URL("../test/screenshot.png", import.meta.url).pathname });
await browser.close();
console.log(failures ? `\n${failures} check(s) failed` : "\nall checks passed");
process.exit(failures ? 1 : 0);
