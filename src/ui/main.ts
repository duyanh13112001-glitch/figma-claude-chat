import { BridgeState } from "./bridge-state.js";
import { createToolHost, type ToolResult } from "./tool-host.js";
import { Agent, CORE_TOOLS, type AgentEvent, type AgentSettings } from "./agent.js";
import { renderMarkdown, escapeHtml } from "./markdown.js";

declare global {
	interface Window {
		sendPluginCommand: (type: string, params: Record<string, unknown>, timeoutMs?: number) => Promise<any>;
		__bridgeMethodMap: Record<string, (params: any) => Promise<any>>;
		__chatOnPluginMessage?: (msg: any) => boolean;
		__wsForwardConsoleCapture?: (msg: any) => void;
		__wsForwardSelectionChange?: (data: any) => void;
		__wsForwardDocumentChange?: (data: any) => void;
		__wsForwardMetadataChange?: (data: any) => void;
		__wsForwardPageChange?: (data: any) => void;
		__wsForwardVariables?: (data: any) => void;
	}
}

/** Tools upstream offers that can't run inside a plugin, and why. */
const NOT_PORTED: Array<[string, string]> = [
	["figma_ds_analyze, figma_ds_extract_tokens, figma_ds_extract_component, figma_ds_scaffold, figma_ds_setup_storybook, figma_ds_status, figma_ds_verify", "read and write a codebase on your disk"],
	["figma_preview_code_connect, figma_publish_code_connect, figma_unpublish_code_connect", "run the Code Connect CLI in your repository"],
	["figma_import_html", "drives a headless Chrome to capture a web page"],
	["figma_execute_across_files", "needs the plugin open in several files at once"],
	["figma_pair_plugin", "pairs the plugin with the cloud relay, which this plugin doesn't use"],
	["figma_enable_toolsets, figma_call", "MCP tool-list switches; here the API's tool search loads tools on demand"],
];

const DEFAULT_SETTINGS: AgentSettings & { figmaToken: string } = {
	apiKey: "",
	figmaToken: "",
	model: "claude-opus-5-5",
	effort: "high",
	toolLoading: "search",
	showThinking: false,
};

let settings = { ...DEFAULT_SETTINGS };
const state = new BridgeState();

// ------------------------------------------------------------------ plugin I/O
let chatReq = 0;
const chatPending = new Map<string, (msg: any) => void>();
function chatCall(type: string, payload: Record<string, unknown> = {}): Promise<any> {
	const requestId = `chat_${++chatReq}`;
	return new Promise((resolve) => {
		chatPending.set(requestId, resolve);
		parent.postMessage({ pluginMessage: { type, requestId, ...payload } }, "*");
	});
}
window.__chatOnPluginMessage = (msg) => {
	if (typeof msg.type === "string" && msg.type.startsWith("CHAT_")) {
		const fn = chatPending.get(msg.requestId);
		if (fn) {
			chatPending.delete(msg.requestId);
			fn(msg);
		}
		return true;
	}
	return false;
};
const notify = (message: string, error = false) => parent.postMessage({ pluginMessage: { type: "CHAT_NOTIFY", message, error } }, "*");

window.__wsForwardConsoleCapture = (msg) =>
	state.addLog({ level: msg.level, message: msg.message, args: msg.args ?? [], timestamp: msg.timestamp ?? Date.now() });
window.__wsForwardSelectionChange = (data) => {
	state.setSelection(data);
	renderSelection();
};
window.__wsForwardDocumentChange = (data) => state.addChange(data);
window.__wsForwardMetadataChange = (data) => state.addMetadata(data?.changes ?? []);
window.__wsForwardPageChange = (data) => {
	if (state.file) state.file.currentPage = data.pageName;
	renderSelection();
};

function sendCommand(method: string, params: Record<string, unknown> = {}, timeoutMs?: number): Promise<any> {
	const fn = window.__bridgeMethodMap?.[method];
	if (fn) return fn(params);
	return window.sendPluginCommand(method, params, timeoutMs ?? 30000);
}

