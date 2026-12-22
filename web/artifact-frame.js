// An artifact's page in its sandboxed frame, and what it may ask of the app (`pi`, `artifact-bridge.js`): send a value to
// the chat, read and change its state, and report its errors. The page only ever asks: which artifact it is, who uses it,
// and whether they may are this side's and the server's.
import { useEffect, useLayoutEffect, useRef } from "preact/hooks";
import { keepFocus, pageTouched } from "./page-touch.js";
import { MAX_HEIGHT, MIN_HEIGHT, useFitHeight } from "./run-frame.js";
import { api, notify, store, uid } from "./store.js";
import { html } from "./ui.js";

/**
 * What an artifact's page may do in its frame: run, but with an origin of its own, away from the app. A tab it opens is one
 * like any other, as from a link in a reply: a site in the sandbox too would have no sign-in or storage of its own.
 */
export const SANDBOX =
    "allow-scripts allow-forms allow-modals allow-popups allow-popups-to-escape-sandbox allow-pointer-lock allow-downloads";
/** How tall each page in a reply was, by address: shown again, it takes its place at once. */
const heights = new Map();
/** How long after a tap in the page it may still send: time for what it does first, such as a request. */
const TAP_MS = 60_000;
/** How long errors are gathered before they go to the server: a page that breaks has several at once. */
const ERRORS_MS = 500;
/** The most changes one request carries, as the server takes them (`stateOps`). */
const OPS = 1_000;
/** How long one request may take: a lost one would hold up all after it. */
const REQUEST_MS = 30_000;

const ask = (path, body) =>
    api(path, body, { signal: AbortSignal.timeout(REQUEST_MS) }).catch((error) => {
        throw error.name === "TimeoutError"
            ? new Error("The server did not answer in time")
            : error;
    });

/**
 * What a page asks of the server, one request at a time and in order: over a phone's network two at once can arrive
 * either way round, and an older value would win. Changes that wait go together, so a slider keeps up; when those are
 * refused, each goes alone, so only the bad one is.
 */
function inOrder() {
    const waiting = [];
    let running = false;

    const settle = async (jobs, request) => {
        try {
            const answer = await request();

            for (const job of jobs) {
                job.resolve(answer);
            }
        } catch (error) {
            if (jobs.length === 1) {
                jobs[0].reject(error);

                return;
            }

            for (const job of jobs) {
                await settle([job], job.request);
            }
        }
    };

    const run = async () => {
        running = true;

        while (waiting.length > 0) {
            const jobs = [waiting.shift()];
            const { path } = jobs[0];
            let { ops } = jobs[0];

            while (
                ops !== undefined &&
                waiting[0]?.path === path &&
                waiting[0].ops !== undefined &&
                ops.length + waiting[0].ops.length <= OPS
            ) {
                ops = [...ops, ...waiting[0].ops];
                jobs.push(waiting.shift());
            }

            await settle(jobs, jobs.length === 1 ? jobs[0].request : () => ask(path, { ops }));
        }

        running = false;
    };

    const add = (job) =>
        new Promise((resolve, reject) => {
            waiting.push({ ...job, resolve, reject });

            if (!running) {
                void run();
            }
        });

    return {
        change: (path, ops) => add({ path, ops, request: () => ask(path, { ops }) }),
        send: (path, body) => add({ request: () => ask(path, body) }),
    };
}

/**
 * A version of an artifact in its frame. `covering` says the chat is not in view beside it, so a send says it went;
 * `fit`, that the frame is as tall as its page (up to a limit), as in a reply. Give it a key that changes with what it
 * shows: each page has its own port.
 */
