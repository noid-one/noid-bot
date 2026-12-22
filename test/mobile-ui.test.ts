import {
    type App,
    cleanUp,
    context,
    lastText,
    modelTexts,
    newSession,
    openApp,
    owner,
    root,
    say,
    scriptedModel,
    showSessions,
    until,
    work,
} from "./helpers.ts";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { join } from "node:path";
import { after, before, test } from "node:test";
import type { FauxResponseStep } from "@earendil-works/pi-ai";
import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import type { ConversationId } from "@earendil-works/pi-durable";
import { Browsers } from "../src/server/browser.ts";
import { findBrowser } from "../src/server/browser/discovery.ts";
import type { BrowserPage } from "../src/server/browser/page.ts";
import { VIEWPORTS } from "../src/server/browser/viewport.ts";
import { addActivity } from "../src/server/collab.ts";
import { ChatDoc } from "../src/server/docs.ts";
import { createHandler } from "../src/server/http.ts";

const chromium = findBrowser();
const real = {
    skip: chromium === undefined ? "no Chromium-based browser on this machine" : false,
} as const;

/** "ask me" makes Pi ask one question (`ask`); anything else is echoed. */
const route: FauxResponseStep = (request) => {
    if (lastText(request as never).text === "ask me") {
        const options = [
            { label: "Postgres", description: "One server" },
            { label: "SQLite", description: "A file" },
        ];
        const questions = [{ header: "Database", question: "Which database?", options }];

        return fauxAssistantMessage([fauxToolCall("ask", { questions })], {
            stopReason: "toolUse",
        });
    }

    return fauxAssistantMessage([fauxText(`echo: ${lastText(request as never).text}`)]);
};

let app: App;
let server: Server;
let browsers: Browsers;
let page: BrowserPage;
let base = "";
let first: ConversationId;

/** Run a script in the page and read back the JSON it returns. */
async function inPage<T>(script: string): Promise<T> {
    return JSON.parse(await page.evaluate(script)) as T;
}

type Where = {
    path: string;
    layers: number;
    sheet: string | null;
    files: boolean;
    file: string | null;
};

/** Where the app is: its address, how many layers its history entry stands for, and what is open. */
const where = () =>
    inPage<Where>(`
        const { store } = await import("/store.js");

        return JSON.stringify({
            path: location.pathname,
            layers: history.state?.pocket?.layers ?? 0,
            sheet: store.state.sheet?.type ?? null,
            files: document.querySelector(".files-tile:not(.leaving)") !== null,
            file: document.querySelector(".ft-view:not(.leaving) .ft-view-name")?.textContent ?? null,
        });
    `);

/** Wait until the app is where `expected` says, in the fields it names. */
async function reach(expected: Partial<Where>, what: string): Promise<void> {
    let last: Where | undefined;

    try {
        await until(async () => {
            last = await where();

            return Object.entries(expected).every(
                ([key, value]) => last![key as keyof Where] === value,
            );
        }, what);
    } catch {
        assert.fail(`${what}: the app is at ${JSON.stringify(last)}`);
    }
}

/** Back, as a phone's back gesture or button does it. */
const back = () => page.evaluate(`history.back()`);

const tap = async (selector: string) => {
    await until(
        async () =>
            (await inPage<boolean>(
                `return JSON.stringify(document.querySelector(${JSON.stringify(selector)}) !== null)`,
            )) === true,
        selector,
    );
    await page.evaluate(`document.querySelector(${JSON.stringify(selector)}).click()`);
};

const row = (id: ConversationId) => `.home-list .session-row[data-id="${id}"] .session`;

/** Open the Files tile from the places by the message box, where a phone keeps it while it is closed. */
async function openFiles(): Promise<void> {
    await tap(".composer-row .places-button");
    await reach({ sheet: "places" }, "the places");
    await tap('.place[data-place="files"]');
}

/** The session list, freshly loaded at phone size with no panel open: each test starts from here. */
async function fresh(): Promise<void> {
    await page.setViewport(VIEWPORTS.mobile);
    await page.evaluate(`
        for (const key of Object.keys(sessionStorage)) {
            if (/^pocket\.(files|browser)/.test(key)) {
                sessionStorage.removeItem(key);
            }
        }
    `);
    await page.navigate(`${base}/`);
    await showSessions(page);
    await until(
        async () =>
            (await inPage<boolean>(
                `return JSON.stringify(document.querySelector(${JSON.stringify(row(first))}) !== null)`,
            )) === true,
        "the session list",
        20_000,
    );
}