const tools = createToolHost({ state, sendCommand, getFigmaToken: () => settings.figmaToken || null });
const agent = new Agent(tools, state, () => settings);
// Handy from the plugin DevTools console (Plugins › Development › Show/Hide console).
(window as any).__claudeTools = tools;

// ------------------------------------------------------------------ DOM
const $ = <T extends HTMLElement>(sel: string) => document.querySelector(sel) as T;
const app = $("#app");
app.innerHTML = `
<header class="bar">
  <div class="title"><span class="logo">✳</span> Claude</div>
  <div class="sel" id="sel" title="Current selection"></div>
  <div class="actions">
    <button class="icon" id="btn-new" title="New chat">＋</button>
    <button class="icon" id="btn-tools" title="Tools">⚒</button>
    <button class="icon" id="btn-settings" title="Settings">⚙</button>
  </div>
</header>
<main id="log" class="log"></main>
<footer class="composer">
  <div id="attachments" class="attachments"></div>
  <textarea id="input" rows="3" placeholder="Ask Claude to change the design… (Enter to send, Shift+Enter for a new line)"></textarea>
  <div class="composer-row">
    <span id="status" class="status"></span>
    <button id="btn-send" class="primary">Send</button>
  </div>
</footer>
<section id="panel" class="panel hidden"></section>
`;

const log = $("#log");
const input = $<HTMLTextAreaElement>("#input");
const sendBtn = $<HTMLButtonElement>("#btn-send");
const statusEl = $("#status");
const panel = $("#panel");
let pendingImages: Array<{ data: string; mediaType: string }> = [];

function renderSelection() {
	const el = $("#sel");
	const s = state.selection;
	if (!s || s.count === 0) {
		el.textContent = state.file?.currentPage ? state.file.currentPage : "";
		el.classList.remove("has");
		return;
	}
	el.classList.add("has");
	el.textContent = s.count === 1 ? `${s.nodes[0]?.name ?? "1 layer"}` : `${s.count} layers`;
}

function scrollDown() {
	log.scrollTop = log.scrollHeight;
}

function addUserBubble(text: string, images: Array<{ data: string; mediaType: string }>) {
	const div = document.createElement("div");
	div.className = "msg user";
	div.innerHTML = images.map((i) => `<img class="thumb" src="data:${i.mediaType};base64,${i.data}">`).join("") + `<div>${escapeHtml(text).replace(/\n/g, "<br>")}</div>`;
	log.appendChild(div);
	scrollDown();
}

function addNotice(level: string, text: string) {
	const div = document.createElement("div");
	div.className = `notice ${level}`;
	div.textContent = text;
	log.appendChild(div);
	scrollDown();
}

function welcome() {
	log.innerHTML = "";
	const div = document.createElement("div");
	div.className = "welcome";
	div.innerHTML = `
    <h2>Chat with Claude in Figma</h2>
    <p>Claude can read and edit this file with ${tools.size} Figma Console MCP tools: layers, components, variables, styles, auto layout, annotations, FigJam, Slides, accessibility checks and more.</p>
    <p class="hint">Select something on the canvas, then ask. For example:</p>
    <ul class="examples">
      <li>Make this card's spacing use the spacing variables</li>
      <li>Create a button component set with Primary / Secondary and Default / Hover / Disabled</li>
      <li>Check the selected frame for accessibility problems</li>
      <li>Take a screenshot and tell me what looks off</li>
    </ul>
    ${settings.apiKey ? "" : `<p class="warn">First, add your Claude API key in <a href="#" id="open-settings">Settings</a>.</p>`}`;
	log.appendChild(div);
	div.querySelectorAll(".examples li").forEach((li) =>
		li.addEventListener("click", () => {
			input.value = li.textContent ?? "";
			input.focus();
		}),
	);
	div.querySelector("#open-settings")?.addEventListener("click", (e) => {
		e.preventDefault();
		openSettings();
	});
}

// ------------------------------------------------------------------ streaming render
let current: HTMLElement | null = null;
let textBuf = "";
let textEl: HTMLElement | null = null;
let thinkEl: HTMLElement | null = null;
const toolCards = new Map<string, HTMLElement>();
let usageTotals = { input: 0, output: 0, cacheRead: 0 };

