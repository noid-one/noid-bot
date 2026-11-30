import {
    type App,
    cleanUp,
    lastText,
    newSession,
    openApp,
    owner,
    root,
    say,
    scriptedModel,
    until,
} from "./helpers.ts";
import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, readFileSync, readlinkSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { fauxAssistantMessage, fauxText } from "@earendil-works/pi-ai/providers/faux";
import type { ConversationId } from "@earendil-works/pi-durable";
import { Browsers } from "../src/server/browser.ts";
import { findBrowser } from "../src/server/browser/discovery.ts";
import type { BrowserPage } from "../src/server/browser/page.ts";
import { VIEWPORTS } from "../src/server/browser/viewport.ts";
import type { Attachment } from "../src/server/commands.ts";
import { createHandler } from "../src/server/http.ts";
import { byteRange } from "../src/server/http/assets.ts";

const CLIP = readFileSync(join(import.meta.dirname, "fixtures", "clip.webm"));
const chromium = findBrowser();
const real = {
    skip: chromium === undefined ? "no Chromium-based browser on this machine" : false,
} as const;
let app: App;
let server: Server;
let base = "";
let id: ConversationId;

const auth = () => ({ authorization: `Bearer ${app.config.ownerToken}`, "x-pocket": "1" });
const file = (path: string, headers: Record<string, string> = {}) =>
    fetch(`${base}/api/c/${id}/file?path=${encodeURIComponent(path)}`, {
        headers: { ...auth(), ...headers },
    });

