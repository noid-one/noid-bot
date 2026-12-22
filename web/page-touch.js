// Whether a person really touched an artifact's page. The browser says only that someone touched this tab a moment ago
// (`navigator.userActivation`), the app or a page in it alike, and a page could wait for a click in the app and call it
// its own. So: a touch the app did not get itself was the page's.

/** How long a browser counts a touch as just now: 5 seconds in every engine, and a little more to be past it. */
const ACTIVE_MS = 5_100;
/** This soon after a touch of the app, such as a key while typing, its person did not send the focus to a page. */
const BUSY_MS = 1_000;
const TEXT_BOX = "textarea, input, [contenteditable]";

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** When the app itself was last touched, and whether by Tab, which does take the focus to a page. */
let touched = -Infinity;
let tabbed = false;

for (const type of ["pointerdown", "pointerup", "touchend", "click", "keydown"]) {
    addEventListener(
        type,
        (event) => {
            if (event.isTrusted) {
                touched = performance.now();
                tabbed = event.key === "Tab";
            }
        },
        { capture: true, passive: true },
    );
}

/**
 * Whether a person touched a page just now, not the app. Known at once when the app was not touched for a while; else
 * once its own touch no longer counts.
 */
export async function pageTouched() {
    const before = touched;

    await delay(Math.max(0, before + ACTIVE_MS - performance.now()));

    return touched === before && navigator.userActivation?.isActive !== false;
}

/**
 * Keep a page from taking the keyboard from a text box of the app: focus its script took goes back, so what someone types
 * next does not go to the page: at once while they type, else once it is sure that nobody touched the page, seconds later.
 * Returns how to stop.
 */
export function keepFocus(frame) {
    let left = null;

    const onFocusOut = (event) => {
        left = event.target.matches?.(TEXT_BOX) ? event.target : null;
    };

    const onBlur = async () => {
        const box = left;

        // The frame is the active element only once this event is over.
        await delay(0);
        const back = () => document.activeElement === frame && box?.isConnected;

        if (!back()) {
            return;
        }

        if ((!tabbed && performance.now() - touched < BUSY_MS) || !(await pageTouched())) {
            if (back()) {
                box.focus({ preventScroll: true });
            }
        }
    };

    document.addEventListener("focusout", onFocusOut);
    addEventListener("blur", onBlur);

    return () => {
        document.removeEventListener("focusout", onFocusOut);
        removeEventListener("blur", onBlur);
    };
}