function onEvent(e: AgentEvent) {
	switch (e.type) {
		case "assistant_start":
			current = document.createElement("div");
			current.className = "msg assistant";
			log.appendChild(current);
			textEl = null;
			thinkEl = null;
			textBuf = "";
			break;
		case "block_start":
			if (e.blockType === "text") {
				textEl = document.createElement("div");
				textEl.className = "md";
				current?.appendChild(textEl);
				textBuf = "";
			} else if (e.blockType === "thinking" && settings.showThinking) {
				const d = document.createElement("details");
				d.className = "thinking";
				d.innerHTML = "<summary>Thinking</summary><div></div>";
				current?.appendChild(d);
				thinkEl = d.querySelector("div");
			} else if (e.blockType === "tool_use" && e.id && e.name) {
				const card = toolCard(e.id, e.name);
				current?.appendChild(card);
			}
			break;
		case "text_delta":
			textBuf += e.text;
			if (textEl) textEl.innerHTML = renderMarkdown(textBuf);
			break;
		case "thinking_delta":
			if (thinkEl) thinkEl.textContent += e.text;
			break;
		case "tool_search": {
			const d = document.createElement("div");
			d.className = "search";
			d.textContent = `🔎 Looking for tools: “${e.query}”`;
			current?.appendChild(d);
			break;
		}
		case "tool_run": {
			const card = toolCards.get(e.id) ?? toolCard(e.id, e.name);
			if (!card.isConnected) current?.appendChild(card);
			card.classList.add("running");
			const pre = card.querySelector(".tool-input") as HTMLElement;
			pre.textContent = JSON.stringify(e.input, null, 2);
			statusEl.textContent = `Running ${e.name}…`;
			break;
		}
		case "tool_done": {
			const card = toolCards.get(e.id);
			if (!card) break;
			card.classList.remove("running");
			card.classList.add(e.result.isError ? "error" : "ok");
			(card.querySelector(".tool-ms") as HTMLElement).textContent = `${e.ms} ms`;
			fillToolOutput(card.querySelector(".tool-output") as HTMLElement, e.result);
			statusEl.textContent = "Thinking…";
			break;
		}
		case "notice":
			addNotice(e.level, e.text);
			break;
		case "usage":
			usageTotals.input += (e.usage?.input_tokens ?? 0) + (e.usage?.cache_creation_input_tokens ?? 0);
			usageTotals.cacheRead += e.usage?.cache_read_input_tokens ?? 0;
			usageTotals.output += e.usage?.output_tokens ?? 0;
			break;
		case "done":
			setBusy(false);
			statusEl.textContent = `${fmt(usageTotals.input + usageTotals.cacheRead)} in · ${fmt(usageTotals.output)} out`;
			statusEl.title = `Input ${usageTotals.input} (+${usageTotals.cacheRead} from cache), output ${usageTotals.output} tokens this chat`;
			break;
	}
	scrollDown();
}

const fmt = (n: number) => (n >= 1000 ? `${(n / 1000).toFixed(1)}k` : String(n));

function toolCard(id: string, name: string) {
	const card = document.createElement("details");
	card.className = "tool";
	card.innerHTML = `<summary><span class="dot"></span><code>${escapeHtml(name)}</code><span class="tool-ms"></span></summary>
    <div class="tool-body"><div class="label">Input</div><pre class="tool-input"></pre><div class="label">Result</div><div class="tool-output"></div></div>`;
	toolCards.set(id, card);
	return card;
}

function fillToolOutput(el: HTMLElement, result: ToolResult) {
	el.innerHTML = "";
	for (const c of result.content) {
		if (c.type === "image") {
			const img = document.createElement("img");
			img.className = "shot";
			img.src = `data:${c.mimeType};base64,${c.data}`;
			el.appendChild(img);
		} else {
			const pre = document.createElement("pre");
			let t = c.text;
			try {
				t = JSON.stringify(JSON.parse(t), null, 2);
			} catch {}
			pre.textContent = t.length > 20000 ? `${t.slice(0, 20000)}\n…` : t;
			el.appendChild(pre);
		}
	}
}

