import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const webRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const memory = new Map();
const stores = new Map();
const notifications = new Map();
const requests = [];
const tick = () => new Promise((resolve) => setImmediate(resolve));
const deferred = () => {
    let resolve;
    const promise = new Promise((done) => {
        resolve = done;
    });
    return { promise, resolve };
};
globalThis.__deliveryTests = {
    storage: {
        createInstance({ storeName }) {
            if (!stores.has(storeName)) stores.set(storeName, new Map());
            const values = stores.get(storeName);
            return {
                async getItem(key) {
                    return values.get(key) || null;
                },
                async setItem(key, value) {
                    values.set(key, value);
                    return value;
                },
                async removeItem(key) {
                    values.delete(key);
                },
                async iterate(callback) {
                    for (const [key, value] of [...values]) callback(value, key);
                },
            };
        },
    },
    notifications,
};
const stubs = {
    localforage: "export default globalThis.__deliveryTests.storage;",
    "@/constant/visionary-hosted":
        "export const VISIONARY_HOSTED = true, VISIONARY_HOST_BILLING_EVENT = 'billing', VISIONARY_HOST_PROTOCOL_VERSION = 1, VISIONARY_HOST_SESSION_INVALID_EVENT = 'invalid', VISIONARY_RELEASE_VERSION = 'test'; export const normalizeHostedModel = x => x;",
    "@/services/image-storage": "export const getImageBlob = async () => null, resolveImageUrl = async () => '';",
    "@/lib/reference-image-compression": "export const prepareReferenceImageForUpload = async () => { throw Error('unused'); };",
    "@/stores/canvas/use-host-image-delivery-store":
        "export const getHostImageDelivery = id => globalThis.__deliveryTests.notifications.get(id), clearHostImageDelivery = id => globalThis.__deliveryTests.notifications.delete(id), setHostImageDelivery = entry => globalThis.__deliveryTests.notifications.set(entry.operationId, entry);",
};
async function bundle(contents, replacements = stubs, resolveDir = webRoot) {
    const result = await build({
        stdin: { contents, resolveDir, loader: "ts" },
        bundle: true,
        platform: "node",
        format: "esm",
        write: false,
        plugins: [
            {
                name: "fault-injection",
                setup(api) {
                    api.onResolve({ filter: /.*/ }, ({ path: importPath }) => {
                        if (replacements[importPath]) return { path: importPath, namespace: "stub" };
                        if (importPath.endsWith("/storage-namespace") || importPath === "./storage-namespace") return { path: "namespace", namespace: "stub" };
                    });
                    api.onLoad({ filter: /.*/, namespace: "stub" }, ({ path: importPath }) => ({
                        contents: importPath === "namespace" ? "export const visionaryHostStorageKey = key => 'account:' + key, isCurrentVisionaryHostStorageKey = key => key.startsWith('account:');" : replacements[importPath],
                        loader: "js",
                    }));
                },
            },
        ],
    });
    return import(`data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text + "\n//# sourceURL=hosted-image-delivery-test.mjs").toString("base64")}`);
}
const api = await bundle(
    `export * from './src/services/api/visionary-host/client'; export * from './src/services/api/visionary-host/operations'; export * from './src/services/api/visionary-host/image-delivery-queue'; export * from './src/services/api/visionary-host/image-delivery-state'; export * from './src/services/api/visionary-host/operation-state'; export * from './src/services/api/visionary-host/request-budget';`,
);
globalThis.window = new EventTarget();
globalThis.document = { cookie: "visionary_canvas_csrf=test" };
Object.defineProperty(globalThis, "navigator", { configurable: true, value: { locks: { request: async (_name, _options, callback) => callback() } } });
let handleFetch;
globalThis.fetch = async (url, init) => {
    requests.push({ url, init });
    return handleFetch(url, init);
};
const record = (id, status = "completed", projectId = "project") => ({ kind: "image", clientOperationId: id, nodeId: id, projectId, status, generationId: `generation-${id}`, imageUrl: `/media/${id}`, createdAt: Date.now(), updatedAt: Date.now() });

if (process.argv.includes("--compare-baseline")) {
    const oldSource = execFileSync("git", ["show", "d73a7d0cadfc247ce1d5b725ce88241e55a1f8bf:web/src/services/api/visionary-host/client.ts"], { cwd: webRoot, encoding: "utf8" });
    const baseline = await bundle(oldSource, stubs, path.join(webRoot, "src/services/api/visionary-host"));
    const blocked = deferred();
    await api.saveHostOperation(record("baseline-old", "completed", "baseline-project"));
    await api.saveHostOperation(record("baseline-new", "pending", "baseline-project"));
    let baselineReady = false;
    handleFetch = async () => Response.json({ results: [] });
    const baselineScan = baseline.recoverStoredVisionaryHostImages(
        "baseline-project",
        () => blocked.promise,
        undefined,
        () => {
            baselineReady = true;
        },
    );
    const result = await Promise.race([baselineScan.then(() => "finished"), new Promise((resolve) => setTimeout(() => resolve("blocked"), 50))]);
    assert.equal(result, "blocked");
    assert.equal(baselineReady, false);
    assert.equal(requests.length, 0);
    blocked.resolve(true);
    await baselineScan;
    requests.length = 0;
    console.log("Baseline production revision: while old media is unresolved, initial guard scan and new status request remain blocked.");
}

