// Types for web/sent-value.js, which the server imports for one-line previews (src/server/entry-format.ts).
export declare function readSent(
    value: unknown,
    options?: { at?: number; date?: (time: number) => string },
): { main?: string; rows: { label: string; text: string }[] };
export declare function sentLine(json: string, at?: number): string;
