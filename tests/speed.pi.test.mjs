import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import speed from "../extensions/speed.ts";

const packageDir = process.env.PI_AGENT_PACKAGE_DIR;
const native = (name, run) => test(name, { skip: !packageDir, timeout: 15_000 }, run);
const status = (label, hook = "not observed", tier = "not observed") =>
	`Speed: ${label} | last payload hook: ${hook} | last reported tier: ${tier}`;
const sol = "gpt-6.2-sol", astra = "gpt-6.2-astra", CHECK = "Check available speeds";
const STD = ["Standard", CHECK], FAST = ["Standard", "Fast", CHECK], BOTH = ["Standard", "Fast", "Ultrafast", CHECK];
const entry = (slug, ...ids) => ({ slug, visibility: "list", supported_in_api: true, service_tiers: ids.map(id => ({ id })) });
const snapshot = { models: [entry(sol, "priority", "ultrafast"), entry(astra, "priority")] };

async function nativeSession(t, { chatGPT = false, id = sol, ui, respond, waiting, unboundWait, extras = [], loadFile, providerRetries = 0 } = {}) {
	assert.ok(process.env.PI_OFFLINE === "1" && !Object.keys(process.env).some(key => key.startsWith("OPENAI_")),
		"Run with an empty environment and network isolation as described in README.md");
	const folder = await mkdtemp(join(tmpdir(), "pi-speed-test-"));
	t.after(() => rm(folder, { recursive: true, force: true }));
	const load = path => import(pathToFileURL(join(packageDir, path)));
	const { createAgentSession, DefaultResourceLoader, ModelRuntime, SessionManager, SettingsManager } = await load("dist/index.js");
	const { InMemoryCredentialStore } = await load("../pi-ai/dist/index.js");
	const keyFor = oauth => oauth ? "fixture-oauth-only" : "sk-fixture-no-network";
	const credentials = new InMemoryCredentialStore();
	const setCredential = oauth => credentials.modify("openai", async () => oauth
		? { type: "oauth", access: keyFor(oauth), refresh: "fixture-unused-refresh", expires: Date.now() + 3_600_000 }
		: { type: "api_key", key: keyFor(oauth) });
	let usingOAuth = chatGPT;
	await setCredential(usingOAuth);
	const settingsManager = SettingsManager.inMemory({ compaction: { enabled: false }, retry: { enabled: false, provider: { maxRetries: providerRetries } }, cacheWarming: "off" });
	const rt = await ModelRuntime.create({ credentials, modelsPath: null, allowModelNetwork: false });
	const f = { data: snapshot, gets: 0, menus: [], answers: [], notices: [], statuses: [], requests: [], payloads: [], hosts: [] };
	const fakeGet = async (url, init) => {
		f.gets++;
		const r = new Request(url, init);
		assert.equal(r.url, "https://api.openai.com/v1/models"); assert.equal(r.method, "GET"); assert.equal(r.redirect, "error");
		assert.ok(usingOAuth && r.headers.get("authorization") === `Bearer ${keyFor(usingOAuth)}`);
		assert.deepEqual([...r.headers.keys()], ["accept", "authorization"]);
		return f.catalogResponse ? f.catalogResponse(r) : Response.json(f.data);
	};
	const resourceLoader = new DefaultResourceLoader({ cwd: folder, agentDir: folder, settingsManager, noExtensions: true, noContextFiles: true,
		noSkills: true, noThemes: true, noPromptTemplates: true,
		additionalExtensionPaths: loadFile ? [fileURLToPath(new URL("../extensions/speed.ts", import.meta.url))] : [],
		extensionFactories: [...(loadFile ? [] : [pi => speed(pi, fakeGet)]), ...extras],
	});
	await resourceLoader.reload();
	const effort = chatGPT ? "max" : "high";
	const { session: s, extensionsResult } = await createAgentSession({
		cwd: folder, agentDir: folder, settingsManager, resourceLoader, modelRuntime: rt, model: rt.getModel("openai", id), thinkingLevel: effort,
		sessionManager: SessionManager.inMemory(folder), noTools: true,
	});
	const errors = []; t.after(() => { s.dispose(); assert.deepEqual(errors, []); }); assert.deepEqual(extensionsResult.errors, []);
	const original = s.agent.streamFunction;
	// Pre-hook capture and per-call mock HTTP only. Pi builds the headers, serializes the payload and processes SSE.
	s.agent.streamFunction = (m, context, options) => original(m, context, { ...options,
		async onPayload(payload, model) {
			await f.beforePayload?.(model);
			const p = f.suppliedTier === undefined ? payload : { ...payload, service_tier: f.suppliedTier };
			f.payloads.push(JSON.parse(JSON.stringify(p)));
			return options?.onPayload?.(p, model);
		},
		async fetch(input, init) {
			const request = new Request(input, init);
			assert.equal(request.method, "POST"); assert.equal(request.url, `${m.baseUrl}/responses`);
			const key = m.provider === "opencode" ? "fixture-second-provider" : keyFor(usingOAuth);
			assert.ok(request.headers.get("authorization") === `Bearer ${key}`);
			f.hosts.push(new URL(request.url).hostname); f.requests.push(await request.json());
			return respond ? respond(request, f.requests.length) : completedResponse(m.id, "default");
		},
	});
	const bindings = { mode: "tui", onError: e => errors.push(e.event),
		...(unboundWait ? {} : { commandContextActions: { waitForIdle: () => { waiting?.(); return s.waitForIdle(); } } }),
		uiContext: { setStatus: (_key, text) => f.statuses.push(text), notify: message => f.notices.push(message),
			select: async (_title, choices) => { f.menus.push([...choices]); return f.answers.shift(); }, ...ui },
	};
	await s.bindExtensions(bindings);
	return Object.assign(f, { session: s, rt, effort, bindings, status: () => f.statuses.at(-1), cmd: arg => s.prompt(`/speed${arg ? " " + arg : ""}`),
		async detail() { await s.prompt("/speed status"); return f.notices.at(-1); },
		async switchAuth(oauth) {
			await setCredential(oauth);
			const result = await rt.refresh({ allowNetwork: false, providers: ["openai"] });
			assert.equal(result.errors.size, 0);
			assert.equal(rt.isUsingOAuth("openai"), oauth);
			usingOAuth = oauth;
		},
		async menu(...answers) { f.answers.push(...answers); await s.prompt("/speed"); return f.menus.at(-1); },
		async send() { const n = f.requests.length; await s.prompt("fixture"); assert.equal(s.state.messages.at(-1).stopReason, "stop");
			assert.equal(f.requests.length, n + 1); return f.requests.at(-1).service_tier; },
	});
}

