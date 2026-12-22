// An artifact's page in its sandboxed frame, and what it may ask of the app (`pi`, `artifact-bridge.js`): send a value to
// the chat, read and change its state, and report its errors. The page only ever asks: which artifact it is, who uses it,
// and whether they may are this side's and the server's.
import { useEffect, useLayoutEffect, useRef } from "preact/hooks";
import { api, notify, store, uid } from "./store.js";
import { html } from "./ui.js";

/** How long after a tap in the page it may still send: time for what it does first, such as a request. */
const TAP_MS = 60_000;
/** How long errors are gathered before they go to the server: a page that breaks has several at once. */
const ERRORS_MS = 500;

/**
 * A version of an artifact in its frame. `hidden` says the chat is not in view beside it, so a send says it went. Give it a
 * key that changes with what it shows: each page has its own port.
 */
export function ArtifactFrame({ conversationId, artifact, version, address, title, covering }) {
    const ref = useRef(null);
    const port = useRef(null);
    const shows = useRef({});
    const bridged = artifact?.type === "html";
    const revision = artifact?.state ?? 0;
    const at = `c/${conversationId}/artifacts/${encodeURIComponent(artifact?.id ?? "")}`;

    shows.current = { at, version, covering };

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
        let tapped = 0;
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

        /** Someone tapped or typed just now, as the browser itself says: a page cannot make that up. */
        const active = () => navigator.userActivation?.isActive !== false;

        const hear = (from, data) => {
            const { at: path, version: shown } = shows.current;

            if (data.kind === "tap" && active()) {
                tapped = Date.now();
            } else if (data.kind === "error" && typeof data.text === "string") {
                errors.push(data.text);
                timer ||= setTimeout(reportErrors, ERRORS_MS);
            } else if (data.kind === "change") {
                void answer(from, data.id, () => api(`${path}/state`, { ops: data.ops }));
            } else if (data.kind === "send") {
                void answer(from, data.id, async () => {
                    // A page that sends by itself, each time Pi answers with a new version of it, would never end.
                    if (Date.now() - tapped > TAP_MS) {
                        throw new Error("pi.send: call it from a tap or a key press in the page");
                    }

                    await api(`${path}/send`, {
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
            tapped = 0;
            port.current = opened;
            opened.onmessage = ({ data }) => hear(opened, data);
            void refresh(opened);
        };

        addEventListener("message", onMessage);

        return () => {
            removeEventListener("message", onMessage);
            port.current?.close();
            port.current = null;

            if (timer !== 0) {
                clearTimeout(timer);
                reportErrors();
            }
        };
    }, []);

    // Changed by another tab, or by Pi; or this page's own change arrived.
    useEffect(() => {
        if (bridged) {
            void refresh();
        }
    }, [revision, store.state.connection]);

    return html`<iframe
        ref=${ref}
        src=${address}
        sandbox="allow-scripts allow-forms allow-modals allow-popups allow-pointer-lock allow-downloads"
        allow="fullscreen; clipboard-write; accelerometer; gyroscope"
        title=${title}
    ></iframe>`;
}