function setBusy(busy: boolean) {
	sendBtn.textContent = busy ? "Stop" : "Send";
	sendBtn.classList.toggle("stop", busy);
	if (busy) statusEl.textContent = "Thinking…";
}

async function send() {
	if (agent.busy) {
		agent.stop();
		return;
	}
	const text = input.value.trim();
	if (!text && pendingImages.length === 0) return;
	if (log.querySelector(".welcome")) log.innerHTML = "";
	const imgs = pendingImages;
	pendingImages = [];
	renderAttachments();
	input.value = "";
	addUserBubble(text, imgs);
	setBusy(true);
	await agent.send(text || "(see image)", imgs, onEvent);
}

sendBtn.addEventListener("click", send);
input.addEventListener("keydown", (e) => {
	if (e.key === "Enter" && !e.shiftKey && !e.isComposing) {
		e.preventDefault();
		send();
	}
});
input.addEventListener("paste", (e) => {
	const items = e.clipboardData?.items ?? [];
	for (const item of Array.from(items)) {
		if (item.type.startsWith("image/")) {
			const file = item.getAsFile();
			if (!file) continue;
			e.preventDefault();
			const reader = new FileReader();
			reader.onload = () => {
				const url = String(reader.result);
				pendingImages.push({ data: url.split(",")[1], mediaType: file.type });
				renderAttachments();
			};
			reader.readAsDataURL(file);
		}
	}
});

function renderAttachments() {
	const el = $("#attachments");
	el.innerHTML = pendingImages.map((i, n) => `<span class="att"><img src="data:${i.mediaType};base64,${i.data}"><button data-n="${n}">×</button></span>`).join("");
	el.querySelectorAll("button").forEach((b) =>
		b.addEventListener("click", () => {
			pendingImages.splice(Number(b.dataset.n), 1);
			renderAttachments();
		}),
	);
}

$("#btn-new").addEventListener("click", () => {
	if (agent.busy) agent.stop();
	agent.reset();
	toolCards.clear();
	usageTotals = { input: 0, output: 0, cacheRead: 0 };
	statusEl.textContent = "";
	welcome();
});

// ------------------------------------------------------------------ panels
function closePanel() {
	panel.classList.add("hidden");
	panel.innerHTML = "";
}

function openSettings() {
	panel.classList.remove("hidden");
	const models = ["claude-opus-5-5", "claude-sonnet-5-5", "claude-haiku-5-5", "claude-fable-5-2"];
	const isCustom = !models.includes(settings.model);
	panel.innerHTML = `
  <div class="panel-head"><h3>Settings</h3><button class="icon" id="close">✕</button></div>
  <label>Claude API key
    <input type="password" id="s-key" placeholder="sk-ant-…" value="${escapeHtml(settings.apiKey)}" autocomplete="off">
    <small>From <a href="https://platform.claude.com/settings/keys" target="_blank">platform.claude.com</a>. Stored only on this computer, in Figma's plugin storage.</small>
  </label>
  <label>Model
    <select id="s-model">
      ${models.map((m) => `<option ${m === settings.model ? "selected" : ""}>${m}</option>`).join("")}
      <option value="__custom" ${isCustom ? "selected" : ""}>Other…</option>
    </select>
    <input id="s-model-custom" class="${isCustom ? "" : "hidden"}" placeholder="model id" value="${isCustom ? escapeHtml(settings.model) : ""}">
  </label>
  <label>Effort
    <select id="s-effort">${["low", "medium", "high", "xhigh", "max"].map((x) => `<option ${x === settings.effort ? "selected" : ""}>${x}</option>`).join("")}</select>
    <small>Higher effort: more careful, slower, more tokens.</small>
  </label>
  <label>Loading tools
    <select id="s-loading">
      <option value="search" ${settings.toolLoading === "search" ? "selected" : ""}>Core tools + tool search (recommended)</option>
      <option value="all" ${settings.toolLoading === "all" ? "selected" : ""}>Send all ${tools.size} tools every time (~50k tokens)</option>
    </select>
  </label>
  <label class="row"><input type="checkbox" id="s-think" ${settings.showThinking ? "checked" : ""}> Show Claude's thinking summary</label>
  <label>Figma personal access token (optional)
    <input type="password" id="s-figma" placeholder="figd_…" value="${escapeHtml(settings.figmaToken)}" autocomplete="off">
    <small>Only for tools that use the Figma REST API: comments, version history, published libraries, analytics. Create one in Figma › Settings › Security.</small>
  </label>
  <div class="panel-actions"><button class="primary" id="s-save">Save</button></div>`;
	$("#close").addEventListener("click", closePanel);
	const modelSel = $<HTMLSelectElement>("#s-model");
	modelSel.addEventListener("change", () => $("#s-model-custom").classList.toggle("hidden", modelSel.value !== "__custom"));
	$("#s-save").addEventListener("click", async () => {
		const model = modelSel.value === "__custom" ? $<HTMLInputElement>("#s-model-custom").value.trim() : modelSel.value;
		settings = {
			apiKey: $<HTMLInputElement>("#s-key").value.trim(),
			figmaToken: $<HTMLInputElement>("#s-figma").value.trim(),
			model: model || DEFAULT_SETTINGS.model,
			effort: $<HTMLSelectElement>("#s-effort").value as AgentSettings["effort"],
			toolLoading: $<HTMLSelectElement>("#s-loading").value as AgentSettings["toolLoading"],
			showThinking: $<HTMLInputElement>("#s-think").checked,
		};
		await chatCall("CHAT_SAVE_SETTINGS", { settings });
		notify("Settings saved");
		closePanel();
		if (log.querySelector(".welcome")) welcome();
	});
}

