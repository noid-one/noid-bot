// An artifact beside the chat on wide screens, in the Files tile's place, as Pi Roam shows a widget beside its transcript;
// on narrow ones the viewer covers the screen (`sheets/viewers.js`). Both draw `ArtifactView`: a bar with the version, what
// went wrong in it, and the page's frame.
import { useState } from "preact/hooks";
import { CommentedDocument } from "./artifact-comments.js";
import { ArtifactFrame } from "./artifact-frame.js";
import { closePeople, closeSheet, filesShown, openSheet, panelsBeside, store } from "./store.js";
import { browserAvailable } from "./browser.js";
import { Splitter } from "./splitter.js";
import { modeOf, paletteOf, themeVars } from "./theme.js";
import { html, Icon } from "./ui.js";

const OPEN_KEY = "noid.artifact";
const WIDTH_KEY = "noid.artifactWidth";

const savedWidth = Number(localStorage.getItem(WIDTH_KEY));

if (savedWidth > 0) {
    document.documentElement.style.setProperty("--artifact-w", `${savedWidth}px`);
}

/** Whether this browser tab shows an artifact beside the chat now: `{ conversationId, id, version }`, or null. */
export function artifactShown(state = store.state) {
    const open = state.artifactOpen;

    return open !== null &&
        open.conversationId === state.conversationId &&
        !state.missing &&
        panelsBeside() &&
        !(state.browserOpen && browserAvailable()) &&
        !filesShown(state)
        ? open
        : null;
}

function setOpen(open) {
    if (open === null) {
        sessionStorage.removeItem(OPEN_KEY);

        // Its active border goes to the conversation, not nowhere.
        if (document.documentElement.dataset.focus === "artifact-panel") {
            document.documentElement.dataset.focus = "pane";
        }
    } else {
        sessionStorage.setItem(OPEN_KEY, JSON.stringify(open));
    }

    store.set({ artifactOpen: open });
}

/**
 * Open an artifact of this conversation: beside the chat where there is room, else over it. The newest version (or no
 * version) keeps to the newest as more come; an older one stays.
 */
export function openArtifact(id, version) {
    const { view, conversationId } = store.state;
    const newest = view.artifacts.find((each) => each.id === id)?.versions.at(-1)?.version;
    const older = version === newest ? undefined : version;

    if (!panelsBeside()) {
        openSheet({ type: "viewer", id, version: older });

        return;
    }

    sessionStorage.removeItem("pocket.browser");
    sessionStorage.removeItem("pocket.files");
    closePeople();
    closeSheet();
    store.set({ browserOpen: false, filesOpen: false, drawer: false });
    setOpen({ conversationId, id, version: older });
}

/** Pi shows an artifact (`artifact` with `open`): beside the chat, unless another panel is there already. */
export function showArtifact({ conversationId, id }) {
    const { state } = store;
    const taken = (state.browserOpen && browserAvailable()) || filesShown(state);

    if (conversationId === state.conversationId && panelsBeside() && !taken) {
        setOpen({ conversationId, id });
    }
}

/**
 * The app's theme for a Markdown artifact's page, in its address: in its sandbox, the page cannot see the app's look,
 * and would otherwise take the browser's light or dark (`src/server/http/artifacts.ts`).
 */
