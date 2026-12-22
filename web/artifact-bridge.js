// What an HTML artifact's page has of the app, as `pi`: the server puts this script before the page's own
// (`src/server/http/artifacts.ts`), in a frame with an origin of its own. It talks only with the viewer that opened it
// (`artifact-frame.js`), over a port it hands to it. In a tab of its own a page has nobody to talk to: it keeps its state
// while open, and sends nothing. From Pi Roam's widget frame and state bridge.
(() => {
    const SEND_MAX = 64 * 1024;
    const ERRORS = 20;
    const ERROR_MAX = 1000;
    const framed = window.parent !== window;
    const { port1: port, port2: theirs } = new MessageChannel();
    const post = (message) => framed && port.postMessage(message);
    const plain = (value) => JSON.parse(JSON.stringify(value));
    const isObject = (value) =>
        typeof value === "object" && value !== null && !Array.isArray(value);

    // ─── Errors ───────────────────────────────────────────────────────────────────

    const reported = new Set();

    const report = (...values) => {
        const text = values
            .filter(Boolean)
            .map((value) => {
                try {
                    return typeof value === "string"
                        ? value
                        : value instanceof Error
                          ? String(value.stack || value)
                          : JSON.stringify(value);
                } catch {
                    return String(value);
                }
            })
            .join(" ")
            .replaceAll(location.href, "page")
            .slice(0, ERROR_MAX);

        if (text !== "" && reported.size < ERRORS && !reported.has(text)) {
            reported.add(text);
            post({ kind: "error", text });
        }
    };

    const logError = console.error;

    console.error = (...values) => {
        report(...values);
        logError.apply(console, values);
    };

    addEventListener(
        "error",
        (event) => {
            if (event.target !== window && event.target instanceof Element) {
                report("Could not load", event.target.src || event.target.href);
            } else if (event.error instanceof Error) {
                report(event.error);
            } else {
                report(event.message, `${event.filename}:${event.lineno}:${event.colno}`);
            }
        },
        true,
    );
    addEventListener("unhandledrejection", (event) =>
        report("Unhandled rejection:", event.reason ?? "no reason"),
    );

    // ─── Sends ────────────────────────────────────────────────────────────────────

    // The viewer lets a page send only soon after a real tap or key in it, which it checks for itself.
    for (const type of ["click", "keydown", "pointerup"]) {
        addEventListener(type, (event) => event.isTrusted && post({ kind: "tap" }), true);
    }

    const waiting = new Map();
    let count = 0;

    /** Ask the viewer for something it answers, as a promise. */
    const ask = (message) =>
        new Promise((resolve, reject) => {
            const id = String(++count);

            waiting.set(id, { resolve, reject });
            post({ ...message, id });
        });

    const send = async (value) => {
        const json = JSON.stringify(value);

        if (json === undefined) {
            throw new Error("pi.send: the value is not JSON");
        }

        if (json.length > SEND_MAX) {
            throw new Error(`pi.send: ${json.length} characters of JSON, at most ${SEND_MAX}`);
        }

        if (!framed) {
            throw new Error("pi.send: open this page from its chat to send");
        }

        await ask({ kind: "send", json });
    };

    // ─── State ────────────────────────────────────────────────────────────────────

    /** The state the server has (none until it loaded), and its revision. */
    let server = framed ? undefined : {};
    let revision = -1;
    /** The state as the page shows it: the server's, with this page's own changes it does not have yet on top. */
    let shown = server;
    /** Those changes, oldest first: `{ ops, revision }`, the revision once the server said which one has them. */
    let changes = [];
    let showings = 0;
    const watchers = new Set();
    const loading = [];

    const applyOps = (state, ops) => {
        let next = plain(state);

        for (const [kind, path, value] of ops) {
            if (path.length === 0) {
                next = plain(value);

                continue;
            }

            const at = path.slice(0, -1).reduce((inner, part) => inner?.[part], next);

            // Someone took away what this changes: not drawn, and the server says whether it took it.
            if (!isObject(at)) {
                continue;
            }

            if (kind === "s") {
                at[path.at(-1)] = plain(value);
            } else {
                delete at[path.at(-1)];
            }
        }

        return next;
    };

    /** What turns one object into another, key by key, so changes to different keys never undo each other. */
    const difference = (before, after, path = []) => [
        ...Object.keys(before)
            .filter((part) => !Object.hasOwn(after, part))
            .map((part) => ["d", [...path, part]]),
        ...Object.entries(after).flatMap(([part, value]) => {
            const old = Object.hasOwn(before, part) ? before[part] : undefined;

            if (isObject(old) && isObject(value)) {
                return difference(old, value, [...path, part]);
            }

            return JSON.stringify(old) === JSON.stringify(value)
                ? []
                : [["s", [...path, part], value]];
        }),
    ];

    const pending = () => changes.filter((change) => change.revision === undefined).length;

    const tell = (watcher) => {
        try {
            watcher(plain(shown), { pending: pending() });
        } catch (error) {
            console.error(error);
        }
    };

    const show = () => {
        if (server === undefined) {
            return;
        }

        changes = changes.filter((change) => !(change.revision <= revision));
        shown = changes.reduce((state, change) => applyOps(state, change.ops), server);

        // A watcher that changes the state shows it again, to everyone: this older showing ends there.
        const showing = ++showings;

        for (const watcher of [...watchers]) {
            if (showing === showings) {
                tell(watcher);
            }
        }

        for (const resolve of loading.splice(0)) {
            resolve();
        }
    };

    const loaded = () =>
        shown === undefined ? new Promise((resolve) => loading.push(resolve)) : Promise.resolve();

    const change = async (edit) => {
        if (shown === undefined) {
            await loaded();
        }

        const draft = plain(shown);

        edit(draft);
        const ops = difference(shown, plain(draft));

        if (ops.length === 0) {
            return;
        }

        if (!framed) {
            server = applyOps(server, ops);
            show();

            return;
        }

        const made = { ops, revision: undefined };

        changes.push(made);
        const answered = ask({ kind: "change", ops });

        show();

        try {
            made.revision = (await answered).revision;
        } catch (error) {
            changes = changes.filter((each) => each !== made);

            throw error;
        } finally {
            show();
        }
    };

    const state = Object.freeze({
        get value() {
            return shown === undefined ? undefined : plain(shown);
        },
        get: async () => {
            await loaded();

            return plain(shown);
        },
        watch: (watcher) => {
            watchers.add(watcher);

            if (shown !== undefined) {
                tell(watcher);
            }

            return () => watchers.delete(watcher);
        },
        change,
    });

    port.onmessage = ({ data }) => {
        if (data.kind === "state" && data.revision >= revision) {
            server = data.value;
            revision = data.revision;
            show();
        } else if (data.kind === "answer") {
            const { resolve, reject } = waiting.get(data.id) ?? {};

            waiting.delete(data.id);

            if (data.error === undefined) {
                resolve?.(data);
            } else {
                reject?.(new Error(data.error));
            }
        }
    };

    // ─── Size ─────────────────────────────────────────────────────────────────────

    // How tall the page is, for a frame in a reply that fits it. "fills" says it grew by just what its frame did, as a page
    // sized by its frame (100vh and a margin) does each time (`useFitHeight`).
    let last = { frame: innerHeight, height: 0 };

    const measure = () => {
        const { body, documentElement: root } = document;

        if (body === null) {
            return;
        }

        // The root's box holds every margin in it; the body's own height, what runs out of it.
        const height = Math.ceil(Math.max(root.getBoundingClientRect().height, body.scrollHeight));

        // The same again, by another of its events: "fills" is about a change.
        if (innerHeight === last.frame && height === last.height) {
            return;
        }

        const grown = innerHeight - last.frame;
        const fills = grown > 0 && Math.abs(height - last.height - grown) <= 1;

        last = { frame: innerHeight, height };
        post({ kind: "size", height, fills });
    };

    if (framed) {
        const sizes = new ResizeObserver(measure);

        sizes.observe(document.documentElement);
        addEventListener("DOMContentLoaded", () => {
            sizes.observe(document.body);
            measure();
        });
        addEventListener("load", measure);
        addEventListener("resize", measure);
    }

    // ─── Links ────────────────────────────────────────────────────────────────────

    // A link opens a tab: the app keeps other sites out of its frames, so following one here would leave a broken page.
    addEventListener(
        "click",
        (event) => {
            const link = event.target.closest?.("a[href]");

            if (
                framed &&
                link &&
                /^https?:/i.test(link.getAttribute("href")) &&
                link.target === ""
            ) {
                link.target = "_blank";
                link.rel = "noopener";
            }
        },
        true,
    );

    // Configurable and writable: a page with a `const pi = Math.PI` of its own keeps it.
    Object.defineProperty(window, "pi", {
        value: Object.freeze({ send, state }),
        configurable: true,
        writable: true,
    });

    if (framed) {
        window.parent.postMessage({ type: "noid-page" }, "*", [theirs]);
    }
})();