// An old download never resolves. The initial scan and every server-sized
// status batch must still finish, and the newly completed result gets a slot.
const old = deferred();
await api.saveHostOperation(record("old"));
for (let index = 0; index < 7; index++) await api.saveHostOperation(record(`active-${index}`, "pending"));
const order = [];
handleFetch = async (url, init) => {
    assert.ok(url.endsWith("/images/recover-batch"));
    const { operationIds } = JSON.parse(init.body);
    return Response.json({ results: operationIds.map((operationId) => ({ operationId, status: operationId === "active-6" ? "completed" : "pending", id: `generation-${operationId}` })) });
};
const scanStarted = performance.now();
const scan = await api.recoverStoredVisionaryHostImages(
    "project",
    (item) => {
        order.push(`delivery:${item.clientOperationId}`);
        return item.clientOperationId === "old" ? old.promise : true;
    },
    undefined,
    (_active, completed) => {
        order.push("guards-ready");
        assert.ok(completed.some((item) => item.clientOperationId === "old"));
    },
);
const scanElapsed = performance.now() - scanStarted;
assert.ok(scanElapsed < 500, "status scan should not wait on unresolved delivery");
console.log(`Updated recovery: initial guards and 7 status operations completed in ${scanElapsed.toFixed(1)} ms with old media still unresolved (in-memory fault scenario).`);
assert.equal(order[0], "guards-ready");
assert.equal(scan.activeCount, 6);
assert.deepEqual(
    requests.map(({ init }) => JSON.parse(init.body).operationIds.length),
    [6, 1],
);
await tick();
assert.ok(order.includes("delivery:active-6"));
assert.ok((await api.listHostOperations("project")).some((item) => item.clientOperationId === "old"));
assert.ok(!(await api.listHostOperations("project")).some((item) => item.clientOperationId === "active-6"));
old.resolve(true);
await tick();

// Local durable delivery is acknowledged before server ACK. A failed ACK
// keeps its durable marker so retry only repeats ACK, never image generation.
await api.saveHostOperation(record("ack", "completed", "ack-project"));
let ackAttempts = 0,
    localSaves = 0;
handleFetch = async (url) => {
    assert.ok(url.endsWith("/images/delivery-ack"));
    assert.equal(localSaves, 1);
    const saved = (await api.listHostOperations("ack-project"))[0];
    assert.ok(saved.localDeliveryCompletedAt);
    return ++ackAttempts === 1 ? Response.json({ error: "temporary" }, { status: 503 }) : Response.json({ ok: true });
};
await api.recoverStoredVisionaryHostImages(
    "ack-project",
    () => {
        localSaves++;
        return true;
    },
    undefined,
    undefined,
    true,
);
await tick();
await tick();
assert.equal((await api.listHostOperations("ack-project")).length, 1);
api.resetImageDeliveryRetry("ack");
await api.recoverStoredVisionaryHostImages(
    "ack-project",
    () => {
        localSaves++;
        return true;
    },
    undefined,
    undefined,
    true,
);
await tick();
await tick();
assert.equal(localSaves, 1);
assert.equal(ackAttempts, 2);
assert.equal((await api.listHostOperations("ack-project")).length, 0);

// Cancelling the owner while local delivery is pending must preserve recovery.
const cancelledDelivery = deferred();
const controller = new AbortController();
await api.saveHostOperation(record("cancelled", "completed", "cancel-project"));
await api.recoverStoredVisionaryHostImages("cancel-project", () => cancelledDelivery.promise, controller.signal);
controller.abort();
cancelledDelivery.resolve(true);
await tick();
assert.equal((await api.listHostOperations("cancel-project")).length, 1);

// Foreground completion and a stale background pending response can race.
// Per-operation writes must preserve the terminal state and settled billing.
await api.saveHostOperation(record("write-race", "pending", "race-project"));
await Promise.all([api.updateHostOperation("write-race", { status: "completed", billing: { state: "settled", chargedCredits: 20 } }), api.updateHostOperation("write-race", { status: "pending", billing: { state: "reserved", chargedCredits: 0 } })]);
const raced = (await api.listHostOperations("race-project"))[0];
assert.equal(raced.status, "completed");
assert.equal(raced.billing.chargedCredits, 20);
await Promise.all([api.acknowledgeHostOperation("write-race"), api.updateHostOperation("write-race", { status: "pending" })]);
assert.equal((await api.listHostOperations("race-project")).length, 0);

// A pending response captured before foreground completion must not publish
// its older reserved balance after the terminal record has already settled.
await api.saveHostOperation(record("billing-race", "pending", "billing-project"));
const staleBillingResponse = deferred();
const billingEvents = [];
const onBilling = (event) => billingEvents.push(event.detail);
window.addEventListener("billing", onBilling);
handleFetch = () => staleBillingResponse.promise;
const billingScan = api.recoverStoredVisionaryHostImages("billing-project", () => false);
await tick();
await api.updateHostOperation("billing-race", { status: "completed", billing: { state: "settled", chargedCredits: 20, remainingCredits: 80 } });
staleBillingResponse.resolve(Response.json({ credits: 100, results: [{ operationId: "billing-race", status: "pending", chargedCredits: 20 }] }));
await billingScan;
await tick();
window.removeEventListener("billing", onBilling);
assert.equal(billingEvents.length, 0, "ignored pending snapshots must not publish stale billing");
assert.equal((await api.listHostOperations("billing-project"))[0].billing.remainingCredits, 80);

// A late error cannot discard an already confirmed paid output either.
await api.saveHostOperation({ ...record("paid-terminal", "completed", "terminal-project"), billing: { state: "settled", chargedCredits: 20 } });
assert.equal(await api.updateHostOperation("paid-terminal", { status: "failed", error: "stale failure", billing: { state: "refunded", chargedCredits: 0 } }), false);
assert.equal((await api.listHostOperations("terminal-project"))[0].status, "completed");
assert.equal((await api.listHostOperations("terminal-project"))[0].billing.chargedCredits, 20);

