// One chat session per connected plugin (one per open Figma file).
import { query as sdkQuery } from "@anthropic-ai/claude-agent-sdk";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { findClaudeExecutable } from "./find-claude.mjs";

const claudePath = findClaudeExecutable();

const TOOL_TIMEOUT_MS = 10 * 60 * 1000;
const MCP_PREFIX = "mcp__figma__";

/** Messages pushed into a running Claude Code session. */
function createInputQueue() {
	const items = [];
	let wake = null;
	let closed = false;
	return {
		push(m) {
			items.push(m);
			wake?.();
			wake = null;
		},
		close() {
			closed = true;
			wake?.();
			wake = null;
		},
		async *[Symbol.asyncIterator]() {
			while (true) {
				while (items.length) yield items.shift();
				if (closed) return;
				await new Promise((r) => (wake = r));
			}
		},
	};
}

function systemPrompt(file, useSkills) {
	return `You are Claude, working inside a Figma plugin that the user opened in their Figma file. The user chats with you in a panel on the Figma canvas and watches you edit the file live.

Your tools are the Figma Console MCP tool set (the mcp__figma__* tools), running directly in the plugin through the Figma Plugin API:
- When a tool's description mentions the "Desktop Bridge plugin", that is this plugin, and it is always connected.
- "FIGMA_ACCESS_TOKEN" means the Figma personal access token the user can add in the plugin's Settings. Tools that call the Figma REST API (comments, versions, published libraries, analytics) need it; if one fails for that reason, tell the user to add it in Settings.
- The plugin lives in one file, so tools that switch or list files only see this file. fileKey parameters can be left out.
- If you don't see a tool you need, search for it with ToolSearch (for example "variables collection", "auto layout", "annotations", "component properties", "comments", "slides", "sticky"). figma_execute runs arbitrary Plugin API JavaScript when no tool fits.
- You have no shell here and cannot change files on disk: everything happens in Figma.${useSkills ? `
- Skills installed in the user's Claude Code are available through the Skill tool. When the user attaches a skill to a message ("Dùng skill: ..."), load it with the Skill tool first and follow it, using the Figma tools for anything it asks you to do in Figma. Read, Glob and Grep are available only so you can read a skill's own reference files.` : ""}
- Files the user attaches (images, PDFs, text) arrive in their message; use them as references for the design work.

How to work:
- Each user message starts with a <figma_context> block: the current page and the layers the user has selected. "This", "it", "the frame" usually mean the selection. Work on the selection instead of asking the user to describe it.
- Prefer the file's own components, variables and styles over hardcoded values.
- After visual changes, check your work with figma_take_screenshot (or figma_capture_screenshot) before saying it is done.
- Keep the file tidy: name the layers you create and put new frames where they don't overlap existing work.
- Reply in the user's language. Keep replies short; the user can see the canvas.

Current file: ${file ? `"${file.fileName}" (${file.editorType ?? "figma"})` : "unknown"}.`;
}

const AUTH_HELP =
	"Claude Code chưa đăng nhập trên máy này. Mở PowerShell hoặc Terminal, chạy lệnh `claude`, gõ /login và đăng nhập bằng tài khoản Claude (Pro/Max), rồi gửi lại tin nhắn.";

const ERROR_TEXT = {
	authentication_failed: AUTH_HELP,
	oauth_org_not_allowed: "Tài khoản Claude này không được phép dùng Claude Code. Kiểm tra lại tài khoản đăng nhập trong `claude`.",
	account_on_hold: "Tài khoản Claude đang bị tạm khóa.",
	verification_required: "Tài khoản Claude cần xác minh. Mở `claude` trong Terminal để làm theo hướng dẫn.",
	billing_error: "Gói Claude có vấn đề thanh toán, hoặc đã hết hạn mức.",
	rate_limit: "Đã chạm giới hạn sử dụng của gói Claude. Chờ một lúc rồi thử lại.",
	overloaded: "Claude đang quá tải. Thử lại sau ít phút.",
	model_not_found: "Không tìm thấy model đã chọn. Đổi model trong Settings.",
	max_output_tokens: "Câu trả lời quá dài và bị cắt.",
};