/** Go to a session from inside the app, as a peek tile or a subagent's link does. */
const goTo = (id: ConversationId) =>
    page.evaluate(`(await import("/store.js")).navigate(${Number(id)})`);

before(async () => {
    if (chromium === undefined) {
        return;
    }

    writeFileSync(join(work, "README.md"), "# Hello\n\nA file to read.\n");
    writeFileSync(join(work, "web.env"), "PORT=3000\nHOST=127.0.0.1\n");
    mkdirSync(join(work, "reports", "2026"), { recursive: true });
    writeFileSync(join(work, "reports", "2026", "summary.md"), "# Summary\n");
    app = await openApp(scriptedModel(route));
    server = createServer(
        createHandler({ app, listen: { host: "127.0.0.1", port: 0 }, restart: () => {} }),
    );
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    browsers = new Browsers({
        dataDir: mkdtempSync(join(root, "mobile-ui-")),
        load: async () => undefined,
        save: () => {},
    });
    first = await newSession(app);
    page = await browsers.open(1);
    await page.setViewport(VIEWPORTS.mobile);
    await page.navigate(`${base}/login?token=${encodeURIComponent(app.config.ownerToken)}`);
    await showSessions(page);
    await until(
        async () =>
            (await inPage<boolean>(
                `return JSON.stringify(document.querySelector(${JSON.stringify(row(first))}) !== null)`,
            )) === true,
        "the session list",
        20_000,
    );
});

after(async () => {
    await browsers?.closeAll({ final: true });
    server?.closeAllConnections();
    server?.close();
    await app?.close();
    cleanUp();
});

test("back closes the open file, then the Files tile, then leaves the session", real, async () => {
    await fresh();
    await tap(row(first));
    await reach({ path: `/s/${first}` }, "the session");
    await openFiles();
    await reach({ files: true, layers: 1 }, "the Files tile");
    await tap('.ft-row[data-path$="/README.md"]');
    await reach({ file: "README.md", layers: 2 }, "the file, over the tree");

    await back();
    await reach({ files: true, file: null, layers: 1 }, "back to the tree");
    await back();
    await reach({ files: false, layers: 0, path: `/s/${first}` }, "back to the conversation");
    await back();
    await reach({ path: "/" }, "back to the list");
});

test("local Markdown file links use the viewer", real, async () => {
    const linked = await newSession(app);

    await say(
        app,
        linked,
        [
            "[web.env](web.env)",
            "[Website](https://example.com/web.env)",
            "[Unsafe](javascript:alert%281%29)",
            '<a href="https://example.com" data-path="web.env">Forged</a>',
        ].join("\n\n"),
    );
    await fresh();
    await goTo(linked);
    await reach({ path: `/s/${linked}` }, "the reply with file links");
    await until(
        async () =>
            (await inPage<boolean>(
                `return JSON.stringify(document.querySelector('.reply .md a[data-path="web.env"]') !== null)`,
            )) === true,
        "the rendered links",
    );
    const links = await inPage<
        Record<string, { path: string | null; target: string | null; href: string | null }>
    >(`
        return JSON.stringify(Object.fromEntries(
            [...document.querySelectorAll(".reply .md a")].map((link) => [link.textContent, {
                path: link.getAttribute("data-path"),
                target: link.getAttribute("target"),
                href: link.getAttribute("href"),
            }]),
        ));
    `);

    assert.equal(links["web.env"]?.path, "web.env");
    assert.equal(links["web.env"]?.target, null, "local links stay in the app");

    for (const label of ["Website", "Unsafe", "Forged"]) {
        assert.equal(links[label]?.path, null, `${label} stays outside the file viewer`);
    }

    assert.equal(links.Unsafe?.href, null, "unsafe schemes are still stripped");
    await page.evaluate(`document.querySelector('.reply .md a[data-path="web.env"]').focus()`);
    await page.press("Enter");
    await reach({ sheet: "file", layers: 1 }, "the file opened by keyboard");
    await until(
        async () =>
            (await inPage<boolean>(
                `return JSON.stringify(document.querySelector(".file-viewer")?.textContent.includes("PORT=3000") === true)`,
            )) === true,
        "the environment file contents",
    );
});

