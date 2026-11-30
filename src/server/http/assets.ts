/** The web app's own files and the modules it imports, its content security policy, and image files it shows. */
import { createHash } from "node:crypto";
import { closeSync, createReadStream, openSync, readFileSync, readSync, statSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { pipeline } from "node:stream/promises";
import { extname, join, normalize, posix, sep } from "node:path";
import { APP_ROOT } from "../config.ts";
import { HttpError } from "../errors.ts";
import {
    accepted,
    compressFile,
    compressible,
    type Encoding,
    MIN_COMPRESS_BYTES,
} from "./compress.ts";
import { send } from "./io.ts";

export const WEB = join(APP_ROOT, "web");
const MODULES = join(APP_ROOT, "node_modules");

export const VENDOR: Record<string, string> = {
    "preact.mjs": join(MODULES, "preact", "dist", "preact.mjs"),
    "preact-hooks.mjs": join(MODULES, "preact", "hooks", "dist", "hooks.mjs"),
    "htm.mjs": join(MODULES, "htm", "dist", "htm.module.js"),
    "marked.mjs": join(MODULES, "marked", "lib", "marked.esm.js"),
    "purify.mjs": join(MODULES, "dompurify", "dist", "purify.es.mjs"),
    // noid: the terminal on the shared computer.
    "xterm.mjs": join(MODULES, "@xterm", "xterm", "lib", "xterm.mjs"),
    "xterm.css": join(MODULES, "@xterm", "xterm", "css", "xterm.css"),
    "addon-fit.mjs": join(MODULES, "@xterm", "addon-fit", "lib", "addon-fit.mjs"),
    // Loaded on demand by the diagrams extension (`extensions/diagrams/`), not by the app.
    "pele.mjs": join(MODULES, "pele", "dist", "pele.js"),
    "katex.mjs": join(MODULES, "katex", "dist", "katex.mjs"),
    "katex.css": join(MODULES, "katex", "dist", "katex.min.css"),
};

/** KaTeX's fonts: its stylesheet names them as `fonts/KaTeX_*.woff2`, which resolves to `/vendor/fonts/`. */
const KATEX_FONT = /^KaTeX_[A-Za-z0-9-]+\.woff2$/;

export const TYPES: Record<string, string> = {
    ".html": "text/html; charset=utf-8",
    ".js": "text/javascript; charset=utf-8",
    ".mjs": "text/javascript; charset=utf-8",
    ".css": "text/css; charset=utf-8",
    ".svg": "image/svg+xml",
    ".png": "image/png",
    ".json": "application/json",
    ".webmanifest": "application/manifest+json",
    ".jpg": "image/jpeg",
    ".jpeg": "image/jpeg",
    ".gif": "image/gif",
    ".webp": "image/webp",
    ".woff2": "font/woff2",
    ".pdf": "application/pdf",
    ".txt": "text/plain; charset=utf-8",
    ".md": "text/markdown; charset=utf-8",
    ".mp4": "video/mp4",
    ".m4v": "video/mp4",
    ".mov": "video/quicktime",
    ".webm": "video/webm",
};

/** File types the image route shows; the bytes must match too (see `sniffImage`). */
const IMAGE_EXTENSIONS = new Set([
    ".png",
    ".jpg",
    ".jpeg",
    ".gif",
    ".webp",
    ".avif",
    ".bmp",
    ".ico",
    ".svg",
]);
const MAX_IMAGE_FILE = 25 * 1024 * 1024;
/** Opened on its own, an SVG could run script: give it an opaque origin and nothing to load. */
const IMAGE_CSP =
    "sandbox; default-src 'none'; img-src data:; style-src 'unsafe-inline'; font-src data:";

/** The image type of a file's first bytes, or undefined when it is not an image this app shows. */
export function sniffImage(head: Buffer): string | undefined {
    const ascii = (start: number, text: string) =>
        head.subarray(start, start + text.length).toString("latin1") === text;

    if (head[0] === 0x89 && ascii(1, "PNG\r\n\x1a\n")) {
        return "image/png";
    }

    if (head[0] === 0xff && head[1] === 0xd8 && head[2] === 0xff) {
        return "image/jpeg";
    }

    if (ascii(0, "GIF87a") || ascii(0, "GIF89a")) {
        return "image/gif";
    }

    if (ascii(0, "RIFF") && ascii(8, "WEBP")) {
        return "image/webp";
    }

    if (ascii(4, "ftypavif") || ascii(4, "ftypavis")) {
        return "image/avif";
    }

    if (ascii(0, "BM")) {
        return "image/bmp";
    }

    if (head[0] === 0 && head[1] === 0 && head[2] === 1 && head[3] === 0) {
        return "image/x-icon";
    }

    const text = head
        .toString("utf8")
        .replace(/^\uFEFF/, "")
        .trimStart();

    if (text.startsWith("<") && /<svg[\s>]/i.test(text)) {
        return "image/svg+xml";
    }

    return undefined;
}

/**
 * The app page's policy. Replies show markdown that Pi wrote, and what Pi writes can be steered by any file or page it
 * reads: nothing on the page may load from, send to, or post to another site. The inline import map is allowed by hash.
 */
function appPolicy(html: string): string {
    // Browsers hash script text after turning CRLF and CR into LF, as their HTML parser does.
    const hashes = [...html.matchAll(/<script(?![^>]*\ssrc=)[^>]*>([\s\S]*?)<\/script>/gi)].map(
        (match) =>
            `'sha256-${createHash("sha256").update(match[1]!.replace(/\r\n?/g, "\n")).digest("base64")}'`,
    );

    return [
        "default-src 'self'",
        ["script-src 'self'", ...hashes].join(" "),
        "style-src 'self' 'unsafe-inline'",
        "img-src 'self' data: blob:",
        "media-src 'self' data: blob:",
        "connect-src 'self'",
        "frame-src 'self'",
        "worker-src 'self'",
        "object-src 'none'",
        "base-uri 'none'",
        "form-action 'self'",
        "frame-ancestors 'self'",
    ].join("; ");
}

/** A file as last read: its bytes, a hash of them, and the same compressed once each way a browser asked for. */
interface ReadFile {
    /** The file's identity, size, and time of change when read: any edit changes it. */
    stamp: string;
    body: Buffer;
    hash: string;
    encoded: Map<Encoding, Promise<Buffer>>;
    /** The addresses of the modules it imports as it stands, once asked for (`preloads`). */
    imports?: string[];
}

/** The web app's files and the vendored modules served so far, each as last read. */
const readFiles = new Map<string, ReadFile>();

/** A file as it is now: as last read when its size and times are the same, else read again. Throws when it is not there. */
function readNow(file: string): ReadFile {
    const stats = statSync(file, { bigint: true });
    const stamp = `${stats.dev}:${stats.ino}:${stats.size}:${stats.mtimeNs}:${stats.ctimeNs}`;
    const known = readFiles.get(file);

    if (known?.stamp === stamp) {
        return known;
    }

    const body = readFileSync(file);
    // A file changed this moment may change again within the file system's clock tick, with the same size and times: it
    // is read again for each request until it has been still for a while.
    const settled = Date.now() - Number(stats.mtimeNs / 1_000_000n) > 2000;
    const read: ReadFile = {
        stamp,
        body,
        hash: createHash("sha256").update(body).digest("hex").slice(0, 24),
        encoded: new Map(),
    };

    if (settled) {
        readFiles.set(file, read);
    } else {
        readFiles.delete(file);
    }

    return read;
}

/** Where a module address (`/chat.js`, `/vendor/preact.mjs`) is on disk. */
function moduleFile(address: string): string | undefined {
    const vendor = /^\/vendor\/([^/]+)$/.exec(address)?.[1];

    if (vendor !== undefined) {
        return VENDOR[vendor];
    }

    return address.endsWith(".js") ? join(WEB, address) : undefined;
}

/** What a module imports at its start: `import … from "x"`, `export … from "x"`, and `import "x"`, not `import(…)`. */
const STATIC_IMPORT =
    /(?:^|\n)\s*(?:import|export)\b[^"'`;()]*?\bfrom\s*"([^"]+)"|(?:^|\n)\s*import\s*"([^"]+)"/g;

/**
 * Every module the app loads before it runs, the app's own and the vendored ones, found from `/app.js` by the imports as
 * the files are now. The page lists them so the browser fetches them all at once, not each as the one before it arrives.
 */
function preloads(imports: Record<string, string>): string[] {
    const found = new Set<string>();

    const visit = (address: string) => {
        if (found.has(address)) {
            return;
        }

        found.add(address);
        const file = moduleFile(address);

        if (file === undefined) {
            return;
        }

        try {
            const read = readNow(file);

            read.imports ??= [...read.body.toString("utf8").matchAll(STATIC_IMPORT)].map(
                (match) => match[1] ?? match[2]!,
            );

            for (const specifier of read.imports) {
                const target = specifier.startsWith(".")
                    ? posix.join(posix.dirname(address), specifier)
                    : imports[specifier];

                if (target !== undefined) {
                    visit(target);
                }
            }
        } catch {
            // A file that is not there fails the page's own import, with its own error.
        }
    };

    visit("/app.js");

    return [...found];
}

/** The app page, with its content security policy, and the modules it loads listed for the browser to fetch at once. */
export function serveApp(response: ServerResponse): void {
    let body: string;

    try {
        body = readFileSync(join(WEB, "index.html"), "utf8");
    } catch {
        send(response, 404, "Not found");

        return;
    }

    // The policy is of the page as it is stored: links are not scripts, and add nothing to it.
    const policy = appPolicy(body);

    try {
        const map = /<script type="importmap">([\s\S]*?)<\/script>/.exec(body)?.[1];
        const imports = (map === undefined ? {} : JSON.parse(map).imports) as Record<
            string,
            string
        >;
        const links = preloads(imports)
            .map((address) => `<link rel="modulepreload" href="${address}" />`)
            .join("");

        body = body.replace("</head>", () => `${links}</head>`);
    } catch {
        // The page as it is: the browser finds the modules as it runs them.
    }

    send(response, 200, body, "text/html; charset=utf-8", {
        "cache-control": "no-cache",
        "content-security-policy": policy,
    });
}

/**
 * A file of the web app. The app is edited live, so the browser asks each time whether its copy is still the newest (`no-cache`):
 * the answer is a short "not modified" while the file's bytes are the same (the ETag is their hash), else the file. Text
 * goes compressed, compressed once for each edit.
 */
export async function serveFile(
    request: IncomingMessage,
    response: ServerResponse,
    file: string,
    fallbackType?: string,
): Promise<void> {
    let read: ReadFile;

    try {
        read = readNow(file);
    } catch {
        send(response, 404, "Not found");

        return;
    }

    const type = fallbackType ?? TYPES[extname(file).toLowerCase()] ?? "application/octet-stream";
    const encoding =
        compressible(type) && read.body.length >= MIN_COMPRESS_BYTES
            ? accepted(request)
            : undefined;
    const headers: Record<string, string> = {
        "content-type": type,
        "cache-control": "no-cache",
        etag: `"${read.hash}${encoding === undefined ? "" : `-${encoding}`}"`,
        ...(compressible(type) ? { vary: "accept-encoding" } : {}),
    };

    // Any encoding of the same bytes will do: the browser keeps them decoded.
    const tags = String(request.headers["if-none-match"] ?? "")
        .split(",")
        .map((tag) =>
            tag
                .trim()
                .replace(/^W\//, "")
                .replace(/-(br|gzip)"$/, '"'),
        );

    if (tags.includes(`"${read.hash}"`)) {
        response.writeHead(304, headers);
        response.end();

        return;
    }

    let body = read.body;

    if (encoding !== undefined) {
        let encoded = read.encoded.get(encoding);

        if (encoded === undefined) {
            encoded = compressFile(read.body, encoding);
            read.encoded.set(encoding, encoded);
        }

        try {
            body = await encoded;
            headers["content-encoding"] = encoding;
        } catch {
            // Sent as it is, then; the next request tries again.
            read.encoded.delete(encoding);
            headers.etag = `"${read.hash}"`;
        }
    }

    response.writeHead(200, { ...headers, "content-length": String(body.length) });
    response.end(body);
}

/**
 * noid: an image from a session's folder elsewhere (the shared computer): answered from its etag when the browser has
 * it, else read, checked, and sent as `serveImage` sends a file of this machine.
 */
export async function serveRemoteImage(
    request: IncomingMessage,
    response: ServerResponse,
    image: { file: string; etag: string; read: () => Promise<Uint8Array> },
): Promise<void> {
    if (!IMAGE_EXTENSIONS.has(extname(image.file).toLowerCase())) {
        throw new HttpError(415, "Only image files can be shown");
    }

    const headers = {
        etag: image.etag,
        "cache-control": "private, no-cache",
        "content-security-policy": IMAGE_CSP,
    };

    if (request.headers["if-none-match"] === image.etag) {
        response.writeHead(304, headers);
        response.end();

        return;
    }

    const bytes = await image.read().catch(() => {
        throw new HttpError(404, "Image not found");
    });
    const body = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const type = sniffImage(body.subarray(0, 1024));

    if (type === undefined) {
        throw new HttpError(415, "That file is not an image");
    }

    if (body.length > MAX_IMAGE_FILE) {
        throw new HttpError(413, "Image too large to show");
    }

    response.writeHead(200, {
        ...headers,
        "content-type": type,
        "content-length": String(body.length),
    });
    response.end(body);
}

/** An image file from this machine, for `![alt](path)` in replies and for uploaded attachments. */
export function serveImage(request: IncomingMessage, response: ServerResponse, file: string): void {
    if (!IMAGE_EXTENSIONS.has(extname(file).toLowerCase())) {
        throw new HttpError(415, "Only image files can be shown");
    }

    let size: number;
    let mtime: number;
    let type: string | undefined;

    try {
        const stats = statSync(file);

        if (!stats.isFile()) {
            throw new Error("not a file");
        }

        size = stats.size;
        mtime = stats.mtimeMs;
        const head = Buffer.alloc(1024);
        const fd = openSync(file, "r");

        try {
            type = sniffImage(head.subarray(0, readSync(fd, head, 0, head.length, 0)));
        } finally {
            closeSync(fd);
        }
    } catch {
        throw new HttpError(404, "Image not found");
    }

    if (type === undefined) {
        throw new HttpError(415, "That file is not an image");
    }

    if (size > MAX_IMAGE_FILE) {
        throw new HttpError(413, "Image too large to show");
    }

    const etag = `"${size.toString(36)}-${Math.floor(mtime).toString(36)}"`;
    const headers = {
        etag,
        "cache-control": "private, no-cache",
        "content-security-policy": IMAGE_CSP,
    };

    if (request.headers["if-none-match"] === etag) {
        response.writeHead(304, headers);
        response.end();

        return;
    }

    response.writeHead(200, {
        ...headers,
        "content-type": type,
        "content-length": String(size),
    });
    createReadStream(file)
        .on("error", () => response.destroy())
        .pipe(response);
}

/** The video type of a file the file route plays (`serveVideo`), by its name. */
export const videoType = (file: string): string | undefined => {
    const type = TYPES[extname(file).toLowerCase()];

    return type?.startsWith("video/") ? type : undefined;
};

/** Whether a file's first bytes are an MP4 or QuickTime file (`ftyp` box) or a WebM one (EBML header). */
function sniffVideo(head: Buffer): boolean {
    return (
        head.subarray(4, 8).toString("latin1") === "ftyp" ||
        head.subarray(0, 4).equals(Buffer.from([0x1a, 0x45, 0xdf, 0xa3]))
    );
}

/**
 * The bytes a `Range` header asks for, `[start, end]` inclusive; `undefined` for the whole file (no header, or one this
 * server does not split, such as several ranges); `null` when it asks only for bytes past the end.
 */
export function byteRange(
    header: string | undefined,
    size: number,
): [number, number] | null | undefined {
    const match = /^bytes=(\d*)-(\d*)$/.exec(header?.trim() ?? "");

    if (match === null || (match[1] === "" && match[2] === "")) {
        return undefined;
    }

    if (match[1] === "") {
        const suffix = Number(match[2]);

        return suffix === 0 || size === 0 ? null : [Math.max(0, size - suffix), size - 1];
    }

    const start = Number(match[1]);
    const end = match[2] === "" ? size - 1 : Math.min(Number(match[2]), size - 1);

    if (start > end) {
        return start >= size ? null : undefined;
    }

    return [start, end];
}

/**
 * A video file from this machine, for attachments and `![clip](path)` in replies. Sent in the parts the player asks
 * for: it loads the start to show a still, then only what is played or sought to.
 */
export function serveVideo(request: IncomingMessage, response: ServerResponse, file: string): void {
    const type = videoType(file);

    if (type === undefined) {
        throw new HttpError(415, "Only video files can be played");
    }

    let size: number;
    let mtime: number;
    let video: boolean;

    try {
        const stats = statSync(file);

        if (!stats.isFile()) {
            throw new Error("not a file");
        }

        size = stats.size;
        mtime = stats.mtimeMs;
        const head = Buffer.alloc(12);
        const fd = openSync(file, "r");

        try {
            video = sniffVideo(head.subarray(0, readSync(fd, head, 0, head.length, 0)));
        } finally {
            closeSync(fd);
        }
    } catch {
        throw new HttpError(404, "Video not found");
    }

    if (!video) {
        throw new HttpError(415, "That file is not a video");
    }

    const etag = `"${size.toString(36)}-${Math.floor(mtime).toString(36)}"`;
    const headers = {
        etag,
        "accept-ranges": "bytes",
        "cache-control": "private, no-cache",
        "content-security-policy": "sandbox; default-src 'none'",
        "x-content-type-options": "nosniff",
    };
    // A range of an older copy of the file would splice two versions: `If-Range` asks for it only if unchanged.
    const ifRange = request.headers["if-range"];
    const range =
        ifRange === undefined || ifRange === etag
            ? byteRange(request.headers.range, size)
            : undefined;

    if (range === undefined && request.headers["if-none-match"] === etag) {
        response.writeHead(304, headers);
        response.end();

        return;
    }

    if (range === null) {
        response.writeHead(416, { ...headers, "content-range": `bytes */${size}` });
        response.end();

        return;
    }

    const [start, end] = range ?? [0, size - 1];

    response.writeHead(range === undefined ? 200 : 206, {
        ...headers,
        "content-type": type,
        "content-length": String(end - start + 1),
        ...(range === undefined ? {} : { "content-range": `bytes ${start}-${end}/${size}` }),
    });

    // A player drops its request on each seek: the file is let go of then, not held until it is read to the end.
    pipeline(createReadStream(file, { start, end }), response).catch(() => response.destroy());
}

/** The first part of every path that is not the app's own files: those the app answers once it is open. */
export const DYNAMIC_ROOTS: ReadonlySet<string> = new Set([
    "api",
    "hook",
    "a",
    "x",
    "themes",
    "login",
    "join",
    "share",
]);

/**
 * The app's own files at a path (its parts): index.html for app routes, a module of `vendor/`, or a file of web/.
 * False when the path is none of them (one that climbs out of web/). They need no sign-in and nothing of the app, so
 * the server also answers them while the app is still opening (`main.ts`).
 */
export function serveStatic(
    request: IncomingMessage,
    response: ServerResponse,
    parts: readonly string[],
): boolean {
    if (parts[0] === "vendor" && parts[1] !== undefined && VENDOR[parts[1]] !== undefined) {
        void serveFile(
            request,
            response,
            VENDOR[parts[1]]!,
            TYPES[extname(parts[1])] ?? "text/javascript; charset=utf-8",
        ).catch(() => response.destroy());

        return true;
    }

    // Only the names the stylesheet asks for: nothing else under the package is reachable.
    if (
        parts[0] === "vendor" &&
        parts[1] === "fonts" &&
        parts.length === 3 &&
        KATEX_FONT.test(parts[2]!)
    ) {
        void serveFile(
            request,
            response,
            join(MODULES, "katex", "dist", "fonts", parts[2]!),
            "font/woff2",
        ).catch(() => response.destroy());

        return true;
    }

    if (parts.length === 0 || parts[0] === "s") {
        serveApp(response);

        return true;
    }

    const file = normalize(join(WEB, ...parts));

    if (!file.startsWith(WEB + sep)) {
        return false;
    }

    if (file === join(WEB, "index.html")) {
        serveApp(response);
    } else {
        void serveFile(request, response, file).catch(() => response.destroy());
    }

    return true;
}
