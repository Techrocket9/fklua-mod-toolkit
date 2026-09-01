import { StringDecoder } from "string_decoder";

/**
 * The Debug Adapter Protocol's stdio framing: `Content-Length` headers, a blank
 * line, then that many bytes of JSON.
 *
 * Needed because the toolkit sits between VS Code and Factorio's native adapter
 * rather than letting VS Code launch it directly, so the bytes on that pipe are
 * ours to read. Kept apart from the middleware that uses it, and free of any
 * `vscode` import, so the awkward cases (a header split across two chunks, two
 * messages in one chunk, a body arriving a byte at a time) are testable without
 * a debug session.
 */

const headerMarker = "content-length:";
const headerEnd = Buffer.from("\r\n\r\n", "ascii");

/** One message, framed, ready to write to a pipe. */
export function encodeDapMessage(message:unknown):Buffer {
	const body = Buffer.from(JSON.stringify(message), "utf8");
	return Buffer.concat([Buffer.from(`Content-Length: ${body.length}\r\n\r\n`, "ascii"), body]);
}

/**
 * Case-insensitively, where the next header block starts, or -1.
 *
 * `latin1` is one byte per character, so an index into the decoded string is
 * the same index into the buffer; that is the whole reason for the round trip.
 */
function indexOfHeader(buf:Buffer):number {
	return buf.toString("latin1").toLowerCase().indexOf(headerMarker);
}

function contentLengthOf(headers:string):number|undefined {
	for (const line of headers.split("\r\n")) {
		const split = line.indexOf(":");
		if (split < 0) { continue; }
		if (line.slice(0, split).trim().toLowerCase() !== "content-length") { continue; }
		const length = Number.parseInt(line.slice(split+1).trim(), 10);
		return Number.isInteger(length) && length >= 0 ? length : undefined;
	}
	return undefined;
}

export interface DapWireHandlers {
	/** A complete, parsed message. */
	message(message:unknown):void
	/**
	 * Bytes that were not part of a message.
	 *
	 * A native adapter is entitled to write a log line to the same pipe, and a
	 * body that is not JSON is not a message either. Neither is dropped on the
	 * floor: it goes here, where the caller can put it in front of a person.
	 */
	text?(text:string):void
}

/**
 * Feeds arbitrary byte chunks in, gets whole messages out.
 *
 * Nothing is ever reordered and nothing is ever coalesced: messages come out in
 * the order their bytes arrived, one call per message, so a proxy built on this
 * cannot accidentally reshuffle a response past an event.
 */
export class DapWireSplitter {
	private buf:Buffer = Buffer.alloc(0);
	/** Body bytes still awaited, or -1 while looking for the next header. */
	private pending:number = -1;
	private readonly decoder = new StringDecoder("utf8");
	private readonly handlers:DapWireHandlers;

	constructor(handlers:DapWireHandlers) {
		this.handlers = handlers;
	}

	private text(bytes:Buffer) {
		if (bytes.length === 0 || !this.handlers.text) { return; }
		const text = this.decoder.write(bytes);
		if (text !== "") { this.handlers.text(text); }
	}

	private emit(body:Buffer) {
		let message:unknown;
		try {
			message = JSON.parse(body.toString("utf8"));
		} catch (error) {
			this.text(body);
			return;
		}
		this.handlers.message(message);
	}

	push(chunk:Buffer) {
		this.buf = this.buf.length === 0 ? chunk : Buffer.concat([this.buf, chunk]);
		for (;;) {
			if (this.pending >= 0) {
				if (this.buf.length < this.pending) { return; }
				const body = this.buf.subarray(0, this.pending);
				this.buf = this.buf.subarray(this.pending);
				this.pending = -1;
				this.emit(body);
				continue;
			}

			const start = indexOfHeader(this.buf);
			if (start < 0) {
				// No header in hand. Everything but a possible split header
				// marker is noise and can go now; holding the tail is what
				// makes a chunk boundary inside `Content-Length:` harmless.
				const keep = Math.min(this.buf.length, headerMarker.length-1);
				this.text(this.buf.subarray(0, this.buf.length-keep));
				this.buf = this.buf.subarray(this.buf.length-keep);
				return;
			}
			if (start > 0) {
				this.text(this.buf.subarray(0, start));
				this.buf = this.buf.subarray(start);
			}

			const end = this.buf.indexOf(headerEnd);
			if (end < 0) { return; }
			const length = contentLengthOf(this.buf.subarray(0, end).toString("ascii"));
			this.buf = this.buf.subarray(end+headerEnd.length);
			// A header block with no usable length is skipped whole rather than
			// retried, which is also what keeps this loop finite.
			if (length !== undefined) { this.pending = length; }
		}
	}

	/** No more bytes are coming: give up on a truncated body, flush the rest. */
	end() {
		if (this.pending < 0) { this.text(this.buf); }
		this.buf = Buffer.alloc(0);
		this.pending = -1;
		const rest = this.decoder.end();
		if (rest !== "" && this.handlers.text) { this.handlers.text(rest); }
	}
}