test("a chat line counted again in place reaches an open tab, in its new place", real, async () => {
    const id = await newSession(app);
    const scheduler = { id: "pi", name: "Schedules" };
    const chat = async (change: (doc: Parameters<typeof addActivity>[0]) => void) =>
        app.harness.commit(async (tx) => {
            change(await tx.doc(ChatDoc, id));
        }, context);
    const shown = () =>
        inPage<string[]>(`
        const { store } = await import("/store.js");
        return JSON.stringify(store.state.chat.filter((message) => message.kind === "event").map((message) => message.text));
    `);

    await fresh();
    await goTo(id);
    await reach({ path: `/s/${id}` }, "the session");
    await chat((doc) => {
        addActivity(doc, scheduler, "skipped “alpha”: a limit.", 1);
        addActivity(doc, scheduler, "skipped “beta”: a limit.", 2);
    });
    await until(async () => (await shown()).length === 2, "both lines to show");
    // As a skip counts one again: its text changes, and it moves to the end.
    await chat(({ messages }) => {
        const [line] = messages.splice(-2, 1);

        line!.text = "skipped “alpha” 2 times: a limit.";
        line!.at = 3;
        messages.push(line!);
    });
    await until(
        async () =>
            (await shown()).join() === "skipped “beta”: a limit.,skipped “alpha” 2 times: a limit.",
        "the counted line, last",
    );

    // A new message from someone else still pops up, once; the lines said again do not.
    const notices = () =>
        inPage<string[]>(`
        const { store } = await import("/store.js");
        return JSON.stringify(store.state.notices.map((notice) => notice.message));
    `);
    const before = (await notices()).length;
    const gus = app.config.addUser("Gus", "guest").user;

    try {
        await app.collab.postChat(id, gus, { text: "hello there", requestId: "gus-1" });
        await until(
            async () => (await notices()).some((notice) => notice.includes("hello there")),
            "Gus's message to pop up",
        );
        await chat(({ messages }) => {
            messages.find((message) => message.text.startsWith("skipped “beta”"))!.at = 4;
        });
        await until(
            async () => (await shown()).at(-1) === "skipped “beta”: a limit.",
            "beta, last",
        );
        assert.equal((await notices()).length, before + 1, "one notice: Gus's message");
    } finally {
        app.config.removeUser(gus.id);
    }
});

test(
    "a folder path in inline code opens its entries in the viewer; a lone name or a command stays code",
    real,
    async () => {
        const id = await newSession(app);

        await say(
            app,
            id,
            "See `reports/2026/`, `../../reports/`, `/tmp/out/`, `ee/`, `npm run build/`, `s/foo/bar/`, `tr/a-z/A-Z/`, `/error/`, and `src/app.ts`.",
        );
        await fresh();
        await goTo(id);
        await reach({ path: `/s/${id}` }, "the reply with folder paths");
        await until(
            async () =>
                (await inPage<boolean>(
                    `return JSON.stringify(document.querySelector('.reply .md code[data-path="reports/2026/"]') !== null)`,
                )) === true,
            "the folder path to be marked",
        );
        const marked = await inPage<Record<string, string | null>>(`
        return JSON.stringify(Object.fromEntries(
            [...document.querySelectorAll(".reply .md code")].map((code) => [code.textContent, code.getAttribute("data-path")]),
        ));
    `);

        assert.deepEqual(marked, {
            "reports/2026/": "reports/2026/",
            "../../reports/": "../../reports/",
            "/tmp/out/": "/tmp/out/",
            "ee/": null,
            "npm run build/": null,
            "s/foo/bar/": null,
            "tr/a-z/A-Z/": null,
            "/error/": null,
            "src/app.ts": "src/app.ts",
        });
        await page.evaluate(
            `document.querySelector('.reply .md code[data-path="reports/2026/"]').click()`,
        );
        await reach({ sheet: "file", layers: 1 }, "the folder opened");
        await until(
            async () =>
                (await inPage<boolean>(
                    `return JSON.stringify(document.querySelector(".file-viewer")?.textContent.includes("summary.md") === true)`,
                )) === true,
            "the folder's entries",
        );
    },
);

