import { strict as assert } from "node:assert";
import { test } from "node:test";

const { blockMath, inlineMath, MATH_LIMIT } = (await import(
    new URL("../web/math.js", import.meta.url).href
)) as {
    blockMath(src: string): { raw: string; text: string } | null;
    inlineMath(src: string): { raw: string; text: string; display: boolean } | null;
    MATH_LIMIT: number;
};

test("inline math respects delimiters and escapes", () => {
    assert.deepEqual(inlineMath("$x^2$ rest"), { raw: "$x^2$", text: "x^2", display: false });
    assert.deepEqual(inlineMath("$a\\$b$"), { raw: "$a\\$b$", text: "a\\$b", display: false });
    assert.equal(inlineMath("$5 and $10"), null);
    assert.equal(inlineMath("$5 and $10 or $x$"), null);
    assert.equal(inlineMath("$ x$"), null);
    assert.equal(inlineMath("$x $"), null);
    assert.equal(inlineMath("$x$5"), null);
    assert.ok(inlineMath("$x$ 5"));
    assert.equal(inlineMath("$x\n\ny$"), null);
    assert.equal(inlineMath(`$${"x".repeat(MATH_LIMIT + 1)}$`), null);
});

test("inline math does not close on a $ that has a letter or a digit after it", () => {
    assert.equal(inlineMath("$HOME/bin:$PATH"), null);
    assert.equal(inlineMath('$value" and "$type"'), null);
    assert.equal(inlineMath("$x$é"), null);
    assert.ok(inlineMath("$a+b$"));
    assert.ok(inlineMath("$x$, and"));
    assert.ok(inlineMath("$y$)"));
    // Scripts written without spaces: Chinese, Japanese.
    assert.ok(inlineMath("$z$为实数"));
    assert.ok(inlineMath("$x$です"));
});

test("display math supports one or more lines", () => {
    assert.deepEqual(blockMath("$$x=1$$\nrest"), { raw: "$$x=1$$\n", text: "x=1" });
    assert.deepEqual(blockMath("$$\nx+y\n$$\n"), { raw: "$$\nx+y\n$$\n", text: "x+y" });
    assert.equal(blockMath("$$\n$$"), null);
});

const { inlineMathStart } = (await import(new URL("../web/math.js", import.meta.url).href)) as {
    inlineMathStart(src: string): number;
};

test("inline math accepts \\(…\\) and keeps escapes, spaces and lines in order", () => {
    assert.deepEqual(inlineMath("\\(x^2\\) rest"), {
        raw: "\\(x^2\\)",
        text: "x^2",
        display: false,
    });
    assert.deepEqual(inlineMath("\\( a \\)"), { raw: "\\( a \\)", text: " a ", display: false });
    assert.deepEqual(inlineMath("\\(a\\\\b\\)"), {
        raw: "\\(a\\\\b\\)",
        text: "a\\\\b",
        display: false,
    });
    assert.deepEqual(inlineMath("\\(a\\)b"), { raw: "\\(a\\)", text: "a", display: false });
    assert.equal(inlineMath("\\(\\)"), null);
    assert.equal(inlineMath("\\(x"), null);
    assert.equal(inlineMath("\\(x\n\ny\\)"), null);
    assert.equal(inlineMath("\\[x\\]"), null);
    assert.equal(inlineMath(`\\(${"x".repeat(MATH_LIMIT + 1)}\\)`), null);
});

test("a price tier of dollar signs is text, not display math", () => {
    assert.equal(inlineMath("$$) or Sushi ($$)"), null);
    assert.equal(inlineMath("$$] or ($$"), null);
    assert.equal(inlineMath("$$ or Sushi ($$"), null);
    assert.equal(inlineMath("$$5) or ($$10)"), null);
    assert.equal(inlineMath("$$x $$"), null);
    assert.deepEqual(inlineMath("$$x+y$$ rest"), { raw: "$$x+y$$", text: "x+y", display: true });
});

test("inline math starts at a $ or at a \\( that is not escaped", () => {
    assert.equal(inlineMathStart("plain"), -1);
    assert.equal(inlineMathStart("a $x$"), 2);
    assert.equal(inlineMathStart("a \\(x\\)"), 2);
    assert.equal(inlineMathStart("\\(x\\) and $y$"), 0);
    assert.equal(inlineMathStart("$y$ and \\(x\\)"), 0);
    assert.equal(inlineMathStart("a \\\\(x\\)"), -1);
    assert.equal(inlineMathStart("a \\\\\\(x\\)"), 4);
    assert.equal(inlineMathStart("a \\\\(x) b \\(y\\)"), 10);
});

test("display math accepts \\[…\\] on a line of its own", () => {
    assert.deepEqual(blockMath("\\[C = 2\\pi r\\]\nrest"), {
        raw: "\\[C = 2\\pi r\\]\n",
        text: "C = 2\\pi r",
    });
    assert.deepEqual(blockMath("\\[\nx+y\n\\]\n"), { raw: "\\[\nx+y\n\\]\n", text: "x+y" });
    assert.deepEqual(blockMath("  \\[x\\]"), { raw: "  \\[x\\]", text: "x" });
    assert.equal(blockMath("\\[\n\\]"), null);
    assert.equal(blockMath("\\\\[x\\]"), null);
    assert.equal(blockMath("\\[x"), null);
});
