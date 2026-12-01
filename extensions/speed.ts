import type { ExtensionAPI, ExtensionCommandContext, ExtensionContext } from "@earendil-works/pi-coding-agent";

const OPENAI = "https://api.openai.com/v1";
const CHECK = "Check available speeds", UNKNOWN = "Available speeds not verified";
const LABEL = { standard: "Standard", fast: "Fast", ultrafast: "Ultrafast" } as const;
const TIER = { fast: "priority", ultrafast: "ultrafast" } as const;
type Mode = keyof typeof LABEL;
type Premium = keyof typeof TIER;
type Catalog = Map<string, readonly Premium[] | undefined>;
type AuthKind = "oauth" | "api-key";
type AuthSource = ReturnType<ExtensionContext["modelRegistry"]["getProviderAuthStatus"]>["source"];
interface AuthScope { kind: AuthKind; source: AuthSource }
interface SpeedCheck extends AuthScope { catalog: Catalog | undefined }
interface ReloadSpeed { id: string; leaf: string | null; selection: Mode; checked: SpeedCheck | null | undefined }
// Reload replaces the extension module but retains this SessionManager. Never persist paid consent to disk.
const reloadKey = Symbol.for("nobadwords.pi.speed.reload.v1");
const memory = globalThis as typeof globalThis & { [reloadKey]?: WeakMap<ExtensionContext["sessionManager"], ReloadSpeed> };
const reloadSpeeds = memory[reloadKey] ??= new WeakMap();
type HookDecision = { kind: "unchanged" } | { kind: "inserted"; tier: string } |
	{ kind: "preserved"; tier: string; wanted?: string };
const premium: readonly Premium[] = ["fast", "ultrafast"];
// Public API compatibility, exclusively for a positively resolved native API key. Never an OAuth fallback.
const API_KEY: Catalog = new Map(["gpt-6.2-sol", "gpt-6.2-astra"].map(id => [id, premium]));
const USAGE = "Usage: /speed [standard|fast|ultrafast|status]";

function isMode(s: string): s is Mode { return Object.hasOwn(LABEL, s); }

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseCatalog(data: unknown): Catalog | undefined {
	if (!isRecord(data) || !Array.isArray(data.models)) return;
	const result: Catalog = new Map();
	for (const entry of data.models) {
		if (!isRecord(entry) || typeof entry.slug !== "string") continue;
		const tiers: unknown = entry.service_tiers;
		// Missing/malformed/conflicting entries are unknown; an explicitly empty tier list is known.
		const valid = !result.has(entry.slug) && entry.visibility === "list" &&
			(entry.supported_in_api === undefined || entry.supported_in_api === true) && Array.isArray(tiers) &&
			tiers.every(t => isRecord(t) && typeof t.id === "string");
		result.set(entry.slug, valid ? premium.filter(m => tiers.some(t => t.id === TIER[m])) : undefined);
	}
	return result;
}

function directModel(ctx: ExtensionContext) {
	const m = ctx.model;
	if (m?.provider === "openai" && m.api === "openai-responses" && m.baseUrl === OPENAI &&
		!ctx.modelRegistry.getRegisteredProviderIds().includes("openai")) return m;
}

// The registry snapshot can invalidate a check, but does not prove the auth of a POST.
function authScope(ctx: ExtensionContext, model: NonNullable<ExtensionContext["model"]>): AuthScope | undefined {
	const { configured, source } = ctx.modelRegistry.getProviderAuthStatus("openai");
	if (configured && source !== "runtime") return { kind: ctx.modelRegistry.isUsingOAuth(model) ? "oauth" : "api-key", source };
}

function sameAuth(expected: AuthScope, current: AuthScope | undefined): boolean {
	return expected.kind === current?.kind && expected.source === current.source;
}

function accountOverride(headers?: Readonly<Record<string, unknown>>): boolean {
	return Object.keys(headers ?? {}).some(k => /^(authorization|cf-aig-authorization|openai-organization|openai-project)$/i.test(k));
}