test("completed replies show stored message times across providers", real, async () => {
    await fresh();
    await goTo(first);
    await until(
        () =>
            inPage<boolean>(`
                return JSON.stringify((await import("/store.js")).store.state.view.conversation?.id === ${first});
            `),
        "the session view",
    );
    const expected = await inPage<{ text: string; dateTime: string; title: string }[]>(`
        const { store } = await import("/store.js");
        const { fromServer } = await import("/seen.js");
        const today = new Date().setHours(10, 30, 0, 0);
        const earlier = new Date(2020, 0, 2, 10, 30).getTime();
        const entries = [
            { id: 900101, kind: "assistant", provider: "anthropic", stopReason: "stop", at: today,
                blocks: [{ type: "text", text: "Today's answer." }] },
            { id: 900102, kind: "assistant", provider: "openai", stopReason: "stop", at: earlier,
                blocks: [{ type: "text", text: "An older answer." }] },
            { id: 900103, kind: "assistant", provider: "google", stopReason: "stop",
                blocks: [{ type: "text", text: "An answer without a timestamp." }] },
            { id: 900104, kind: "assistant", provider: "anthropic", stopReason: "toolUse", at: today,
                blocks: [{ type: "text", text: "An intermediate step." }] },
            { id: 900105, kind: "assistant", provider: "custom", stopReason: "stop", at: today,
                blocks: [
                    { type: "text", text: "Before thinking." },
                    { type: "thinking", text: "Thinking." },
                    { type: "text", text: "After thinking." },
                ] },
        ];

        store.set({ view: { ...store.state.view,
            entries: new Map(entries.map(entry => [entry.id, entry])),
            order: entries.map(entry => entry.id),
        } });
        // The page draws the entries before the script returns: its evaluation is lost if it returns in the middle.
        await new Promise(r => setTimeout(r, 500));

        return JSON.stringify([today, earlier, today].map((at, index) => {
            const date = new Date(fromServer(at));
            const time = date.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });

            return {
                text: index === 1
                    ? date.toLocaleDateString([], { month: "short", day: "numeric" }) + " " + time
                    : time,
                dateTime: date.toISOString(),
                title: date.toLocaleString(),
            };
        }));
    `);

    for (const viewport of [VIEWPORTS.mobile, VIEWPORTS.desktop]) {
        await page.setViewport(viewport);
        await until(
            () =>
                inPage<boolean>(`
                    return JSON.stringify(document.querySelectorAll(".reply").length === 6);
                `),
            "completed and intermediate replies rendered",
        );
        const shown = await inPage<typeof expected>(`
            return JSON.stringify([...document.querySelectorAll(".reply time")].map(time => ({
                text: time.textContent,
                dateTime: time.dateTime,
                title: time.title,
            })));
        `);

        assert.deepEqual(shown, expected, "one timestamp per completed answer with a stored time");
        assert.equal(
            await inPage<boolean>(`
                return JSON.stringify([...document.querySelectorAll(".reply time")].every(time => {
                    const bounds = time.getBoundingClientRect();

                    return bounds.width > 0 && bounds.right <= innerWidth && getComputedStyle(time).opacity === "1";
                }));
            `),
            true,
            "timestamps remain visible without hovering and fit the viewport",
        );
    }
});

test(
    "on a phone, an invite lasts as long as chosen, and the one it replaces ends",
    real,
    async () => {
        const code = () =>
            inPage<string | null>(
                `return JSON.stringify(document.querySelector(".invite-code-value")?.textContent.replace(/\\s/g, "") ?? null)`,
            );
        const status = async (invite: string | null) =>
            (await fetch(`${base}/join/${invite}`)).status;

        await fresh();
        await page.evaluate(`(await import("/store.js")).openSheet({ type: "invite" })`);
        await until(async () => (await code()) !== null, "the first invite");
        const first = await code();

        await page.evaluate(
            `[...document.querySelectorAll(".sheet .segmented button")].find((each) => each.textContent.trim() === "1 week").click()`,
        );
        await until(async () => ![null, first].includes(await code()), "the week's invite");
        const week = await code();

        assert.equal(await status(week), 200);
        await until(async () => (await status(first)) === 410, "the 15 minutes' invite, ended");

        await tap('.sheet label.check input[type="checkbox"]');
        await until(async () => ![null, week].includes(await code()), "the owner's invite");
        await until(async () => (await status(week)) === 410, "the week's invite, ended");
        await tap('.sheet label.check input[type="checkbox"]');
        await until(async () => (await code()) !== null, "a guest's invite again");
        const steer = await code();

        // Not for a frame does the sheet show an invite made for other settings: View only shows no Steer invite.
        await page.evaluate(`
            window.frames = [];
            const watch = () => {
                const on = document.querySelector(".sheet .segmented .on")?.textContent.trim();
                const code = document.querySelector(".invite-code-value")?.textContent.replace(/\\s/g, "");

                window.frames.push([on, code ?? null]);

                if (window.frames.length < 60) {
                    requestAnimationFrame(watch);
                }
            };

            requestAnimationFrame(watch);
            [...document.querySelectorAll(".sheet .segmented button")].find((each) => each.textContent.trim() === "View only").click();
        `);
        await until(async () => ![null, steer].includes(await code()), "the view-only invite");
        const frames = await inPage<[string, string | null][]>(
            `return JSON.stringify(window.frames)`,
        );

        assert.ok(
            !frames.some(([on, shown]) => on === "View only" && shown === steer),
            "no frame shows the Steer invite under View only",
        );
        const viewOnly = await code();

        // New invite makes another and leaves the one before working; closing leaves the last one working.
        await tap(".sheet .button.wide:last-of-type");
        await until(async () => ![null, viewOnly].includes(await code()), "another invite");
        const another = await code();

        assert.equal(await status(viewOnly), 200, "the one before New invite still works");
        await back();
        await reach({ sheet: null, layers: 0 }, "closed");
        assert.equal(await status(another), 200, "the last one shown still works");
    },
);

