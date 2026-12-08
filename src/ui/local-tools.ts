/**
 * The tools that upstream registers inline in src/local.ts (they lived on the
 * server class next to its WebSocket buffers). Console, status, selection,
 * change tracking and screenshot are rewritten here against the plugin's own
 * state; the design-system family (summary / search / details / token values /
 * library components) is the upstream code itself, lifted out of local.ts at
 * build time into generated/local-ds-tools.ts.
 */
import { z } from "zod";
import type { BridgeState, ConsoleEntry } from "./bridge-state.js";
import { registerLocalDesignSystemTools } from "../../generated/local-ds-tools.js";
import { registerDiagnoseTool } from "../../vendor/figma-console-mcp/src/core/diagnose-tool.js";

const text = (value: unknown, isError = false) => ({
	content: [{ type: "text", text: typeof value === "string" ? value : JSON.stringify(value, null, 2) }],
	...(isError ? { isError: true } : {}),
});

const LEVELS = ["log", "info", "warn", "error", "debug", "all"] as const;

function filterLogs(logs: ConsoleEntry[], level: string, since?: number) {
	return logs.filter((l) => (level === "all" || l.level === level) && (since === undefined || l.timestamp > since));
}

export function registerLocalTools(
	server: any,
	deps: { state: BridgeState; connector: any; getFigmaAPI: () => Promise<any> },
) {
	const { state, connector } = deps;

	server.registerTool(
		"figma_get_console_logs",
		{
			description:
				"Retrieve console logs captured inside this plugin: output from code run with figma_execute and the other tools, plus the bridge's own messages. Other plugins run in their own sandboxes, so their console is not captured.",
			inputSchema: z.object({
				count: z.number().optional().default(100).describe("Number of recent logs to retrieve"),
				level: z.enum(LEVELS).optional().default("all").describe("Filter by log level"),
				since: z.number().optional().describe("Only logs after this timestamp (Unix ms)"),
			}),
		},
		async ({ count, level, since }: { count: number; level: string; since?: number }) => {
			const logs = filterLogs(state.logs, level, since).slice(-count);
			return text({ logs, returned: logs.length, totalBuffered: state.logs.length });
		},
	);

	server.registerTool(
		"figma_watch_console",
		{
			description:
				"Watch console logs captured inside this plugin for a set time (max 5 minutes) and return everything logged meanwhile. Covers code run through this plugin's tools, not other plugins.",
			inputSchema: z.object({
				duration: z.number().optional().default(30).describe("How long to watch in seconds"),
				level: z.enum(LEVELS).optional().default("all").describe("Filter by log level"),
			}),
		},
		async ({ duration, level }: { duration: number; level: string }) => {
			const seconds = Math.max(1, Math.min(300, duration));
			const seen: ConsoleEntry[] = [];
			const off = state.onLog((e) => {
				if (level === "all" || e.level === level) seen.push(e);
			});
			await new Promise((r) => setTimeout(r, seconds * 1000));
			off();
			return text({ watchedSeconds: seconds, logs: seen, count: seen.length });
		},
	);

	server.registerTool(
		"figma_clear_console",
		{
			description: "Clear the console log buffer. Returns number of logs cleared.",
			inputSchema: z.object({}),
		},
		async () => {
			const cleared = state.logs.length;
			state.logs = [];
			return text({ cleared });
		},
	);

	server.registerTool(
		"figma_reload_plugin",
		{
			description:
				"Refresh what the plugin knows about the file: re-read file info, selection and the variables cache. (Inside the plugin a full reload would end this chat, so this refreshes state instead.) Optionally clears the console buffer first.",
			inputSchema: z.object({
				clearConsole: z.boolean().optional().default(true).describe("Clear console logs before refreshing"),
			}),
		},
		async ({ clearConsole }: { clearConsole: boolean }) => {
			if (clearConsole) state.logs = [];
			const info = await connector.executeCodeViaUI("return { fileKey: figma.fileKey || null, fileName: figma.root.name, currentPage: figma.currentPage.name }", 5000);
			let variables: unknown = null;
			try {
				const r = await connector.refreshVariables();
				variables = { variables: r?.data?.variables?.length ?? null, collections: r?.data?.variableCollections?.length ?? null };
			} catch (err) {
				variables = { error: String(err) };
			}
			return text({ refreshed: true, file: info?.result ?? null, variables, url: state.fileUrl() });
		},
	);

	server.registerTool(
		"figma_navigate",
		{
			description:
				"Go to a page or node in this file from a Figma URL (its node-id). A plugin can't open or switch to another file, so a URL for a different file returns an error.",
			inputSchema: z.object({
				url: z.string().describe("Figma file URL, usually with ?node-id=…"),
				lock: z.boolean().optional().describe("Accepted for compatibility; has no effect inside the plugin."),
			}),
		},
		async ({ url }: { url: string }) => {
			let parsed: URL;
			try {
				parsed = new URL(url);
			} catch {
				return text({ error: "Not a valid URL" }, true);
			}
			const segments = parsed.pathname.split("/").filter(Boolean);
			const branchIdx = segments.indexOf("branch");
			const key = branchIdx >= 0 ? segments[branchIdx + 1] : segments[1];
			if (state.file?.fileKey && key && key !== state.file.fileKey) {
				return text(
					{ error: `That URL is for another file (${key}). This plugin only works in the file it is open in (${state.file.fileName}). Open the plugin in that file instead.` },
					true,
				);
			}
			const nodeId = parsed.searchParams.get("node-id")?.replace(/-/g, ":");
			if (!nodeId) return text({ ok: true, message: "Already in this file; the URL has no node-id to go to." });
			const code = `
const node = await figma.getNodeByIdAsync(${JSON.stringify(nodeId)});
if (!node) throw new Error('Node not found: ${nodeId}');
let page = node; while (page && page.type !== 'PAGE' && page.parent) page = page.parent;
if (node.type === 'PAGE') { await figma.setCurrentPageAsync(node); return { page: node.name }; }
if (page && page.type === 'PAGE' && figma.currentPage !== page) await figma.setCurrentPageAsync(page);
figma.viewport.scrollAndZoomIntoView([node]);
figma.currentPage.selection = [node];
return { page: page ? page.name : null, node: { id: node.id, name: node.name, type: node.type } };`;
			const r = await connector.executeCodeViaUI(code, 10000);
			if (r?.success === false) return text({ error: r.error }, true);
			return text({ ok: true, ...r?.result });
		},
	);

	server.registerTool(
		"figma_get_status",
		{
			description:
				"Report the plugin's connection to the open file: file name and key, page, editor type, selection count and buffer sizes. probe: true runs a live roundtrip to the plugin's main thread and reports its latency.",
			inputSchema: z.object({
				probe: z.boolean().optional().describe("Send a live roundtrip command and report latency."),
			}),
		},
		async ({ probe }: { probe?: boolean }) => {
			let probeResult: unknown;
			if (probe) {
				const t = performance.now();
				try {
					await connector.executeCodeViaUI("return 1", 3000);
					probeResult = { success: true, latencyMs: Math.round(performance.now() - t) };
				} catch (err) {
					probeResult = { success: false, error: String(err) };
				}
			}
			return text({
				transport: "plugin (postMessage)",
				connected: true,
				file: state.file,
				fileUrl: state.fileUrl(),
				selectionCount: state.selection?.count ?? 0,
				consoleLogsBuffered: state.logs.length,
				changesBuffered: state.changes.length,
				...(probe ? { probeResult } : {}),
			});
		},
	);

	server.registerTool(
		"figma_reconnect",
		{
			description: "Re-read file info and selection from the plugin's main thread. Use when the state looks stale.",
			inputSchema: z.object({}),
		},
		async () => {
			const r = await connector.executeCodeViaUI(
				"return { fileName: figma.root.name, fileKey: figma.fileKey || null, currentPage: figma.currentPage.name, currentPageId: figma.currentPage.id, editorType: figma.editorType }",
				5000,
			);
			if (r?.result) state.file = { ...(state.file ?? {}), ...r.result };
			return text({ reconnected: true, file: state.file });
		},
	);

	server.registerTool(
		"figma_get_selection",
		{
			description:
				"Get the currently selected nodes in Figma: IDs, names, types and dimensions. Use this to understand what the user is pointing at instead of asking them to describe it.",
			inputSchema: z.object({
				verbose: z
					.boolean()
					.optional()
					.default(false)
					.describe("If true, also returns fills, strokes, styles and text for each selected node"),
			}),
		},
		async ({ verbose }: { verbose: boolean }) => {
			if (!verbose) {
				const r = await connector.executeCodeViaUI(
					"const s = figma.currentPage.selection; return { count: s.length, page: figma.currentPage.name, nodes: s.slice(0, 50).map(n => ({ id: n.id, name: n.name, type: n.type, width: n.width, height: n.height, x: n.x, y: n.y })) };",
					5000,
				);
				return text(r?.result ?? state.selection ?? { count: 0, nodes: [] });
			}
			const code = `
const s = figma.currentPage.selection;
const pick = (n) => {
  const o = { id: n.id, name: n.name, type: n.type, x: n.x, y: n.y, width: n.width, height: n.height };
  for (const k of ['fills','strokes','strokeWeight','cornerRadius','opacity','effects','layoutMode','itemSpacing','paddingLeft','paddingRight','paddingTop','paddingBottom','fillStyleId','strokeStyleId','effectStyleId','textStyleId','characters','fontSize','fontName','boundVariables','componentProperties']) {
    try { const v = n[k]; if (v !== undefined && typeof v !== 'symbol') o[k] = v; } catch (e) {}
  }
  if ('children' in n) o.childCount = n.children.length;
  return o;
};
return { count: s.length, page: figma.currentPage.name, nodes: s.slice(0, 20).map(pick) };`;
			const r = await connector.executeCodeViaUI(code, 10000);
			if (r?.success === false) return text({ error: r.error }, true);
			return text(r?.result);
		},
	);

	server.registerTool(
		"figma_get_design_changes",
		{
			description:
				"Get recent document changes in this file since the plugin opened: which nodes changed, whether styles changed, and change counts. Use it to see what the user changed.",
			inputSchema: z.object({
				since: z.number().optional().describe("Only changes after this Unix timestamp (ms)."),
				count: z.number().optional().describe("Return at most the last N events."),
				clear: z.boolean().optional().default(false).describe("Clear the change buffer after reading."),
			}),
		},
		async ({ since, count, clear }: { since?: number; count?: number; clear: boolean }) => {
			let events = state.changes.filter((c) => since === undefined || c.timestamp > since);
			if (count) events = events.slice(-count);
			const total = state.changes.length;
			if (clear) state.changes = [];
			return text({ events, returned: events.length, totalBuffered: total, cleared: clear });
		},
	);

	server.registerTool(
		"figma_list_open_files",
		{
			description:
				"List the Figma file this plugin is running in. (The plugin lives in one file; open it in another file to work there.)",
			inputSchema: z.object({}),
		},
		async () =>
			text({
				files: state.file ? [{ ...state.file, url: state.fileUrl(), isActive: true }] : [],
				totalFiles: state.file ? 1 : 0,
			}),
	);

	server.registerTool(
		"figma_take_screenshot",
		{
			description:
				"Export an image of the current Figma page or a specific node with exportAsync, so you can see the design. Reflects the live state of the file. Prefer this to check your own changes.",
			inputSchema: z.object({
				nodeId: z.string().optional().describe("Node ID to screenshot (e.g. '123:456'). Omit for the current page."),
				scale: z.number().min(0.01).max(4).optional().default(2).describe("Image scale factor (0.01-4, default 2)"),
				format: z.enum(["png", "jpg", "svg", "pdf"]).optional().default("png").describe("Image format (default png)"),
			}),
		},
		async ({ nodeId, scale, format }: { nodeId?: string; scale: number; format: string }) => {
			const r = await connector.captureScreenshot(nodeId ?? "", { format: format.toUpperCase(), scale });
			if (!r || r.success === false) return text({ error: r?.error ?? "Screenshot failed" }, true);
			const img = r.image ?? r.data?.image ?? r.data;
			if (!img?.base64) return text({ error: "No image data returned", raw: r }, true);
			const meta = { node: img.node, bounds: img.bounds, scale: img.scale, format: img.format, bytes: img.byteLength, advice: img.formatAdvice };
			if (format === "png" || format === "jpg") {
				return {
					content: [
						{ type: "image", data: img.base64, mimeType: format === "jpg" ? "image/jpeg" : "image/png" },
						{ type: "text", text: JSON.stringify(meta) },
					],
				};
			}
			if (format === "svg") {
				let svg = "";
				try {
					svg = decodeURIComponent(escape(atob(img.base64)));
				} catch {
					svg = atob(img.base64);
				}
				return text({ ...meta, svg: svg.length > 60000 ? `${svg.slice(0, 60000)}…(truncated)` : svg });
			}
			return text({ ...meta, note: "PDF exported; PDFs can't be shown in chat.", base64Length: img.base64.length });
		},
	);

	registerDiagnoseTool(server, {
		mode: "local",
		getServerVersion: () => "plugin",
		getPluginState: () => ({
			connected: true,
			fileName: state.file?.fileName,
			fileKey: state.file?.fileKey ?? undefined,
			currentPage: state.file?.currentPage,
			editorType: state.file?.editorType,
			pluginVersion: state.file?.pluginVersion,
		}),
		getTokenState: () => ({ hasToken: false }),
	} as any);

	registerLocalDesignSystemTools(server, {
		getCurrentFileUrl: () => state.fileUrl(),
		getDesktopConnector: async () => connector,
		getFigmaAPI: deps.getFigmaAPI,
		specsByFile: new Map(),
	});
}
