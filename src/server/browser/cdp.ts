/** The DevTools protocol over a pipe, and the Chromium process at the other end of it. */
import { type ChildProcess, spawn } from "node:child_process";
import { mkdirSync } from "node:fs";
import type { Readable, Writable } from "node:stream";

export class BrowserError extends Error {}

/** A DevTools protocol message: untyped JSON, read field by field where it arrives. */
export type Json = any;
type EventListener = (method: string, params: Json) => void;

/** Messages are JSON, each ended by a NUL byte: Chromium reads from fd 3 and writes to fd 4. */
export class Connection {
    readonly #out: Writable;
    #parts: string[] = [];
    #next = 0;
    readonly #pending = new Map<
        number,
        { resolve: (value: Json) => void; reject: (error: Error) => void; timer: NodeJS.Timeout }
    >();
    readonly #sessions = new Map<string, EventListener>();
    #closed: string | undefined;
    /** Events without a session: the browser's own, such as targets appearing. */
    onEvent: EventListener | undefined;
    onClose: (() => void) | undefined;
    /** A command got no answer in time: its error waits for this, so a call made after it never meets a frozen browser. */
    onTimeout: (() => Promise<void>) | undefined;

    constructor(out: Writable, input: Readable) {
        this.#out = out;
        input.setEncoding("utf8");
        input.on("data", (chunk: string) => this.#receive(chunk));
        input.on("close", () => this.close("The browser closed."));
        input.on("error", () => this.close("The browser closed."));
        out.on("error", () => this.close("The browser closed."));
    }

    get closed(): boolean {
        return this.#closed !== undefined;
    }

    #receive(chunk: string): void {
        let start = 0;
        let end = chunk.indexOf("\0");

        while (end !== -1) {
            this.#parts.push(chunk.slice(start, end));
            const text = this.#parts.join("");

            this.#parts = [];
            this.#dispatch(text);
            start = end + 1;
            end = chunk.indexOf("\0", start);
        }

        if (start < chunk.length) {
            this.#parts.push(chunk.slice(start));
        }
    }

    #dispatch(text: string): void {
        let message: Json;

        try {
            message = JSON.parse(text);
        } catch {
            return;
        }

        if (typeof message.id === "number") {
            const pending = this.#pending.get(message.id);

            if (pending === undefined) {
                return;
            }

            this.#pending.delete(message.id);
            clearTimeout(pending.timer);

            if (message.error !== undefined) {
                pending.reject(new BrowserError(String(message.error.message ?? message.error)));
            } else {
                pending.resolve(message.result ?? {});
            }

            return;
        }

        if (typeof message.method !== "string") {
            return;
        }

        try {
            if (typeof message.sessionId === "string") {
                this.#sessions.get(message.sessionId)?.(message.method, message.params ?? {});
            } else {
                this.onEvent?.(message.method, message.params ?? {});
            }
        } catch {
            // A listener's mistake must not stop the connection.
        }
    }

    send(
        method: string,
        params: Record<string, unknown> = {},
        sessionId?: string,
        timeoutMs = 30_000,
    ): Promise<Json> {
        if (this.#closed !== undefined) {
            return Promise.reject(new BrowserError(this.#closed));
        }

        const id = ++this.#next;

        return new Promise((resolve, reject) => {
            const timer = setTimeout(() => {
                this.#pending.delete(id);
                void (this.onTimeout?.() ?? Promise.resolve())
                    .catch(() => {})
                    .then(() =>
                        reject(new BrowserError(`The browser did not answer ${method} in time.`)),
                    );
            }, timeoutMs);

            timer.unref();
            this.#pending.set(id, { resolve, reject, timer });
            this.#out.write(
                `${JSON.stringify(sessionId === undefined ? { id, method, params } : { id, method, params, sessionId })}\0`,
            );
        });
    }

    listen(sessionId: string, listener: EventListener): void {
        this.#sessions.set(sessionId, listener);
    }

    unlisten(sessionId: string): void {
        this.#sessions.delete(sessionId);
    }

    close(reason: string): void {
        if (this.#closed !== undefined) {
            return;
        }

        this.#closed = reason;

        for (const pending of this.#pending.values()) {
            clearTimeout(pending.timer);
            pending.reject(new BrowserError(reason));
        }

        this.#pending.clear();
        this.#sessions.clear();
        this.onClose?.();
    }
}

const LAUNCH_ARGS = [
    "--headless=new",
    "--remote-debugging-pipe",
    "--no-first-run",
    "--no-default-browser-check",
    "--disable-background-networking",
    "--disable-component-update",
    "--disable-default-apps",
    "--disable-extensions",
    "--disable-sync",
    "--disable-features=Translate,MediaRouter,OptimizationHints,AutofillServerCommunication",
    // Pages keep running while nobody watches: Pi tests them in the background.
    "--disable-background-timer-throttling",
    "--disable-backgrounding-occluded-windows",
    "--disable-renderer-backgrounding",
    "--mute-audio",
    "--password-store=basic",
    "--use-mock-keychain",
    "--force-color-profile=srgb",
    // The DevTools pipe alone sets navigator.webdriver, which sites read as a bot; this keeps it false.
    "--disable-blink-features=AutomationControlled",
];

/** How long a browser has to answer when it is asked whether it still does. */
const ANSWER_MS = 5000;

