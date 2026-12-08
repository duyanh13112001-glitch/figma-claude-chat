/**
 * What the plugin's main thread reports about the open file: file identity,
 * selection, console output and document changes. The upstream MCP server kept
 * the same buffers on its side of the WebSocket.
 */
export interface FileInfo {
	fileName: string;
	fileKey: string | null;
	currentPage: string;
	currentPageId?: string;
	editorType?: string;
	pluginVersion?: string;
}

export interface SelectionSnapshot {
	nodes: Array<{ id: string; name: string; type: string; width?: number; height?: number }>;
	count: number;
	page: string;
	timestamp: number;
}

export interface ConsoleEntry {
	level: string;
	message: string;
	args: unknown[];
	timestamp: number;
}

export interface DocumentChange {
	hasStyleChanges: boolean;
	hasNodeChanges: boolean;
	changedNodeIds: string[];
	changeCount: number;
	timestamp: number;
}

const MAX_LOGS = 1000;
const MAX_CHANGES = 200;

export class BridgeState {
	file: FileInfo | null = null;
	selection: SelectionSnapshot | null = null;
	logs: ConsoleEntry[] = [];
	changes: DocumentChange[] = [];
	metadata: any[] = [];
	readonly connectedAt = Date.now();
	private logListeners = new Set<(e: ConsoleEntry) => void>();
	private selectionListeners = new Set<(s: SelectionSnapshot) => void>();

	fileUrl(): string | null {
		if (!this.file?.fileKey) return null;
		const kind = this.file.editorType === "figjam" ? "board" : this.file.editorType === "slides" ? "slides" : "design";
		return `https://www.figma.com/${kind}/${this.file.fileKey}/${encodeURIComponent(this.file.fileName || "file")}`;
	}

	selectionIds(): string[] | null {
		return this.selection?.nodes?.map((n) => n.id) ?? null;
	}

	metadataChanges(opts?: { since?: number }): any[] {
		const since = opts?.since ?? 0;
		return this.metadata.filter((m) => (m.timestamp ?? 0) >= since);
	}

	addLog(entry: ConsoleEntry) {
		this.logs.push(entry);
		if (this.logs.length > MAX_LOGS) this.logs.splice(0, this.logs.length - MAX_LOGS);
		for (const fn of this.logListeners) fn(entry);
	}

	onLog(fn: (e: ConsoleEntry) => void) {
		this.logListeners.add(fn);
		return () => this.logListeners.delete(fn);
	}

	setSelection(s: SelectionSnapshot) {
		this.selection = s;
		for (const fn of this.selectionListeners) fn(s);
	}

	onSelection(fn: (s: SelectionSnapshot) => void) {
		this.selectionListeners.add(fn);
		return () => this.selectionListeners.delete(fn);
	}

	addChange(c: DocumentChange) {
		this.changes.push(c);
		if (this.changes.length > MAX_CHANGES) this.changes.splice(0, this.changes.length - MAX_CHANGES);
	}

	addMetadata(changes: any[]) {
		this.metadata.push(...changes);
		if (this.metadata.length > MAX_CHANGES) this.metadata.splice(0, this.metadata.length - MAX_CHANGES);
	}
}