for (const status of [200, 403]) {
    const posted = deferred(),
        staleFailure = deferred();
    const id = `paid-post-${status}`;
    handleFetch = () => {
        posted.resolve();
        return staleFailure.promise;
    };
    const request = api.requestVisionaryHostImage({ projectId: id, nodeId: id, clientOperationId: id }, "prompt", { model: "gpt-image-2" }, []);
    const protectedFailure = assert.rejects(request, (error) => error instanceof api.VisionaryHostOperationPendingError);
    await posted.promise;
    await api.updateHostOperation(id, { status: "completed", generationId: `generation-${id}`, imageUrl: `/media/${id}`, billing: { state: "settled", chargedCredits: 20 } });
    staleFailure.resolve(Response.json({ status: "failed", error: "stale failure" }, { status }));
    await protectedFailure;
    assert.equal((await api.listHostOperations(id))[0].status, "completed");
}

// A stalled project persistence barrier cannot ACK a paid output. Its late
// completion is ignored; an explicit retry must cross a fresh durable barrier.
const projectFlush = deferred();
await api.saveHostOperation(record("flush", "completed", "flush-project"));
const requestsBeforeFlush = requests.length;
await api.recoverStoredVisionaryHostImages(
    "flush-project",
    async () => {
        await api.withRequestBudget(undefined, 20, () => projectFlush.promise);
        return true;
    },
    undefined,
    undefined,
    true,
);
await new Promise((resolve) => setTimeout(resolve, 30));
assert.equal((await api.listHostOperations("flush-project")).length, 1);
assert.equal(requests.length, requestsBeforeFlush);
assert.equal(notifications.get("flush").status, "failed");
projectFlush.resolve(true);
await tick();
assert.equal(requests.length, requestsBeforeFlush);
handleFetch = async () => Response.json({ ok: true });
api.resetImageDeliveryRetry("flush");
await api.recoverStoredVisionaryHostImages("flush-project", () => true, undefined, undefined, true);
await tick();
await tick();
assert.equal((await api.listHostOperations("flush-project")).length, 0);

// Terminal projection releases generation guards for all queued media, keeps
// true pending children guarded, and never overwrites a newer operation.
const nodes = [
    { id: "source" },
    { id: "root", metadata: { status: "loading", batchChildIds: ["one", "two"] } },
    { id: "one", metadata: { status: "loading", hostOperationId: "old-one" } },
    { id: "two", metadata: { status: "loading", hostOperationId: "new-two" } },
];
let projected = api.markImagesAwaitingDelivery(nodes, [
    { nodeId: "one", clientOperationId: "old-one" },
    { nodeId: "two", clientOperationId: "old-two" },
]);
assert.equal(projected[2].metadata.hostImageDeliveryStatus, "pending");
assert.strictEqual(projected[3], nodes[3]);
assert.ok(api.buildHostedConfirmingNodeIds(projected, [{ fromNodeId: "source", toNodeId: "root" }]).has("source"));
projected = api.markImagesAwaitingDelivery(projected, [{ nodeId: "two", clientOperationId: "new-two" }]);
assert.equal(api.buildHostedConfirmingNodeIds(projected, [{ fromNodeId: "source", toNodeId: "root" }]).size, 0);
assert.equal(api.hostedPendingImageMetadata(new api.VisionaryHostOperationPendingError("unknown", "one")).status, "loading");
assert.equal(api.hostedPendingImageMetadata(new api.VisionaryHostImageDeliveryPendingError("paid", "one")).status, "error");

// Five actual delivery failures pause network retry; the user can resume
// the original delivery without refreshing or creating a new operation.
const originalNow = Date.now;
let testNow = originalNow();
Date.now = () => testNow;
let failedAttempts = 0;
const fiveFailures = record("five-failures", "completed", "five-project");
const failDelivery = async () => {
    failedAttempts++;
    notifications.set("five-failures", { status: "failed" });
    return false;
};
for (let attempt = 0; attempt < 6; attempt++) {
    api.scheduleImageDeliveries([fiveFailures], undefined, failDelivery);
    await tick();
    testNow += 100_000;
}
assert.equal(failedAttempts, 5);
api.resetImageDeliveryRetry("five-failures");
api.scheduleImageDeliveries([fiveFailures], undefined, async () => {
    failedAttempts++;
    return true;
});
await tick();
assert.equal(failedAttempts, 6);
assert.equal(notifications.has("five-failures"), false);
const gone = record("expired", "completed", "five-project");
let expiredAttempts = 0;
for (let attempt = 0; attempt < 3; attempt++) {
    api.scheduleImageDeliveries([gone], undefined, async () => {
        expiredAttempts++;
        api.pauseExpiredImageDelivery("expired");
        return false;
    });
    await tick();
    testNow += 100_000;
}
assert.equal(expiredAttempts, 1);
Date.now = originalNow;

// Shrink real production deadlines for tests. The server returns headers, then
// never finishes JSON. Deadline must cover body, abort fetch and retain guard.
const originalTimeout = globalThis.setTimeout;
globalThis.setTimeout = (callback, ms, ...args) => originalTimeout(callback, ms >= 10_000 ? 20 : ms, ...args);
let timedOutSignal;
handleFetch = async (_url, init) => {
    timedOutSignal = init.signal;
    return new Response(
        new ReadableStream({
            start(stream) {
                stream.enqueue(new TextEncoder().encode('{"status":'));
            },
        }),
    );
};
await api.saveHostOperation(record("slow", "pending", "slow-project"));
let initialReady = false;
await assert.rejects(
    api.recoverStoredVisionaryHostImages(
        "slow-project",
        () => true,
        undefined,
        () => {
            initialReady = true;
        },
    ),
    { name: "TimeoutError" },
);
assert.equal(initialReady, true);
assert.ok(timedOutSignal.aborted);
assert.equal((await api.listHostOperations("slow-project"))[0].status, "pending");
const context = { projectId: "submit-project", nodeId: "submit", clientOperationId: "submit" };
const priorAdmissions = requests.filter(({ url }) => url.endsWith("/images")).length;
await assert.rejects(api.requestVisionaryHostImage(context, "prompt", { model: "gpt-image-2" }, []), (error) => error instanceof api.VisionaryHostOperationPendingError);
assert.equal((await api.listHostOperations("submit-project"))[0].status, "submitting");
assert.equal(requests.filter(({ url }) => url.endsWith("/images")).length, priorAdmissions + 1);
handleFetch = async (_url, init) => Response.json({ results: JSON.parse(init.body).operationIds.map((operationId) => ({ operationId, status: "completed", id: "original-generation" })) });
await api.recoverStoredVisionaryHostImages("submit-project", () => true);
await tick();
assert.equal((await api.listHostOperations("submit-project")).length, 0);
assert.equal(requests.filter(({ url }) => url.endsWith("/images")).length, priorAdmissions + 1);
globalThis.setTimeout = originalTimeout;

