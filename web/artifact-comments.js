// Comments on a Markdown artifact, as Pi Roam's documents have them: select a passage in the page, write what you say about
// it under the page, and send several at once to the chat. Comments not sent yet stay on this device. The page only says
// what is selected (`document-bridge.js`); the words are typed here, so they are their person's own.
import { useEffect, useLayoutEffect, useRef, useState } from "preact/hooks";
import { SANDBOX } from "./artifact-frame.js";
import { keepFocus } from "./page-touch.js";
import { api, canSteer, notify, storedJSON, storeJSON, uid } from "./store.js";
import { html, Icon } from "./ui.js";

/** The longest comment, as the server takes it (`sentComments`). */
const COMMENT_MAX = 4_000;
/** How long a selection stays after it went: on a phone, the tap on Comment takes it away first. */
const LINGER_MS = 400;

/** The most comments one send carries, as the server takes them (`sentComments`). */
const COMMENTS = 50;
const NONE = { list: [], writing: null };
const KEYS = "pocket.draft.comments.";

// ─── Comments not sent yet ────────────────────────────────────────────────────────

// One copy for this tab, whichever panel shows it, and for the others through storage: a panel with a copy of its own would
// go on offering what another sent.
const kept = new Map();
/** Those on their way, by the same key. */
const going = new Set();
const watchers = new Set();
const redraw = () => watchers.forEach((watcher) => watcher((n) => n + 1));

const read = (key) => {
    if (!kept.has(key)) {
        kept.set(key, storedJSON(key) ?? NONE);
    }

    return kept.get(key);
};

const keep = (key, next) => {
    kept.set(key, next);
    storeJSON(key, next.list.length === 0 && next.writing === null ? null : next);
    redraw();
};

addEventListener("storage", ({ key }) => {
    if (key === null) {
        kept.clear();
        redraw();
    } else if (key.startsWith(KEYS)) {
        kept.delete(key);
        redraw();
    }
});

/** Send `comments` of `key` as one message, and take them off those kept once they went. */
async function deliver(key, path, comments, covering) {
    const plain = comments.map(({ version, quote, text }) => ({ version, quote, text }));
    // The same comments again, after an answer that got lost, go once: a change to them is another send.
    const requestId = read(key).requestId ?? uid();

    going.add(key);
    keep(key, { list: comments, writing: null, requestId });

    try {
        await api(path, { comments: plain, requestId });
        const sent = new Set(comments.map((each) => JSON.stringify(each)));
        const now = read(key);

        // Another tab may have added to them, or taken some away, meanwhile.
        keep(key, {
            list: now.list.filter((each) => !sent.has(JSON.stringify(each))),
            writing: now.writing,
        });

        if (covering) {
            notify("info", "Sent to the chat.");
        }
    } catch (error) {
        notify("error", error.message);
    } finally {
        going.delete(key);
        redraw();
    }
}

// ─── The page ─────────────────────────────────────────────────────────────────────

/**
 * The page in its frame: `onSelect` hears of the passage selected in it (null: none), and `marks` are highlighted. A
 * change of `commented` takes the selection away.
 */
function DocumentFrame({ address, title, marks, commented, onSelect }) {
    const ref = useRef(null);
    const port = useRef(null);
    const latest = useRef({});

    latest.current = { marks, onSelect };

    // Listening before the frame can load: its page says it is there only once.
    useLayoutEffect(() => {
        const hear = ({ data }) => {
            if (data.kind === "selected") {
                const { quote, start, end } = data;

                latest.current.onSelect(
                    typeof quote === "string" && quote !== "" ? { quote, start, end } : null,
                );
            }
        };

        const onMessage = (event) => {
            if (
                event.source !== ref.current?.contentWindow ||
                event.data?.type !== "noid-page" ||
                event.ports.length !== 1
            ) {
                return;
            }

            port.current?.close();
            [port.current] = event.ports;
            port.current.onmessage = hear;
            port.current.postMessage({ kind: "marks", marks: latest.current.marks });
        };

        addEventListener("message", onMessage);
        const release = keepFocus(ref.current);

        return () => {
            release();
            removeEventListener("message", onMessage);
            port.current?.close();
            latest.current.onSelect(null);
        };
    }, []);

    useEffect(() => {
        port.current?.postMessage({ kind: "marks", marks });
    }, [JSON.stringify(marks)]);
    useEffect(() => {
        port.current?.postMessage({ kind: "unselect" });
    }, [commented]);

    return html`<iframe ref=${ref} src=${address} sandbox=${SANDBOX} allow="fullscreen; clipboard-write" title=${title}></iframe>`;
}

