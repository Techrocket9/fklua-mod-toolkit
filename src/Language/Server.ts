import * as fsp from 'fs/promises';
import * as path from 'path';
import type { InitializeParams, InitializeResult } from 'vscode-languageserver/node';
import { createConnection, TextDocuments, ProposedFeatures, TextDocumentSyncKind, FileChangeType } from 'vscode-languageserver/node';
import type { DocumentUri } from 'vscode-languageserver-textdocument';
import { TextDocument } from 'vscode-languageserver-textdocument';

import { ChangeLogLanguageService } from './ChangeLog';
import { LocaleLanguageService } from "./Locale";
import { URI } from 'vscode-uri';

import { readdirGlob } from 'readdir-glob';
import type * as ReaddirGlob from 'readdir-glob';
import { LuaLanguageService } from './Lua';
import { emittedPackageGlob, fkluaDescriptor } from '../Project/Project';
import { parseFkluaToml } from '../Project/FkluaToml';

/** The locale files and changelogs the workspace scan is looking for. */
const scanPatterns = ['**/locale/*/*.cfg', '**/changelog.txt'];

/**
 * Directories the workspace scan must not walk into.
 *
 * `fklua mod` writes its package as `<name>_<version>/` inside the project, and
 * copies the whole `[mod] data` include tree into it verbatim. Since that tree
 * is the only route a `changelog.txt` or a `locale/` directory has into a
 * shipped FkLua mod, every project that has either one has a second copy of it
 * under a directory that is build output, and walking that registers a
 * duplicate definition for every locale key and a second changelog for every
 * version, all in files nobody edits.
 *
 * The manifest at the folder root is what says which directories those are, and
 * `fklua` reads its own manifest from a directory rather than searching upwards
 * for one, so this looks exactly where `fklua` would. With no manifest, an
 * unreadable one, or a name FkLua would refuse, nothing is skipped and the walk
 * is byte for byte the one a plain Lua mod gets. A project nested below the
 * folder root is not covered: its packages are found the way they were before,
 * and finding them is not new.
 */
async function scanSkips(dir:string) {
	const manifest = await fsp.readFile(path.join(dir, fkluaDescriptor), "utf8").catch(()=>undefined);
	if (manifest === undefined) { return []; }
	const glob = emittedPackageGlob(parseFkluaToml(manifest));
	return glob ? [glob] : [];
}

