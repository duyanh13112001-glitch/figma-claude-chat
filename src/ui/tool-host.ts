/**
 * Tool host: runs Figma Console MCP's own tool modules inside the plugin UI.
 *
 * The upstream server registers every tool on an McpServer and talks to the
 * Desktop Bridge plugin over a WebSocket. Here a small stand-in server collects
 * the same registrations, and a stand-in WebSocket server hands each bridge
 * command straight to the plugin's main thread with postMessage. So each tool
 * keeps its upstream name, description, input schema and handler logic.
 */
import { z } from "zod";
import { WebSocketConnector } from "../../vendor/figma-console-mcp/src/core/websocket-connector.js";
import { FigmaAPI } from "../../vendor/figma-console-mcp/src/core/figma-api.js";
import { registerWriteTools } from "../../vendor/figma-console-mcp/src/core/write-tools.js";
import { registerTokensTools } from "../../vendor/figma-console-mcp/src/core/tokens-tools.js";
import { registerFigJamTools } from "../../vendor/figma-console-mcp/src/core/figjam-tools.js";
import { registerDiagramTools } from "../../vendor/figma-console-mcp/src/core/diagram-tools.js";
import { registerAnnotationTools } from "../../vendor/figma-console-mcp/src/core/annotation-tools.js";
import { registerDeepComponentTools } from "../../vendor/figma-console-mcp/src/core/deep-component-tools.js";
import { registerSlidesTools } from "../../vendor/figma-console-mcp/src/core/slides-tools.js";
import { registerSlotTools } from "../../vendor/figma-console-mcp/src/core/slot-tools.js";
import { registerDevResourceTools } from "../../vendor/figma-console-mcp/src/core/dev-resource-tools.js";
import { registerUsageTools } from "../../vendor/figma-console-mcp/src/core/usage-tools.js";
import { registerExtendedCollectionTools } from "../../vendor/figma-console-mcp/src/core/extended-collection-tools.js";
import { registerMotionTools } from "../../vendor/figma-console-mcp/src/core/motion-tools.js";
import { registerCodeLayerTools } from "../../vendor/figma-console-mcp/src/core/code-layer-tools.js";
import { registerShaderTools } from "../../vendor/figma-console-mcp/src/core/shader-tools.js";
import { registerLayoutTools } from "../../vendor/figma-console-mcp/src/core/layout-tools.js";
import { registerAssetTools } from "../../vendor/figma-console-mcp/src/core/asset-tools.js";
import { registerCodeConnectTools } from "../../vendor/figma-console-mcp/src/core/codeconnect-tools.js";
import { registerTokenBindingTools } from "../../vendor/figma-console-mcp/src/core/token-binding-tools.js";
import { registerAdherenceTools } from "../../vendor/figma-console-mcp/src/core/adherence-tools.js";
import { registerFigmaAPITools } from "../../vendor/figma-console-mcp/src/core/figma-tools.js";
import { registerDesignCodeTools } from "../../vendor/figma-console-mcp/src/core/design-code-tools.js";
import { registerCommentTools } from "../../vendor/figma-console-mcp/src/core/comment-tools.js";
import { registerVersionTools } from "../../vendor/figma-console-mcp/src/core/version-tools.js";
import { registerDesignSystemTools } from "../../vendor/figma-console-mcp/src/core/design-system-tools.js";
import { registerLibraryTools, registerLibraryVariableTools } from "../../vendor/figma-console-mcp/src/core/library-tools.js";
import { registerAccessibilityTools } from "../../vendor/figma-console-mcp/src/core/accessibility-tools.js";
import { registerAnalyticsTools } from "../../vendor/figma-console-mcp/src/core/analytics-tools.js";
import { registerDesignSystemAuditTool } from "../../vendor/figma-console-mcp/src/apps/design-system-dashboard/server.js";
import { createDesignSystemAuditDataFetcher } from "../../vendor/figma-console-mcp/src/apps/shared/data.js";
import { registerLocalTools } from "./local-tools.js";
import type { BridgeState } from "./bridge-state.js";

export type ToolContent =
	| { type: "text"; text: string }
	| { type: "image"; data: string; mimeType: string };

export interface ToolResult {
	content: ToolContent[];
	isError?: boolean;
}