function mixedScope(headers?: Readonly<Record<string, unknown>>): boolean {
	return accountOverride(headers) || Boolean(process.env.OPENAI_CUSTOM_HEADERS || process.env.OPENAI_ORG_ID || process.env.OPENAI_PROJECT_ID);
}

// Only the picker may authorize a models GET. A key-only check never issues one.
async function readSpeeds(ctx: ExtensionContext, scope: AuthScope, signal: AbortSignal, get: typeof fetch, allowGet: boolean): Promise<{ catalog?: Catalog; reason?: string }> {
	signal.throwIfAborted();
	const login = await ctx.modelRegistry.getProviderAuth("openai");
	signal.throwIfAborted();
	const current = directModel(ctx);
	if (!current || !sameAuth(scope, authScope(ctx, current)) || !login?.auth.apiKey || (login.auth.baseUrl && login.auth.baseUrl !== OPENAI)) return {};
	if (scope.kind === "api-key") {
		return ["stored credential", "OPENAI_API_KEY", "configured API key"].includes(login.source ?? "") ? { catalog: API_KEY } : {};
	}
	if (!allowGet || login.source !== "OAuth" || mixedScope(current.headers) || accountOverride(login.auth.headers)) return {};
	const response = await get(`${OPENAI}/models`, {
		method: "GET", redirect: "error", credentials: "omit", cache: "no-store", signal,
		headers: { Authorization: `Bearer ${login.auth.apiKey}`, Accept: "application/json" },
	});
	if (!response.ok) return { reason: `HTTP ${response.status}` };
	const catalog = parseCatalog(await response.json());
	return catalog ? { catalog } : { reason: "invalid catalog" };
}

// Display a short tier identifier verbatim, not arbitrary server text in the footer.
function reportedTier(value: unknown): string | undefined {
	return typeof value === "string" && value.length > 0 && value.length <= 32 && !/[^a-zA-Z0-9_-]/.test(value) ? value : undefined;
}

function describeHook(decision: HookDecision | undefined): string {
	if (!decision) return "not observed";
	if (decision.kind === "unchanged") return "unchanged (no tier present)";
	if (decision.kind === "inserted") return `${decision.tier} inserted`;
	return `${decision.tier} preserved${decision.wanted ? ` (not replaced by ${decision.wanted})` : ""}`;
}

