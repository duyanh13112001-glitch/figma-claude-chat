import { BridgeState } from "./bridge-state.js";
import { createToolHost, type ToolResult } from "./tool-host.js";
import { BridgeConnection, type ChatEvent, type BridgeSettings } from "./bridge-connection.js";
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
	["figma_ds_analyze, figma_ds_extract_tokens, figma_ds_extract_component, figma_ds_scaffold, figma_ds_setup_storybook, figma_ds_status, figma_ds_verify", "đọc và ghi codebase trên ổ đĩa"],
	["figma_preview_code_connect, figma_publish_code_connect, figma_unpublish_code_connect", "chạy Code Connect CLI trong repo"],
	["figma_import_html", "cần Chrome headless để chụp trang web"],
	["figma_execute_across_files", "cần plugin mở ở nhiều file cùng lúc"],
	["figma_pair_plugin", "ghép với cloud relay, plugin này không dùng"],
	["figma_enable_toolsets, figma_call", "công tắc danh sách tool của MCP; Claude Code tự tìm tool khi cần"],
];

const DEFAULT_SETTINGS: BridgeSettings & { figmaToken: string } = {
	figmaToken: "",
	model: "",
	effort: "high",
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
	bridge.updateFile(state.file);
	renderSelection();
};

function sendCommand(method: string, params: Record<string, unknown> = {}, timeoutMs?: number): Promise<any> {
	const fn = window.__bridgeMethodMap?.[method];
	if (fn) return fn(params);
	return window.sendPluginCommand(method, params, timeoutMs ?? 30000);
}

const tools = createToolHost({ state, sendCommand, getFigmaToken: () => settings.figmaToken || null });
const bridge = new BridgeConnection(
	tools,
	() => ({ file: state.file, settings: bridgeSettings() }),
	(e) => onEvent(e),
	(connected) => renderBridgeStatus(connected),
);
const bridgeSettings = (): BridgeSettings => ({ model: settings.model, effort: settings.effort, showThinking: settings.showThinking });
// Handy from the plugin DevTools console (Plugins › Development › Show/Hide console).
(window as any).__claudeTools = tools;