/** One Chromium process. It exits on its own when the pipe closes, so a crashed server leaves none behind. */
export class Chromium {
    readonly connection: Connection;
    readonly #child: ChildProcess;
    readonly exited: Promise<void>;
    userAgent = "";
    /** Whether `userAgent` is the browser's own (a headless browser's says HeadlessChrome, which pages must not see). */
    ownAgent = false;

    /** `restartable`: a frozen browser is let go of, as the next call starts it again (not the owner's own Chrome). */
    private constructor(child: ChildProcess, connection: Connection, restartable = true) {
        this.#child = child;
        this.connection = connection;
        this.exited = new Promise((done) => {
            if (child.exitCode !== null || child.signalCode !== null) {
                done();
            } else {
                child.once("exit", () => done());
            }
        });

        if (restartable) {
            connection.onTimeout = () => (this.#checking ??= this.#checkAnswers());
        }
    }

    /** The check under way, which every command timing out meanwhile waits for. */
    #checking: Promise<void> | undefined;

    /**
     * After a command timed out: a browser that answers is only slow on that page, and is kept. One that no longer
     * answers is frozen with its socket still open, so every later call would time out on it too; it is let go of, and
     * the next call starts it again (the computer's: noid-browser, whose Chromium ends the frozen one holding the
     * profile).
     */
    async #checkAnswers(): Promise<void> {
        let timer: NodeJS.Timeout | undefined;
        // A timer of its own: the command's would wait for this check.
        const answered = await Promise.race([
            this.connection.send("Browser.getVersion", {}, undefined, 60_000).then(
                () => true,
                () => false,
            ),
            new Promise<false>((resolve) => {
                timer = setTimeout(() => resolve(false), ANSWER_MS);
                timer.unref();
            }),
        ]);

        clearTimeout(timer);
        this.#checking = undefined;

        if (!answered) {
            this.kill("The browser stopped answering.");
        }
    }

    static async launch(
        executable: string,
        profile: string,
        extra: readonly string[],
    ): Promise<Chromium> {
        mkdirSync(profile, { recursive: true, mode: 0o700 });
        const child = spawn(
            executable,
            [...LAUNCH_ARGS, `--user-data-dir=${profile}`, ...extra, "about:blank"],
            {
                stdio: ["ignore", "ignore", "pipe", "pipe", "pipe"],
            },
        );
        let stderr = "";

        child.stderr?.setEncoding("utf8");
        child.stderr?.on("data", (chunk: string) => {
            stderr = (stderr + chunk).slice(-4000);
        });
        const failed = new Promise<never>((_, reject) => {
            // Every error: one after the start (a failed kill) would otherwise be unhandled and stop the server.
            child.on("error", (error) =>
                reject(new BrowserError(`Could not start ${executable}: ${error.message}`)),
            );
            child.once("exit", (code, signal) => {
                const why = stderr.trim().split("\n").slice(-6).join("\n");

                reject(
                    new BrowserError(
                        `The browser exited as it started (${signal ?? `code ${code}`}).${why === "" ? "" : `\n${why}`}`,
                    ),
                );
            });
        });

        failed.catch(() => {});

        if (child.stdio[3] == null || child.stdio[4] == null) {
            child.kill("SIGKILL");

            throw new BrowserError(`Could not start ${executable}.`);
        }

        const connection = new Connection(child.stdio[3] as Writable, child.stdio[4] as Readable);
        const chromium = new Chromium(child, connection);

        child.once("exit", () => connection.close("The browser stopped."));

        await chromium.#handshake(failed, 20_000);

        return chromium;
    }

    /** The first exchange: the browser answers, says who it is, and reports its tabs. A browser that does not is stopped. */
    async #handshake(failed: Promise<never>, timeoutMs: number): Promise<void> {
        try {
            const version = await Promise.race([
                this.connection.send("Browser.getVersion", {}, undefined, timeoutMs),
                failed,
            ]);

            const agent = String(version.userAgent ?? "");

            this.userAgent = agent.replace("HeadlessChrome/", "Chrome/");
            this.ownAgent = this.userAgent === agent;
            await this.connection.send("Target.setDiscoverTargets", { discover: true });
        } catch (error) {
            this.kill();

            throw error;
        }
    }

    /**
     * noid: a Chromium started elsewhere (the shared computer, through `docker exec -i`), whose DevTools pipe is that
     * process's stdin and stdout. Stopping the process closes the pipe, and Chromium exits with it.
     */
    static async over(child: ChildProcess, what: string, restartable = true): Promise<Chromium> {
        if (child.stdin === null || child.stdout === null) {
            throw new BrowserError(`Could not start ${what}.`);
        }

        const connection = new Connection(child.stdin, child.stdout);
        const chromium = new Chromium(child, connection, restartable);
        const failed = new Promise<never>((_, reject) => {
            child.on("error", (error) =>
                reject(new BrowserError(`Could not start ${what}: ${error.message}`)),
            );
            child.once("exit", (code) =>
                reject(new BrowserError(`${what} stopped as it started (code ${code}).`)),
            );
        });

        failed.catch(() => {});
        child.once("exit", () => connection.close("The browser stopped."));
        // A minute: a computer that just started may still be starting its display.
        await chromium.#handshake(failed, 60_000);

        return chromium;
    }

    kill(reason = "The browser stopped."): void {
        this.connection.close(reason);

        if (this.#child.exitCode !== null || this.#child.signalCode !== null) {
            return;
        }

        this.#child.kill("SIGTERM");
        const force = setTimeout(() => this.#child.kill("SIGKILL"), 3000);

        force.unref();
        this.#child.once("exit", () => clearTimeout(force));
    }
}