export async function runLanguageServer():Promise<void> {

	const ChangeLog = new ChangeLogLanguageService();
	const Locale = new LocaleLanguageService();
	const Lua = new LuaLanguageService(Locale);

	// Create a connection for the server, using Node's IPC as a transport.
	// Also include all preview / proposed LSP features.
	const connection = createConnection(ProposedFeatures.all);

	// Create a simple text document manager.
	const documents: TextDocuments<TextDocument> = new TextDocuments(TextDocument);

	async function getDocument(uri:DocumentUri) {
		let document = documents.get(uri);
		if (document) { return document; }

		const docuri = URI.parse(uri);
		if (docuri.scheme === "file") {
			if (docuri.path.endsWith(".cfg")) {
				document = TextDocument.create(uri, "factorio-locale", 1, await fsp.readFile(docuri.fsPath, "utf8"));
				return document;
			}
			if (docuri.path.endsWith("changelog.txt")) {
				document = TextDocument.create(uri, "factorio-changelog", 1, await fsp.readFile(docuri.fsPath, "utf8"));
				return document;
			}
		}

		return undefined;
	}

	async function scanFile(file:DocumentUri) {
		const document = await getDocument(file);
		if (document) {
			switch (document.languageId) {
				case "factorio-locale":
					Locale.loadDocument(document);
					break;
				case "factorio-changelog":
					ChangeLog.loadDocument(document);
					break;
			}
		}
	}

	async function scanWorkspaceFolder(folder:DocumentUri) {
		const uri = URI.parse(folder);
		if (uri.scheme === "file") {
			// The option is added only when there is something to skip, so a
			// folder with no FkLua manifest is walked exactly as before.
			const options:ReaddirGlob.Options = {pattern: scanPatterns};
			const skip = await scanSkips(uri.fsPath);
			if (skip.length > 0) { options.skip = skip; }
			const globber = readdirGlob(uri.fsPath, options);
			globber.on('match', (match:{ relative:string; absolute:string })=>{
				void scanFile(URI.file(match.absolute).toString());
			});
			globber.on('error', (err:unknown)=>{
				throw err;
			});
			await new Promise<void>((resolve)=>{
				globber.on('end', ()=>{
					resolve();
				});
			});
		}
	}

	let hasWorkspaceFolderCapability = false;

	connection.onInitialize(async (params: InitializeParams)=>{
		const capabilities = params.capabilities;

		hasWorkspaceFolderCapability = !!(
			capabilities.workspace && !!capabilities.workspace.workspaceFolders
		);
		Locale.hasDiagnosticRelatedInformationCapability = !!(
			capabilities.textDocument &&
			capabilities.textDocument.publishDiagnostics &&
			capabilities.textDocument.publishDiagnostics.relatedInformation
		);

		const result: InitializeResult = {
			capabilities: {
				textDocumentSync: TextDocumentSyncKind.Incremental,
				documentSymbolProvider: true,
				codeActionProvider: true,
				colorProvider: true,

				definitionProvider: true,
				completionProvider: {
					triggerCharacters: ['"', "'", "."],
					allCommitCharacters: ["."],
				},
				hoverProvider: true,
			},
		};
		if (hasWorkspaceFolderCapability) {
			result.capabilities.workspace = {
				workspaceFolders: {
					supported: true,
					changeNotifications: true,
				},
			};

			// scan workspace
			if (params.workspaceFolders) {
				await Promise.all(params.workspaceFolders.map((folder)=>scanWorkspaceFolder(folder.uri)));
			}

		}
		return result;
	});

	connection.onInitialized(()=>{
		if (hasWorkspaceFolderCapability) {
			connection.workspace.onDidChangeWorkspaceFolders(async (event)=>{
				for (const removed of event.removed) {
					Locale.clearFolder(removed.uri);
					ChangeLog.clearFolder(removed.uri);
				}
				for (const added of event.added) {
					await scanWorkspaceFolder(added.uri);
				}
			});
		}
	});

	documents.onDidClose(event=>{
		switch (event.document.languageId) {
			case "factorio-locale":
				void connection.sendDiagnostics({ uri: event.document.uri, diagnostics: [] });
				break;

			case "factorio-changelog":
				void connection.sendDiagnostics({ uri: event.document.uri, diagnostics: [] });
				break;
		}
	});

	// The content of a text document has changed. This event is emitted
	// when the text document first opened or when its content has changed.
	documents.onDidChangeContent((change)=>{
		switch (change.document.languageId) {
			case "factorio-locale":
				Locale.loadDocument(change.document);
				void connection.sendDiagnostics({ uri: change.document.uri, diagnostics: Locale.diagnose(change.document.uri) });
				break;
			case "factorio-changelog":
				ChangeLog.loadDocument(change.document);
				void connection.sendDiagnostics({ uri: change.document.uri, diagnostics: ChangeLog.diagnose(change.document.uri) });
				break;
		}
	});

	connection.onDefinition(async (request)=>{
		const doc = await getDocument(request.textDocument.uri);
		if (doc && doc.languageId==="lua") {
			return Lua.onDefinition(request, doc);
		}
		return null;
	});

	connection.onCompletion(async (request)=>{
		const doc = await getDocument(request.textDocument.uri);
		if (doc && doc.languageId==="lua") {
			return {
				isIncomplete: true,
				items: Lua.onCompletion(request, doc),
			};
		}
		return undefined;
	});

	connection.onDidChangeWatchedFiles((change)=>{
		for (const filechange of change.changes) {
			switch (filechange.type) {
				case FileChangeType.Deleted:
					Locale.clearDocument(filechange.uri);
					ChangeLog.clearDocument(filechange.uri);
					break;

				case FileChangeType.Changed:
				case FileChangeType.Created:
					void getDocument(filechange.uri).then((document)=>{
						if (document) {
							switch (document.languageId) {
								case "factorio-locale":
									Locale.loadDocument(document);
									break;
								case "factorio-changelog":
									ChangeLog.loadDocument(document);
									break;
							}
						}
					});
					break;
				default:
					break;
			}
		}
	});

	connection.onHover((request)=>{
		const document = documents.get(request.textDocument.uri);
		if (document) {
			switch (document.languageId) {
				case "factorio-locale":
					return Locale.onHover(request, document);
			}
		}
		return null;
	});

	connection.onDocumentSymbol((request)=>{
		const document = documents.get(request.textDocument.uri);
		if (document) {
			switch (document.languageId) {
				case "factorio-locale":
					return Locale.onDocumentSymbol(document);
				case "factorio-changelog":
					return ChangeLog.onDocumentSymbol(document);
			}
		}
		return null;
	});

	connection.onCodeAction((request)=>{
		const document = documents.get(request.textDocument.uri);
		if (document) {
			switch (document.languageId) {
				case "factorio-locale":
					return Locale.onCodeAction(document, request.range, request.context);
				case "factorio-changelog":
					return ChangeLog.onCodeAction(document, request.range, request.context);
			}
		}
		return null;
	});

	connection.onDocumentColor((request)=>{
		const document = documents.get(request.textDocument.uri);
		if (document) {
			switch (document.languageId) {
				case "factorio-locale":
					return Locale.onDocumentColor(document);
			}
		}
		return [];
	});

	connection.onColorPresentation((request)=>{
		const document = documents.get(request.textDocument.uri);
		if (document) {
			switch (document.languageId) {
				case "factorio-locale":
					return Locale.onColorPresentation(request.color, request.range);
			}
		}
		return [];
	});

	// Make the text document manager listen on the connection
	// for open, change and close text document events
	documents.listen(connection);

	// Listen on the connection
	connection.listen();

	return new Promise<void>(resolve=>{
		connection.onExit(resolve);
	});
}