export interface HostTool {
	name: string;
	description: string;
	/** JSON Schema for the Claude API `input_schema`. */
	inputSchema: Record<string, unknown>;
	zodSchema?: z.ZodTypeAny;
	run: (args: Record<string, unknown>) => Promise<ToolResult>;
	/** Upstream module that registered it, for the tool list. */
	group: string;
}

type Handler = (args: any, ctx?: unknown) => Promise<any> | any;

/** Collects `registerTool` calls the way McpServer would. */
export class ToolCollector {
	readonly tools = new Map<string, HostTool>();
	private group = "core";

	setGroup(group: string) {
		this.group = group;
	}

	registerTool(name: string, config: { description?: string; inputSchema?: unknown; title?: string }, handler: Handler) {
		const zodSchema = toZod(config.inputSchema);
		this.tools.set(name, {
			name,
			description: config.description ?? config.title ?? name,
			inputSchema: toJsonSchema(zodSchema),
			zodSchema,
			group: this.group,
			run: async (args) => {
				let parsed: unknown = args ?? {};
				if (zodSchema) {
					const check = zodSchema.safeParse(parsed);
					if (!check.success) {
						return errorResult(`Invalid input for ${name}: ${check.error.message}`);
					}
					parsed = check.data;
				}
				const raw = await handler(parsed, {});
				return normalizeResult(raw);
			},
		});
		return { enable() {}, disable() {}, remove() {}, update() {} };
	}

	// Anything else McpServer offers is not needed in the plugin.
	registerResource() {}
	registerPrompt() {}
	resource() {}
	prompt() {}
	getClientCapabilities() {
		return undefined;
	}
	sendToolListChanged() {}
	server = {
		getClientCapabilities: () => undefined,
		registerCapabilities: () => {},
		setRequestHandler: () => {},
	};
}

function toZod(schema: unknown): z.ZodTypeAny | undefined {
	if (!schema) return undefined;
	if (schema instanceof z.ZodType) return schema as z.ZodTypeAny;
	if (typeof schema === "object") return z.object(schema as z.ZodRawShape);
	return undefined;
}

function toJsonSchema(schema: z.ZodTypeAny | undefined): Record<string, unknown> {
	if (!schema) return { type: "object", properties: {} };
	try {
		const json = z.toJSONSchema(schema, { io: "input", unrepresentable: "any" }) as Record<string, unknown>;
		delete json.$schema;
		if (json.type !== "object") return { type: "object", properties: {} };
		return json;
	} catch {
		return { type: "object", properties: {}, additionalProperties: true };
	}
}

export function errorResult(message: string): ToolResult {
	return { content: [{ type: "text", text: message }], isError: true };
}

function normalizeResult(raw: any): ToolResult {
	if (!raw || !Array.isArray(raw.content)) {
		return { content: [{ type: "text", text: typeof raw === "string" ? raw : JSON.stringify(raw ?? null) }] };
	}
	const content: ToolContent[] = [];
	for (const block of raw.content) {
		if (block?.type === "text") content.push({ type: "text", text: String(block.text ?? "") });
		else if (block?.type === "image" && block.data) content.push({ type: "image", data: block.data, mimeType: block.mimeType || "image/png" });
		else if (block?.type === "resource" && block.resource?.text) content.push({ type: "text", text: block.resource.text });
		else content.push({ type: "text", text: JSON.stringify(block) });
	}
	if (raw.structuredContent && content.length === 0) {
		content.push({ type: "text", text: JSON.stringify(raw.structuredContent) });
	}
	if (content.length === 0) content.push({ type: "text", text: "(no output)" });
	return { content, isError: raw.isError === true };
}

export interface HostOptions {
	state: BridgeState;
	sendCommand: (method: string, params: Record<string, unknown>, timeoutMs?: number) => Promise<any>;
	getFigmaToken: () => string | null;
}

