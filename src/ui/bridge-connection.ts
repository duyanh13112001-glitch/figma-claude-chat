/**
 * WebSocket link to the local bridge (bridge/server.mjs), which runs Claude
 * Code with the user's own login. The bridge streams Claude's reply here and
 * sends tool calls back; the tools run in this plugin.
 */
import type { HostTool, ToolResult } from "./tool-host.js";
import type { Attachment } from "./attachments.js";
import type { UsageEvent, RateLimitInfo } from "./usage-meter.js";

export const BRIDGE_URL = "ws://localhost:3923";

export type ChatEvent =
	| { type: "assistant_start" }
	| { type: "text_delta"; text: string }
	| { type: "thinking_delta"; text: string }
	| { type: "block_start"; blockType: string; name?: string; id?: string }
	| { type: "tool_search"; query: string }
	| { type: "tool_run"; id: string; name: string; input: unknown }
	| { type: "tool_done"; id: string; name: string; result: ToolResult; ms: number }
	| { type: "notice"; level: "info" | "warn" | "error"; text: string }
	| { type: "session"; model: string; mcpStatus: string }
	| { type: "done"; stopReason: string | null; usage?: any }
	| ({ type: "usage" } & UsageEvent)
	| { type: "rate_limit"; info: RateLimitInfo }
	| { type: "skills"; skills: Array<{ name: string; description: string; argumentHint?: string }> };

export interface BridgeSettings {
	model: string;
	effort: "low" | "medium" | "high" | "xhigh" | "max";
	showThinking: boolean;
	skills: boolean;
}

export class BridgeConnection {
	private ws: WebSocket | null = null;
	private retry: ReturnType<typeof setTimeout> | null = null;
	connected = false;
	busy = false;
	bridgeVersion: string | null = null;

	constructor(
		private tools: Map<string, HostTool>,
		private hello: () => { file: unknown; settings: BridgeSettings },
		private onEvent: (e: ChatEvent) => void,
		private onStatus: (connected: boolean) => void,
	) {}

	connect() {
		if (this.ws) return;
		let ws: WebSocket;
		try {
			ws = new WebSocket(BRIDGE_URL);
		} catch {
			this.scheduleRetry();
			return;
		}
		this.ws = ws;
		ws.onopen = () => {
			this.connected = true;
			const defs = [...this.tools.values()].map((t) => ({ name: t.name, description: t.description, inputSchema: t.inputSchema }));
			ws.send(JSON.stringify({ type: "hello", tools: defs, ...this.hello() }));
			this.onStatus(true);
		};
		ws.onmessage = (ev) => {
			let msg: any;
			try {
				msg = JSON.parse(String(ev.data));
			} catch {
				return;
			}
			this.onMessage(msg);
		};
		ws.onclose = () => {
			const was = this.connected;
			this.ws = null;
			this.connected = false;
			if (this.busy) {
				this.busy = false;
				this.onEvent({ type: "notice", level: "error", text: "Mất kết nối với cầu nối Claude Code." });
				this.onEvent({ type: "done", stopReason: "error" });
			}
			if (was) this.onStatus(false);
			this.scheduleRetry();
		};
		ws.onerror = () => {
			/* onclose follows */
		};
	}

	private scheduleRetry() {
		if (this.retry) return;
		this.retry = setTimeout(() => {
			this.retry = null;
			this.connect();
		}, 3000);
	}

	private send(msg: unknown) {
		if (this.ws && this.ws.readyState === WebSocket.OPEN) {
			this.ws.send(JSON.stringify(msg));
			return true;
		}
		return false;
	}

	private async onMessage(msg: any) {
		switch (msg.type) {
			case "hello_ack":
				this.bridgeVersion = msg.version ?? null;
				break;
			case "tool_call":
				await this.runTool(msg.id, msg.name, msg.args ?? {});
				break;
			case "done":
				this.busy = false;
				this.onEvent(msg);
				break;
			default:
				this.onEvent(msg);
		}
	}

	private async runTool(callId: number, name: string, args: Record<string, unknown>) {
		const id = `call_${callId}`;
		this.onEvent({ type: "tool_run", id, name, input: args });
		const t0 = performance.now();
		const tool = this.tools.get(name);
		let result: ToolResult;
		if (!tool) result = { content: [{ type: "text", text: `Unknown tool: ${name}` }], isError: true };
		else {
			try {
				result = await tool.run(args);
			} catch (err) {
				result = { content: [{ type: "text", text: `Tool error: ${err instanceof Error ? err.message : String(err)}` }], isError: true };
			}
		}
		this.onEvent({ type: "tool_done", id, name, result, ms: Math.round(performance.now() - t0) });
		this.send({ type: "tool_result", id: callId, result: limitResult(result) });
	}

	chat(text: string, files: Attachment[], skills: string[]) {
		const payload = files.map(({ kind, name, mediaType, data }) => ({ kind, name, mediaType, data }));
		if (!this.send({ type: "chat", text, files: payload, skills })) return false;
		this.busy = true;
		return true;
	}

	requestUsage() {
		this.send({ type: "usage" });
	}

	requestSkills() {
		this.send({ type: "skills" });
	}

	stop() {
		this.send({ type: "stop" });
	}

	newChat() {
		this.send({ type: "new_chat" });
		this.busy = false;
	}

	updateSettings(settings: BridgeSettings) {
		this.send({ type: "settings", settings });
	}

	updateFile(file: unknown) {
		this.send({ type: "file", file });
	}
}

const MAX_TOOL_TEXT = 60_000;

function limitResult(result: ToolResult): ToolResult {
	return {
		...result,
		content: result.content.map((c) =>
			c.type === "text" && c.text.length > MAX_TOOL_TEXT
				? { type: "text", text: `${c.text.slice(0, MAX_TOOL_TEXT)}\n…(truncated ${c.text.length - MAX_TOOL_TEXT} characters; ask for less, e.g. a smaller depth, a filter or a limit)` }
				: c,
		),
	};
}
