import assert from "node:assert/strict";
import test from "node:test";
import speed from "../extensions/speed.ts";

const CHECK = "Check available speeds", STD = ["Standard", CHECK], FAST = ["Standard", "Fast", CHECK], BOTH = ["Standard", "Fast", "Ultrafast", CHECK];
const sol = { provider: "openai", api: "openai-responses", baseUrl: "https://api.openai.com/v1", id: "gpt-6.2-sol" };
const astra = { ...sol, id: "gpt-6.2-astra" };
const entry = (m, ...ids) => ({ slug: m.id, visibility: "list", supported_in_api: true, service_tiers: ids.map(id => ({ id })) });
const snapshot = { models: [entry(sol, "priority", "ultrafast"), entry(astra, "priority")] };
const payload = Object.freeze({ model: sol.id, stream: true, store: false, input: Object.freeze([{ role: "user", content: "fixture" }]),
	reasoning: Object.freeze({ effort: "max" }), tools: Object.freeze([{ type: "function", name: "fixture" }]), prompt_cache_key: "fixture" });
const status = (label, hook = "not observed", tier = "not observed") =>
	`Speed: ${label} | last payload hook: ${hook} | last reported tier: ${tier}`;

function setup({ sessionManager = { getSessionId: () => "fixture-session", getLeafId: () => null }, reason = "startup",
	source } = {}) {
	const handlers = new Map(), menus = [], notices = [], picks = [];
	const f = { data: snapshot, auths: 0, gets: 0, oauth: true, configured: true, menuTitle: undefined, source,
		login: { source: "OAuth", auth: { apiKey: "mock-oauth" } }, available: [sol, astra] };
	let status, command;
	const ctx = { model: sol, sessionManager, hasUI: true, waitForIdle: async () => {}, isIdle: () => true, hasPendingMessages: () => false,
		modelRegistry: { getRegisteredProviderIds: () => [], getAvailable: () => f.available,
			getProviderAuthStatus: () => ({ configured: f.configured, source: f.source }), isUsingOAuth: () => f.oauth,
			async getProviderAuth(provider) { assert.equal(provider, "openai"); f.auths++; return f.login; } },
		ui: { setStatus: (key, value) => { assert.equal(key, "speed"); status = value; },
			notify: (message, type) => notices.push({ message, type }),
			select: async (title, items) => { f.menuTitle = title; menus.push(items); return picks.shift(); } },
	};
	speed({ on: (name, handler) => handlers.set(name, handler), registerCommand: (name, def) => { assert.equal(name, "speed"); command = def.handler; } },
		async (url, init) => {
			f.gets++;
			assert.equal(url, "https://api.openai.com/v1/models"); assert.equal(init.method, "GET"); assert.equal(init.redirect, "error");
			assert.equal(init.cache, "no-store"); assert.equal(init.credentials, "omit"); assert.ok(!init.signal.aborted);
			assert.deepEqual([...new Headers(init.headers).keys()], ["accept", "authorization"]);
			assert.ok(new Headers(init.headers).get("authorization") === "Bearer mock-oauth");
			return f.respond ? f.respond(init.signal) : Response.json(f.data);
		});
	const emit = (name, event = {}) => handlers.get(name)?.(event, ctx);
	emit("session_start", { reason });
	return Object.assign(f, { ctx, menus, notices, emit, status: () => status, command: args => command(args, ctx),
		async detail() { await command("status", ctx); return notices.at(-1).message; },
		async menu(...answers) { picks.push(...answers); await command("", ctx); return menus.at(-1); },
		model(m) { ctx.model = m; emit("model_select", { model: m }); },
		request: (body = payload) => emit("before_provider_request", { payload: body }),
		stream(type, tier, m = ctx.model) { emit("provider_stream_event", { provider: m.provider, api: m.api, model: m.id,
			data: { type, response: { service_tier: tier } } }); },
	});
}

test("unknown OAuth: menu, cancel, status, Standard, invalid and direct premium commands do not look up anything", async () => {
	const f = setup();
	assert.deepEqual(await f.menu(), STD); assert.equal(f.status(), "Speed: Standard");
	await f.command("status"); assert.deepEqual(f.notices.at(-1), { message: `${status("Standard")} | Available speeds not verified`, type: "info" });
	for (const action of ["invalid", CHECK, "check", "__proto__"]) { await f.command(action); assert.match(f.notices.at(-1).message, /Usage:/); }
	for (const action of ["fast", "ultrafast", " STANDARD "]) { await f.command(action); assert.equal(f.request(), undefined); }
	f.ctx.hasUI = false; await f.command("");
	assert.deepEqual([f.auths, f.gets], [0, 0]);
});

