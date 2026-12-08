/**
 * The chat loop: Claude API (Messages, streaming) + the Figma Console MCP tools.
 *
 * - ~140 tools would cost ~50k tokens per request, so a small core set is
 *   always loaded and the rest are deferred behind the server-side tool search
 *   tool (BM25): Claude searches and the API loads the tools it picks.
 * - Tools run one at a time in the order Claude asked, since they edit the same
 *   document.
 * - History is append-only: thinking blocks and every content block go back to
 *   the API unchanged.
 */
import Anthropic from "@anthropic-ai/sdk";
import type { HostTool, ToolResult } from "./tool-host.js";
import type { BridgeState } from "./bridge-state.js";

export interface AgentSettings {
	apiKey: string;
	model: string;
	effort: "low" | "medium" | "high" | "xhigh" | "max";
	toolLoading: "search" | "all";
	showThinking: boolean;
}

/** Always loaded; everything else is found through tool search. */
export const CORE_TOOLS = [
	"figma_execute",
	"figma_get_selection",
	"figma_take_screenshot",
	"figma_capture_screenshot",
	"figma_get_status",
	"figma_get_design_system_summary",
	"figma_search_components",
	"figma_instantiate_component",
	"figma_set_text",
	"figma_set_fills",
	"figma_create_child",
	"figma_set_layout",
	"figma_get_variables",
	"figma_get_console_logs",
];

const MAX_TOOL_TEXT = 60_000;

export type AgentEvent =
	| { type: "assistant_start" }
	| { type: "text_delta"; text: string }
	| { type: "thinking_delta"; text: string }
	| { type: "block_start"; blockType: string; name?: string; id?: string }
	| { type: "tool_search"; query: string }
	| { type: "tool_run"; id: string; name: string; input: unknown }
	| { type: "tool_done"; id: string; name: string; result: ToolResult; ms: number }
	| { type: "notice"; level: "info" | "warn" | "error"; text: string }
	| { type: "usage"; usage: any }
	| { type: "done"; stopReason: string | null };

type Msg = Anthropic.Beta.Messages.BetaMessageParam;

export class Agent {
	history: Msg[] = [];
	private controller: AbortController | null = null;

	constructor(
		private tools: Map<string, HostTool>,
		private state: BridgeState,
		private getSettings: () => AgentSettings,
	) {}

	get busy() {
		return this.controller !== null;
	}

	reset() {
		this.history = [];
	}

	stop() {
		this.controller?.abort();
	}

	private systemPrompt(): string {
		const f = this.state.file;
		return `You are Claude, working inside a Figma plugin that the user opened in their Figma file. The user chats with you in a panel on the Figma canvas and watches you edit the file live.

You have the full Figma Console MCP tool set, running directly in this plugin through the Figma Plugin API:
- When a tool's description mentions the "Desktop Bridge plugin", that is this plugin, and it is always connected.
- "FIGMA_ACCESS_TOKEN" means the Figma personal access token the user can add in this plugin's Settings. Tools that call the Figma REST API (comments, versions, published libraries, analytics) need it; if one fails for that reason, tell the user to add it in Settings.
- The plugin lives in one file, so tools that switch or list files only see this file. fileKey parameters can be left out.
- Many tools are not loaded at first. When you need a capability you don't see, search for it with the tool search tool (for example "variables collection", "auto layout", "annotations", "component properties", "comments", "slides", "sticky"). figma_execute runs arbitrary Plugin API JavaScript when no tool fits.

How to work:
- Start from what the user has selected (figma_get_selection) instead of asking them to describe it.
- Prefer the file's own components, variables and styles over hardcoded values.
- After visual changes, check your work with figma_take_screenshot (or figma_capture_screenshot) before saying it is done.
- Keep the file tidy: name the layers you create and put new frames where they don't overlap existing work.
- Reply in the user's language. Keep replies short; the user can see the canvas.

Current file: ${f ? `"${f.fileName}" (${f.editorType ?? "figma"}), page "${f.currentPage}"` : "unknown"}.`;
	}