function completedResponse(model, service_tier) {
	const data = { type: "response.completed", response: { model, status: "completed", service_tier, output: [] } };
	return new Response(`event: ${data.type}\ndata: ${JSON.stringify(data)}\n\n`, { headers: { "content-type": "text/event-stream" } });
}

native("OAuth: Sol→Astra, denied direct command, upgrade, downgrade, and unknown metadata on the wire", async t => {
	const f = await nativeSession(t, { chatGPT: true });
	assert.deepEqual(await f.menu(), STD); await f.cmd("ultrafast"); await f.cmd("status"); assert.equal(f.gets, 0);
	assert.equal(await f.send(), undefined); assert.deepEqual(f.requests[0], f.payloads[0]);
	assert.deepEqual(await f.menu(CHECK, "Ultrafast"), BOTH); assert.equal(await f.send(), "ultrafast");
	await f.session.setModel(f.rt.getModel("openai", astra)); assert.deepEqual(await f.menu(), FAST);
	assert.equal(f.status(), "Speed: Standard (Ultrafast inactive)"); assert.equal(await f.send(), undefined);
	await f.cmd("standard"); await f.cmd("ultrafast"); assert.equal(await f.send(), undefined);
	await f.cmd("fast"); assert.equal(await f.send(), "priority"); assert.equal(f.status(), "Speed: Fast selected");
	assert.equal(await f.detail(), status("Fast selected", "priority inserted", "default"));
	f.data = { models: [entry(sol, "priority", "ultrafast"), entry(astra, "priority", "ultrafast")] }; // simulated upgrade, same login
	assert.deepEqual(await f.menu(), FAST); assert.equal(f.gets, 1); assert.deepEqual(await f.menu(CHECK), BOTH);
	await f.cmd("ultrafast"); assert.equal(await f.send(), "ultrafast");
	f.data = snapshot; assert.deepEqual(await f.menu(CHECK), FAST); f.suppliedTier = "flex"; assert.equal(await f.send(), "flex");
	f.catalogResponse = () => Response.json({ error: "fixture" }, { status: 403 }); await f.menu(CHECK);
	assert.deepEqual(await f.menu(), STD); assert.match(await f.detail(), /Available speeds not verified/); await f.cmd("fast"); assert.equal(await f.send(), "flex");
	assert.equal(f.gets, 4);
	const overrides = [undefined, "ultrafast", undefined, undefined, "priority", "ultrafast", undefined, undefined];
	assert.deepEqual(f.requests, f.payloads.map((p, i) => overrides[i] ? { ...p, service_tier: overrides[i] } : p));
	assert.deepEqual(f.requests.map(p => p.model), [sol, sol, astra, astra, astra, astra, astra, astra]);
	for (const p of f.requests) assert.equal(p.reasoning.effort, f.effort);
	assert.equal(f.session.thinkingLevel, f.effort);
});

