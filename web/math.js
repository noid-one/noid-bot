// Where math starts and ends in markdown. The rules are pandoc's, so that "$5 and $10" holds no math.
// A closing $ before a letter ("$HOME:$PATH") does not close it either.
// No imports, so Node tests it.

export const MATH_LIMIT = 20_000;

// A letter or digit after a closing $ keeps it open, but not one of a script written without spaces (设$x$为).
const WORD_AFTER = /(?![\p{sc=Han}\p{sc=Hiragana}\p{sc=Katakana}\p{sc=Thai}])[\p{L}\p{N}]/u;

/**
 * Math in a line, at the start of `src`: `$…$`, `$$…$$` (shown as a block) or `\(…\)`. The opening `$` has no space
 * after it; the closing one has no space before it and no letter or digit after it; `\$` does not close it, and it stays in
 * one paragraph. A `$$` that opens a price tier, as in `($$)`, holds no math.
 */
export function inlineMath(src) {
    if (src[0] === "\\") {
        return src[1] === "(" ? parenMath(src) : null;
    }

    if (src[0] !== "$") {
        return null;
    }

    const display = src[1] === "$";
    const open = display ? 2 : 1;
    const first = src[open];

    if (
        first === undefined ||
        /\s/.test(first) ||
        first === "$" ||
        (display && /[)\]}]/.test(first))
    ) {
        return null;
    }

    for (let at = open; at < src.length && at <= MATH_LIMIT + open; at++) {
        const char = src[at];

        if (char === "\\") {
            at++;
        } else if (char === "\n" && src[at + 1] === "\n") {
            return null;
        } else if (char === "$") {
            if (/\s/.test(src[at - 1])) {
                return null;
            }

            if (!display) {
                return WORD_AFTER.test(src[at + 1] ?? "")
                    ? null
                    : { raw: src.slice(0, at + 1), text: src.slice(1, at), display };
            }

            if (src[at + 1] === "$") {
                return WORD_AFTER.test(src[at + 2] ?? "")
                    ? null
                    : { raw: src.slice(0, at + 2), text: src.slice(2, at), display };
            }
        }
    }

    return null;
}

function parenMath(src) {
    for (let at = 2; at < src.length && at <= MATH_LIMIT + 2; at++) {
        const char = src[at];

        if (char === "\\") {
            if (src[at + 1] === ")") {
                const text = src.slice(2, at);

                return text.trim() === ""
                    ? null
                    : { raw: src.slice(0, at + 2), text, display: false };
            }

            at++;
        } else if (char === "\n" && src[at + 1] === "\n") {
            return null;
        }
    }

    return null;
}

/** Where inline math may start in `src`: a `$`, or a `\(` that is not itself escaped. */
export function inlineMathStart(src) {
    const dollar = src.indexOf("$");
    let paren = src.indexOf("\\(");

    while (paren > 0) {
        let slashes = 1;

        while (src[paren - slashes] === "\\") {
            slashes++;
        }

        if (slashes % 2 === 1) {
            break;
        }

        paren = src.indexOf("\\(", paren + 1);
    }

    return dollar === -1 || (paren !== -1 && paren < dollar) ? paren : dollar;
}

export function blockMath(src) {
    const found =
        /^ {0,3}\$\$[ \t]*\n([\s\S]+?)\n {0,3}\$\$[ \t]*(?:\n|$)/.exec(src) ??
        /^ {0,3}\$\$(?!\$)([^\n]+?)\$\$[ \t]*(?:\n|$)/.exec(src) ??
        /^ {0,3}\\\[[ \t]*\n([\s\S]+?)\n {0,3}\\\][ \t]*(?:\n|$)/.exec(src) ??
        /^ {0,3}\\\[([^\n]+?)\\\][ \t]*(?:\n|$)/.exec(src);

    if (found === null || found[1].trim() === "" || found[1].length > MATH_LIMIT) {
        return null;
    }

    return { raw: found[0], text: found[1].trim() };
}