	private toolDefs(): any[] {
		const s = this.getSettings();
		const defs: any[] = [];
		const useSearch = s.toolLoading === "search";
		for (const t of this.tools.values()) {
			defs.push({
				name: t.name,
				description: t.description,
				input_schema: t.inputSchema,
				eager_input_streaming: true,
				...(useSearch && !CORE_TOOLS.includes(t.name) ? { defer_loading: true } : {}),
			});
		}
		if (useSearch) defs.push({ type: "tool_search_tool_bm25_20251119", name: "tool_search_tool_bm25" });
		return defs;
	}

	private contextNote(): string {
		const sel = this.state.selection;
		const page = this.state.file?.currentPage;
		const parts: string[] = [];
		if (page) parts.push(`page "${page}"`);
		if (sel && sel.count > 0) {
			const list = sel.nodes
				.slice(0, 10)
				.map((n) => `${n.type} "${n.name}" (${n.id})`)
				.join(", ");
			parts.push(`selection: ${list}${sel.count > 10 ? ` and ${sel.count - 10} more` : ""}`);
		} else parts.push("nothing selected");
		return `<figma_context>${parts.join("; ")}</figma_context>`;
	}

	async send(userText: string, images: Array<{ data: string; mediaType: string }>, emit: (e: AgentEvent) => void) {
		const settings = this.getSettings();
		if (!settings.apiKey) {
			emit({ type: "notice", level: "error", text: "Add your Claude API key in Settings first." });
			emit({ type: "done", stopReason: null });
			return;
		}
		const content: any[] = images.map((img) => ({
			type: "image",
			source: { type: "base64", media_type: img.mediaType, data: img.data },
		}));
		content.push({ type: "text", text: `${this.contextNote()}\n\n${userText}` });
		const last = this.history[this.history.length - 1];
		if (last && last.role === "user" && Array.isArray(last.content)) {
			// A stopped turn left tool results waiting: the new text joins that turn.
			(last.content as any[]).push(...content);
		} else {
			this.history.push({ role: "user", content });
		}

		const client = new Anthropic({ apiKey: settings.apiKey, dangerouslyAllowBrowser: true, maxRetries: 2 });
		this.controller = new AbortController();
		const signal = this.controller.signal;
		const tools = this.toolDefs();
		const system = this.systemPrompt();
		let stopReason: string | null = null;

		try {
			for (let turn = 0; turn < 60; turn++) {
				emit({ type: "assistant_start" });
				const params: any = {
					model: settings.model,
					max_tokens: 64000,
					system,
					tools,
					messages: this.history,
					thinking: { type: "adaptive", display: settings.showThinking ? "summarized" : "omitted" },
					output_config: { effort: settings.effort },
					cache_control: { type: "ephemeral" },
					betas: ["server-side-fallback-2026-07-01"],
					fallbacks: "default",
				};
				const stream = client.beta.messages.stream(params, { signal });
				stream.on("streamEvent", (ev: any) => {
					if (ev.type === "content_block_start") {
						const b = ev.content_block;
						emit({ type: "block_start", blockType: b.type, name: b.name, id: b.id });
					} else if (ev.type === "content_block_delta") {
						if (ev.delta.type === "text_delta") emit({ type: "text_delta", text: ev.delta.text });
						else if (ev.delta.type === "thinking_delta") emit({ type: "thinking_delta", text: ev.delta.thinking });
					}
				});
				const message = await stream.finalMessage();
				this.history.push({ role: "assistant", content: message.content as any });
				emit({ type: "usage", usage: message.usage });
				stopReason = message.stop_reason;

				for (const block of message.content as any[]) {
					if (block.type === "server_tool_use" && typeof block.input?.query === "string") {
						emit({ type: "tool_search", query: block.input.query });
					}
					if (block.type === "fallback") {
						emit({ type: "notice", level: "info", text: `${block.from?.model ?? "The model"} declined; ${block.to?.model ?? "a fallback model"} continued.` });
					}
				}

				if (stopReason === "pause_turn") continue;
				if (stopReason === "refusal") {
					emit({ type: "notice", level: "warn", text: "Claude declined this request." });
					break;
				}
				if (stopReason === "max_tokens") {
					emit({ type: "notice", level: "warn", text: "The reply hit the output limit and was cut off." });
					break;
				}
				if (stopReason !== "tool_use") break;

				const calls = (message.content as any[]).filter((b) => b.type === "tool_use");
				const results: any[] = [];
				for (const call of calls) {
					if (signal.aborted) {
						results.push({ type: "tool_result", tool_use_id: call.id, content: "Stopped by the user before this tool ran.", is_error: true });
						continue;
					}
					emit({ type: "tool_run", id: call.id, name: call.name, input: call.input });
					const t0 = performance.now();
					const result = await this.runTool(call.name, call.input);
					emit({ type: "tool_done", id: call.id, name: call.name, result, ms: Math.round(performance.now() - t0) });
					results.push(toToolResultBlock(call.id, result));
				}
				this.history.push({ role: "user", content: results });
				if (signal.aborted) {
					stopReason = "stopped";
					break;
				}
			}
		} catch (err) {
			if (signal.aborted || err instanceof Anthropic.APIUserAbortError) {
				// The interrupted assistant turn was never added, so history stays valid,
				// except when the last turn is our own user message waiting for an answer.
				emit({ type: "notice", level: "info", text: "Stopped." });
				stopReason = "stopped";
			} else {
				emit({ type: "notice", level: "error", text: describeError(err) });
				stopReason = "error";
			}
			this.dropDanglingUserTurn();
		} finally {
			this.controller = null;
			emit({ type: "done", stopReason });
		}
	}

