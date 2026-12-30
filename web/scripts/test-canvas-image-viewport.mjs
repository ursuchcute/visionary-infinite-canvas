// Browser-only regression, isolated from the API, wallets and user storage.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { build } from "esbuild";
import { chromium } from "playwright-core";
import { fileURLToPath } from "node:url";

const web = fileURLToPath(new URL("../", import.meta.url));
const bundle = await build({
    absWorkingDir: web, bundle: true, write: false, minify: true, jsx: "automatic",
    define: { "import.meta.env": JSON.stringify({ VITE_VISIONARY_HOSTED: "1" }), "process.env.NODE_ENV": '"production"' },
    stdin: { loader: "tsx", resolveDir: web, contents: `
        import { saveAs } from "file-saver";
        import { cropDataUrl } from "./src/lib/canvas/canvas-image-data";
        window.cropDataUrl = cropDataUrl;
        window.saveAs = saveAs;
        import { createRoot } from "react-dom/client";
        import { CanvasNodeImage } from "./src/components/canvas/canvas-node-image";
        const root = createRoot(document.getElementById("graph"));
        window.render = (urls, managed, large, step) => root.render(urls.map((src, i) =>
            <div key={i} style={{position:"absolute",left:i*step,top:0,width:300,height:180}}>
                {managed ? <CanvasNodeImage key={src} src={src} large={large} alt={String(i)}/> : <img src={src}/>}
            </div>));
    ` },
});
const browser = await chromium.launch(process.env.VCANVAS_CHROME_PATH
    ? { executablePath: process.env.VCANVAS_CHROME_PATH } : { channel: "chrome" });
try {
    const page = await browser.newPage({ viewport: { width: 800, height: 500 } });
    const errors = [];
    page.on("pageerror", error => errors.push(error.message));
    await page.route("**/*", route => route.abort());
    await page.setContent('<style>body{margin:0;overflow:hidden}img{width:100%;height:100%}</style><div id="graph"></div>');
    await page.addScriptTag({ content: bundle.outputFiles[0].text });
    const download = page.waitForEvent("download", { timeout: 18000 });
    const metrics = await page.evaluate(async () => {
        const delay = ms => new Promise(r => setTimeout(r, ms));
        const until = async (condition, label) => {
            for (let i = 0; i < 400; i++) {
                if (condition()) return;
                await delay(20);
            }
            throw Error("timeout: " + label);
        };
        const graph = document.getElementById("graph");
        const originals = new Set();
        const urls = new Set();
        const create = URL.createObjectURL.bind(URL);
        const revoke = URL.revokeObjectURL.bind(URL);
        URL.createObjectURL = blob => {
            const url = create(blob);
            urls.add(url);
            return url;
        };
        URL.revokeObjectURL = url => {
            if (originals.has(url)) throw Error("display revoked an original");
            urls.delete(url);
            revoke(url);
        };
        const fixture = async (width, height, n) => {
            const c = document.createElement("canvas");
            c.width = width;
            c.height = height;
            const ctx = c.getContext("2d");
            ctx.fillStyle = "#27C1AC";
            ctx.fillRect(0, 0, width, height);
            const blob = await new Promise(resolve => c.toBlob(resolve));
            c.width = c.height = 0;
            return Array.from({ length: n }, () => {
                const url = create(blob);
                originals.add(url);
                return url;
            });
        };
        const results = [];
        const source = await fixture(8192, 3072, 6);
        const pan = x => { graph.style.transform = "translateX(" + (-x) + "px)"; };
        const active = () => [...document.images].filter(i => originals.has(i.src)).length;
        const ready = (i, src, w) => document.images[i]?.src === src && document.images[i].naturalWidth === w;
        for (const managed of [false, true]) {
            const start = performance.now();
            window.render(source, managed, true, 1100);
            await until(() => ready(0, source[0], 8192), "first 8K");
            const first = performance.now() - start;
            if (managed) await until(() => urls.size === 1, "first thumbnail");
            else await until(() => [...document.images].every(i => i.naturalWidth === 8192), "all baseline originals");
            results.push({ managed, first, attached: active(), mounted: document.images.length });
            if (managed) {
                pan(1100);
                await until(() => ready(1, source[1], 8192) && document.images[0].naturalWidth === 256, "pan to second");
                // The graph still owns the full source while the DOM shows a thumbnail.
                const crop = new Image();
                crop.src = await window.cropDataUrl(source[0], { x: 0, y: 0, width: 0.25, height: 0.25 });
                await crop.decode();
                if (crop.naturalWidth !== 2048 || crop.naturalHeight !== 768) throw Error("crop lost detail");
                window.saveAs(source[0], "canvas-original.png");
                for (let i = 0; i < 22; i++) {
                    pan((i % 6) * 1100);
                    await delay(17);
                }
                pan(0);
                await until(() => ready(0, source[0], 8192) && active() === 1, "return to original");
                window.render(source.slice().reverse(), true, true, 1100);
                await until(() => ready(0, source[5], 8192), "replace original");
            }
            window.render([], managed, true, 1100);
            await until(() => !document.images.length && !urls.size, "cleanup");
            await delay(80);
        }
        const small = await fixture(512, 256, 50);
        window.render(small, true, false, 0);
        await until(() => active() === 50 && urls.size === 40, "LRU cap");
        await delay(600);
        pan(2000);
        await until(() => !active(), "no offscreen originals");
        const retained = urls.size;
        pan(0);
        await until(() => small.every((src, i) => ready(i, src, 512)), "restore after eviction");
        window.render([], true, false, 0);
        await until(() => !document.images.length && !urls.size, "cleanup after eviction");
        await delay(100);
        for (const src of originals) revoke(src);
        return { results, retained, leaked: urls.size };
    });
    const original = await download;
    const png = await readFile(await original.path());
    assert.equal(png.readUInt32BE(16), 8192);
    assert.equal(png.readUInt32BE(20), 3072);
    await original.delete();
    assert.deepEqual(metrics.results.map(v => [v.attached, v.mounted]), [[6, 6], [1, 6]]);
    assert.equal(metrics.retained, 40);
    assert.equal(metrics.leaked, 0);
    assert.deepEqual(errors, []);
    console.log(JSON.stringify(metrics));
} finally {
    await browser.close();
}