// A storage write that completes after timeout must be removed as an orphan;
// quota errors and non-image 200 bodies must never be accepted as saved output.
const lateWrite = deferred();
let storageMode = "late",
    removed = 0;
globalThis.__deliveryTests.storage = {
    createInstance() {
        return {
            async setItem(key, value) {
                if (storageMode === "quota") throw new DOMException("full", "QuotaExceededError");
                await lateWrite.promise;
                memory.set(key, value);
            },
            async removeItem(key) {
                removed++;
                memory.delete(key);
            },
        };
    },
};
const storageApi = await bundle("export * from './src/services/image-storage';", { ...stubs, "@/services/image-storage": undefined, "@/lib/image-utils": "export const readImageMeta = async () => ({ width: 100, height: 100, mimeType: 'image/png' });" });
await assert.rejects(storageApi.uploadImage(new Blob(["image"], { type: "image/png" }), { timeoutMs: 20 }), { name: "TimeoutError" });
lateWrite.resolve();
await tick();
assert.equal(memory.size, 0);
assert.equal(removed, 1);
storageMode = "quota";
await assert.rejects(storageApi.uploadImage(new Blob(["image"], { type: "image/png" }), { timeoutMs: 20 }), { name: "QuotaExceededError" });
handleFetch = async () => new Response("login page", { headers: { "Content-Type": "text/html" } });
await assert.rejects(storageApi.uploadImage("/media/paid", { timeoutMs: 100 }), /原图内容无效/);
handleFetch = async () => Response.json({ error: "session expired" }, { status: 401 });
await assert.rejects(storageApi.uploadImage("/media/paid", { timeoutMs: 100 }), /登录已失效/);
handleFetch = async () =>
    new Response(
        new ReadableStream({
            start(stream) {
                stream.enqueue(new Uint8Array([1]));
            },
        }),
        { headers: { "Content-Type": "image/png" } },
    );
await assert.rejects(storageApi.uploadImage("/media/paid", { timeoutMs: 20 }), { name: "TimeoutError" });
console.log("Hosted image delivery fault scenarios passed (stalled delivery, fair batches, durable ACK retry, cancellation, stale response, JSON/body timeout, single admission, late storage cleanup, quota, invalid media, session expiry).");

// Real submit preparation must preserve its error and never POST paid work.
globalThis.document.cookie = "visionary_canvas_csrf=test";
const preflightEvents = [];
handleFetch = async (url, init) => {
    assert.equal(url, '/api/canvas/v1/diagnostics/image-preflight');
    preflightEvents.push(JSON.parse(init.body));
    return new Response(null, { status: 204 });
};
const missingContext = {projectId:'preflight-check',nodeId:'missing',clientOperationId:'image-missing'};
await assert.rejects(api.requestVisionaryHostImage(missingContext, 'private prompt', {model:'gpt-image-2'}, [{dataUrl:'',name:'private.png',type:'image/png'}]), /参考图片已丢失/);
await tick();
assert.equal(preflightEvents.length,1);
assert.equal(preflightEvents[0].stage,'reference_read');
assert.equal(preflightEvents[0].code,'reference_missing');
assert.equal(JSON.stringify(preflightEvents).includes('private'),false);
assert.deepEqual(await api.listHostOperations('preflight-check'),[]);
// A telemetry network failure cannot replace the original preparation error.
handleFetch = async () => { throw new TypeError('Failed to fetch'); };
await assert.rejects(api.requestVisionaryHostImage({...missingContext,clientOperationId:'image-missing-2'}, '', {model:'gpt-image-2'}, [{dataUrl:'',name:'ref',type:'image/png'}]), /参考图片已丢失/);
await tick();
console.log('Preflight submission failure preserves error, emits safe diagnostics and never creates paid work.');

handleFetch = async (url, init) => { assert.equal(url, '/api/canvas/v1/diagnostics/image-preflight'); preflightEvents.push(JSON.parse(init.body)); return new Response(null,{status:204}); };
await assert.rejects(api.requestVisionaryHostImage({...missingContext,clientOperationId:'image-quota'}, '', {model:'gpt-image-2'}, [], {onHostOperationTargetReady: async () => { throw new DOMException('private storage path','QuotaExceededError'); }}), {name:'QuotaExceededError'});
await tick();
assert.equal(preflightEvents.at(-1).stage,'local_persist');
assert.equal(preflightEvents.at(-1).code,'quota');
await assert.rejects(api.requestVisionaryHostImage({...missingContext,clientOperationId:'image-compression'}, '', {model:'gpt-image-2'}, [{dataUrl:'data:image/png;base64,AQ==',name:'ref',type:'image/png'}]), /unused/);
await tick();assert.equal(preflightEvents.at(-1).stage,'reference_compress');
const beforeCancel=preflightEvents.length;
const cancel = new AbortController();cancel.abort();
await assert.rejects(api.requestVisionaryHostImage({...missingContext,clientOperationId:'image-cancel'}, '', {model:'gpt-image-2'}, [], {signal:cancel.signal}));
await tick();assert.equal(preflightEvents.length,beforeCancel);
console.log('Actual local persistence, compression and cancellation preflight regressions passed.');