/**
 * A version of a Markdown artifact, and the comments on it: those not sent yet keep the version they were made on.
 * `frameKey` changes with what the frame shows; `covering` says the chat is not in view beside it, so a send says it went.
 */
export function CommentedDocument({
    conversationId,
    id,
    version,
    address,
    title,
    covering,
    frameKey,
}) {
    const key = `${KEYS}${conversationId}.${id}`;
    const [, draw] = useState(0);
    const [selected, setSelected] = useState(null);
    /** Goes up as a comment is written: its passage is not selected any more. */
    const [commented, setCommented] = useState(0);
    const fading = useRef(0);
    const { list, writing } = read(key);
    const sending = going.has(key);
    const full = list.length >= COMMENTS;
    const ready = writing !== null && writing.text.trim() !== "";
    const count = list.length + (ready ? 1 : 0);

    const change = (next) => keep(key, next);

    useEffect(() => {
        watchers.add(draw);

        return () => watchers.delete(draw);
    }, []);

    const onSelect = (passage) => {
        clearTimeout(fading.current);

        if (passage === null) {
            fading.current = setTimeout(() => setSelected(null), LINGER_MS);
        } else {
            setSelected(passage);
        }
    };

    const all = () => (ready ? [...list, { ...writing, text: writing.text.trim() }] : list);

    const start = () => {
        change({ list, writing: { ...selected, version, text: "" } });
        setCommented(commented + 1);
    };

    const add = () => ready && change({ list: all(), writing: null });

    const send = () =>
        deliver(
            key,
            `c/${conversationId}/artifacts/${encodeURIComponent(id)}/comments`,
            all(),
            covering,
        );

    const onKeyDown = (event) => {
        if (event.key === "Enter" && (event.ctrlKey || event.metaKey) && ready) {
            event.preventDefault();
            void send();
        } else if (event.key === "Escape") {
            event.stopPropagation();
            change({ list, writing: null });
        }
    };

    const marks = [...list, ...(writing === null ? [] : [writing])]
        .filter((each) => each.version === version)
        .map(({ start: from, end }) => ({ start: from, end }));
    const sendLabel = sending ? "Sending…" : count > 1 ? `Send ${count} comments` : "Send";

    return html`<${DocumentFrame}
            key=${frameKey}
            address=${address}
            title=${title}
            marks=${marks}
            commented=${commented}
            onSelect=${onSelect}
        />
        ${
            canSteer() &&
            html`<div class="comments" data-part="artifact-comments">
                ${
                    list.length > 0 &&
                    html`<ul class="comment-list">
                        ${list.map(
                            (comment, index) => html`<li>
                                <div class="comment-said">
                                    <blockquote>${comment.quote}</blockquote>
                                    <p>${comment.text}</p>
                                    ${comment.version !== version && html`<span class="muted small">On version ${comment.version}</span>`}
                                </div>
                                <button
                                    class="icon-button"
                                    aria-label="Remove this comment"
                                    disabled=${sending}
                                    onClick=${() => change({ list: list.filter((_, at) => at !== index), writing })}
                                >
                                    <${Icon} name="close" size=${14} />
                                </button>
                            </li>`,
                        )}
                    </ul>`
                }
                ${
                    writing !== null &&
                    html`<div class="comment-form">
                        <blockquote>${writing.quote}</blockquote>
                        <textarea
                            aria-label="Your comment"
                            placeholder="Your comment"
                            rows="3"
                            maxlength=${COMMENT_MAX}
                            value=${writing.text}
                            ref=${(box) => box && !box.dataset.shown && ((box.dataset.shown = "1"), box.focus())}
                            onInput=${(event) => change({ list, writing: { ...writing, text: event.currentTarget.value } })}
                            onKeyDown=${onKeyDown}
                        ></textarea>
                    </div>`
                }
                <div class="comment-actions">
                    ${
                        writing !== null
                            ? html`<button class="button small" onClick=${() => change({ list, writing: null })}>Cancel</button>
                                  <button class="button small" disabled=${!ready} onClick=${add}>Add another</button>`
                            : selected !== null
                              ? html`<span class="comment-passage muted small">“${selected.quote}”</span>
                                    <button class="button small" disabled=${sending || full} title=${full ? `Send these first: ${COMMENTS} go at once` : undefined} onClick=${start}>Comment</button>`
                              : html`<span class="comment-passage muted small">Select text to comment on it</span>
                                    ${list.length > 0 && html`<button class="button small" disabled=${sending} onClick=${() => change(NONE)}>Clear</button>`}`
                    }
                    ${
                        (writing !== null || list.length > 0) &&
                        html`<button class="button small primary" disabled=${sending || count === 0} onClick=${send}>
                            ${sendLabel}
                        </button>`
                    }
                </div>
            </div>`
        }`;
}
