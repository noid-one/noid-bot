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

const NONE = { list: [], writing: null };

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
    const key = `pocket.draft.comments.${conversationId}.${id}`;
    const [kept, setKept] = useState(() => storedJSON(key) ?? NONE);
    const [selected, setSelected] = useState(null);
    const [sending, setSending] = useState(false);
    /** Goes up as a comment is written: its passage is not selected any more. */
    const [commented, setCommented] = useState(0);
    const fading = useRef(0);
    const { list, writing } = kept;
    const ready = writing !== null && writing.text.trim() !== "";
    const count = list.length + (ready ? 1 : 0);

    const keep = (next) => {
        setKept(next);
        storeJSON(key, next.list.length === 0 && next.writing === null ? null : next);
    };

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
        keep({ list, writing: { ...selected, version, text: "" } });
        setCommented(commented + 1);
    };

    const add = () => ready && keep({ list: all(), writing: null });

    const send = async () => {
        const comments = all();
        // The same comments again, after an answer that got lost, go once: a change to them is another send.
        const requestId = kept.requestId ?? uid();

        keep({ list: comments, writing: null, requestId });
        setSending(true);

        try {
            await api(`c/${conversationId}/artifacts/${encodeURIComponent(id)}/comments`, {
                comments: comments.map(({ version: on, quote, text }) => ({
                    version: on,
                    quote,
                    text,
                })),
                requestId,
            });
            keep(NONE);

            if (covering) {
                notify("info", "Sent to the chat.");
            }
        } catch (error) {
            notify("error", error.message);
        } finally {
            setSending(false);
        }
    };

    const onKeyDown = (event) => {
        if (event.key === "Enter" && (event.ctrlKey || event.metaKey) && ready) {
            event.preventDefault();
            void send();
        } else if (event.key === "Escape") {
            event.stopPropagation();
            keep({ list, writing: null });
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
                                    onClick=${() => keep({ list: list.filter((_, at) => at !== index), writing })}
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
                            onInput=${(event) => keep({ list, writing: { ...writing, text: event.currentTarget.value } })}
                            onKeyDown=${onKeyDown}
                        ></textarea>
                    </div>`
                }
                <div class="comment-actions">
                    ${
                        writing !== null
                            ? html`<button class="button small" onClick=${() => keep({ list, writing: null })}>Cancel</button>
                                  <button class="button small" disabled=${!ready} onClick=${add}>Add another</button>`
                            : selected !== null
                              ? html`<span class="comment-passage muted small">“${selected.quote}”</span>
                                    <button class="button small" disabled=${sending} onClick=${start}>Comment</button>`
                              : html`<span class="comment-passage muted small">Select text to comment on it</span>
                                    ${list.length > 0 && html`<button class="button small" disabled=${sending} onClick=${() => keep(NONE)}>Clear</button>`}`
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