const { fetchHostedCanvasImage, getImageDeliveryStats } = await bundle("export * from './src/services/api/visionary-host/image-delivery'; export * from './src/services/api/visionary-host/image-delivery-metrics';");
const mediaPath = "/api/canvas/v1/images/test-generation/media";
const directUrl = "https://infinite-oss.online/example.png";
const relayUrl = "https://crazybee.top/image-relay/test";
const backupUrl = "https://crazybee5.top/image-relay/test";
const canvasPlan = () => Response.json({
    sourceUrl: directUrl, downloadBudgetSeconds: 260, directAttemptTimeoutMs: 60_000, directStallTimeoutMs: 16_000,
}, { headers: { "Content-Type": "application/vnd.visionary.canvas-image-delivery+json" } });
const relayPlan = () => Response.json({
    url: relayUrl, attemptSeconds: 80, originReserveSeconds: 30, backup: { url: backupUrl, validForMs: 60_000 },
}, { headers: { "Content-Type": "application/vnd.visionary.image-relay+json" } });
const raster = () => new Response("test-image", { headers: { "Content-Type": "image/png", "Content-Length": "10" } });
globalThis.Image = class {
    naturalWidth = 16;
    naturalHeight = 16;
    async decode() {}
    removeAttribute() {}
};

{
    // Uneven packet sizes, full block boundaries and trailing bytes, with both
    // Fetch byte streams and ordinary streams returned by service workers.
    const block = 4 * 1024 * 1024;
    for (const native of [true, false]) {
        for (const length of [917, 2 * block, 4 * block + 113]) {
            const input = Buffer.alloc(length);
            for (let i = 0; i < length; i += 997) input[i] = (i % 251) + 1;
            const packets = [];
            handleFetch = async () => {
                let offset = 0;
                const body = native ? new Blob([input]) : new ReadableStream({
                    pull(controller) {
                        if (offset >= length) return controller.close();
                        const chunk = input.subarray(offset, offset + 73257);
                        controller.enqueue(chunk);
                        offset += chunk.length;
                    },
                });
                return new Response(body, { headers: {
                    "Content-Type": "image/png", "X-Visionary-Canvas-Original": "8K",
                    ...(native ? { "Content-Length": String(length) } : {}),
                } });
            };
            const result = await fetchHostedCanvasImage(mediaPath, undefined, 5000, event => packets.push(event));
            assert.equal(result.blob.type, "image/png");
            assert.ok(input.equals(Buffer.from(await result.blob.arrayBuffer())));
            assert.equal(packets.at(-1).phase, "decoding");
            assert.ok(packets.length < 64);
            URL.revokeObjectURL(result.decodedUrl);
        }
    }
    const { withLargeImageDecode } = await bundle("export * from './src/services/large-image-decode';");
    const held = deferred();
    const ready = new AbortController();
    const withdrawn = new AbortController();
    const order = [];
    const running = withLargeImageDecode(ready.signal, () => held.promise);
    const cancelled = withLargeImageDecode(withdrawn.signal, async () => order.push("unexpected"));
    const failed = withLargeImageDecode(ready.signal, async () => {
        order.push("failed");
        throw new Error("invalid image");
    });
    const following = withLargeImageDecode(ready.signal, async () => order.push("done"));
    withdrawn.abort();
    await assert.rejects(cancelled, { name: "AbortError" });
    assert.deepEqual(order, []);
    held.resolve();
    await running;
    await assert.rejects(failed, /invalid image/);
    await following;
    assert.deepEqual(order, ["failed", "done"]);
    const paused = new AbortController();
    const stuck = withLargeImageDecode(paused.signal, () => new Promise(() => {}));
    const display = withLargeImageDecode(ready.signal, async () => order.push("display"), true);
    const delivery = withLargeImageDecode(ready.signal, async () => order.push("delivery"));
    paused.abort();
    await assert.rejects(stuck, { name: "AbortError" });
    await Promise.all([display, delivery]);
    assert.deepEqual(order.slice(-2), ["delivery", "display"]);
    let cancelledReader = false;
    const pendingBody = new AbortController();
    handleFetch = async () => new Response(new ReadableStream({
        type: "bytes",
        pull() { pendingBody.abort(); },
        cancel() { cancelledReader = true; },
    }), { headers: { "Content-Type": "image/png", "X-Visionary-Canvas-Original": "8K" } });
    await assert.rejects(fetchHostedCanvasImage(mediaPath, pendingBody.signal), { name: "AbortError" });
    assert.ok(cancelledReader);
    console.log("8K byte integrity, progress, queued cancellation and decode recovery passed.");
}

requests.length = 0;
handleFetch = async (url, init) => {
    if (url === mediaPath) {
        assert.equal(init.headers["X-Visionary-Canvas-Image-Delivery"], "1");
        return canvasPlan();
    }
    assert.equal(init.credentials, "omit");
    return raster();
};
assert.equal(await (await fetchHostedCanvasImage(mediaPath)).blob.text(), "test-image");
assert.deepEqual(requests.map(({ url }) => url), [mediaPath, directUrl]);

requests.length = 0;
handleFetch = async (url, init) => {
    if (url === directUrl) throw new TypeError("Cross-origin response blocked");
    if (url === relayUrl) return new Response(null, { status: 429 });
    if (url === backupUrl) return raster();
    if (init.headers?.["X-Visionary-Image-Relay"]) return relayPlan();
    return canvasPlan();
};
assert.equal(await (await fetchHostedCanvasImage(mediaPath)).blob.text(), "test-image");
assert.deepEqual(requests.map(({ url }) => url), [mediaPath, directUrl, mediaPath, relayUrl, backupUrl]);