/** A compacted view can keep recent entries whose ids also occur before its summary. */
async function compactedView(): Promise<void> {
    await fresh();
    await goTo(first);
    await until(
        async () =>
            await inPage<boolean>(`
                return JSON.stringify((await import("/store.js")).store.state.view.conversation?.id === ${first});
            `),
        "the session view",
    );
    await page.evaluate(`
        const { store, actions } = await import("/store.js");
        const retained = { id: 900001, kind: "user", text: "retained message", images: 0, at: Date.now() };
        const summary = { id: 900002, kind: "compaction", summary: "Earlier messages" };

        window.earlierEntries = [retained];
        actions.history = async () => window.earlierEntries;
        store.set({ view: { ...store.state.view,
            entries: new Map([[summary.id, summary], [retained.id, retained]]),
            order: [summary.id, retained.id],
        } });
    `);
    await until(
        async () =>
            await inPage<boolean>(`
                return JSON.stringify([...document.querySelectorAll(".transcript button")]
                    .some(each => each.textContent === "Show earlier messages"));
            `),
        "earlier history available",
    );
}

test("earlier history does not repeat a message kept after compaction", real, async () => {
    await compactedView();
    await page.evaluate(`
        [...document.querySelectorAll(".transcript button")]
            .find(each => each.textContent === "Show earlier messages").click();
    `);
    await until(
        async () =>
            await inPage<boolean>(
                `return JSON.stringify(document.querySelector(".history") !== null)`,
            ),
        "earlier history shown",
    );
    assert.equal(
        await inPage<number>(
            `return JSON.stringify(document.querySelectorAll("#entry-900001").length)`,
        ),
        1,
    );
});

test("a late earlier-history response stays out of another conversation", real, async () => {
    const other = await newSession(app);

    await compactedView();
    await page.evaluate(`
        (await import("/store.js")).actions.history = () => new Promise(resolve => window.finishHistory = resolve);
        [...document.querySelectorAll(".transcript button")]
            .find(each => each.textContent === "Show earlier messages").click();
    `);
    await goTo(other);
    await reach({ path: `/s/${other}` }, "the other conversation");
    await page.evaluate(`
        window.finishHistory(window.earlierEntries);
        await new Promise(resolve => requestAnimationFrame(resolve));
    `);
    assert.equal(
        await inPage<unknown>(
            `return JSON.stringify((await import("/store.js")).store.state.history)`,
        ),
        null,
    );
});