test("one advertised list controls picker, explicit commands, and original vs overridden payloads", async () => {
	const f = setup();
	assert.deepEqual(await f.menu(CHECK, "Ultrafast"), BOTH);
	assert.match(f.notices.at(-1).message, /costs or plan usage/);
	const changed = f.request(); assert.deepEqual(changed, { ...payload, service_tier: "ultrafast" });
	for (const field of ["reasoning", "input", "tools"]) assert.equal(changed[field], payload[field]);
	f.model(astra); assert.deepEqual(await f.menu(), FAST);
	assert.equal(f.status(), "Speed: Standard (Ultrafast inactive)");
	const body = Object.freeze({ ...payload, model: astra.id, service_tier: "flex" });
	assert.equal(f.request(body), undefined); f.model(sol); assert.equal(f.request().service_tier, "ultrafast"); f.model(astra);
	assert.equal(f.request(body), undefined); await f.command("ultrafast"); assert.equal(f.request(body), undefined);
	assert.match(f.notices.at(-1).message, /not advertised/);
	await f.command("fast"); assert.equal(f.request(body), undefined);
	assert.equal(await f.detail(), status("Fast selected", "flex preserved (not replaced by priority)"));
	assert.equal(f.request({ ...body, service_tier: undefined }).service_tier, "priority");
	await f.command("standard");
	for (const original of [payload, ...["default", "flex", "priority", "ultrafast"].map(service_tier => ({ ...body, service_tier }))]) {
		assert.equal(f.request(original), undefined); // same object, not an object with a tier removed
	}
	assert.equal(f.emit("cache_warming_decision"), undefined);
	assert.deepEqual([f.auths, f.gets], [1, 1]);
});

test("reload consumes verified state only for the same session, branch and auth source", async () => {
	for (const change of [undefined, "session", "leaf", "source", "resume"]) {
		let id = "session", leaf = "leaf";
		const sessionManager = { getSessionId: () => id, getLeafId: () => leaf };
		const f = setup({ sessionManager, source: "stored" });
		await f.menu(CHECK, "Ultrafast");
		f.emit("session_shutdown", { reason: "reload" });
		if (change === "session") id = "different-session";
		if (change === "leaf") leaf = "different-leaf";
		const next = setup({ sessionManager, reason: change === "resume" ? "resume" : "reload",
			source: change === "source" ? "environment" : "stored" });
		assert.equal(next.request()?.service_tier, change ? undefined : "ultrafast");
		assert.deepEqual([next.auths, next.gets], [0, 0]);
		assert.equal(setup({ sessionManager, reason: "reload", source: "stored" }).request(), undefined);
	}
});

test("upgrade/downgrade only on explicit refresh; no plan or OAuth model allowlist", async () => {
	const f = setup(); const other = { ...sol, id: "another-listed-model" }; f.model(astra);
	await f.menu(CHECK); assert.deepEqual(f.menus.at(-1), FAST);
	f.data = { models: [entry(astra, "priority", "ultrafast"), entry(other, "ultrafast")] };
	assert.deepEqual(await f.menu(), FAST); assert.equal(f.gets, 1);
	assert.deepEqual(await f.menu(CHECK, "Ultrafast"), BOTH); assert.equal(f.request({ ...payload, model: astra.id }).service_tier, "ultrafast");
	f.model(other); assert.deepEqual(await f.menu(), ["Standard", "Ultrafast", CHECK]);
	f.data = { models: [entry(other), entry(astra, "priority")] }; await f.menu(CHECK);
	assert.deepEqual(f.menus.at(-1), STD); assert.doesNotMatch(await f.detail(), /not verified/); // known empty
	assert.equal(f.request({ ...payload, model: other.id }), undefined); assert.equal(f.gets, 3);
});