requests.length = 0;
handleFetch = async (url, init) => {
    if (url === directUrl || url === relayUrl) return new Response("partial", { headers: { "Content-Type": "image/png", "Content-Length": "100" } });
    if (init.headers?.["X-Visionary-Image-Relay"]) return relayPlan();
    if (init.headers?.["X-Visionary-Canvas-Image-Delivery"]) return canvasPlan();
    return raster();
};
assert.equal(await (await fetchHostedCanvasImage(mediaPath)).blob.text(), "test-image");
assert.deepEqual(requests.map(({ url }) => url), [mediaPath, directUrl, mediaPath, relayUrl, mediaPath]);

requests.length = 0;
handleFetch = async (_url, init) => init.headers?.["X-Visionary-Canvas-Image-Delivery"]
    ? new Response("null", { headers: { "Content-Type": "application/vnd.visionary.canvas-image-delivery+json" } })
    : new Response("legacy-svg", { headers: { "Content-Type": "image/svg+xml" } });
assert.equal((await fetchHostedCanvasImage(mediaPath)).blob.type, "image/svg+xml");
assert.deepEqual(requests.map(({ url }) => url), [mediaPath, mediaPath]);

requests.length = 0;
handleFetch = async (url, init) => {
    if (url === directUrl) throw new TypeError("Cross-origin response blocked");
    if (init.headers?.["X-Visionary-Image-Relay"]) return new Response("{", { headers: { "Content-Type": "application/vnd.visionary.image-relay+json" } });
    return init.headers?.["X-Visionary-Canvas-Image-Delivery"] ? canvasPlan() : raster();
};
assert.equal(await (await fetchHostedCanvasImage(mediaPath)).blob.text(), "test-image");
assert.deepEqual(requests.map(({ url }) => url), [mediaPath, directUrl, mediaPath, mediaPath]);
// V2 can negotiate a relay when no public browser-direct URL is available.
requests.length = 0;
handleFetch = async (url, init) => {
    if (url === relayUrl) return raster();
    assert.equal(init.headers["X-Visionary-Canvas-Image-Delivery-Version"], "2");
    if (init.headers["X-Visionary-Image-Relay"]) return relayPlan();
    const plan = await canvasPlan().json();
    return Response.json({ ...plan, sourceUrl: null }, { headers: { "Content-Type": "application/vnd.visionary.canvas-image-delivery+json" } });
};
assert.equal(await (await fetchHostedCanvasImage(mediaPath)).blob.text(), "test-image");
assert.deepEqual(requests.map(({ url }) => url), [mediaPath, mediaPath, relayUrl]);

// A direct attempt reaching its deadline must give the ticket response a
// chance to arrive when the total budget is close to the relay + origin budget.
requests.length = 0;
const actualPerformance = globalThis.performance;
const actualSetTimeout = globalThis.setTimeout;
let monotonicNow = 0;
globalThis.performance = { now: () => monotonicNow };
globalThis.setTimeout = (callback, ms, ...args) => actualSetTimeout(() => {
    if (ms === 1500 || ms === 3000) monotonicNow = ms;
    callback(...args);
}, ms === 1500 || ms === 3000 ? 1 : ms);
try {
    handleFetch = async (url, init) => {
        if (url === directUrl) return new Promise((_resolve, reject) => init.signal.addEventListener("abort", () => reject(init.signal.reason), { once: true }));
        if (url === relayUrl) return raster();
        if (init.headers?.["X-Visionary-Image-Relay"]) {
            monotonicNow += 200;
            return Response.json({ url: relayUrl, attemptSeconds: 20, originReserveSeconds: 8 }, { headers: { "Content-Type": "application/vnd.visionary.image-relay+json" } });
        }
        if (init.headers?.["X-Visionary-Canvas-Image-Delivery"]) {
            const plan = await canvasPlan().json();
            return Response.json({ ...plan, downloadBudgetSeconds: 31, relayAttemptSeconds: 20, originReserveSeconds: 8 }, { headers: { "Content-Type": "application/vnd.visionary.canvas-image-delivery+json" } });
        }
        return raster();
    };
    assert.equal(await (await fetchHostedCanvasImage(mediaPath)).blob.text(), "test-image");
    assert.deepEqual(requests.map(({ url }) => url), [mediaPath, directUrl, mediaPath, relayUrl]);
} finally {
    globalThis.performance = actualPerformance;
    globalThis.setTimeout = actualSetTimeout;
}

// Re-evaluate a ticket when the outlet configuration changes between the plan and the request.
requests.length = 0;
handleFetch = async (url, init) => {
    if (url === directUrl) throw new TypeError("Cross-origin response blocked");
    if (init.headers?.["X-Visionary-Image-Relay"]) return new Response(null, { status: 204 });
    if (init.headers?.["X-Visionary-Canvas-Image-Delivery"]) return canvasPlan();
    return raster();
};
assert.equal(await (await fetchHostedCanvasImage(mediaPath)).blob.text(), "test-image");
assert.deepEqual(requests.map(({ url }) => url), [mediaPath, directUrl, mediaPath, mediaPath]);