// ------------------------------------------------------------------ DOM
const $ = <T extends HTMLElement>(sel: string) => document.querySelector(sel) as T;
const app = $("#app");
app.innerHTML = `
<header class="bar">
  <div class="title"><span class="logo">✳</span> Claude <span id="bridge-dot" class="bridge-dot" title="Cầu nối Claude Code"></span></div>
  <div class="sel" id="sel" title="Đang chọn"></div>
  <div class="actions">
    <button class="icon" id="btn-new" title="Chat mới">＋</button>
    <button class="icon" id="btn-tools" title="Danh sách tool">⚒</button>
    <button class="icon" id="btn-settings" title="Cài đặt">⚙</button>
  </div>
</header>
<div id="bridge-banner" class="banner hidden"></div>
<main id="log" class="log"></main>
<footer class="composer">
  <div id="attachments" class="attachments"></div>
  <textarea id="input" rows="3" placeholder="Chọn layer trên canvas rồi nhờ Claude sửa… (Enter để gửi, Shift+Enter xuống dòng)"></textarea>
  <div class="composer-row">
    <span id="status" class="status"></span>
    <button id="btn-send" class="primary">Gửi</button>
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
	el.textContent = s.count === 1 ? `◆ ${s.nodes[0]?.name ?? "1 layer"}` : `◆ ${s.count} layer`;
}

function renderBridgeStatus(connected: boolean) {
	const dot = $("#bridge-dot");
	dot.classList.toggle("on", connected);
	dot.title = connected ? "Đã nối với Claude Code trên máy" : "Chưa nối được với cầu nối Claude Code";
	const banner = $("#bridge-banner");
	banner.classList.toggle("hidden", connected);
	if (!connected) {
		banner.innerHTML = `<b>Chưa thấy cầu nối Claude Code.</b> Mở thư mục <code>bridge</code> của plugin, chạy <code>setup-windows.cmd</code> một lần (lần sau nó tự bật khi mở máy), hoặc chạy <code>npm start</code> trong thư mục đó. Plugin tự nối lại sau vài giây.`;
	}
}

function scrollDown() {
	log.scrollTop = log.scrollHeight;
}

function addUserBubble(text: string, images: Array<{ data: string; mediaType: string }>, selectionLabel: string) {
	const div = document.createElement("div");
	div.className = "msg user";
	div.innerHTML =
		images.map((i) => `<img class="thumb" src="data:${i.mediaType};base64,${i.data}">`).join("") +
		(selectionLabel ? `<div class="ctx">◆ ${escapeHtml(selectionLabel)}</div>` : "") +
		`<div>${escapeHtml(text).replace(/\n/g, "<br>")}</div>`;
	log.appendChild(div);
	scrollDown();
}

function addNotice(level: string, text: string) {
	const div = document.createElement("div");
	div.className = `notice ${level}`;
	div.innerHTML = renderMarkdown(text);
	log.appendChild(div);
	scrollDown();
}

function welcome() {
	log.innerHTML = "";
	const div = document.createElement("div");
	div.className = "welcome";
	div.innerHTML = `
    <h2>Chat với Claude ngay trong Figma</h2>
    <p>Claude chạy bằng Claude Code trên máy của bạn (gói Pro/Max, không cần API key) và sửa file này bằng ${tools.size} tool của Figma Console MCP: layer, component, biến, style, auto layout, annotation, FigJam, Slides, kiểm tra accessibility…</p>
    <p class="hint">Chọn frame hoặc layer trên canvas rồi nhờ, ví dụ:</p>
    <ul class="examples">
      <li>Đổi padding và gap của card này sang các biến spacing</li>
      <li>Tạo component set Button: Primary / Secondary, Default / Hover / Disabled</li>
      <li>Kiểm tra accessibility của frame đang chọn</li>
      <li>Chụp màn hình rồi chỉ ra chỗ nào chưa ổn</li>
    </ul>`;
	log.appendChild(div);
	div.querySelectorAll(".examples li").forEach((li) =>
		li.addEventListener("click", () => {
			input.value = li.textContent ?? "";
			input.focus();
		}),
	);
}

// ------------------------------------------------------------------ streaming render
let current: HTMLElement | null = null;
let textBuf = "";
let textEl: HTMLElement | null = null;
let thinkEl: HTMLElement | null = null;
const toolCards = new Map<string, HTMLElement>();
/** Cards drawn from the stream (by tool name) that are waiting for their call. */
const waitingCards = new Map<string, HTMLElement[]>();
let usageTotals = { input: 0, output: 0 };

function ensureCurrent() {
	if (!current) {
		current = document.createElement("div");
		current.className = "msg assistant";
		log.appendChild(current);
	}
	return current;
}

function onEvent(e: ChatEvent) {
	switch (e.type) {
		case "assistant_start":
			current = null;
			ensureCurrent();
			textEl = null;
			thinkEl = null;
			textBuf = "";
			break;
		case "block_start":
			if (e.blockType === "text") {
				textEl = document.createElement("div");
				textEl.className = "md";
				ensureCurrent().appendChild(textEl);
				textBuf = "";
			} else if (e.blockType === "thinking" && settings.showThinking) {
				const d = document.createElement("details");
				d.className = "thinking";
				d.innerHTML = "<summary>Suy nghĩ</summary><div></div>";
				ensureCurrent().appendChild(d);
				thinkEl = d.querySelector("div");
			} else if (e.blockType === "tool_use" && e.name && e.name !== "ToolSearch") {
				const card = toolCard(e.name);
				ensureCurrent().appendChild(card);
				const list = waitingCards.get(e.name) ?? [];
				list.push(card);
				waitingCards.set(e.name, list);
			}
			break;
		case "text_delta":
			if (!textEl) onEvent({ type: "block_start", blockType: "text" });
			textBuf += e.text;
			if (textEl) textEl.innerHTML = renderMarkdown(textBuf);
			break;
		case "thinking_delta":
			if (thinkEl) thinkEl.textContent += e.text;
			break;
		case "tool_search": {
			const d = document.createElement("div");
			d.className = "search";
			d.textContent = `🔎 Tìm tool: “${e.query}”`;
			ensureCurrent().appendChild(d);
			break;
		}
		case "tool_run": {
			const card = waitingCards.get(e.name)?.shift() ?? toolCard(e.name);
			if (!card.isConnected) ensureCurrent().appendChild(card);
			toolCards.set(e.id, card);
			card.classList.add("running");
			(card.querySelector(".tool-input") as HTMLElement).textContent = JSON.stringify(e.input, null, 2);
			statusEl.textContent = `Đang chạy ${e.name}…`;
			break;
		}
		case "tool_done": {
			const card = toolCards.get(e.id);
			if (!card) break;
			card.classList.remove("running");
			card.classList.add(e.result.isError ? "error" : "ok");
			(card.querySelector(".tool-ms") as HTMLElement).textContent = `${e.ms} ms`;
			fillToolOutput(card.querySelector(".tool-output") as HTMLElement, e.result);
			statusEl.textContent = "Claude đang làm…";
			break;
		}
		case "session":
			statusEl.title = `Model: ${e.model}`;
			break;
		case "notice":
			addNotice(e.level, e.text);
			break;
		case "done":
			if (e.usage) {
				usageTotals.input += (e.usage.input_tokens ?? 0) + (e.usage.cache_read_input_tokens ?? 0) + (e.usage.cache_creation_input_tokens ?? 0);
				usageTotals.output += e.usage.output_tokens ?? 0;
			}
			waitingCards.clear();
			current = null;
			setBusy(false);
			statusEl.textContent = usageTotals.input ? `${fmt(usageTotals.input)} vào · ${fmt(usageTotals.output)} ra` : "";
			break;
	}
	scrollDown();
}

const fmt = (n: number) => (n >= 1000 ? `${(n / 1000).toFixed(1)}k` : String(n));

function toolCard(name: string) {
	const card = document.createElement("details");
	card.className = "tool";
	card.innerHTML = `<summary><span class="dot"></span><code>${escapeHtml(name)}</code><span class="tool-ms"></span></summary>
    <div class="tool-body"><div class="label">Đầu vào</div><pre class="tool-input"></pre><div class="label">Kết quả</div><div class="tool-output"></div></div>`;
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
	sendBtn.textContent = busy ? "Dừng" : "Gửi";
	sendBtn.classList.toggle("stop", busy);
	if (busy) statusEl.textContent = "Claude đang làm…";
}

/** Page and selection, sent with every message so "this" means the selection. */
function contextNote(): { note: string; label: string } {
	const sel = state.selection;
	const page = state.file?.currentPage;
	const parts: string[] = [];
	let label = "";
	if (page) parts.push(`page "${page}"`);
	if (sel && sel.count > 0) {
		const list = sel.nodes
			.slice(0, 10)
			.map((n) => `${n.type} "${n.name}" (${n.id})`)
			.join(", ");
		parts.push(`selection: ${list}${sel.count > 10 ? ` and ${sel.count - 10} more` : ""}`);
		label = sel.count === 1 ? (sel.nodes[0]?.name ?? "1 layer") : `${sel.count} layer`;
	} else parts.push("nothing selected");
	return { note: `<figma_context>${parts.join("; ")}</figma_context>`, label };
}

function send() {
	if (bridge.busy) {
		bridge.stop();
		return;
	}
	const text = input.value.trim();
	if (!text && pendingImages.length === 0) return;
	if (!bridge.connected) {
		addNotice("error", "Chưa nối được với cầu nối Claude Code trên máy. Xem hướng dẫn ở dải màu phía trên.");
		return;
	}
	if (log.querySelector(".welcome")) log.innerHTML = "";
	const imgs = pendingImages;
	const ctx = contextNote();
	if (!bridge.chat(`${ctx.note}\n\n${text || "(xem ảnh)"}`, imgs)) {
		addNotice("error", "Không gửi được tin nhắn tới cầu nối.");
		return;
	}
	pendingImages = [];
	renderAttachments();
	input.value = "";
	addUserBubble(text, imgs, ctx.label);
	current = null;
	setBusy(true);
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
	bridge.newChat();
	toolCards.clear();
	waitingCards.clear();
	usageTotals = { input: 0, output: 0 };
	current = null;
	setBusy(false);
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
	const models: Array<[string, string]> = [
		["", "Mặc định của Claude Code"],
		["opus", "Opus (mới nhất)"],
		["sonnet", "Sonnet (mới nhất, nhanh hơn)"],
		["haiku", "Haiku (nhanh nhất)"],
	];
	const isCustom = !models.some(([v]) => v === settings.model);
	panel.innerHTML = `
  <div class="panel-head"><h3>Cài đặt</h3><button class="icon" id="close">✕</button></div>
  <p class="hint">Claude chạy bằng Claude Code trên máy bạn, dùng tài khoản đã đăng nhập trong lệnh <code>claude</code> (gói Pro/Max). ${bridge.connected ? `Cầu nối: đã kết nối${bridge.bridgeVersion ? ` (v${escapeHtml(bridge.bridgeVersion)})` : ""}.` : "Cầu nối: <b>chưa kết nối</b>."}</p>
  <label>Model
    <select id="s-model">
      ${models.map(([v, l]) => `<option value="${v}" ${v === settings.model ? "selected" : ""}>${l}</option>`).join("")}
      <option value="__custom" ${isCustom ? "selected" : ""}>Khác…</option>
    </select>
    <input id="s-model-custom" class="${isCustom ? "" : "hidden"}" placeholder="vd. claude-opus-5-5" value="${isCustom ? escapeHtml(settings.model) : ""}">
  </label>
  <label>Mức suy nghĩ (effort)
    <select id="s-effort">${["low", "medium", "high", "xhigh", "max"].map((x) => `<option ${x === settings.effort ? "selected" : ""}>${x}</option>`).join("")}</select>
    <small>Cao hơn: cẩn thận hơn nhưng chậm hơn và tốn hạn mức hơn.</small>
  </label>
  <label class="row"><input type="checkbox" id="s-think" ${settings.showThinking ? "checked" : ""}> Hiện tóm tắt suy nghĩ của Claude</label>
  <label>Figma personal access token (không bắt buộc)
    <input type="password" id="s-figma" placeholder="figd_…" value="${escapeHtml(settings.figmaToken)}" autocomplete="off">
    <small>Chỉ cần cho tool đọc Figma REST API: comment, lịch sử version, thư viện đã publish, analytics. Tạo trong Figma › Settings › Security.</small>
  </label>
  <div class="panel-actions"><button class="primary" id="s-save">Lưu</button></div>`;
	$("#close").addEventListener("click", closePanel);
	const modelSel = $<HTMLSelectElement>("#s-model");
	modelSel.addEventListener("change", () => $("#s-model-custom").classList.toggle("hidden", modelSel.value !== "__custom"));
	$("#s-save").addEventListener("click", async () => {
		const model = modelSel.value === "__custom" ? $<HTMLInputElement>("#s-model-custom").value.trim() : modelSel.value;
		settings = {
			figmaToken: $<HTMLInputElement>("#s-figma").value.trim(),
			model,
			effort: $<HTMLSelectElement>("#s-effort").value as BridgeSettings["effort"],
			showThinking: $<HTMLInputElement>("#s-think").checked,
		};
		await chatCall("CHAT_SAVE_SETTINGS", { settings });
		bridge.updateSettings(bridgeSettings());
		notify("Đã lưu cài đặt");
		closePanel();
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
  <div class="panel-head"><h3>${tools.size} tool</h3><button class="icon" id="close">✕</button></div>
  <input id="t-filter" placeholder="Lọc…">
  <p class="hint">Claude Code tự tìm và nạp tool khi cần.</p>
  <div id="t-list">${sorted
		.map(
			([g, names]) =>
				`<div class="tgroup"><h4>${escapeHtml(g)}</h4>${names
					.sort()
					.map((n) => `<details class="tdesc" data-name="${n}"><summary>${n}</summary><p>${escapeHtml(tools.get(n)!.description)}</p></details>`)
					.join("")}</div>`,
		)
		.join("")}</div>
  <h4>Không chạy được trong plugin</h4>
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
	const { apiKey: _dropped, toolLoading: _old, ...rest } = loaded?.settings ?? {};
	settings = { ...DEFAULT_SETTINGS, ...rest };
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
	renderBridgeStatus(false);
	welcome();
	bridge.connect();
	input.focus();
})();