test("failed refresh clears all old grants; bad/hidden/disabled/duplicate/legacy-only rows grant nothing", async () => {
	const f = setup(); await f.menu(CHECK, "Ultrafast");
	for (const respond of [() => Response.json(snapshot, { status: 403 }), () => new Response("not json"), () => { throw Error("mock-private-error"); }]) {
		f.respond = respond; const n = f.gets; await f.menu(CHECK); assert.equal(f.gets, n + 1); // no retry
		assert.doesNotMatch(f.notices.at(-1).message, /mock-private-error/);
		assert.equal(f.request(), undefined); assert.match(await f.detail(), /^Speed: Standard.*not verified/); assert.deepEqual(await f.menu(), STD);
		delete f.respond;
		assert.deepEqual(await f.menu(CHECK), BOTH);
		assert.equal(f.request(), undefined); // successful retry must not silently reactivate a paid selection
		await f.command("ultrafast"); assert.equal(f.request().service_tier, "ultrafast");
	}
	await f.menu(CHECK); // even a successful refresh requires choosing the premium speed again
	assert.equal(f.request(), undefined);
	const good = entry(sol, "ultrafast");
	for (const data of [{ data: [good] }, { models: [null, {}] }, { models: [{ ...good, visibility: "hide" }] },
		{ models: [{ ...good, supported_in_api: false }] }, { models: [{ ...good, supported_in_api: "true" }] },
		{ models: [good, { ...good, service_tiers: [] }] }, { models: [{ ...good, service_tiers: [null] }] },
		{ models: [{ slug: sol.id, visibility: "list", additional_speed_tiers: ["ultrafast"] }] }]) {
		f.data = data; await f.menu(CHECK); assert.equal(f.request(), undefined); assert.deepEqual(await f.menu(), STD); assert.match(await f.detail(), /not verified/);
	}
});

test("a disagreement between resolved auth and its snapshot grants neither key defaults nor OAuth speeds", async () => {
	const f = setup(); f.oauth = false; // apparent key, resolved OAuth
	await f.command("ultrafast"); assert.equal(f.request(), undefined); assert.equal(f.gets, 0);
	assert.deepEqual(await f.menu(CHECK), STD); assert.equal(f.gets, 0);
	f.oauth = true; f.login = { source: "stored credential", auth: { apiKey: "fixture-key" } }; // apparent OAuth, resolved key
	assert.deepEqual(await f.menu(CHECK), STD); assert.equal(f.request(), undefined); assert.equal(f.gets, 0);
	f.oauth = false; await f.command("fast"); assert.equal(f.request(), undefined); // a failed check must not fall through to key defaults
	await f.menu(CHECK, "Fast"); assert.equal(f.request().service_tier, "priority"); assert.equal(f.gets, 0);
});

test("losing auth evicts the catalog and premium selection even when credentials return", async () => {
	const f = setup(); await f.menu(CHECK, "Ultrafast"); assert.equal(f.request().service_tier, "ultrafast");
	f.configured = false; await f.command("status"); assert.match(f.notices.at(-1).message, /^Speed: Standard.*not verified/);
	assert.equal(f.request(), undefined);
	f.configured = true;
	await f.command("ultrafast"); assert.equal(f.request(), undefined); assert.deepEqual(await f.menu(), STD);
	assert.deepEqual([f.auths, f.gets], [1, 1]);
	assert.deepEqual(await f.menu(CHECK), BOTH); assert.equal(f.request(), undefined);
	await f.command("ultrafast"); assert.equal(f.request().service_tier, "ultrafast");
});

test("an auth switch supersedes a pending catalog even if the get ignores abort and the kind switches back", async () => {
	const f = setup(); await f.menu(CHECK, "Fast");
	const began = Promise.withResolvers(), late = Promise.withResolvers();
	f.respond = signal => { began.resolve(signal); return late.promise; };
	const checking = f.menu(CHECK); const signal = await began.promise;
	f.oauth = false; assert.equal(f.request(), undefined); assert.equal(signal.aborted, true);
	f.oauth = true; late.resolve(Response.json(snapshot)); await checking;
	assert.deepEqual(await f.menu(), STD); assert.equal(f.request(), undefined); assert.equal(f.gets, 2);
});

test("changed auth is checked again when a lookup finishes even without an intervening event", async () => {
	const f = setup();
	f.respond = () => { f.oauth = false; return Response.json(snapshot); };
	await f.menu(CHECK); f.oauth = true;
	assert.deepEqual(await f.menu(), STD); assert.equal(f.request(), undefined); assert.equal(f.gets, 1);
});

test("only direct native OAuth authorizes the fixed GET, without conflicting auth/tenant headers or fallback", async () => {
	const f = setup();
	for (const login of [undefined, { source: "unknown", auth: { apiKey: "fixture" } }, { source: "OAuth", auth: {} },
		{ source: "OAuth", auth: { apiKey: "mock-oauth", baseUrl: "https://proxy.invalid" } },
		{ source: "OAuth", auth: { apiKey: "mock-oauth", headers: { "oPeNaI-pRojEcT": "fixture" } } }]) {
		f.login = login; await f.menu(CHECK); assert.equal(f.request(), undefined);
	}
	f.login = { source: "OAuth", auth: { apiKey: "mock-oauth" } }; f.model({ ...sol, headers: { Authorization: "fixture" } });
	await f.menu(CHECK); assert.equal(f.gets, 0);
	f.model(sol); await f.menu(CHECK, "Fast"); f.model({ ...astra, headers: { "OpenAI-Organization": "fixture" } });
	assert.equal(f.request({ ...payload, model: astra.id }), undefined); assert.deepEqual(await f.menu(), ["Standard"]);
});