// A source can stall or truncate after progress has already been reported.
requests.length = 0;
handleFetch = async (url, init) => {
    if (url === directUrl) return new Response(new ReadableStream({
        start(controller) {
            controller.enqueue(new Uint8Array(2));
            controller.enqueue(new Uint8Array(5));
            controller.close();
        },
    }), { headers: { "Content-Type": "image/png", "Content-Length": "10" } });
    if (url === relayUrl) return new Response(null, { status: 502 });
    if (init.headers?.["X-Visionary-Image-Relay"]) return relayPlan();
    if (init.headers?.["X-Visionary-Canvas-Image-Delivery"]) return canvasPlan();
    return new Response(new Uint8Array(512 * 1024), { headers: { "Content-Type": "image/png" } });
};
const deliveryProgress = [];
await fetchHostedCanvasImage(mediaPath, undefined, 45_000, (value) => deliveryProgress.push(value));
assert.deepEqual(requests.map(({ url }) => url), [mediaPath, directUrl, mediaPath, relayUrl, mediaPath]);
assert.equal(deliveryProgress.at(0).phase, "connecting");
assert.ok(deliveryProgress.some(({ phase, percent }) => phase === "downloading" && percent > 5 && percent < 90));
assert.ok(deliveryProgress.some(({ phase, percent }) => phase === "switching" && percent > 5));
assert.deepEqual(deliveryProgress.at(-1), { phase: "decoding", percent: 90 });
const percentages = deliveryProgress.map(({ percent }) => percent).filter(Number.isFinite);
assert.deepEqual(percentages, [...percentages].sort((a, b) => a - b));

requests.length = 0;
handleFetch = async () => new Response(new Uint8Array(512 * 1024), { headers: { "Content-Type": "image/png" } });
const unknownProgress = [];
await fetchHostedCanvasImage(mediaPath, undefined, 45_000, (value) => unknownProgress.push(value));
assert.ok(unknownProgress.some(({ phase, percent, receivedBytes }) => phase === "downloading" && percent === undefined && receivedBytes === 512 * 1024));
assert.equal(requests.length, 1);

requests.length = 0;
// Oversized declarations exercise both limits without allocating a large file.
const largeResponse = (mib, large) => new Response("short", { headers: {
    "Content-Type": "image/png", "Content-Length": String(mib * 1024 * 1024),
    ...(large ? { "X-Visionary-Canvas-Original": "8K" } : {}),
} });
handleFetch = async () => largeResponse(70, false);
await assert.rejects(fetchHostedCanvasImage(mediaPath), /原图内容无效/);
handleFetch = async () => largeResponse(70, true);
await assert.rejects(fetchHostedCanvasImage(mediaPath), /原图下载不完整/);
handleFetch = async () => largeResponse(385, true);
await assert.rejects(fetchHostedCanvasImage(mediaPath), /原图内容无效/);

assert.equal(requests.length, 3);

// Application and relay responses are simulated. Every request must stay read-only.
const tierPlan = (originalSize, sourceUrl = null) => Response.json({
    originalSize, sourceUrl, downloadBudgetSeconds: 260, directAttemptTimeoutMs: 60_000, directStallTimeoutMs: 16_000,
    relayAttemptSeconds: 80, originReserveSeconds: 30, originAttemptTimeoutMs: 120_000,
}, { headers: { "Content-Type": "application/vnd.visionary.canvas-image-delivery+json" } });
const tierTicket = (tier, url = relayUrl) => Response.json({
    url, tier, attemptSeconds: tier === "8k" ? 240 : 45, originReserveSeconds: 30,
    backup: { url: backupUrl, validForMs: 60_000 },
}, { headers: { "Content-Type": "application/vnd.visionary.image-relay+json" } });
const relayHeader = "X-Visionary-Image-Relay";
const sizeHeader = "X-Visionary-Image-Bytes";
const planHeader = "X-Visionary-Canvas-Image-Delivery";
const routeLog = () => requests.map(({ url, init }) => {
    assert.equal(init.method ?? "GET", "GET");
    if (url !== mediaPath) {
        assert.equal(init.credentials, "omit");
        return url;
    }
    if (!init.headers?.[relayHeader] && !init.headers?.[planHeader]) return "origin";
    assert.equal(init.headers["X-Visionary-Relay-Tiers"], "v2");
    return init.headers[planHeader] ? "plan" : init.headers[sizeHeader] ?? "ticket";
});
for (const status of [429, 502, 503, 504, "network"]) {
    requests.length = 0;
    handleFetch = async (url, init) => {
        if (url === relayUrl) {
            if (status === "network") throw new TypeError("offline");
            return new Response(null, { status });
        }
        if (url === backupUrl) return raster();
        return init.headers?.[planHeader] ? tierPlan("8K", directUrl) : tierTicket("8k");
    };
    await fetchHostedCanvasImage(mediaPath);
    assert.deepEqual(routeLog(), ["plan", "ticket", relayUrl, backupUrl]);
    assert.ok(Number(requests[1].init.headers["X-Visionary-Image-Relay-Remaining-Ms"]) > 510000);
}
for (const again of [false, true]) {
    requests.length = 0;
    handleFetch = async (url, init) => {
        if (url === relayUrl || (url === backupUrl && again)) return new Response(null, {status:413});
        if (url === backupUrl) return raster();
        if (init.headers[planHeader]) return tierPlan("4K");
        if (init.headers[sizeHeader]) return tierTicket("4k", backupUrl);
        return init.headers[relayHeader] ? relayPlan() : raster();
    };
    await fetchHostedCanvasImage(mediaPath);
    assert.deepEqual(routeLog(), ["plan", "ticket", relayUrl, "oversize", backupUrl, ...(again ? ["origin"] : [])]);
}
requests.length = 0;
handleFetch = async (url, init) => {
    if (url === directUrl) return largeResponse(25, false);
    if (url === relayUrl) return raster();
    return init.headers[planHeader] ? tierPlan("4K", directUrl) : tierTicket("4k");
};
await fetchHostedCanvasImage(mediaPath);
assert.deepEqual(routeLog(), ["plan", directUrl, String(25 * 1024 * 1024), relayUrl]);
requests.length = 0;
handleFetch = async (url, init) => {
    if (url === directUrl) throw new TypeError("offline");
    if (init.headers[planHeader]) return tierPlan("8K", directUrl);
    if (init.headers[relayHeader]) return new Response(null, {status:204});
    return largeResponse(70, true);
};
await assert.rejects(fetchHostedCanvasImage(mediaPath), /原图下载不完整/);
assert.deepEqual(routeLog(), ["plan", "ticket", directUrl, "origin"]);
for (const status of [401, 403, 410]) {
    requests.length = 0;
    handleFetch = async (url, init) => init.headers[planHeader] ? tierPlan("8K") : new Response(null, { status });
    await assert.rejects(fetchHostedCanvasImage(mediaPath), (error) => error.status === status);
    assert.deepEqual(routeLog(), ["plan", "ticket"]);
}
requests.length = 0;
handleFetch = async (url, init) => init.headers?.[planHeader] ? tierPlan("4K", directUrl) : raster();
await fetchHostedCanvasImage(mediaPath);
assert.deepEqual(routeLog(), ["plan", directUrl]);
// A corrupt direct response must be discarded before retry. Only the winning
// object URL is transferred to storage. Cancellation never starts a new leg.
{
    const decode = Image.prototype.decode;
    const revoke = URL.revokeObjectURL;
    const seen = [], revoked = [];
    try {
        URL.revokeObjectURL = (url) => { revoked.push(url); revoke(url); };
        Image.prototype.decode = async function () {
            seen.push(this.src);
            if (seen.length === 1) throw new DOMException("corrupt", "EncodingError");
        };
        requests.length = 0;
        handleFetch = async (url, init) => {
            if (url === directUrl || url === relayUrl) return raster();
            return init.headers[planHeader] ? tierPlan("4K", directUrl) : tierTicket("4k");
        };
        const result = await fetchHostedCanvasImage(mediaPath);
        assert.deepEqual(routeLog(), ["plan", directUrl, String("test-image".length), relayUrl]);
        assert.equal(seen.length, 2);
        assert.deepEqual(revoked, [seen[0]]);
        assert.equal(result.decodedUrl, seen[1]);
        URL.revokeObjectURL(result.decodedUrl);

        const cancel = new AbortController();
        requests.length = 0;
        Image.prototype.decode = async function () {
            seen.push(this.src);
            cancel.abort();
        };
        await assert.rejects(fetchHostedCanvasImage(mediaPath, cancel.signal), { name: "AbortError" });
        assert.deepEqual(routeLog(), ["plan", directUrl]);
        assert.equal(seen.length, 3);
        assert.deepEqual(revoked, seen);
    } finally {
        Image.prototype.decode = decode;
        URL.revokeObjectURL = revoke;
    }
}


