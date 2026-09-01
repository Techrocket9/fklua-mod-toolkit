import * as vscode from 'vscode';
import { spawn } from 'child_process';
import type { ChildProcess } from 'child_process';
import { DapWireSplitter, encodeDapMessage } from '../Util/DapWire';
import { SessionDebugMaps, rewriteDebugMessage, rewriteTextAll } from '../Project/DebugMap';

/**
 * The middleware between VS Code and Factorio's native debug adapter.
 *
 * Factorio does its own source mapping in C++ and there is no adapter in this
 * repository to teach; the only place the toolkit can say anything about a
 * stack is on the wire. So instead of handing VS Code a `DebugAdapterExecutable`
 * and stepping out of the way, this spawns exactly the same process with the
 * same arguments, environment and working directory, and passes every message
 * through in the order it arrived.
 *
 * The one thing it changes is names. A frame in the generated `fk_module.lua`
 * gets the guest function that line is inside, and error and log text naming a
 * generated line gets the same treatment. A frame's source and line are never
 * touched: the debugger goes on telling the truth about where execution is.
 */
export interface FactorioDebugAdapterOptions {
	/** The executable to run: Factorio, or the configured shim. */
	command:string
	/** Its arguments, `["--dap"]` or the shim's `[factorio, "--dap"]`. */
	args:string[]
	/** Added to this process's own environment, as VS Code would have done. */
	env?:NodeJS.ProcessEnv
	cwd?:string
	/** Where to look for maps before a stack frame has named a file. */
	modDirectory?:string
}

export class FactorioDebugAdapter implements vscode.DebugAdapter {
	private readonly sender = new vscode.EventEmitter<vscode.DebugProtocolMessage>();
	readonly onDidSendMessage = this.sender.event;

	private readonly maps = new SessionDebugMaps();
	private readonly splitter:DapWireSplitter;
	private readonly child:ChildProcess;
	/** Above every `seq` seen, so an injected event cannot collide with one. */
	private seq = 1;
	private sawTerminated = false;
	private finished = false;

	constructor(options:FactorioDebugAdapterOptions) {
		if (options.modDirectory) { this.maps.scan(options.modDirectory); }

		this.splitter = new DapWireSplitter({
			message: (message)=>this.fromAdapter(message),
			text: (text)=>this.toConsole(text),
		});

		this.child = spawn(options.command, options.args, {
			cwd: options.cwd,
			env: {...process.env, ...options.env},
			stdio: ["pipe", "pipe", "pipe"],
		});
		this.child.stdout?.on("data", (chunk:Buffer)=>this.splitter.push(chunk));
		this.child.stderr?.on("data", (chunk:Buffer)=>this.toConsole(chunk.toString("utf8")));
		// A pipe to a process that has gone away raises on the stream, and an
		// unhandled stream error takes the extension host with it. The `close`
		// below is what actually ends the session; these only keep the throw in.
		for (const pipe of [this.child.stdin, this.child.stdout, this.child.stderr]) {
			pipe?.on("error", ()=>{});
		}
		this.child.on("error", (error)=>{
			this.toConsole(`${error}\n`);
			this.finish();
		});
		this.child.on("close", ()=>{
			this.splitter.end();
			this.finish();
		});
	}

	private fromAdapter(message:unknown) {
		const framed = message as {seq?:number; type?:string; event?:string};
		if (typeof framed.seq === "number" && framed.seq >= this.seq) { this.seq = framed.seq+1; }
		if (framed.type === "event" && framed.event === "terminated") { this.sawTerminated = true; }
		rewriteDebugMessage(message, this.maps);
		this.sender.fire(message as vscode.DebugProtocolMessage);
	}

	/**
	 * Anything the child wrote that was not a message.
	 *
	 * Its standard error, and any bytes on standard output that were not inside
	 * a `Content-Length` frame. Launching the adapter directly put those in the
	 * debug console, so they go there still rather than being swallowed by the
	 * proxy that was added underneath them.
	 */
	private toConsole(text:string) {
		if (text === "" || this.finished) { return; }
		this.sender.fire({
			seq: this.seq++,
			type: "event",
			event: "output",
			body: {category: "console", output: rewriteTextAll(this.maps.loaded(), text)},
		});
	}

	/**
	 * The child is gone, so the session has to end.
	 *
	 * Factorio's own `terminated` event is forwarded like any other message and
	 * is the normal way this happens; the injected one is for the case where
	 * the process died without saying anything, which VS Code would otherwise
	 * wait out.
	 */
	private finish() {
		if (this.finished) { return; }
		this.finished = true;
		if (!this.sawTerminated) {
			this.sender.fire({seq: this.seq++, type: "event", event: "terminated"});
		}
	}

	handleMessage(message:vscode.DebugProtocolMessage):void {
		const stdin = this.child.stdin;
		if (this.finished || !stdin?.writable) { return; }
		stdin.write(encodeDapMessage(message));
	}

	dispose() {
		this.finished = true;
		if (this.child.exitCode === null && this.child.signalCode === null) {
			this.child.kill();
		}
		this.sender.dispose();
	}
}