export function createSession({ send, log, workDir, version, queryFn = sdkQuery }) {
	let tools = [];
	let file = null;
	let settings = { model: "", effort: "high", showThinking: false, skills: true };
	let q = null;
	let input = null;
	let sessionId = null;
	let callSeq = 0;
	const pending = new Map();

	function buildMcpServer() {
		const server = new McpServer({ name: "figma", version });
		server.server.registerCapabilities({ tools: {} });
		server.server.setRequestHandler(ListToolsRequestSchema, async () => ({
			tools: tools.map((t) => ({ name: t.name, description: t.description, inputSchema: t.inputSchema })),
		}));
		server.server.setRequestHandler(CallToolRequestSchema, async (req) => callPlugin(req.params.name, req.params.arguments ?? {}));
		return server;
	}

	/** Run a tool inside the plugin and wait for its result. */
	function callPlugin(name, args) {
		const id = ++callSeq;
		return new Promise((resolve) => {
			const timer = setTimeout(() => {
				pending.delete(id);
				resolve({ content: [{ type: "text", text: `Tool ${name} timed out after ${TOOL_TIMEOUT_MS / 1000}s in the plugin.` }], isError: true });
			}, TOOL_TIMEOUT_MS);
			pending.set(id, (result) => {
				clearTimeout(timer);
				resolve(result);
			});
			send({ type: "tool_call", id, name, args });
		});
	}

	let turnDone = true;
	// /usage runs locally in Claude Code (no model call) and returns the plan's meters.
	let probe = null;
	let probeWanted = false;
	let lastRateLimit = null;
	let chatQueued = false;

	function requestUsage() {
		if (probe) return;
		if (!turnDone) {
			probeWanted = true;
			return;
		}
		if (!q && !start()) return;
		probeWanted = false;
		probe = { report: null, timer: setTimeout(() => endProbe(), 20000) };
		turnDone = false;
		input.push({ type: "user", message: { role: "user", content: "/usage" }, parent_tool_use_id: null, session_id: sessionId ?? "" });
	}

	function endProbe() {
		if (!probe) return;
		clearTimeout(probe.timer);
		const report = probe.report;
		probe = null;
		// A chat sent while /usage ran is queued behind it and still running.
		if (!chatQueued) turnDone = true;
		chatQueued = false;
		send({ type: "usage", limits: report?.rate_limits?.limits ?? null, extra: report?.rate_limits?.extra_usage ?? null, rateLimit: lastRateLimit, at: Date.now() });
	}

	function start() {
		input = createInputQueue();
		const useSkills = settings.skills !== false;
		const env = { ...process.env, CLAUDE_AGENT_SDK_CLIENT_APP: `figma-claude-bridge/${version}` };
		// Use the Claude Code login (Pro/Max), never an API key that happens to be set.
		delete env.ANTHROPIC_API_KEY;
		delete env.ANTHROPIC_AUTH_TOKEN;
		const options = {
			cwd: workDir,
			env,
			// "user" loads the skills and plugins from the user's own Claude Code setup.
			settingSources: useSkills ? ["user"] : [],
			systemPrompt: systemPrompt(file, useSkills),
			mcpServers: { figma: { type: "sdk", name: "figma", instance: buildMcpServer() } },
			tools: useSkills ? ["ToolSearch", "Skill", "Read", "Glob", "Grep"] : ["ToolSearch"],
			allowedTools: useSkills ? ["mcp__figma", "ToolSearch", "Skill", "Read", "Glob", "Grep"] : ["mcp__figma", "ToolSearch"],
			...(useSkills ? { skills: "all" } : {}),
			permissionMode: "dontAsk",
			includePartialMessages: true,
			effort: settings.effort || "high",
			...(settings.showThinking ? { thinking: { type: "adaptive", display: "summarized" } } : {}),
			...(settings.model ? { model: settings.model } : {}),
			...(sessionId ? { resume: sessionId } : {}),
			...(claudePath ? { pathToClaudeCodeExecutable: claudePath } : {}),
			...(process.env.FIGMA_CLAUDE_DEBUG ? { stderr: (d) => log("claude:", String(d).trim()) } : {}),
		};
		let current;
		try {
			current = queryFn({ prompt: input, options });
		} catch (err) {
			input = null;
			log("could not start Claude Code", String(err?.stack || err));
			send({ type: "notice", level: "error", text: describeStartError(err) });
			send({ type: "done", stopReason: "error" });
			return false;
		}
		q = current;
		log(`session started (model: ${settings.model || "default"}, effort: ${options.effort}${sessionId ? `, resume ${sessionId}` : ""})`);
		(async () => {
			try {
				for await (const m of current) {
					if (process.env.FIGMA_CLAUDE_DEBUG) log("sdk:", m.type, m.subtype ?? "");
					onSdkMessage(m);
				}
			} catch (err) {
				log("session error", String(err?.stack || err));
				// After a result the SDK can still throw the same error (e.g. "Not logged in"):
				// the user has already seen it, so do not show it twice.
				if (probe) {
					clearTimeout(probe.timer);
					probe = null;
					chatQueued = false;
				}
				if (!turnDone) {
					send({ type: "notice", level: "error", text: describeStartError(err) });
					send({ type: "done", stopReason: "error" });
				}
				turnDone = true;
			} finally {
				if (q === current) {
					q = null;
					input = null;
				}
			}
		})();
		return true;
	}

	async function sendSkills() {
		if (!q || settings.skills === false) return send({ type: "skills", skills: [] });
		try {
			const cmds = (await q.supportedCommands?.()) ?? [];
			const skills = cmds
				.filter((c) => !c.builtin && !/\(MCP\)$/.test(c.name))
				.map((c) => ({ name: c.name, description: c.description ?? "", argumentHint: c.argumentHint ?? "" }))
				.sort((a, b) => a.name.localeCompare(b.name));
			send({ type: "skills", skills });
		} catch (err) {
			log("could not list skills", String(err));
		}
	}

	function stopQuery() {
		if (probe) {
			clearTimeout(probe.timer);
			probe = null;
			chatQueued = false;
		}
		turnDone = true;
		if (!q) return;
		try {
			input?.close();
			q.close?.();
		} catch {}
		q = null;
		input = null;
	}

	function onSdkMessage(m) {
		if (probe && m.type !== "system" && m.type !== "rate_limit_event") {
			if (m.type === "assistant" && m.usage_report) probe.report = m.usage_report;
			if (m.type === "result") endProbe();
			return;
		}
		switch (m.type) {
			case "system":
				if (m.subtype === "init") {
					sessionId = m.session_id;
					const figma = (m.mcp_servers || []).find((s) => s.name === "figma");
					log(`init: model ${m.model}, key source ${m.apiKeySource}, figma MCP ${figma?.status}`);
					send({ type: "session", model: m.model, sessionId: m.session_id, mcpStatus: figma?.status ?? "unknown" });
					sendSkills();
					if (figma && figma.status !== "connected") send({ type: "notice", level: "warn", text: `Figma tools are not connected (${figma.status}).` });
				}
				break;
			case "stream_event": {
				if (m.parent_tool_use_id) break;
				const ev = m.event;
				if (ev.type === "message_start") send({ type: "assistant_start" });
				else if (ev.type === "content_block_start") {
					const b = ev.content_block;
					const name = typeof b.name === "string" ? b.name.replace(MCP_PREFIX, "") : undefined;
					send({ type: "block_start", blockType: b.type, name, id: b.id });
				} else if (ev.type === "content_block_delta") {
					if (ev.delta.type === "text_delta") send({ type: "text_delta", text: ev.delta.text });
					else if (ev.delta.type === "thinking_delta") send({ type: "thinking_delta", text: ev.delta.thinking });
				}
				break;
			}
			case "assistant":
				if (m.error) send({ type: "notice", level: "error", text: ERROR_TEXT[m.error] ?? `Claude error: ${m.error}` });
				for (const b of m.message?.content ?? []) {
					if (b.type === "tool_use" && b.name === "ToolSearch" && typeof b.input?.query === "string") {
						send({ type: "tool_search", query: b.input.query });
					}
				}
				break;
			case "result":
				if (m.subtype !== "success") {
					const errs = Array.isArray(m.errors) ? m.errors.join("; ") : "";
					if (errs) send({ type: "notice", level: "error", text: errs });
				}
				turnDone = true;
				send({ type: "done", stopReason: m.subtype, usage: m.usage ?? null, durationMs: m.duration_ms ?? null });
				// Refresh the plan meters after every reply (local command, costs nothing).
				setTimeout(requestUsage, 300);
				break;
			case "rate_limit_event":
				if (m.rate_limit_info) {
					lastRateLimit = m.rate_limit_info;
					send({ type: "rate_limit", info: m.rate_limit_info });
				}
				break;
			default:
				break;
		}
	}

	return {
		async handle(msg) {
			switch (msg.type) {
				case "hello":
					tools = Array.isArray(msg.tools) ? msg.tools : [];
					file = msg.file ?? null;
					if (msg.settings) settings = { ...settings, ...msg.settings };
					log(`plugin connected: "${file?.fileName ?? "?"}", ${tools.length} tools`);
					send({ type: "hello_ack", version, tools: tools.length });
					if (lastRateLimit) send({ type: "rate_limit", info: lastRateLimit });
					requestUsage();
					break;
				case "file":
					file = msg.file ?? file;
					break;
				case "settings": {
					const before = settings;
					settings = { ...settings, ...(msg.settings ?? {}) };
					if (q && before.model !== settings.model) await q.setModel?.(settings.model || undefined);
					if (q && (before.effort !== settings.effort || before.showThinking !== settings.showThinking || before.skills !== settings.skills)) {
						// Effort and thinking are set at launch: continue the same conversation in a new process.
						stopQuery();
					}
					break;
				}
				case "usage":
					requestUsage();
					break;
				case "skills":
					if (!q) start();
					else sendSkills();
					break;
				case "chat": {
					if (probe) chatQueued = true;
					if (!q && !start()) break;
					const content = [];
					for (const img of msg.images ?? []) content.push({ type: "image", source: { type: "base64", media_type: img.mediaType, data: img.data } });
					for (const f of msg.files ?? []) {
						if (f.kind === "image") content.push({ type: "image", source: { type: "base64", media_type: f.mediaType, data: f.data } });
						else if (f.kind === "pdf") content.push({ type: "document", title: f.name, source: { type: "base64", media_type: "application/pdf", data: f.data } });
						else if (f.kind === "text") content.push({ type: "document", title: f.name, source: { type: "text", media_type: "text/plain", data: f.data } });
					}
					const skillNames = (msg.skills ?? []).filter((x) => typeof x === "string" && /^[\w:.-]+$/.test(x));
					if (skillNames.length) content.push({ type: "text", text: `Dùng skill: ${skillNames.join(", ")}. Load each with the Skill tool before you start.` });
					content.push({ type: "text", text: msg.text ?? "" });
					turnDone = false;
					input.push({
						type: "user",
						message: { role: "user", content },
						parent_tool_use_id: null,
						session_id: sessionId ?? "",
						origin: { kind: "human" },
					});
					break;
				}
				case "stop":
					if (q) {
						try {
							await q.interrupt();
						} catch (err) {
							log("interrupt failed", String(err));
							stopQuery();
							send({ type: "done", stopReason: "stopped" });
						}
					}
					break;
				case "new_chat":
					stopQuery();
					sessionId = null;
					break;
				case "tool_result": {
					const fn = pending.get(msg.id);
					if (fn) {
						pending.delete(msg.id);
						fn(msg.result ?? { content: [{ type: "text", text: "(no result)" }] });
					}
					break;
				}
				default:
					break;
			}
		},
		dispose() {
			stopQuery();
			for (const fn of pending.values()) fn({ content: [{ type: "text", text: "The Figma plugin was closed." }], isError: true });
			pending.clear();
			log(`plugin disconnected: "${file?.fileName ?? "?"}"`);
		},
	};
}

function describeStartError(err) {
	const text = String(err?.message || err);
	if (/Native CLI binary|ENOENT|spawn/i.test(text)) return `Không chạy được Claude Code: ${text}. Chạy lại "npm install" trong thư mục bridge.`;
	if (/auth|login|credential|401/i.test(text)) return AUTH_HELP;
	return `Claude Code dừng với lỗi: ${text}`;
}