test(
    "a streamed update draws only the answer's last block, and not the session list",
    real,
    async () => {
        await fresh();
        await goTo(first);
        await reach({ path: `/s/${first}` }, "the session");
        await until(
            async () =>
                (await inPage<boolean>(
                    `return JSON.stringify((await import("/store.js")).store.state.view.conversation?.id === ${Number(first)})`,
                )) === true,
            "its view",
        );
        const drawn = await inPage<{
            kept: boolean;
            text: string;
            quiet: number;
            listed: number;
            image: string | null;
        }>(`
        const { h, options, render } = await import("preact");
        const { Markdown } = await import("/ui.js");
        const { store } = await import("/store.js");
        const settle = () => new Promise((resolve) => requestAnimationFrame(() => setTimeout(resolve)));
        const box = document.createElement("div");

        render(h(Markdown, { text: "First block.\\n\\n![x](a.png)\\n\\nSecond", cache: false }), box);
        const first = box.querySelector("p");

        render(h(Markdown, { text: "First block.\\n\\n![x](a.png)\\n\\nSecond, longer", cache: false }), box);
        let rows = 0;
        const diffed = options.diffed;

        let quiet;

        options.diffed = (vnode) => {
            rows += vnode.type?.name === "SessionRow" ? 1 : 0;
            diffed?.(vnode);
        };

        try {
            store.set((state) => ({ view: { ...state.view } }));
            await settle();
            quiet = rows;
            store.set((state) => ({ sessions: [...state.sessions] }));
            await settle();
        } finally {
            options.diffed = diffed;
        }

        return JSON.stringify({ kept: box.querySelector("p") === first, text: box.textContent, quiet, listed: rows, image: box.querySelector("img")?.getAttribute("src") ?? null });
    `);

        assert.ok(drawn.kept, "the first block stays as it was drawn");
        assert.match(drawn.text, /Second, longer/, "the last block grows");
        assert.match(drawn.image ?? "", /^\/api\//, "an image path points at the server");
        assert.equal(drawn.quiet, 0, "a new view leaves the session list alone");
        assert.ok(drawn.listed > 0, "a new session list draws it");
    },
);

test(
    "Refresh in Changes reads the diffs on screen again, even when the file list is the same",
    real,
    async () => {
        await fresh();

        const requests = await inPage<{ before: number; after: number }>(`
        const { store } = await import("/store.js");
        const { DiffReview } = await import("/diff.js");
        const { h, render } = await import("preact");
        const box = document.createElement("div");
        const fetched = window.fetch;
        let diffs = 0;

        window.fetch = async (url, ...args) => {
            if (String(url).endsWith("/changes")) {
                return new Response(JSON.stringify({ repo: { root: "/tmp", head: "abc" }, more: 0, piOnly: [],
                    files: [{ path: "a.txt", kind: "modified", version: "5:1", added: 1, removed: 1 }] }));
            }

            if (String(url).includes("/changes/diff?")) {
                diffs++;

                return new Response("diff --git a/a.txt b/a.txt\\n--- a/a.txt\\n+++ b/a.txt\\n@@ -1 +1 @@\\n-old\\n+new\\n");
            }

            return fetched(url, ...args);
        };
        document.body.append(box);
        store.set({ conversationId: ${Number(first)} });
        render(h(DiffReview, { active: false }), box);
        store.subscribe(() => render(h(DiffReview, { active: false }), box));
        await new Promise((resolve) => setTimeout(resolve, 1000));

        const before = diffs;

        box.querySelector('[aria-label="Refresh"]').click();
        await new Promise((resolve) => setTimeout(resolve, 700));
        window.fetch = fetched;

        return JSON.stringify({ before, after: diffs });
    `);

        assert.equal(requests.before, 1);
        assert.equal(requests.after, 2, "Refresh asks for the diff again");
    },
);

test("Pi's question shows its answers as buttons a thumb can tap", real, async () => {
    const id = await newSession(app);
    const heights = `return JSON.stringify([...document.querySelectorAll("button.ask-option")].map((b) => b.offsetHeight))`;

    await fresh();
    await goTo(id);
    await app.commands.submit(id, owner(app), { text: "ask me", requestId: "ask-ui" });
    await until(async () => (await inPage<number[]>(heights)).length === 2, "the answers", 20_000);
    assert.ok((await inPage<number[]>(heights)).every((height) => height >= 44));
    await page.evaluate(`document.querySelectorAll("button.ask-option")[1].click()`);
    await page.evaluate(`document.querySelector(".approval.ask button[type=submit]").click()`);
    await until(
        async () => (await modelTexts(app, id)).join().includes("Database: SQLite"),
        "the answer",
    );
});

test(
    "an answer half-typed to Pi's question stays through a switch and a reload, and goes once sent (pi-pocket b009fe46)",
    real,
    async () => {
        const id = await newSession(app);
        const other = await newSession(app);
        const OWN = ".approval.ask input.ask-other";
        const typed = () =>
            inPage<string | null>(
                `return JSON.stringify(document.querySelector(${JSON.stringify(OWN)})?.value ?? null)`,
            );

        await fresh();
        await goTo(id);
        await app.commands.submit(id, owner(app), { text: "ask me", requestId: "ask-kept-ui" });
        await until(async () => (await typed()) !== null, "the question", 20_000);
        await page.type({ selector: OWN }, "DuckDB, for now");

        // Away and back, then a reload: the words are still there.
        await goTo(other);
        await until(async () => (await typed()) === null, "the other session");
        await goTo(id);
        await until(async () => (await typed()) === "DuckDB, for now", "back with the answer");
        await page.navigate(`${base}/s/${Number(id)}`);
        await until(async () => (await typed()) === "DuckDB, for now", "after a reload", 20_000);

        await page.evaluate(`document.querySelector(".approval.ask button[type=submit]").click()`);
        await until(
            async () => (await modelTexts(app, id)).join().includes("DuckDB, for now"),
            "the answer",
        );
        await until(
            () =>
                inPage<boolean>(
                    `return JSON.stringify(localStorage.getItem("pocket.askAnswers.${Number(id)}") === null)`,
                ),
            "nothing kept once sent",
        );
    },
);

test("finishing streamed Markdown keeps a selection across unchanged blocks", real, async () => {
    await fresh();
    await goTo(first);
    const kept = await inPage<boolean[]>(`
        const { h, render } = await import("preact");
        const { Markdown } = await import("/ui.js");
        const box = document.body.appendChild(document.createElement("div"));
        const selection = getSelection();
        const draw = (text, cache, conversationId = 1) =>
            render(h(Markdown, { text, cache, conversationId }), box);
        const text = "Take the **ridge**.\\n\\nUse the *boardwalk*.\\n\\nReturn by";
        const results = [];
        for (const backwards of [false, true]) {
            draw(text, false);
            const start = box.querySelector("strong").firstChild;
            const end = box.querySelector("em").firstChild;
            const [anchor, focus] = backwards ? [end, start] : [start, end];
            selection.setBaseAndExtent(anchor, 1, focus, 3);
            const selected = selection.toString();
            draw(text + " noon.", true);
            results.push(selected.length > 0 && selection.toString() === selected &&
                selection.anchorNode === anchor && selection.focusNode === focus &&
                box.textContent.includes("noon."));
        }
        draw("See [map][link].", false);
        selection.selectAllChildren(box.querySelector("p"));
        draw("See [map][link].\\n\\n[link]: https://example.org/", true);
        results.push(box.querySelector("a")?.textContent === "map");
        draw(text, false);
        selection.selectAllChildren(box.querySelector("strong"));
        draw(text, true, 2);
        results.push(selection.isCollapsed && !box.querySelector(".md-part"));
        render(null, box);
        box.remove();
        return JSON.stringify(results);
    `);

    assert.deepEqual(kept, [true, true, true, true]);
});

test(
    "a view that gets shorter keeps following the end; a reader who scrolls up stops it",
    real,
    async () => {
        const id = await newSession(app);

        await say(app, id, Array.from({ length: 60 }, (_, n) => `line ${n}`).join("\n\n"));
        await fresh();
        await goTo(id);
        await until(
            async () =>
                (await inPage<number>(
                    `return JSON.stringify(document.querySelector(".scroller")?.scrollHeight ?? 0)`,
                )) > 1500,
            "the long reply",
        );
        const [shorter, up] = await inPage<[number, number]>(`
        const box = document.querySelector(".scroller");
        const gap = () => Math.round(box.scrollHeight - box.scrollTop - box.clientHeight);
        const frames = async (n) => { for (let i = 0; i < n; i++) await new Promise(requestAnimationFrame); };

        box.scrollTop = box.scrollHeight;
        await frames(3);
        // The keyboard opens: the view is shorter before the scroll event of the last follow arrives.
        box.style.flex = "none";
        box.style.height = "250px";
        box.dispatchEvent(new Event("scroll"));
        await frames(5);
        const shorter = gap();

        box.scrollTop -= 400;
        await frames(3);
        box.style.height = "200px";
        await frames(5);

        return JSON.stringify([shorter, gap()]);
    `);

        assert.ok(shorter < 60, `it followed: ${shorter} px from the end`);
        assert.ok(up > 300, `it stayed where the reader went: ${up} px from the end`);
    },
);