// The optional transport is only for the explicit catalog lookup (also the offline test seam).
export default function speed(pi: ExtensionAPI, get: typeof fetch = fetch): void {
	// undefined allows an initial native key check; null requires explicit recheck after an auth change.
	let checked: SpeedCheck | null | undefined;
	let selection: Mode = "standard";
	let lastHook: HookDecision | undefined;
	// null: a completion was observed but didn't have a usable tier; undefined: no completion observed.
	let observed: string | null | undefined;
	let intent = new AbortController();
	function supersede() {
		intent.abort();
		intent = new AbortController();
		return intent.signal;
	}

	// The payload hook has no request-scoped provider. Never disambiguate two available routes by live selection.
	function policy(ctx: ExtensionContext) {
		const model = directModel(ctx);
		if (!model) return {};
		if (ctx.modelRegistry.getAvailable().some(m => m.id === model.id &&
			(m.provider !== model.provider || m.api !== model.api || m.baseUrl !== model.baseUrl))) {
			return { note: "Model ID is available through another route; no request changes" };
		}
		const scope = authScope(ctx, model);
		if (scope?.kind === "oauth" && mixedScope(model.headers)) {
			return { note: "Conflicting authentication or account headers; no request changes" };
		}
		const modes = checked && sameAuth(checked, scope) ? checked.catalog?.get(model.id) : undefined;
		return { model, scope, modes, note: modes ? undefined : UNKNOWN };
	}

	function statusText(ctx: ExtensionContext, view: "footer" | "menu" | "status" = "footer"): string {
		const { modes, note } = policy(ctx);
		const mode = selection === "standard" ? LABEL.standard : modes?.includes(selection)
			? `${LABEL[selection]} selected` : `Standard (${LABEL[selection]} inactive)`;
		const details = view === "status"
			? ` | last payload hook: ${describeHook(lastHook)} | last reported tier: ${observed === undefined ? "not observed" : observed ?? "unknown"}`
			: "";
		return `Speed: ${mode}${details}${view !== "footer" && note ? ` | ${note}` : ""}`;
	}
	function showStatus(ctx: ExtensionContext): void {
		if (ctx.hasUI) ctx.ui.setStatus("speed", statusText(ctx));
	}
	function resetObservations(): void {
		lastHook = undefined;
		observed = undefined;
	}
	function invalidateChangedAuth(ctx: ExtensionContext): boolean {
		if (!checked) return false;
		const model = directModel(ctx);
		if (!model || sameAuth(checked, authScope(ctx, model))) return false;
		supersede();
		checked = null;
		selection = "standard";
		resetObservations();
		showStatus(ctx);
		return true;
	}
	function startObservation(_event: unknown, ctx: ExtensionContext): void {
		invalidateChangedAuth(ctx);
		resetObservations();
	}
	function clearReportedTier(ctx: ExtensionContext): void {
		if (!invalidateChangedAuth(ctx)) observed = undefined;
	}
	function ready(ctx: ExtensionCommandContext, signal: AbortSignal): boolean {
		if (signal.aborted) return false; // Do not touch a replaced session's context.
		if (ctx.isIdle() && !ctx.hasPendingMessages()) return true;
		ctx.ui.notify("Wait for the current run and queued messages to finish, then choose again.", "warning");
		return false;
	}

	pi.registerCommand("speed", {
		description: "Check available speeds or set this session's request speed",
		async handler(args, ctx) {
			let action = args.trim().toLowerCase();
			if (action && action !== "status" && !isMode(action)) return ctx.ui.notify(USAGE, "warning");
			invalidateChangedAuth(ctx);
			if (action === "status") return ctx.ui.notify(statusText(ctx, "status"), "info");
			while (true) {
				if (!action) {
					if (!ctx.hasUI) return ctx.ui.notify(USAGE, "warning");
					const waiting = intent.signal;
					await ctx.waitForIdle();
					if (!ready(ctx, waiting)) return;
					invalidateChangedAuth(ctx);
					const { scope, modes } = policy(ctx);
					const choices: string[] = [LABEL.standard, ...(modes ?? []).map(m => LABEL[m])];
					if (scope) choices.push(CHECK);
					const signal = intent.signal;
					const reply = await ctx.ui.select(statusText(ctx, "menu"), choices, { signal });
					if (signal.aborted || !reply || !choices.includes(reply)) return;
					action = reply === CHECK ? "check" : reply.toLowerCase();
				}
				// Even an explicit Standard that equals the current value supersedes an older waiting change.
				const signal = supersede();
				await ctx.waitForIdle();
				if (!ready(ctx, signal)) return;
				if (invalidateChangedAuth(ctx)) return ctx.ui.notify(`Authentication changed. Choose ${CHECK} again in /speed.`, "warning");
				const { model, scope } = policy(ctx);
				const check = action === "check";
				// Preserve direct native API-key commands, but resolve the source before granting key defaults.
				const checkKey = checked === undefined && scope?.kind === "api-key" && !check && action !== "standard";
				let failure: string | undefined;
				if (model && scope && (check || checkKey)) {
					const pending: SpeedCheck = { ...scope, catalog: undefined };
					checked = pending;
					selection = "standard"; // Checking again is not consent to resume a paid selection.
					resetObservations();
					showStatus(ctx);
					const deadline = AbortSignal.any([signal, AbortSignal.timeout(5000)]);
					let outcome: { catalog?: Catalog; reason?: string } = {};
					try { outcome = await readSpeeds(ctx, scope, deadline, get, check); }
					catch { if (deadline.aborted && !signal.aborted) outcome = { reason: "timed out" }; }
					if (signal.aborted) return;
					const result = deadline.aborted ? undefined : outcome.catalog;
					failure = deadline.aborted ? "timed out" : outcome.reason;
					await ctx.waitForIdle(); // A run may have started during the GET.
					if (!ready(ctx, signal)) return;
					if (invalidateChangedAuth(ctx)) return ctx.ui.notify(`Authentication changed. Choose ${CHECK} again in /speed.`, "warning");
					pending.catalog = sameAuth(scope, policy(ctx).scope) ? result : undefined;
					showStatus(ctx);
					if (check && pending.catalog) { action = ""; continue; } // Pick from the new list. Checking never selects a speed.
				}
				const { modes, note } = policy(ctx);
				if (!isMode(action)) return ctx.ui.notify(`Could not verify available speeds${failure ? ` (${failure})` : ""}. Requests remain unchanged.`, "warning");
				if (action !== "standard" && !modes?.includes(action)) {
					return ctx.ui.notify(note === UNKNOWN ? `${UNKNOWN}. Choose ${CHECK} in /speed.` : note ?? "This speed was not advertised for the current model.", "warning");
				}
				if (selection !== action) {
					selection = action;
					resetObservations();
					showStatus(ctx);
					if (action !== "standard") ctx.ui.notify(`${LABEL[action]} can increase costs or plan usage, including background requests. Recheck speeds after account changes.`, "warning");
				}
				return;
			}
		},
	});

	function reset() { supersede(); selection = "standard"; checked = undefined; resetObservations(); }
	pi.on("session_shutdown", (event, { sessionManager }) => {
		if (event.reason === "reload") {
			// Never transfer an in-flight check. Keep its explicit-recheck requirement instead.
			const catalog = checked?.catalog;
			reloadSpeeds.set(sessionManager, { id: sessionManager.getSessionId(), leaf: sessionManager.getLeafId(),
				selection: catalog ? selection : "standard", checked: catalog && checked ? { ...checked } : checked === undefined ? undefined : null });
		} else reloadSpeeds.delete(sessionManager);
		reset();
	});
	pi.on("session_start", (event, ctx) => {
		reset();
		const { sessionManager } = ctx;
		const saved = reloadSpeeds.get(sessionManager);
		reloadSpeeds.delete(sessionManager);
		if (event.reason === "reload" && saved && saved.id === sessionManager.getSessionId() && saved.leaf === sessionManager.getLeafId()) {
			if (saved.checked && !sameAuth(saved.checked, policy(ctx).scope)) checked = null;
			else { checked = saved.checked; selection = saved.selection; }
		}
		showStatus(ctx);
	});
	pi.on("model_select", (_event, ctx) => {
		supersede();
		resetObservations();
		if (!invalidateChangedAuth(ctx)) showStatus(ctx);
	});
	pi.on("input", startObservation);
	pi.on("turn_start", startObservation);
	pi.on("before_provider_request", ({ payload }, ctx) => {
		invalidateChangedAuth(ctx);
		const { model, modes } = policy(ctx);
		if (!model || !isRecord(payload) || payload.model !== model.id || payload.stream !== true || !Array.isArray(payload.input)) return;
		resetObservations();
		const wanted = selection !== "standard" && modes?.includes(selection) ? TIER[selection] : undefined;
		const original = payload.service_tier;
		if (original !== undefined) {
			lastHook = { kind: "preserved", tier: reportedTier(original) ?? "unknown",
				...(wanted && wanted !== original ? { wanted } : {}) };
			return;
		}
		if (!wanted) { lastHook = { kind: "unchanged" }; return; }
		lastHook = { kind: "inserted", tier: wanted };
		return { ...payload, service_tier: wanted };
	});
	pi.on("provider_stream_event", ({ provider, api, model, data }, ctx) => {
		const selected = directModel(ctx);
		if (!selected || provider !== selected.provider || api !== selected.api || model !== selected.id || !isRecord(data)) return;
		if (data.type === "response.completed") {
			if (invalidateChangedAuth(ctx)) return;
			observed = ctx.signal?.aborted ? undefined :
				(isRecord(data.response) ? reportedTier(data.response.service_tier) : undefined) ?? null;
		} else if (data.type === "response.failed" || data.type === "error") clearReportedTier(ctx);
	});
	pi.on("message_end", ({ message }, ctx) => {
		if (message.role === "assistant" && (message.stopReason === "error" || message.stopReason === "aborted")) clearReportedTier(ctx);
	});
	pi.on("agent_settled", (event, ctx) => { if (event.aborted) clearReportedTier(ctx); });
}