native("an existing tier is preserved on the wire even when Fast is selected", async t => {
	const f = await nativeSession(t, { chatGPT: true }); await f.menu(CHECK, "Fast");
	for (const tier of ["flex", "default", "priority", "ultrafast"]) {
		f.suppliedTier = tier; assert.equal(await f.send(), tier);
		assert.equal(await f.detail(), status("Fast selected", `${tier} preserved${tier === "priority" ? "" : " (not replaced by priority)"}`, "default"));
	}
	assert.deepEqual(f.requests, f.payloads);
	f.suppliedTier = undefined; assert.equal(await f.send(), "priority");
});

native("HTTP retry repeats the same Responses body; Standard omits the tier and explicit tiers survive", async t => {
	const f = await nativeSession(t, { providerRetries: 1, respond: (_r, n) => n % 2 === 1
		? Response.json({ error: { message: "fixture unavailable" } }, { status: 503, headers: { "retry-after-ms": "1" } })
		: completedResponse(sol, "default") });
	for (const [mode, supplied, expected] of [
		["standard", undefined, undefined], ["fast", undefined, "priority"],
		["ultrafast", undefined, "ultrafast"], ["fast", "default", "default"], ["fast", "future-tier", "future-tier"],
	]) {
		await f.cmd(mode); f.suppliedTier = supplied;
		const start = f.requests.length;
		await f.session.prompt("fixture");
		assert.equal(f.session.state.messages.at(-1).stopReason, "stop");
		const attempts = f.requests.slice(start);
		assert.equal(attempts.length, 2); assert.deepEqual(attempts[1], attempts[0]);
		assert.equal(Object.hasOwn(attempts[0], "service_tier"), expected !== undefined);
		assert.equal(attempts[0].service_tier, expected);
	}
	assert.equal(f.gets, 0);
});

native("tier rejection is surfaced without downgrade, credential switch or automatic catalog recheck", async t => {
	const f = await nativeSession(t, { chatGPT: true, providerRetries: 1, respond: () =>
		Response.json({ error: { message: "fixture tier rejected", param: "service_tier" } }, { status: 400 }) });
	await f.menu(CHECK, "Fast"); await f.session.prompt("fixture");
	assert.equal(f.session.state.messages.at(-1).stopReason, "error");
	assert.deepEqual(f.requests.map(p => p.service_tier), ["priority"]);
	assert.equal(f.gets, 1); assert.equal(await f.detail(), status("Fast selected", "priority inserted"));
});

native("native API key: direct commands need no catalog GET; Standard preserves supplied tier and effective effort", async t => {
	const f = await nativeSession(t, { id: astra });
	await f.cmd("fast"); assert.equal(await f.send(), "priority"); assert.deepEqual(await f.menu(), BOTH);
	await f.cmd("ultrafast"); assert.equal(await f.send(), "ultrafast");
	await f.cmd("standard"); f.suppliedTier = "default"; assert.equal(await f.send(), "default");
	f.suppliedTier = "flex"; assert.equal(await f.send(), "flex"); await f.menu(CHECK); assert.equal(f.gets, 0);
	assert.deepEqual(f.requests, f.payloads.map((p, i) => i < 2 ? { ...p, service_tier: ["priority", "ultrafast"][i] } : p));
	for (const p of f.requests) { const update = p.input.findLast(item => item.type === "configuration_update");
		assert.equal(update?.reasoning.effort ?? p.reasoning.effort, f.effort); }
});

native("an OAuth ↔ API key change clears tier overrides on the wire until a fresh check and selection", async t => {
	const f = await nativeSession(t, { chatGPT: true });
	await f.menu(CHECK, "Ultrafast"); assert.equal(await f.send(), "ultrafast");
	await f.switchAuth(false);
	assert.equal(await f.send(), undefined); assert.match(await f.detail(), /^Speed: Standard.*not verified/);
	await f.cmd("fast"); assert.deepEqual(await f.menu(), STD); assert.equal(f.gets, 1);
	assert.deepEqual(await f.menu(CHECK, "Fast"), BOTH); assert.equal(f.gets, 1);
	assert.equal(await f.send(), "priority");
	await f.switchAuth(true);
	assert.equal(await f.send(), undefined); assert.deepEqual(await f.menu(), STD);
	assert.deepEqual(await f.menu(CHECK), BOTH); assert.equal(await f.send(), undefined);
	await f.cmd("fast"); assert.equal(await f.send(), "priority"); assert.equal(f.gets, 2);
	const overrides = ["ultrafast", undefined, "priority", undefined, undefined, "priority"];
	assert.deepEqual(f.requests, f.payloads.map((p, i) => overrides[i] ? { ...p, service_tier: overrides[i] } : p));
});