assert.ok(getImageDeliveryStats().some(({stage, ok}) => stage === "backup" && ok >= 5));
assert.ok(getImageDeliveryStats().some(({stage, failed}) => stage === "download" && failed >= 3));
console.log("Canvas original image delivery covers direct, relay capacity fallback, truncated downloads and malformed descriptors.");

await api.saveHostOperation(record("review-image", "pending", "review-project"));
const reviewRequests = [];
handleFetch = async (url, init) => {
    assert.equal(new Headers(init.headers).get("X-Visionary-Canvas-Image-Delivery"), "1");
    if (url.endsWith("/images/recover-batch")) {
        return Response.json({ results: [{ operationId: "review-image", status: "fallback_review", id: "generation-review-image", fallbackReviewCredits: 5 }] });
    }
    assert.ok(url.endsWith("/images/generation-review-image/fallback-review"));
    reviewRequests.push(JSON.parse(init.body));
    return Response.json({ success: true });
};
const reviews = [];
await api.recoverStoredVisionaryHostImages("review-project", () => assert.fail("A pending review cannot deliver an image"), undefined, undefined, false,
    (...args) => reviews.push(args));
assert.deepEqual(reviews, [["generation-review-image", 5, "review-image"]]);
assert.equal((await api.listHostOperations("review-project"))[0].status, "pending");
const beforeReviewScan = requests.length;
await api.recoverStoredVisionaryHostImages("review-project", () => assert.fail("Review still pending"), undefined, undefined, false,
    () => assert.fail("Review dialog already exists"), "review-image");
assert.equal(requests.length, beforeReviewScan);
await api.decideVisionaryHostImageFallback("generation-review-image", "accept");
assert.deepEqual(reviewRequests, [{ decision: "accept" }]);

// Compare actual serialized quote and generation payloads, never a live endpoint.
for (const spec of [
    { model: "gemini-nano-banana-3", imageSize: "8K", quality: "auto", ratio: "1:8" },
    { model: "gpt-image-2.6-sunburst", imageSize: "4K", quality: "max", complexity: "high", ratio: "1:1" },
    { model: "gpt-image-2.5-flare", imageSize: "2K", quality: "xhigh", ratio: "3:4" },
    { model: "grok-imagine-image-2.0", imageSize: "1K", quality: "low", ratio: "19.5:9" },
]) {
    const posted = [];
    const id = "variant-" + spec.model;
    const ctx = { projectId: id, nodeId: id, clientOperationId: id };
    handleFetch = async (url, init) => {
        posted.push(JSON.parse(init.body));
        if (url.endsWith("/quote")) return Response.json({ estimatedCredits: 42, remainingCredits: 100 });
        return Response.json({ status: "failed", error: "mock terminal", operationId: id });
    };
    await api.quoteVisionaryHostImage(ctx, spec);
    await assert.rejects(api.requestVisionaryHostImage(ctx, "prompt", spec, []), /mock terminal/);
    assert.equal(posted.length, 2);
    for (const payload of posted) {
        for (const [key, expected] of Object.entries(spec)) assert.equal(payload[key], expected);
        assert.equal(payload.complexity, spec.complexity);
    }
}
const beforeOverLimit = requests.length;
await assert.rejects(api.requestVisionaryHostImage(context, "prompt", { model: "grok-imagine-image-2.0" }, [{}, {}, {}, {}]), /最多支持 3 张/);
assert.equal(requests.length, beforeOverLimit);
