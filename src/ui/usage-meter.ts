/**
 * Plan usage meter: how much of the Claude plan's limits (5-hour session,
 * weekly) are used, from Claude Code's /usage report and its rate-limit
 * events. A compact bar sits under the header; clicking it opens the details.
 */

export interface UsageLimitRow {
	kind: string;
	group: string;
	percent: number;
	resets_at: string | null;
	scope?: { model?: { display_name: string } | null; surface?: { display_name: string } | null } | null;
	severity?: string;
	is_active?: boolean;
}

export interface RateLimitInfo {
	status: "allowed" | "allowed_warning" | "rejected";
	resetsAt?: number;
	rateLimitType?: string;
	utilization?: number;
	isUsingOverage?: boolean;
	overageStatus?: string;
}

export interface UsageEvent {
	limits: UsageLimitRow[] | null;
	extra: { is_enabled: boolean; monthly_limit: number | null; used_credits: number | null; utilization: number | null; currency?: string | null } | null;
	rateLimit: RateLimitInfo | null;
	at: number;
}

interface Row {
	key: string;
	label: string;
	short: string;
	percent: number | null;
	resetsAt: number | null;
	level: "ok" | "warn" | "crit";
	headline: boolean;
}

const WARN = 80;
const CRIT = 95;

const RATE_LIMIT_LABELS: Record<string, [string, string]> = {
	five_hour: ["Phiên 5 giờ", "5 giờ"],
	seven_day: ["Tuần (mọi model)", "Tuần"],
	seven_day_opus: ["Tuần · Opus", "Opus"],
	seven_day_sonnet: ["Tuần · Sonnet", "Sonnet"],
	seven_day_overage_included: ["Tuần (gồm dùng thêm)", "Tuần"],
	overage: ["Dùng thêm (extra usage)", "Thêm"],
};

function labelFor(row: UsageLimitRow): [string, string] {
	const scope = row.scope?.model?.display_name || row.scope?.surface?.display_name;
	if (row.kind === "session") return ["Phiên 5 giờ", "5 giờ"];
	if (row.kind === "weekly_all") return ["Tuần (mọi model)", "Tuần"];
	if (row.kind === "weekly_scoped" || scope) return [`Tuần · ${scope ?? row.kind}`, scope ?? "Tuần"];
	const name = row.kind.replace(/_/g, " ");
	return [name, name];
}

function levelOf(percent: number | null, severity?: string): Row["level"] {
	if (severity === "critical") return "crit";
	if (severity === "warning") return "warn";
	if (severity === "normal") return "ok";
	if (percent == null) return "ok";
	return percent >= CRIT ? "crit" : percent >= WARN ? "warn" : "ok";
}

const toMs = (t: number) => (t < 1e12 ? t * 1000 : t);
const clamp = (n: number) => Math.max(0, Math.min(100, n));

/** "14:00" today, "T5 14:00" another day, "12/12 14:00" when more than a week away. */
export function formatReset(ms: number, now = Date.now()): string {
	const d = new Date(ms);
	const time = d.toLocaleTimeString("vi-VN", { hour: "2-digit", minute: "2-digit", hour12: false });
	const today = new Date(now);
	if (d.toDateString() === today.toDateString()) return time;
	if (ms - now < 6 * 86400_000) {
		const wd = ["CN", "T2", "T3", "T4", "T5", "T6", "T7"][d.getDay()];
		return `${wd} ${time}`;
	}
	return `${d.getDate()}/${d.getMonth() + 1} ${time}`;
}

function untilText(ms: number, now = Date.now()): string {
	const mins = Math.max(0, Math.round((ms - now) / 60000));
	if (mins < 60) return `${mins} phút`;
	const h = Math.floor(mins / 60);
	if (h < 48) return `${h} giờ ${mins % 60 ? `${mins % 60} phút` : ""}`.trim();
	return `${Math.round(h / 24)} ngày`;
}

const esc = (s: string) => s.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]!);

export class UsageMeter {
	private serverRows: UsageLimitRow[] | null = null;
	private extra: UsageEvent["extra"] = null;
	private rateLimits = new Map<string, RateLimitInfo>();
	private lastRateLimit: RateLimitInfo | null = null;
	private updatedAt = 0;
	private open = false;
	private loading = false;
	private unblockTimer: ReturnType<typeof setTimeout> | null = null;