	/** After a failed or stopped request, keep the history replayable. */
	private dropDanglingUserTurn() {
		const last = this.history[this.history.length - 1];
		if (!last || last.role !== "user") return;
		const blocks = Array.isArray(last.content) ? (last.content as any[]) : [];
		const kept = blocks.filter((b) => b.type === "tool_result");
		if (kept.length > 0) {
			// Tool results must stay (they answer the last assistant turn); drop only
			// the unanswered text, the next message joins this turn.
			(last as any).content = kept;
			return;
		}
		this.history.pop();
	}

	private async runTool(name: string, input: unknown): Promise<ToolResult> {
		const tool = this.tools.get(name);
		if (!tool) return { content: [{ type: "text", text: `Unknown tool: ${name}` }], isError: true };
		if (!input || typeof input !== "object") {
			return { content: [{ type: "text", text: "INVALID_JSON: the tool input could not be parsed; send it again." }], isError: true };
		}
		try {
			return await tool.run(input as Record<string, unknown>);
		} catch (err) {
			return { content: [{ type: "text", text: `Tool error: ${err instanceof Error ? err.message : String(err)}` }], isError: true };
		}
	}
}

function toToolResultBlock(id: string, result: ToolResult) {
	const content = result.content.map((c) => {
		if (c.type === "image") {
			return { type: "image", source: { type: "base64", media_type: c.mimeType, data: c.data } };
		}
		const t = c.text.length > MAX_TOOL_TEXT ? `${c.text.slice(0, MAX_TOOL_TEXT)}\n…(truncated ${c.text.length - MAX_TOOL_TEXT} characters; ask for less, e.g. a smaller depth, a filter or a limit)` : c.text;
		return { type: "text", text: t };
	});
	return { type: "tool_result", tool_use_id: id, content, ...(result.isError ? { is_error: true } : {}) };
}

function describeError(err: unknown): string {
	if (err instanceof Anthropic.AuthenticationError) return "The Claude API key was rejected. Check it in Settings.";
	if (err instanceof Anthropic.PermissionDeniedError) return `The API key can't use this model or feature: ${err.message}`;
	if (err instanceof Anthropic.NotFoundError) return `Not found (check the model name in Settings): ${err.message}`;
	if (err instanceof Anthropic.RateLimitError) return "Rate limited by the Claude API. Wait a moment and try again.";
	if (err instanceof Anthropic.BadRequestError) return `The Claude API rejected the request: ${err.message}`;
	if (err instanceof Anthropic.APIConnectionError) return "Couldn't reach api.anthropic.com. Check your connection.";
	if (err instanceof Anthropic.APIError) return `Claude API error ${err.status ?? ""}: ${err.message}`;
	return err instanceof Error ? err.message : String(err);
}
