// Registers every tool with a dummy bridge and prints the list (npm run list-tools).
import { createToolHost } from "../src/ui/tool-host.js";
import { BridgeState } from "../src/ui/bridge-state.js";


const tools = createToolHost({
	state: new BridgeState(),
	sendCommand: async () => ({ success: false, error: "dry run" }),
	getFigmaToken: () => null,
});
const rows = [...tools.values()].map((t) => ({ name: t.name, group: t.group, summary: t.description.split(/(?<=[.!?])\s|\n/)[0], schemaBytes: JSON.stringify(t.inputSchema).length, descBytes: t.description.length, schemaType: (t.inputSchema as any).type }));
rows.sort((a, b) => a.group.localeCompare(b.group) || a.name.localeCompare(b.name));
console.log(rows.map((r) => `${r.group.padEnd(22)} ${r.name}`).join("\n"));
const total = rows.reduce((s, r) => s + r.schemaBytes + r.descBytes, 0);
console.log(`\n${rows.length} tools, ~${Math.round(total / 4)} tokens of definitions`);
(globalThis as any).__toolRows = rows;