/** Register every portable Figma Console MCP tool and return them. */
export function createToolHost(opts: HostOptions): Map<string, HostTool> {
	const server = new ToolCollector();
	const s = server as any;

	const wsServer = {
		isClientConnected: () => true,
		sendCommand: (method: string, params: Record<string, unknown> = {}, timeoutMs?: number) =>
			opts.sendCommand(method, params, timeoutMs),
	};
	const connector = new WebSocketConnector(wsServer as any);
	const getDesktopConnector = async () => connector;

	const getFigmaAPI = async () => {
		const token = opts.getFigmaToken();
		if (!token) {
			throw new Error(
				"This tool reads the Figma REST API and needs a Figma personal access token. Add one in the plugin's Settings (Figma > Settings > Security > Personal access tokens).",
			);
		}
		return new FigmaAPI({ accessToken: token });
	};
	const getCurrentUrl = () => opts.state.fileUrl();
	const variablesCache = new Map<string, { data: any; timestamp: number }>();

	const group = (name: string, fn: () => void) => {
		server.setGroup(name);
		try {
			fn();
		} catch (err) {
			console.warn(`[tool-host] could not register ${name}:`, err);
		}
	};

	group("status & console", () => registerLocalTools(s, { state: opts.state, connector, getFigmaAPI }));
	group("write", () => registerWriteTools(s, getDesktopConnector));
	group("tokens", () => registerTokensTools(s, getDesktopConnector, { isRemoteMode: true }));
	group("figjam", () => registerFigJamTools(s, getDesktopConnector));
	group("diagrams", () => registerDiagramTools(s, getDesktopConnector as any, { isRemoteMode: true, getServerVersion: () => "plugin" } as any));
	group("annotations", () => registerAnnotationTools(s, getDesktopConnector));
	group("components", () => registerDeepComponentTools(s, getDesktopConnector));
	group("slides", () => registerSlidesTools(s, getDesktopConnector));
	group("slots", () => registerSlotTools(s, getDesktopConnector));
	group("dev resources", () => registerDevResourceTools(s, getDesktopConnector));
	group("usage", () => registerUsageTools(s, getDesktopConnector));
	group("library collections", () => registerExtendedCollectionTools(s, getDesktopConnector));
	group("motion", () => registerMotionTools(s, getDesktopConnector));
	group("code layers", () => registerCodeLayerTools(s, getDesktopConnector));
	group("shaders", () => registerShaderTools(s, getDesktopConnector));
	group("layout", () => registerLayoutTools(s, getDesktopConnector));
	group("assets", () => registerAssetTools(s, getDesktopConnector, { isRemoteMode: true, getFigmaAPI } as any));
	group("code connect", () => registerCodeConnectTools(s, { getDesktopConnector, getFigmaAPI, isRemoteMode: true } as any));
	group("token binding", () => registerTokenBindingTools(s, getDesktopConnector));
	group("adherence", () => registerAdherenceTools(s, { getDesktopConnector, getFigmaAPI } as any));
	group("file data (REST)", () =>
		registerFigmaAPITools(s, getFigmaAPI, getCurrentUrl, variablesCache, { isRemoteMode: true } as any, getDesktopConnector),
	);
	group("design ↔ code", () =>
		registerDesignCodeTools(s, getFigmaAPI, getCurrentUrl, variablesCache, { isRemoteMode: true } as any, getDesktopConnector),
	);
	group("comments", () => registerCommentTools(s, getFigmaAPI, getCurrentUrl, { isRemoteMode: true } as any));
	group("versions", () =>
		(registerVersionTools as any)(s, getFigmaAPI, getCurrentUrl, { isRemoteMode: true }, () => opts.state.selectionIds(), (o: any) =>
			opts.state.metadataChanges(o),
		),
	);
	group("design system", () =>
		registerDesignSystemTools(s, getFigmaAPI, getCurrentUrl, variablesCache, { isRemoteMode: true }, getDesktopConnector),
	);
	group("libraries", () => registerLibraryTools(s, getFigmaAPI));
	group("libraries", () => registerLibraryVariableTools(s, getDesktopConnector));
	group("code accessibility", () => registerAccessibilityTools(s));
	group("analytics", () => registerAnalyticsTools(s, { getFigmaAPI, getCurrentUrl }));
	group("audit", () => {
		const fetcher = createDesignSystemAuditDataFetcher({
			getCurrentFileUrl: getCurrentUrl,
			getFigmaAPI,
			getDesktopConnector: getDesktopConnector as any,
			variablesCache: variablesCache as any,
			auditDataCache: new Map() as any,
			routesByFileKey: false,
		} as any);
		registerDesignSystemAuditTool(s, fetcher, getCurrentUrl);
	});

	return server.tools;
}
