// What a Markdown artifact's page tells the app: the passage someone selects in it, to comment on, and it marks those with
// a comment not sent yet. The server puts this script in the page (`src/server/http/artifacts.ts`); the comments are written
// in the app (`artifact-comments.js`), never here, so no script of the page can write one. Places are characters of the
// page's text: a version never changes, so neither do they.
(() => {
    if (window.parent === window) {
        return;
    }

    /** The longest passage a comment quotes, as the server takes it (`sentComments`). */
    const QUOTE_MAX = 2_000;
    /** The highlight's name in the page's style. */
    const MARKS = "comments";
    const { port1: port, port2: theirs } = new MessageChannel();
    let timer = 0;

    /** How many characters of the page's text come before a place in it. */
    const before = (node, offset) => {
        const range = document.createRange();

        range.setStart(document.body, 0);
        range.setEnd(node, offset);

        return range.toString().length;
    };

    const tell = () => {
        const selection = getSelection();
        const quote = selection.isCollapsed ? "" : selection.toString().trim();

        if (quote === "") {
            port.postMessage({ kind: "selected" });

            return;
        }

        const range = selection.getRangeAt(0);

        port.postMessage({
            kind: "selected",
            quote: quote.slice(0, QUOTE_MAX),
            start: before(range.startContainer, range.startOffset),
            end: before(range.endContainer, range.endOffset),
        });
    };

    const mark = (marks) => {
        const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
        const ranges = marks.map(() => document.createRange());
        let at = 0;

        for (let node = walker.nextNode(); node !== null; node = walker.nextNode()) {
            const end = at + node.length;

            marks.forEach((each, index) => {
                if (each.start >= at && each.start <= end) {
                    ranges[index].setStart(node, each.start - at);
                }

                if (each.end >= at && each.end <= end) {
                    ranges[index].setEnd(node, each.end - at);
                }
            });
            at = end;
        }

        // A browser without highlights shows the comments listed only.
        globalThis.CSS?.highlights?.set(MARKS, new Highlight(...ranges));
    };

    // A link opens a tab: the app keeps other sites out of its frames, so following one here would leave a broken page.
    addEventListener(
        "click",
        (event) => {
            const link = event.target.closest?.("a[href]");

            if (link && /^https?:/i.test(link.getAttribute("href")) && link.target === "") {
                link.target = "_blank";
                link.rel = "noopener";
            }
        },
        true,
    );

    document.addEventListener("selectionchange", () => {
        clearTimeout(timer);
        timer = setTimeout(tell, 150);
    });

    port.onmessage = ({ data }) => {
        if (data.kind === "marks") {
            mark(data.marks);
        } else if (data.kind === "unselect") {
            getSelection().removeAllRanges();
        }
    };

    addEventListener("DOMContentLoaded", () =>
        window.parent.postMessage({ type: "noid-page" }, "*", [theirs]),
    );
})();
