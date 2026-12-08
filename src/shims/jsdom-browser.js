// Browser stand-in for the slice of JSDOM that figma_scan_code_accessibility
// uses. The HTML is rendered in a sandboxed iframe (opaque origin, no access to
// the plugin) whose Content-Security-Policy only lets our own axe-core script
// run: scripts in the scanned HTML never execute, as with JSDOM's
// "outside-only" mode.
function nonce() {
	const a = new Uint8Array(16);
	crypto.getRandomValues(a);
	return Array.from(a, (b) => b.toString(16).padStart(2, "0")).join("");
}

export class JSDOM {
	constructor(html) {
		let axeSource = "";
		const win = {
			document: { __isDocument: true },
			eval() {
				// The bundled copy of axe.source is re-printed by the minifier; use
				// the untouched axe.min.js that scripts/build.mjs inlines instead.
				// eslint-disable-next-line no-undef
				axeSource = __AXE_SOURCE__;
			},
			close() {},
			axe: {
				run(context, options) {
					return runInFrame(html, axeSource, typeof context === "string" ? context : null, options || {});
				},
			},
		};
		win.window = win;
		this.window = win;
	}
}

// Inside <script>, "<!--", "<script" and "</script" change how HTML parses the
// element. They only occur inside strings and regexes, where \x3C means the same.
function scriptSafe(src) {
	return src.replace(/<(!--|\/?script)/gi, "\\x3C$1");
}

function runInFrame(html, axeSource, selector, options) {
	return new Promise((resolve, reject) => {
		const n = nonce();
		const id = `axe-${n}`;
		const csp = `<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline' data:; img-src data:; font-src data:; script-src 'nonce-${n}'">`;
		const runner = `
<script nonce="${n}">${scriptSafe(axeSource)}<\/script>
<script nonce="${n}">
(async function(){
  try {
    var ctx = ${JSON.stringify(selector)} || document;
    var r = await axe.run(ctx, ${JSON.stringify(options)});
    parent.postMessage({ __axe: ${JSON.stringify(id)}, ok: true, result: JSON.parse(JSON.stringify(r)) }, "*");
  } catch (e) {
    parent.postMessage({ __axe: ${JSON.stringify(id)}, ok: false, error: String(e && e.message || e) }, "*");
  }
})();
<\/script>`;
		let doc = html;
		if (/<head[^>]*>/i.test(doc)) doc = doc.replace(/<head[^>]*>/i, (m) => `${m}${csp}`);
		else doc = `${csp}${doc}`;
		doc = /<\/body>/i.test(doc) ? doc.replace(/<\/body>(?![\s\S]*<\/body>)/i, `${runner}</body>`) : `${doc}${runner}`;

		const frame = document.createElement("iframe");
		frame.setAttribute("sandbox", "allow-scripts");
		frame.style.cssText = "position:fixed;left:-10000px;top:0;width:1024px;height:768px;border:0;visibility:hidden";
		const done = (fn) => {
			window.removeEventListener("message", onMsg);
			clearTimeout(timer);
			frame.remove();
			fn();
		};
		const onMsg = (e) => {
			if (!e.data || e.data.__axe !== id) return;
			done(() => (e.data.ok ? resolve(e.data.result) : reject(new Error(e.data.error))));
		};
		const timer = setTimeout(() => done(() => reject(new Error("axe-core scan timed out after 60s"))), 60000);
		window.addEventListener("message", onMsg);
		frame.srcdoc = doc;
		document.body.appendChild(frame);
	});
}