native("busy run and follow-up use old speed; latest explicit choice wins even in agent_settled", async t => {
	const entered = Promise.withResolvers(), release = Promise.withResolvers(), waiting = Promise.withResolvers();
	let armed = false, atSettle;
	const f = await nativeSession(t, { chatGPT: true, extras: [pi => { pi.on("agent_settled", async () => {
		if (atSettle) { const action = atSettle; atSettle = undefined; await action(); }
	}); }], waiting: () => { if (armed) waiting.resolve(); }, async respond(_r, n) {
		if (n === 1) { entered.resolve(); await release.promise; } return completedResponse(sol, "default");
	} });
	await f.menu(CHECK); armed = true; atSettle = () => f.cmd("standard");
	const run = f.session.prompt("first"); let change;
	try { await entered.promise; await f.session.prompt("queued", { streamingBehavior: "followUp" });
		change = f.cmd("ultrafast"); await waiting.promise; await f.cmd("status"); assert.equal(f.notices.at(-1), status("Standard")); // queued input resets the previous observation
	} finally { release.resolve(); await Promise.all([run, change]); }
	assert.equal(await f.send(), undefined); assert.deepEqual(f.requests.map(p => p.service_tier), [undefined, undefined, undefined]);
	await f.cmd("fast"); assert.equal(await f.send(), "priority"); assert.equal(f.gets, 1);
});

native("a refresh that finishes during a run requires fresh selection after the queued follow-up settles", async t => {
	const reading = Promise.withResolvers(), catalogReady = Promise.withResolvers(), entered = Promise.withResolvers(), release = Promise.withResolvers();
	let waitWhileBusy; const waiting = Promise.withResolvers();
	const f = await nativeSession(t, { chatGPT: true, waiting: () => { if (waitWhileBusy) waiting.resolve(); }, async respond(_r, n) {
		if (n === 1) { entered.resolve(); await release.promise; } return completedResponse(astra, "default");
	} });
	await f.menu(CHECK, "Ultrafast"); await f.session.setModel(f.rt.getModel("openai", astra));
	f.catalogResponse = () => { reading.resolve(); return catalogReady.promise; };
	const refresh = f.menu(CHECK); await reading.promise;
	const run = f.session.prompt("start before refresh completes");
	try { await entered.promise; await f.session.prompt("follow up", { streamingBehavior: "followUp" });
		waitWhileBusy = true; catalogReady.resolve(Response.json({ models: [entry(astra, "priority", "ultrafast")] })); await waiting.promise;
	} finally { release.resolve(); await Promise.all([run, refresh]); }
	assert.deepEqual(f.menus.at(-1), BOTH); assert.equal(await f.send(), undefined);
	await f.cmd("ultrafast"); assert.equal(await f.send(), "ultrafast");
	assert.deepEqual(f.requests.map(p => p.service_tier), [undefined, undefined, undefined, "ultrafast"]); assert.equal(f.gets, 2);
});

native("SDK without commandContextActions does not change a queued follow-up", async t => {
	const entered = Promise.withResolvers(), release = Promise.withResolvers();
	const f = await nativeSession(t, { unboundWait: true, async respond(_r, n) {
		if (n === 1) { entered.resolve(); await release.promise; } return completedResponse(sol, "default");
	} });
	const run = f.session.prompt("one");
	try { await entered.promise; await f.session.prompt("queued", { streamingBehavior: "followUp" });
		await f.cmd("fast"); assert.match(f.notices.at(-1), /queued messages/);
	} finally { release.resolve(); await run; }
	assert.deepEqual(f.requests.map(p => p.service_tier), [undefined, undefined]); await f.cmd("fast"); assert.equal(await f.send(), "priority");
});