function themeQuery() {
    const palette = paletteOf();
    const vars = themeVars(palette);
    const hex = (name) => vars[name].replace(/^#/, "");

    return `?${new URLSearchParams({
        mode: modeOf(palette),
        bg: hex("--o-bg"),
        fg: hex("--o-fg"),
        text: hex("--o-fg-bright"),
        accent: hex("--o-accent"),
        code: hex("--o-bg-dark"),
    })}`;
}

/** Where a version of an artifact is served as its own page. */
export const addressOf = (conversationId, id, version, type) =>
    `/a/${conversationId}/${encodeURIComponent(id)}/${version ?? "latest"}${type === "markdown" ? themeQuery() : ""}`;

/**
 * An artifact's bar and page. Without a `version` it shows the newest, and follows it; `onPick` hears of another chosen in
 * the bar.
 */
export function ArtifactView({ id, version, covering = false, onPick, onClose }) {
    const { view, conversationId } = store.state;
    const artifact = view.artifacts.find((each) => each.id === id);
    const [nonce, setNonce] = useState(0);
    const [listed, setListed] = useState(false);
    const latest = artifact?.versions.at(-1);
    const shown = version ?? latest?.version;
    const errors = shown === latest?.version ? (latest?.errors ?? []) : [];
    const address = addressOf(conversationId, id, shown, artifact?.type);
    const frameKey = `${address}#${nonce}`;
    const pick = (next) => onPick(next === latest.version ? undefined : next);

    return html`<header class="viewer-head">
            <div class="viewer-title">
                <strong>${artifact?.title ?? id}</strong>
                <span class="muted small">
                    ${artifact?.type ?? ""} · version ${shown}
                    ${latest && shown !== latest.version ? html` · <button class="link" onClick=${() => onPick(undefined)}>latest is v${latest.version}</button>` : ""}
                    ${errors.length > 0 ? html` · <button class="link warn" aria-expanded=${listed} onClick=${() => setListed(!listed)}>${errors.length === 1 ? "1 error" : `${errors.length} errors`}</button>` : ""}
                </span>
            </div>
            ${
                artifact?.versions.length > 1 &&
                html`<select
                    aria-label="Version"
                    value=${shown}
                    onChange=${(event) => pick(Number(event.currentTarget.value))}
                >
                    ${[...artifact.versions]
                        .reverse()
                        .map(
                            (each) => html`<option value=${each.version}>v${each.version}</option>`,
                        )}
                </select>`
            }
            <button
                class="icon-button"
                title="Reload"
                aria-label="Reload"
                onClick=${() => setNonce(nonce + 1)}
            >
                ↻
            </button>
            <a class="button small" href=${address} target="_blank" rel="noopener">Open tab</a>
            <button class="icon-button" onClick=${onClose} aria-label="Close">
                <${Icon} name="close" />
            </button>
        </header>
        ${
            listed &&
            errors.length > 0 &&
            html`<div class="viewer-errors small" data-part="artifact-errors">
                <p class="muted">Pi hears of these with your next message.</p>
                ${errors.map((error) => html`<pre>${error}</pre>`)}
            </div>`
        }
        ${
            artifact?.type === "markdown" &&
            html`<${CommentedDocument}
            conversationId=${conversationId}
            id=${id}
            version=${shown}
            address=${address}
            title=${artifact.title}
            covering=${covering}
            frameKey=${frameKey}
        />`
        }
        ${
            artifact !== undefined &&
            artifact.type !== "markdown" &&
            html`<${ArtifactFrame}
            key=${frameKey}
            conversationId=${conversationId}
            artifact=${artifact}
            version=${shown}
            address=${address}
            title=${artifact.title}
            covering=${covering}
        />`
        }`;
}

/** The artifact beside the chat, a window as the others there. */
export function ArtifactPanel() {
    const open = store.state.artifactOpen;
    const { id, version } = open;

    return html`<section
        class="artifact-panel window"
        data-part="artifact-panel"
        aria-label="Artifact"
        tabindex="-1"
    >
        <${Splitter}
            edge="left"
            label="Resize the artifact"
            variable="--artifact-w"
            className="artifact-resize"
            min=${320}
            max=${() => innerWidth - 420}
            commit=${(width) => localStorage.setItem(WIDTH_KEY, String(width))}
            reset=${() => {
                localStorage.removeItem(WIDTH_KEY);
                document.documentElement.style.removeProperty("--artifact-w");
            }}
        />
        <${ArtifactView}
            key=${id}
            id=${id}
            version=${version}
            onPick=${(next) => setOpen({ ...open, version: next })}
            onClose=${() => setOpen(null)}
        />
    </section>`;
}