function openTools() {
	panel.classList.remove("hidden");
	const groups = new Map<string, string[]>();
	for (const t of tools.values()) {
		if (!groups.has(t.group)) groups.set(t.group, []);
		groups.get(t.group)!.push(t.name);
	}
	const sorted = [...groups.entries()].sort((a, b) => a[0].localeCompare(b[0]));
	panel.innerHTML = `
  <div class="panel-head"><h3>${tools.size} tools</h3><button class="icon" id="close">✕</button></div>
  <input id="t-filter" placeholder="Filter…">
  <p class="hint">Bold = always loaded. The rest load when Claude searches for them.</p>
  <div id="t-list">${sorted
		.map(
			([g, names]) =>
				`<div class="tgroup"><h4>${escapeHtml(g)}</h4>${names
					.sort()
					.map((n) => `<details class="tdesc" data-name="${n}"><summary>${CORE_TOOLS.includes(n) ? `<b>${n}</b>` : n}</summary><p>${escapeHtml(tools.get(n)!.description)}</p></details>`)
					.join("")}</div>`,
		)
		.join("")}</div>
  <h4>Not available inside a plugin</h4>
  <ul class="notported">${NOT_PORTED.map(([n, why]) => `<li><code>${n}</code>: ${why}</li>`).join("")}</ul>`;
	$("#close").addEventListener("click", closePanel);
	const filter = $<HTMLInputElement>("#t-filter");
	filter.addEventListener("input", () => {
		const q = filter.value.toLowerCase();
		panel.querySelectorAll<HTMLElement>(".tdesc").forEach((d) => {
			d.style.display = !q || d.dataset.name!.includes(q) || d.textContent!.toLowerCase().includes(q) ? "" : "none";
		});
	});
}

$("#btn-settings").addEventListener("click", () => (panel.classList.contains("hidden") ? openSettings() : closePanel()));
$("#btn-tools").addEventListener("click", () => (panel.classList.contains("hidden") ? openTools() : closePanel()));

// ------------------------------------------------------------------ start
(async () => {
	const loaded = await chatCall("CHAT_LOAD_SETTINGS");
	settings = { ...DEFAULT_SETTINGS, ...(loaded?.settings ?? {}) };
	try {
		const info = await window.sendPluginCommand("GET_FILE_INFO", {}, 5000);
		const fi = info?.fileInfo ?? info?.data;
		if (fi) {
			state.file = fi;
			if (fi.selection) state.setSelection(fi.selection);
		}
	} catch (err) {
		console.warn("GET_FILE_INFO failed", err);
	}
	renderSelection();
	welcome();
	if (!settings.apiKey) openSettings();
	input.focus();
})();