export function ArtifactFrame({
    conversationId,
    artifact,
    version,
    address,
    title,
    covering = false,
    fit = false,
}) {
    const [height, fitHeight, resetFit] = useFitHeight(
        heights.get(address) ?? MIN_HEIGHT * 3,
        MIN_HEIGHT,
        MAX_HEIGHT,
    );
    const ref = useRef(null);
    const port = useRef(null);
    const shows = useRef({});
    const asks = useRef(null);
    const bridged = artifact?.type === "html";
    const revision = artifact?.state ?? 0;
    const at = `c/${conversationId}/artifacts/${encodeURIComponent(artifact?.id ?? "")}`;

    shows.current = { at, version, covering };
    asks.current ??= inOrder();

    /** The state as the server has it now, to the page. */
    const refresh = async (to = port.current) => {
        const state = await api(`${shows.current.at}/state`).catch(() => undefined);

        if (state !== undefined) {
            to?.postMessage({ kind: "state", value: state.value, revision: state.revision });
        }
    };

    // Listening before the frame can load: its page says it is there only once.
    useLayoutEffect(() => {
        if (!bridged) {
            return undefined;
        }

        // Of the page now in the frame: one that loads itself again counts its sends from the start.
        let opening = "";
        let tapped = -Infinity;
        let claimed = -Infinity;
        let checking;
        let errors = [];
        let timer = 0;

        const reportErrors = () => {
            const texts = errors.splice(0);

            timer = 0;
            api(`${shows.current.at}/errors`, { version: shows.current.version, texts }).catch(
                () => {},
            );
        };

        const answer = async (to, id, run) => {
            try {
                to.postMessage({ kind: "answer", id, ...(await run()) });
            } catch (error) {
                to.postMessage({ kind: "answer", id, error: error.message });
            }
        };

        /** The page says it was tapped: believed once it is sure, and a send waits for that. */
        const checkTap = async () => {
            const page = opening;

            for (;;) {
                const at = claimed;
                const real = await pageTouched();

                if (page !== opening) {
                    return;
                }

                // Another tap may have come while the app was touched in between.
                if (real || claimed === at) {
                    tapped = real ? at : tapped;
                    checking = undefined;

                    return;
                }
            }
        };

        const hear = (from, data) => {
            const { at: path, version: shown } = shows.current;

            if (data.kind === "size" && fit && Number.isFinite(data.height)) {
                fitHeight(data.height, data.fills === true);
            } else if (data.kind === "tap") {
                claimed = Date.now();
                checking ??= checkTap();
            } else if (data.kind === "error" && typeof data.text === "string") {
                errors.push(data.text);
                timer ||= setTimeout(reportErrors, ERRORS_MS);
            } else if (data.kind === "change") {
                void answer(from, data.id, () => asks.current.change(`${path}/state`, data.ops));
            } else if (data.kind === "send") {
                void answer(from, data.id, async () => {
                    if (Date.now() - tapped > TAP_MS) {
                        await checking;
                    }

                    // A page that sends by itself, each time Pi answers with a new version of it, would never end.
                    if (Date.now() - tapped > TAP_MS) {
                        throw new Error("pi.send: call it from a tap or a key press in the page");
                    }

                    await asks.current.send(`${path}/send`, {
                        version: shown,
                        json: data.json,
                        requestId: `${opening}-${data.id}`,
                    });

                    if (shows.current.covering) {
                        notify("info", "Sent to the chat.");
                    }

                    return {};
                });
            }
        };

        // Only the artifact's own page is ever in the frame: the app's policy (`frame-src 'self'`, `http/assets.ts`) keeps
        // other sites out of it, and what a page asks for itself comes without a sign-in.
        const onMessage = (event) => {
            if (
                event.source !== ref.current?.contentWindow ||
                event.data?.type !== "noid-page" ||
                event.ports.length !== 1
            ) {
                return;
            }

            // A page that loads itself again comes with a new port.
            port.current?.close();
            const [opened] = event.ports;

            opening = uid();
            tapped = -Infinity;
            checking = undefined;
            port.current = opened;
            resetFit();
            opened.onmessage = ({ data }) => hear(opened, data);
            void refresh(opened);
        };

        addEventListener("message", onMessage);
        const release = keepFocus(ref.current);

        return () => {
            release();
            removeEventListener("message", onMessage);
            port.current?.close();
            port.current = null;

            if (timer !== 0) {
                clearTimeout(timer);
                reportErrors();
            }
        };
    }, []);

    useLayoutEffect(() => {
        if (fit) {
            heights.set(address, height);
            document.dispatchEvent(new Event("pocket:fitted"));
        }
    }, [height]);

    // Changed by another tab, or by Pi; or this page's own change arrived.
    useEffect(() => {
        if (bridged) {
            void refresh();
        }
    }, [revision, store.state.connection]);

    return html`<iframe
        ref=${ref}
        src=${address}
        sandbox=${SANDBOX}
        allow="fullscreen; clipboard-write; accelerometer; gyroscope"
        title=${title}
        loading=${fit ? "lazy" : undefined}
        style=${fit ? `height:${height}px` : undefined}
    ></iframe>`;
}