native("same-ID OpenCode requests never get the selected OpenAI tier across a switch or SDK redirect to a configured route", async t => {
	const f = await nativeSession(t, { chatGPT: true }); await f.menu(CHECK, "Fast"); assert.equal(await f.send(), "priority");
	await f.rt.setRuntimeApiKey("opencode", "fixture-second-provider");
	const other = f.rt.getModel("opencode", sol); assert.ok(other && other.api === "openai-responses");
	await f.session.setModel(other); const entered = Promise.withResolvers(), release = Promise.withResolvers();
	f.beforePayload = async m => { assert.equal(m.provider, "opencode"); entered.resolve(); await release.promise; };
	const run = f.send();
	try { await entered.promise; await f.session.setModel(f.rt.getModel("openai", sol)); } finally { release.resolve(); }
	assert.equal(await run, undefined); delete f.beforePayload;
	assert.deepEqual(await f.menu(), ["Standard"]); assert.match(await f.detail(), /available through another route/);
	const prepare = f.session.agent.prepareRequest;
	f.session.agent.prepareRequest = async (...args) => ({ ...await prepare(...args), model: other });
	assert.equal(await f.send(), undefined); assert.deepEqual(f.hosts, ["api.openai.com", "opencode.ai", "opencode.ai"]);
});

native("SDK rebind cancels a pending menu; a late lookup cannot write into a reloaded session", async t => {
	const entered = Promise.withResolvers(), reply = Promise.withResolvers(); let pending = false;
	const f = await nativeSession(t, { chatGPT: true, ui: { select: async (_title, choices, { signal }) => {
		if (pending) { entered.resolve(signal); return reply.promise; }
		assert.ok(choices.includes(CHECK)); return f.answers.shift();
	} } });
	await f.menu(CHECK); pending = true; const menu = f.cmd(""); const old = await entered.promise;
	await f.session.bindExtensions(f.bindings); assert.ok(old.aborted); reply.resolve("Fast"); await menu;
	assert.equal(await f.send(), undefined); assert.match(await f.detail(), /not verified/);
	pending = false; const reading = Promise.withResolvers(), late = Promise.withResolvers();
	f.catalogResponse = request => { reading.resolve(request.signal); return late.promise; };
	const check = f.menu(CHECK); const lookup = await reading.promise; await f.session.reload(); assert.ok(lookup.aborted);
	late.resolve(Response.json(snapshot)); await check; assert.equal(await f.send(), undefined); assert.equal(f.gets, 2);
});

native("native OAuth reload keeps verified Ultrafast without another lookup, but rejects changed auth", async t => {
	const f = await nativeSession(t, { chatGPT: true });
	assert.deepEqual(await f.menu(CHECK, "Ultrafast"), BOTH);
	assert.equal(await f.send(), "ultrafast");
	await f.session.reload();
	assert.equal(await f.detail(), status("Ultrafast selected"));
	assert.equal(await f.send(), "ultrafast");
	await f.session.setModel(f.rt.getModel("openai", astra));
	await f.session.reload();
	assert.equal(f.status(), "Speed: Standard (Ultrafast inactive)");
	assert.equal(await f.send(), undefined);
	await f.session.setModel(f.rt.getModel("openai", sol));
	assert.equal(await f.send(), "ultrafast");
	await f.switchAuth(false);
	await f.session.reload();
	assert.equal(f.status(), "Speed: Standard");
	await f.cmd("ultrafast");
	assert.equal(await f.send(), undefined);
	assert.equal(f.gets, 1);
});

native("file-loaded extension: errors and abort clear observations; native reload preserves the selection", async t => {
	let result = "ok"; const entered = Promise.withResolvers();
	const f = await nativeSession(t, { loadFile: true, async respond(request) {
		if (result === "error") return Response.json({ error: { message: "fixture rejected the request" } }, { status: 400 });
		if (result === "abort") { entered.resolve(); if (!request.signal.aborted) await once(request.signal, "abort"); request.signal.throwIfAborted(); }
		return completedResponse(sol, "default");
	} });
	await f.cmd("fast"); await f.send(); assert.equal(f.status(), "Speed: Fast selected");
	result = "error"; await f.session.prompt("rejected"); assert.equal(f.session.state.messages.at(-1).stopReason, "error");
	assert.equal(await f.detail(), status("Fast selected", "priority inserted")); result = "ok"; await f.send();
	result = "abort"; const run = f.session.prompt("cancelled"); await entered.promise; await f.session.abort(); await run;
	assert.equal(f.session.state.messages.at(-1).stopReason, "aborted"); assert.equal(await f.detail(), status("Fast selected", "priority inserted"));
	await f.session.reload(); assert.equal(f.status(), "Speed: Fast selected"); assert.equal(await f.detail(), status("Fast selected"));
	result = "ok"; assert.equal(await f.send(), "priority");
	assert.deepEqual(f.requests.map(p => p.service_tier), Array(5).fill("priority"));
	await f.cmd("standard"); await f.session.reload(); assert.equal(await f.send(), undefined);
});
