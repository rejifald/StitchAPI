// Text that waits for its end: the start of a line or of a JSON value whose rest is still on the
// wire. Shared by the streaming decoders (`line-reader`, `json-stream`), so both cost the same per
// byte however the upstream cuts its chunks.

/** The pieces of one unfinished unit. */
export interface Carry {
    /** Characters held. */
    readonly length: number;
    /** Hold one more piece. Nothing held before is read or copied. */
    add(piece: string): void;
    /** Everything held plus `last`, as one string. Nothing is held afterwards. */
    take(last?: string): string;
}

// Pieces joined at a time: a one-character piece then costs a pointer for a short while, and its own
// character after that.
const BATCH = 1024;

/** An empty {@link Carry}. */
export function carry(): Carry {
    let joined: string[] = [];
    let pieces: string[] = [];
    let length = 0;
    return {
        get length() {
            return length;
        },
        add(piece) {
            length += piece.length;
            if (pieces.push(piece) < BATCH) return;
            joined.push(pieces.join(''));
            pieces = [];
        },
        take(last = '') {
            if (length === 0) return last;
            const text = joined.join('') + pieces.join('') + last;
            joined = [];
            pieces = [];
            length = 0;
            return text;
        },
    };
}
