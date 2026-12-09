/** Files attached to a chat message: images, PDFs and text/code files. */

export interface Attachment {
	kind: "image" | "pdf" | "text";
	name: string;
	mediaType: string;
	/** base64 for images and PDFs, the text itself for text files. */
	data: string;
	size: number;
}

const IMAGE_TYPES = ["image/png", "image/jpeg", "image/gif", "image/webp"];
const TEXT_EXT = /\.(txt|md|markdown|csv|tsv|json|jsonc|ya?ml|toml|xml|svg|html?|css|scss|less|js|jsx|mjs|cjs|ts|tsx|vue|svelte|swift|kt|java|py|rb|go|rs|php|cs|c|cpp|h|sql|sh|ini|env\.example|log)$/i;

export const ACCEPT = [...IMAGE_TYPES, "application/pdf", ".txt,.md,.csv,.tsv,.json,.yaml,.yml,.toml,.xml,.svg,.html,.css,.scss,.js,.jsx,.ts,.tsx,.vue,.svelte,.swift,.kt,.java,.py,.go,.rs,.php,.cs,.sql,.log"].join(",");
export const MAX_IMAGE_BYTES = 5 * 1024 * 1024;
export const MAX_PDF_BYTES = 30 * 1024 * 1024;
export const MAX_TEXT_BYTES = 1024 * 1024;
export const MAX_TOTAL_BYTES = 40 * 1024 * 1024;

export function formatBytes(n: number): string {
	if (n < 1024) return `${n} B`;
	if (n < 1024 * 1024) return `${Math.round(n / 1024)} KB`;
	return `${(n / 1024 / 1024).toFixed(1)} MB`;
}

function readAs(file: Blob, how: "dataURL" | "text"): Promise<string> {
	return new Promise((resolve, reject) => {
		const r = new FileReader();
		r.onload = () => resolve(String(r.result));
		r.onerror = () => reject(r.error);
		if (how === "text") r.readAsText(file);
		else r.readAsDataURL(file);
	});
}

/** Shrink a large image so it fits under the size limit (longest side 2000 px, JPEG). */
async function shrinkImage(file: File): Promise<{ data: string; mediaType: string } | null> {
	try {
		const bmp = await createImageBitmap(file);
		const scale = Math.min(1, 2000 / Math.max(bmp.width, bmp.height));
		const canvas = document.createElement("canvas");
		canvas.width = Math.round(bmp.width * scale);
		canvas.height = Math.round(bmp.height * scale);
		canvas.getContext("2d")!.drawImage(bmp, 0, 0, canvas.width, canvas.height);
		const url = canvas.toDataURL("image/jpeg", 0.85);
		return { data: url.split(",")[1], mediaType: "image/jpeg" };
	} catch {
		return null;
	}
}

export async function readAttachment(file: File): Promise<Attachment | { error: string }> {
	const name = file.name || "tệp";
	const type = file.type;
	if (IMAGE_TYPES.includes(type)) {
		if (file.size > MAX_IMAGE_BYTES) {
			const small = await shrinkImage(file);
			if (!small) return { error: `Ảnh ${name} quá lớn (${formatBytes(file.size)}).` };
			return { kind: "image", name, ...small, size: Math.round(small.data.length * 0.75) };
		}
		const url = await readAs(file, "dataURL");
		return { kind: "image", name, mediaType: type, data: url.split(",")[1], size: file.size };
	}
	if (type === "application/pdf" || /\.pdf$/i.test(name)) {
		if (file.size > MAX_PDF_BYTES) return { error: `PDF ${name} quá lớn (${formatBytes(file.size)}, tối đa ${formatBytes(MAX_PDF_BYTES)}).` };
		const url = await readAs(file, "dataURL");
		return { kind: "pdf", name, mediaType: "application/pdf", data: url.split(",")[1], size: file.size };
	}
	if (type.startsWith("text/") || /json|xml|javascript|typescript|yaml|svg/.test(type) || TEXT_EXT.test(name)) {
		if (file.size > MAX_TEXT_BYTES) return { error: `Tệp ${name} quá lớn (${formatBytes(file.size)}, tối đa ${formatBytes(MAX_TEXT_BYTES)} cho file chữ).` };
		const text = await readAs(file, "text");
		return { kind: "text", name, mediaType: "text/plain", data: text, size: file.size };
	}
	return { error: `Chưa hỗ trợ loại tệp ${name}. Gán được: ảnh (PNG, JPG, GIF, WebP), PDF, file chữ/code (txt, md, csv, json, html, css, js, ts…).` };
}