	constructor(
		private el: HTMLElement,
		private onRefresh: () => void,
		private onBlockedChange: (blocked: { label: string; resetsAt: number | null } | null) => void,
	) {
		el.addEventListener("click", (ev) => {
			const target = ev.target as HTMLElement;
			if (target.closest("[data-refresh]")) {
				ev.stopPropagation();
				this.refresh();
				return;
			}
			if (target.closest(".usage-summary")) {
				this.open = !this.open;
				if (this.open && Date.now() - this.updatedAt > 60_000) this.refresh();
				this.render();
			}
		});
		this.render();
	}

	refresh() {
		this.loading = true;
		this.render();
		this.onRefresh();
		setTimeout(() => {
			if (this.loading) {
				this.loading = false;
				this.render();
			}
		}, 20000);
	}

	/** A /usage report from the bridge. */
	update(e: UsageEvent) {
		this.loading = false;
		if (e.limits) this.serverRows = e.limits;
		if (e.extra !== undefined) this.extra = e.extra;
		if (e.rateLimit) this.rateLimit(e.rateLimit, false);
		this.updatedAt = e.at || Date.now();
		this.render();
	}

	/** A rate-limit event, sent with each reply. */
	rateLimit(info: RateLimitInfo, rerender = true) {
		this.lastRateLimit = info;
		if (info.rateLimitType) this.rateLimits.set(info.rateLimitType, info);
		if (!this.updatedAt) this.updatedAt = Date.now();
		if (rerender) this.render();
	}

	private rows(): Row[] {
		if (this.serverRows && this.serverRows.length) {
			return this.serverRows.map((r) => {
				const [label, short] = labelFor(r);
				const percent = typeof r.percent === "number" ? clamp(r.percent) : null;
				return {
					key: `${r.group}:${r.kind}:${short}`,
					label,
					short,
					percent,
					resetsAt: r.resets_at ? Date.parse(r.resets_at) : null,
					level: levelOf(percent, r.severity),
					headline: r.kind === "session" || r.is_active === true || r.kind === "weekly_all",
				};
			});
		}
		const rows: Row[] = [];
		for (const [type, info] of this.rateLimits) {
			const [label, short] = RATE_LIMIT_LABELS[type] ?? [type, type];
			const u = info.utilization;
			const percent = typeof u === "number" ? clamp(u <= 1 ? u * 100 : u) : info.status === "rejected" ? 100 : null;
			rows.push({
				key: type,
				label,
				short,
				percent,
				resetsAt: info.resetsAt ? toMs(info.resetsAt) : null,
				level: info.status === "rejected" ? "crit" : info.status === "allowed_warning" ? "warn" : levelOf(percent),
				headline: true,
			});
		}
		const order = ["five_hour", "seven_day", "seven_day_opus", "seven_day_sonnet"];
		return rows.sort((a, b) => (order.indexOf(a.key) + 99) % 99 - (order.indexOf(b.key) + 99) % 99);
	}

	private blocked(rows: Row[]): { label: string; resetsAt: number | null } | null {
		const rl = this.lastRateLimit;
		if (rl?.status === "rejected" && !rl.isUsingOverage) {
			const reset = rl.resetsAt ? toMs(rl.resetsAt) : null;
			if (!reset || reset > Date.now()) {
				const [label] = RATE_LIMIT_LABELS[rl.rateLimitType ?? ""] ?? ["giới hạn của gói"];
				return { label, resetsAt: reset };
			}
		}
		const full = rows.find((r) => r.percent != null && r.percent >= 100 && (!r.resetsAt || r.resetsAt > Date.now()));
		if (full && !(this.extra?.is_enabled)) return { label: full.label, resetsAt: full.resetsAt };
		return null;
	}