before(async () => {
    app = await openApp(
        scriptedModel((request) =>
            lastText(request as never).text.includes("show me")
                ? fauxAssistantMessage([
                      fauxText(
                          `Here: ![demo](clip.webm)\n\n<video src="/api/c/1/file?path=clip.webm" autoplay></video>`,
                      ),
                  ])
                : fauxAssistantMessage([fauxText("ok")]),
        ),
    );
    id = await newSession(app);
    writeFileSync(join(app.cwdOf(id), "clip.webm"), CLIP);
    writeFileSync(join(app.cwdOf(id), "fake.mp4"), "<html><script>alert(1)</script></html>");
    const handler = createHandler({
        app,
        listen: { host: "127.0.0.1", port: 0 },
        restart: () => {},
    });

    server = createServer((request, response) => {
        void handler(request, response);
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
});

after(async () => {
    server?.closeAllConnections();
    server?.close();
    await app?.close();
    cleanUp();
});

test("a Range header names one span of bytes, or the whole file, or none past the end", () => {
    assert.deepEqual(byteRange("bytes=0-99", 795), [0, 99]);
    assert.deepEqual(byteRange("bytes=700-", 795), [700, 794]);
    assert.deepEqual(byteRange("bytes=700-5000", 795), [700, 794]);
    assert.deepEqual(byteRange("bytes=-10", 795), [785, 794]);
    assert.deepEqual(byteRange("bytes=-5000", 795), [0, 794]);
    assert.equal(byteRange(undefined, 795), undefined);
    assert.equal(byteRange("bytes=0-1,5-9", 795), undefined);
    assert.equal(byteRange("bytes=9-5", 795), undefined);
    assert.equal(byteRange("items=0-5", 795), undefined);
    assert.equal(byteRange("bytes=795-", 795), null);
    assert.equal(byteRange("bytes=-0", 795), null);
});

test("a session's video plays from the file route: its type, and the parts a player asks for", async () => {
    const whole = await file("clip.webm");

    assert.equal(whole.status, 200);
    assert.equal(whole.headers.get("content-type"), "video/webm");
    assert.equal(whole.headers.get("accept-ranges"), "bytes");
    assert.equal(whole.headers.get("x-content-type-options"), "nosniff");
    assert.match(whole.headers.get("content-security-policy") ?? "", /^sandbox/);
    assert.deepEqual(Buffer.from(await whole.arrayBuffer()), CLIP);
    const etag = whole.headers.get("etag")!;

    const start = await file("clip.webm", { range: "bytes=0-99" });

    assert.equal(start.status, 206);
    assert.equal(start.headers.get("content-type"), "video/webm");
    assert.equal(start.headers.get("content-range"), `bytes 0-99/${CLIP.length}`);
    assert.equal(start.headers.get("content-length"), "100");
    assert.deepEqual(Buffer.from(await start.arrayBuffer()), CLIP.subarray(0, 100));

    const end = await file("clip.webm", { range: "bytes=-10" });

    assert.equal(end.status, 206);
    assert.deepEqual(Buffer.from(await end.arrayBuffer()), CLIP.subarray(-10));

    const past = await file("clip.webm", { range: `bytes=${CLIP.length}-` });

    assert.equal(past.status, 416);
    assert.equal(past.headers.get("content-range"), `bytes */${CLIP.length}`);
    await past.arrayBuffer();

    const same = await file("clip.webm", { range: "bytes=10-19", "if-range": etag });

    assert.equal(same.status, 206);
    await same.arrayBuffer();
    const changed = await file("clip.webm", { range: "bytes=10-19", "if-range": '"other"' });

    assert.equal(changed.status, 200);
    assert.equal((await changed.arrayBuffer()).byteLength, CLIP.length);

    const unchanged = await file("clip.webm", { "if-none-match": etag });

    assert.equal(unchanged.status, 304);

    const fake = await file("fake.mp4");

    assert.equal(fake.status, 415);
    await fake.arrayBuffer();
});

test(
    "a player that stops reading part way, as it does on each seek, leaves no file open",
    { skip: process.platform === "linux" ? false : "counts open files in /proc" },
    async () => {
        const big = join(app.cwdOf(id), "big.webm");
        const held = () =>
            readdirSync("/proc/self/fd").filter((fd) => {
                try {
                    return readlinkSync(`/proc/self/fd/${fd}`) === big;
                } catch {
                    return false;
                }
            }).length;

        writeFileSync(big, Buffer.concat([CLIP, Buffer.alloc(16 * 1024 * 1024)]));

        for (let seek = 0; seek < 3; seek++) {
            const controller = new AbortController();
            const response = await fetch(
                `${base}/api/c/${id}/file?path=${encodeURIComponent("big.webm")}`,
                { headers: { ...auth(), range: "bytes=0-" }, signal: controller.signal },
            );

            assert.equal(response.status, 206);
            await response.body!.getReader().read();
            controller.abort();
        }

        await until(() => held() === 0, "the server to let go of the file", 5_000);
    },
);

test("the file viewer shows a video as one, to play", async () => {
    const view = await app.workspace.viewFile(id, owner(app), "clip.webm");

    assert.equal(view.kind, "video");
    assert.equal(view.size, CLIP.length);
});

test("an uploaded video is typed by its name when the browser sends no type", async () => {
    const uploaded = await fetch(`${base}/api/c/${id}/upload?name=movie.mov`, {
        method: "POST",
        headers: { ...auth(), "content-type": "" },
        body: CLIP,
    });

    assert.equal(uploaded.status, 200);
    assert.equal(((await uploaded.json()) as Attachment).mime, "video/quicktime");
});

test(
    "a video attached or shown in a reply plays in the chat, loading only its start until played",
    real,
    async () => {
        const uploaded = (await (
            await fetch(`${base}/api/c/${id}/upload?name=clip.webm`, {
                method: "POST",
                headers: { ...auth(), "content-type": "video/webm" },
                body: CLIP,
            })
        ).json()) as Attachment;

        await say(app, id, "show me the clip", [uploaded]);

        const browsers = new Browsers({
            dataDir: mkdtempSync(join(root, "video-ui-")),
            load: async () => undefined,
            save: () => {},
        });

        try {
            const page: BrowserPage = await browsers.open(1);

            await page.setViewport(VIEWPORTS.desktop);
            await page.navigate(`${base}/login?token=${encodeURIComponent(app.config.ownerToken)}`);
            await page.navigate(`${base}/s/${Number(id)}`);

            const shown = async () =>
                JSON.parse(
                    await page.evaluate(`
                    const each = (video) => ({
                        src: video.getAttribute("src"),
                        controls: video.controls,
                        preload: video.getAttribute("preload"),
                        playsinline: video.hasAttribute("playsinline"),
                        autoplay: video.autoplay,
                        paused: video.paused,
                        ready: video.readyState,
                        width: video.videoWidth,
                    });

                    return JSON.stringify({
                        attached: [...document.querySelectorAll(".prompt video")].map(each),
                        reply: [...document.querySelectorAll(".reply video")].map(each),
                    });
                `),
                ) as {
                    attached: Record<string, unknown>[];
                    reply: Record<string, unknown>[];
                };

            await until(
                async () => {
                    const seen = await shown();

                    return (
                        seen.attached[0]?.width === 64 &&
                        seen.reply.length > 0 &&
                        seen.reply[0]!.width === 64
                    );
                },
                "both videos, with their first frame's size known",
                30_000,
            );
            const seen = await shown();

            assert.equal(seen.attached.length, 1);
            assert.deepEqual(seen.attached[0], {
                src: `/api/c/${id}/file?path=${encodeURIComponent(uploaded.path)}#t=0.1`,
                controls: true,
                preload: "metadata",
                playsinline: true,
                autoplay: false,
                paused: true,
                ready: seen.attached[0]!.ready,
                width: 64,
            });
            assert.ok((seen.attached[0]!.ready as number) >= 1, "its metadata loaded");
            // The reply's own `<video autoplay>` is dropped; its `![demo](clip.webm)` plays, made by the app.
            assert.equal(seen.reply.length, 1);
            assert.deepEqual(
                { ...seen.reply[0], ready: undefined },
                {
                    src: `/api/c/${id}/file?path=clip.webm#t=0.1`,
                    controls: true,
                    preload: "metadata",
                    playsinline: true,
                    autoplay: false,
                    paused: true,
                    ready: undefined,
                    width: 64,
                },
            );
            assert.equal(
                await page.evaluate(
                    `return JSON.stringify(document.querySelector(".prompt .attachments") === null)`,
                ),
                "true",
                "the video is not also listed as a file",
            );
        } finally {
            await browsers.closeAll({ final: true });
        }
    },
);