test("foreign, mismatched and ambiguous requests pass through; a different provider with a different ID is fine", async () => {
	const f = setup(); await f.menu(CHECK, "Fast");
	for (const model of [undefined, { ...sol, provider: "openai-codex" }, { ...sol, api: "openai-completions" },
		{ ...sol, api: "pi-virtual" }, { ...sol, baseUrl: "https://proxy.invalid/v1" }, { ...sol, id: "absent" }]) {
		f.model(model); assert.equal(f.request({ ...payload, model: model?.id }), undefined);
	}
	f.model(sol);
	for (const body of [null, [], { ...payload, model: astra.id }, { ...payload, stream: false }, { ...payload, input: "text" }]) assert.equal(f.request(body), undefined);
	f.available.push({ ...sol, provider: "opencode" }); assert.equal(f.request(), undefined); assert.deepEqual(await f.menu(), ["Standard"]);
	f.available.at(-1).id = "different-id"; assert.equal(f.request().service_tier, "priority");
	f.ctx.modelRegistry.getRegisteredProviderIds = () => ["openai"]; assert.equal(f.request(), undefined); assert.deepEqual(await f.menu(), ["Standard"]);
});

test("status separates selection, payload hook and reported tier; reset evidence on new input or failure", async () => {
	const f = setup(); await f.menu(CHECK, "Fast");
	const selected = "Fast selected", inserted = "priority inserted";
	f.stream("response.created", "ultrafast"); f.stream("response.completed", "priority", astra); assert.equal(await f.detail(), status(selected));
	for (const tier of ["default", "fast", "priority", "future_tier"]) {
		assert.equal(f.request().service_tier, "priority"); assert.equal(await f.detail(), status(selected, inserted));
		f.stream("response.completed", tier);
		assert.equal(f.status(), `Speed: ${selected}`);
		await f.menu(); assert.equal(f.menuTitle, `Speed: ${selected}`);
		assert.equal(await f.detail(), status(selected, inserted, tier));
	}
	for (const invalid of [undefined, 42, "default\n", "\x1b[31m", "a".repeat(33)]) {
		f.stream("response.completed", invalid); assert.equal(await f.detail(), status(selected, inserted, "unknown"));
	}
	for (const name of ["input", "turn_start"]) {
		f.request(); f.stream("response.completed", "default"); f.emit(name); assert.equal(await f.detail(), status(selected));
	}
	f.request();
	for (const [name, data] of [["agent_settled", { aborted: true }], ["message_end", { message: { role: "assistant", stopReason: "error" } }],
		["message_end", { message: { role: "assistant", stopReason: "aborted" } }]]) {
		f.stream("response.completed", "default"); f.emit(name, data); assert.equal(await f.detail(), status(selected, inserted));
	}
	f.stream("response.completed", "default"); f.stream("response.failed", "priority"); assert.equal(await f.detail(), status(selected, inserted));
	f.ctx.signal = AbortSignal.abort(); f.stream("response.completed", "priority"); assert.equal(await f.detail(), status(selected, inserted));
});

test("an explicitly present tier is preserved without duplicating warnings or displaying arbitrary data", async () => {
	const f = setup(); await f.menu(CHECK, "Fast");
	const count = f.notices.length;
	for (const service_tier of ["priority", "auto", "default", "flex", "ultrafast", null, { private: "fixture" }, "private value!"]) {
		assert.equal(f.request(Object.freeze({ ...payload, service_tier })), undefined);
	}
	assert.equal(f.notices.length, count);
	assert.equal(await f.detail(), status("Fast selected", "unknown preserved (not replaced by priority)"));
	f.request({ ...payload, service_tier: "priority" }); assert.equal(await f.detail(), status("Fast selected", "priority preserved"));
	await f.command("standard"); f.request(); assert.equal(await f.detail(), status("Standard", "unchanged (no tier present)"));
});