	render() {
		const rows = this.rows();
		const blocked = this.blocked(rows);
		this.onBlockedChange(blocked);
		if (this.unblockTimer) clearTimeout(this.unblockTimer);
		if (blocked?.resetsAt) this.unblockTimer = setTimeout(() => this.render(), Math.min(blocked.resetsAt - Date.now() + 1000, 2 ** 31 - 1));

		if (!rows.length && !this.extra) {
			this.el.className = "usage hidden";
			this.el.innerHTML = "";
			return;
		}
		const worst = rows.reduce<Row["level"]>((w, r) => (r.level === "crit" || w === "crit" ? "crit" : r.level === "warn" || w === "warn" ? "warn" : "ok"), "ok");
		const head = rows.filter((r) => r.headline).slice(0, 2);
		const shown = head.length ? head : rows.slice(0, 2);
		const nextReset = shown.map((r) => r.resetsAt).filter((x): x is number => !!x).sort((a, b) => a - b)[0];
		const meter = (r: Row, wide = false) =>
			`<span class="meter ${wide ? "wide" : ""} ${r.level}"><span style="width:${r.percent ?? 0}%"></span></span>`;
		const pct = (r: Row) => (r.percent == null ? "–" : `${Math.round(r.percent)}%`);

		let html = `<div class="usage-summary" title="Giới hạn sử dụng của gói Claude. Bấm để xem chi tiết.">`;
		html += shown.map((r) => `<span class="u-item"><span class="u-label">${esc(r.short)}</span>${meter(r)}<b>${pct(r)}</b></span>`).join("");
		if (nextReset) html += `<span class="u-reset">reset ${formatReset(nextReset)}</span>`;
		html += `<span class="u-caret">${this.open ? "▴" : "▾"}</span></div>`;

		if (blocked) {
			html += `<div class="usage-alert crit">Đã hết <b>${esc(blocked.label)}</b>.${blocked.resetsAt ? ` Dùng lại được lúc <b>${formatReset(blocked.resetsAt)}</b> (còn ${untilText(blocked.resetsAt)}).` : ""}</div>`;
		} else if (worst !== "ok") {
			const r = rows.find((x) => x.level === worst)!;
			html += `<div class="usage-alert ${worst}">${esc(r.label)} đã dùng ${pct(r)}${r.resetsAt ? `, reset ${formatReset(r.resetsAt)}` : ""}.</div>`;
		}

		if (this.open) {
			html += `<div class="usage-detail">`;
			for (const r of rows) {
				html += `<div class="u-row"><div class="u-row-head"><span>${esc(r.label)}</span><b>${pct(r)}</b></div>${meter(r, true)}`;
				if (r.resetsAt) html += `<div class="u-sub">Reset ${formatReset(r.resetsAt)} · còn ${untilText(r.resetsAt)}</div>`;
				html += `</div>`;
			}
			const x = this.extra;
			if (x) {
				const cur = (x.currency || "USD").toUpperCase();
				const money = (n: number | null) => (n == null ? "–" : (n / 100).toLocaleString("vi-VN", { style: "currency", currency: cur }));
				html += `<div class="u-row"><div class="u-row-head"><span>Dùng thêm (extra usage)</span><b>${x.is_enabled ? "bật" : "tắt"}</b></div>`;
				if (x.monthly_limit != null || x.used_credits != null) {
					const p = x.utilization != null ? clamp(x.utilization <= 1 ? x.utilization * 100 : x.utilization) : x.monthly_limit ? clamp(((x.used_credits ?? 0) / x.monthly_limit) * 100) : 0;
					html += `${meter({ percent: p, level: levelOf(p) } as Row, true)}<div class="u-sub">Đã dùng ${money(x.used_credits)} / ${money(x.monthly_limit)} tháng này</div>`;
				}
				html += `</div>`;
			}
			if (!this.serverRows) html += `<div class="u-sub">Số liệu lấy từ phản hồi gần nhất của Claude. Bấm làm mới để lấy đủ bảng như lệnh /usage.</div>`;
			html += `<div class="u-foot"><span>${this.updatedAt ? `Cập nhật ${formatReset(this.updatedAt)}` : ""}</span><button class="link" data-refresh>${this.loading ? "Đang lấy…" : "⟳ Làm mới"}</button></div>`;
			html += `</div>`;
		}
		this.el.className = `usage ${worst}${this.open ? " open" : ""}`;
		this.el.innerHTML = html;
	}
}
