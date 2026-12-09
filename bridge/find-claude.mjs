// Where the Claude Code executable is. The Agent SDK ships its own copy as an
// optional npm package; when that didn't install, use the Claude Code already
// on this computer (`claude` on PATH, or the native installer's location).
import { createRequire } from "node:module";
import { existsSync } from "node:fs";
import { join, delimiter } from "node:path";
import { homedir } from "node:os";

const require = createRequire(import.meta.url);

export function findClaudeExecutable() {
	if (process.env.CLAUDE_CODE_PATH) return process.env.CLAUDE_CODE_PATH;
	const pkg = `@anthropic-ai/claude-agent-sdk-${process.platform}-${process.arch}`;
	try {
		require.resolve(`${pkg}/package.json`);
		return undefined; // the SDK finds its own copy
	} catch {}
	const names = process.platform === "win32" ? ["claude.exe"] : ["claude"];
	const dirs = (process.env.PATH || "").split(delimiter).filter(Boolean);
	dirs.push(join(homedir(), ".local", "bin"), join(homedir(), ".claude", "local"));
	for (const dir of dirs) {
		for (const name of names) {
			const p = join(dir, name);
			if (existsSync(p)) return p;
		}
	}
	return undefined;
}
