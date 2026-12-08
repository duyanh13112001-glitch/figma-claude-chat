/** Small, safe Markdown renderer for chat replies (escapes everything first). */
export function escapeHtml(s: string): string {
	return s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
}

function inline(s: string): string {
	return s
		.replace(/`([^`]+)`/g, "<code>$1</code>")
		.replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>")
		.replace(/(^|[\s(])\*([^*\s][^*]*)\*/g, "$1<em>$2</em>")
		.replace(/\[([^\]]+)\]\((https?:\/\/[^)\s]+)\)/g, '<a href="$2" target="_blank" rel="noopener">$1</a>');
}

export function renderMarkdown(src: string): string {
	const out: string[] = [];
	const parts = src.split(/```/);
	parts.forEach((part, i) => {
		if (i % 2 === 1) {
			const nl = part.indexOf("\n");
			const body = nl >= 0 ? part.slice(nl + 1) : part;
			out.push(`<pre><code>${escapeHtml(body.replace(/\n$/, ""))}</code></pre>`);
			return;
		}
		const lines = escapeHtml(part).split("\n");
		let list: "ul" | "ol" | null = null;
		let para: string[] = [];
		const flushPara = () => {
			if (para.length) out.push(`<p>${inline(para.join("<br>"))}</p>`);
			para = [];
		};
		const closeList = () => {
			if (list) out.push(`</${list}>`);
			list = null;
		};
		for (const line of lines) {
			const h = /^(#{1,4})\s+(.*)$/.exec(line);
			const ul = /^\s*[-*]\s+(.*)$/.exec(line);
			const ol = /^\s*\d+[.)]\s+(.*)$/.exec(line);
			if (h) {
				flushPara();
				closeList();
				out.push(`<h${h[1].length + 2}>${inline(h[2])}</h${h[1].length + 2}>`);
			} else if (ul || ol) {
				flushPara();
				const kind = ul ? "ul" : "ol";
				if (list !== kind) {
					closeList();
					out.push(`<${kind}>`);
					list = kind;
				}
				out.push(`<li>${inline((ul ?? ol)![1])}</li>`);
			} else if (!line.trim()) {
				flushPara();
				closeList();
			} else {
				closeList();
				para.push(line);
			}
		}
		flushPara();
		closeList();
	});
	return out.join("");
}