test("a later explicit Standard beats a waiting change, but /speed status and closing a menu are read-only", async () => {
	const f = setup(); await f.menu(CHECK);
	for (const later of ["status", "cancel", "standard"]) {
		await f.command("standard"); const idle = Promise.withResolvers(); f.ctx.waitForIdle = () => idle.promise;
		const old = f.command("fast"); f.ctx.waitForIdle = async () => {};
		if (later === "cancel") await f.menu(); else await f.command(later);
		idle.resolve(); await old;
		assert.equal(f.request()?.service_tier, later === "standard" ? undefined : "priority");
	}
});

test("stale menu cannot access its ctx or start a lookup across session reset/shutdown/model switch", async () => {
	const f = setup(); const oldSelect = f.ctx.ui.select;
	for (const reason of ["startup", "new", "resume", "fork", "reload", "shutdown", "model"]) {
		const entered = Promise.withResolvers(), reply = Promise.withResolvers();
		f.ctx.ui.select = (_t, _choices, { signal }) => { entered.resolve(signal); return reply.promise; };
		const menu = f.menu(); const signal = await entered.promise;
		if (reason === "shutdown") f.emit("session_shutdown"); else if (reason === "model") f.model(sol); else f.emit("session_start", { reason });
		assert.equal(signal.aborted, true); f.ctx.waitForIdle = () => { throw Error("stale ctx"); };
		reply.resolve(CHECK); await menu; assert.equal(f.gets, 0); f.ctx.waitForIdle = async () => {};
	}
	f.ctx.ui.select = oldSelect;
	for (const reason of ["startup", "new", "resume", "fork", "reload"]) {
		await f.menu(CHECK, "Fast"); f.stream("response.completed", "default"); f.emit("session_start", { reason });
		assert.equal(f.request(), undefined); assert.deepEqual(await f.menu(), STD); assert.match(await f.detail(), /^Speed: Standard.*tier: not observed.*not verified/);
	}
});

test("late catalog GET cannot restore grants after a newer refresh, reset, or shutdown (even if transport ignores abort)", async () => {
	for (const boundary of ["refresh", "standard", "session_start", "session_shutdown"]) {
		const f = setup(), began = Promise.withResolvers(), late = Promise.withResolvers();
		f.respond = signal => { began.resolve(signal); return late.promise; };
		const old = f.menu(CHECK); const signal = await began.promise; delete f.respond;
		if (boundary === "refresh") { f.data = { models: [entry(sol, "priority")] }; await f.menu(CHECK); }
		else if (boundary === "standard") await f.command("standard"); else f.emit(boundary);
		assert.equal(signal.aborted, true); late.resolve(Response.json(snapshot)); await old;
		assert.deepEqual(await f.menu(), boundary === "refresh" ? FAST : STD); assert.equal(f.request(), undefined);
	}
});

test("no GET if replaced while auth resolves; do not apply grants or choices to a run started during a dialog/lookup", async () => {
	const f = setup(), start = Promise.withResolvers(), auth = Promise.withResolvers();
	f.ctx.modelRegistry.getProviderAuth = () => { start.resolve(); return auth.promise; };
	const check = f.menu(CHECK); await start.promise; f.emit("session_shutdown"); auth.resolve(f.login); await check; assert.equal(f.gets, 0);
	f.emit("session_start"); f.respond = () => { f.ctx.isIdle = () => false; return Response.json(snapshot); }; await f.menu(CHECK);
	assert.equal(f.request(), undefined); assert.match(f.notices.at(-1).message, /queued messages/);
	const g = setup(); await g.menu(CHECK); const waiting = Promise.withResolvers(), release = Promise.withResolvers();
	g.ctx.ui.select = async () => { g.ctx.waitForIdle = () => { waiting.resolve(); return release.promise; }; return "Fast"; };
	const change = g.menu(); await waiting.promise; assert.equal(g.request(), undefined); release.resolve(); await change; assert.equal(g.request().service_tier, "priority");
});

test("unrelated requests preserve observations, unauthenticated picker hides check, and HTTP status is shown safely", async () => {
	const f = setup(); await f.menu(CHECK, "Fast");
	assert.equal(f.request().service_tier, "priority"); f.stream("response.completed", "priority");
	assert.equal(f.request({ ...payload, model: astra.id }), undefined);
	assert.equal(await f.detail(), status("Fast selected", "priority inserted", "priority"));
	f.respond = () => Response.json({ error: "secret-body" }, { status: 403 });
	await f.menu(CHECK);
	assert.match(f.notices.at(-1).message, /\(HTTP 403\)/);
	assert.doesNotMatch(f.notices.at(-1).message, /secret-body/);
	f.configured = false;
	assert.deepEqual(await f.menu(), ["Standard"]);
});
