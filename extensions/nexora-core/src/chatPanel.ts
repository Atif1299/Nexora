/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as vscode from 'vscode';
import * as path from 'path';
import { promises as fs } from 'fs';
import { getBackendClient, type AgentMessage, type AgentTurnResponse, type ToolCall, type AgentMode, type TranscriptRound } from './services/backendClient';
import { RequestCancelledError, isRequestCancelled, type ModelSwitch } from './services/backend/transport';
import { getChatWebviewHtml } from './webview/chat';
import type { ChatActivityItem, ChatInitialState, ChatPage, ChatSessionSummary, ContextTag, RunMode, WebviewInboundMessage } from './webview/chat/types';
import { getOrchestrationWebSocket, type WebSocketMessage } from './services/websocketClient';
import { executeToolCalls, formatToolResultsAsMessages } from './services/tools';
import type { ExecuteToolCallsOptions, ToolResult } from './services/tools/executor';
import { customCommandFor, customCommandsHelp, parseSlash, BUILTIN_SLASH, type CustomCommand } from './services/slashCommands';
import { hookRefusal, MAX_STOP_CONTINUATIONS, promptWithHookContext, stopContinuation, toolHookPayload, type HookOutcome } from './services/hooks';
import { subagentCardTitle, subagentResult, SUBAGENT_MAX_TURNS, type DelegateCall, type SubagentState } from './services/subagents';
import { openUrlFromChat } from './services/browser';
import { resetAgentCwd, type TerminalCommandProgress } from './services/tools/terminalCommand';
import { LiveEditView } from './services/tools/liveEdit';
import { agentEditHighlights } from './services/tools/editHighlights';
import { getSettingsService } from './services/settingsService';
import { oauthProviderLabel, onDidCompleteOAuth, startOAuthConnect, type OAuthProvider } from './services/oauthConnect';
import { connectMcpServer, mcpServerLabel, onDidConnectMcpServer } from './services/mcpConnect';
import {
	getAgentFlag,
	getAgentRunMode,
	getAgentMaxBudgetUsd,
	getAgentMaxTurns,
	getCodeExecutor,
	getSubmitWithCtrlEnter
} from './services/agentRunMode';
import { runWorkspaceTaskWithAgent } from './services/agents/agentTaskRunner';
import { deriveRunId, localAgentSpec, type LocalAgentId } from './services/agents/localAgents';
import { getNotificationService } from './services/notificationService';
import { showEngineOutput } from './services/engineProcess';
import { acquireEditorPanel, gateEditorPanel } from './services/editorPage';
import {
	allLlmNotConfigured,
	getCachedCapabilities,
	onDidChangeCapabilities,
	refreshCapabilities,
	type CapabilitiesReport
} from './services/backend/capabilities';
import { deriveWorkspaceId } from './services/workspaceId';
import { ChatSessionStore } from './services/sessionStore';
import { agentCheckpoints } from './services/checkpoints';

type ChatMode = 'chat' | 'ask' | 'plan' | 'execute' | 'agent';

/** Empty model replies in a row that the agent loop asks about again before it stops. */
const MAX_EMPTY_REPLIES = 2;
/** How often one run is sent back to work because its own checklist is not done. */
const MAX_UNFINISHED_REPLIES = 5;
const FIRST_RUN_DISMISSED_KEY = 'nexora.firstRunKeyCardDismissed';
const FIRST_RUN_PROVIDERS = ['openai', 'anthropic', 'gemini', 'openrouter'] as const;
const SESSION_RAIL_WIDTH_KEY = 'nexora.sessionRailWidth';
const SESSION_RAIL_WIDTH_DEFAULT = 196;
const SESSION_RAIL_WIDTH_MIN = 140;
const SESSION_RAIL_WIDTH_MAX = 360;

/** Thrown when the selected model returns 401/403/429 and the backend stops without fallback. */
class ModelUnavailableSignal extends Error {
	readonly modelId: string;

	constructor(modelId: string) {
		super(`model_unavailable:${modelId}`);
		this.name = 'ModelUnavailableSignal';
		this.modelId = modelId;
	}
}

function parseModelUnavailable(text: string | undefined | null): string | undefined {
	const raw = (text || '').trim();
	if (!raw) {
		return undefined;
	}
	const marker = 'model_unavailable:';
	const idx = raw.toLowerCase().indexOf(marker);
	if (idx < 0) {
		return undefined;
	}
	const id = raw.slice(idx + marker.length).trim();
	return id || undefined;
}

function formatElapsedMs(ms: number): string {
	const totalSec = Math.max(0, Math.floor((ms || 0) / 1000));
	const m = Math.floor(totalSec / 60);
	const s = totalSec % 60;
	return `${m}:${s.toString().padStart(2, '0')}`;
}

type ChatSessionMessage = {
	role: 'user' | 'assistant';
	content: string;
	mode?: ChatMode;
	timestamp?: number;
	activity?: ChatActivityItem[];
	/** Agent messages: the checkpoint holding the files as they were before it. */
	checkpointId?: string;
	/** User messages: composer selection tags sent with it, replayed on Edit/Retry. */
	context?: ContextTag[];
};

type ChatSessionRecord = {
	id: string;
	name: string;
	messages: ChatSessionMessage[];
	createdAt: number;
	memoryWorkspaceId?: string;
	memoryWorkspacePath?: string;
};

/** globalState key: the chat list rail is hidden. */
const SESSION_RAIL_HIDDEN_KEY = 'nexora.sessionRailHidden';

/** The only commands the chat webview may open, keyed by the page it names. */
const CHAT_PAGES: Record<ChatPage, { command: string; args: unknown[] }> = {
	recipes: { command: 'nexora.openCustomize', args: ['recipes'] },
	platforms: { command: 'nexora.openPlatformBrowser', args: [] },
	customize: { command: 'nexora.openCustomize', args: [] },
	constellation: { command: 'nexora.openConstellation', args: [] }
};

/** Longest chat name the rail's rename accepts. */
const SESSION_NAME_MAX = 80;

type InFlightReply = {
	controller: AbortController;
	signal: AbortSignal;
	isCancelled: () => boolean;
	/** Model switches already shown for this reply, so an agent loop says each one once. */
	modelNotes?: Set<string>;
};

export class ChatPanelProvider implements vscode.WebviewViewProvider {
	public static readonly viewType = 'nexora.chatPanel';
	public static readonly editorViewType = 'nexora.chatEditor';
	private _view?: vscode.WebviewView;
	private _editorPanel?: vscode.WebviewPanel;
	private _editorAttached = false;
	private _wsUnsubscribe?: () => void;
	private _currentPlanId?: string;
	private _saveTemplateOfferedFor?: string;

	private readonly _context: vscode.ExtensionContext;
	/** This folder's chat list (workspaceState; globalState when no folder is open). */
	private readonly _sessionStore: ChatSessionStore;
	/** Selection tags from the composer, added to the next request by _injectAtMentionContext. */
	private _pendingContextBlocks: string[] = [];
	/** The same tags, stored on the user message by _recordUserMessage so a rewind can resend them. */
	private _pendingContextTags: ContextTag[] = [];
	private _selectionTimer?: ReturnType<typeof setTimeout>;
	private _sessions: ChatSessionRecord[] = [];
	private _activeSessionId: string = '';
	private _backendOffline = false;
	private _backendConnected = false;
	private _cachedWorkspaceId?: string;
	private _cachedWorkspacePath?: string;
	private _replyAbort?: AbortController;
	private _lastActivityItems: ChatActivityItem[] = [];
	/** In-flight workspace_task handlers keyed by task_id (dedupe concurrent WS deliveries). */
	private readonly _workspaceTaskInFlight = new Set<string>();

	constructor(private readonly _extensionUri: vscode.Uri, context: vscode.ExtensionContext) {
		this._context = context;
		this._sessionStore = new ChatSessionStore(context);
		this._loadSessions();
		onDidChangeCapabilities((report) => {
			void this._pushFirstRunCard(report);
			// A key saved or a Nexora Cloud sign-in changes which models the picker can offer.
			void this._pushModelPicker();
		});
		onDidCompleteOAuth(() => {
			void this._checkAuthStatus();
			// The card that sent them to sign in is still on screen saying "Not ready".
			void this._recheckWaitingPlan();
		});
		// The card's other button: a step whose route is an MCP server rather than OAuth.
		onDidConnectMcpServer(() => {
			void this._recheckWaitingPlan();
		});
		context.subscriptions.push(
			vscode.workspace.onDidChangeConfiguration((e) => {
				if (e.affectsConfiguration('nexora.chat.submitWithCtrlEnter')) {
					this._pushChatComposerSettings();
				}
				if (e.affectsConfiguration('nexora.agent.runMode') || e.affectsConfiguration('nexora.agent.autoApply')) {
					this._pushComposerState();
				}
			}),
			// The composer's "Current selection" item appears only while something is selected.
			vscode.window.onDidChangeTextEditorSelection(() => this._scheduleComposerState()),
			vscode.window.onDidChangeActiveTextEditor(() => this._scheduleComposerState())
		);
	}

	private _loadSessions(): void {
		const stored = this._sessionStore.load();
		this._sessions = stored.sessions.map(s => this._coerceSession(s));
		this._activeSessionId = stored.activeId;
		this._sessions.sort((a, b) => b.createdAt - a.createdAt);
		const retitled = this._retitleDefaultSessions();

		if (this._sessions.length === 0) {
			const id = `s-${Date.now()}`;
			this._sessions = [{
				id,
				name: 'New chat',
				messages: [],
				createdAt: Date.now()
			}];
			this._activeSessionId = id;
			void this._persistSessions();
		} else if (!this._activeSessionId || !this._sessions.some(s => s.id === this._activeSessionId)) {
			this._activeSessionId = this._sessions[0].id;
			void this._persistSessions();
		} else if (retitled) {
			void this._persistSessions();
		}
	}

	private _coerceSession(raw: any): ChatSessionRecord {
		const messages = Array.isArray(raw?.messages) ? raw.messages : [];
		return {
			id: String(raw?.id || `s-${Date.now()}`),
			name: String(raw?.name || 'Chat'),
			messages,
			createdAt: typeof raw?.createdAt === 'number' ? raw.createdAt : Date.now(),
			memoryWorkspaceId: typeof raw?.memoryWorkspaceId === 'string' ? raw.memoryWorkspaceId : undefined,
			memoryWorkspacePath: typeof raw?.memoryWorkspacePath === 'string' ? raw.memoryWorkspacePath : undefined
		};
	}

	private async _persistSessions(): Promise<void> {
		this._retitleDefaultSessions();
		await this._sessionStore.save(this._sessions, this._activeSessionId);
	}

	private _pendingPrefill: { text: string; mode: string } | undefined;

	/** Text for the chat box, not sent (Customize's Try); kept until the chat view is ready. */
	public prefillInput(text: string, mode: 'agent' | 'ask' | 'chat'): void {
		this._pendingPrefill = { text, mode };
		if (this._hasChatSurface()) {
			this._postToWebviews({ type: 'prefillInput', text, mode });
			this._pendingPrefill = undefined;
		}
	}

	private _hasChatSurface(): boolean {
		return !!(this._view || this._editorPanel);
	}

	private _postToWebviews(message: unknown): void {
		void this._view?.webview.postMessage(message);
		void this._editorPanel?.webview.postMessage(message);
	}

	/** Shows or hides the chat list rail in every chat surface; remembered across restarts. */
	public async toggleSessionRail(): Promise<void> {
		const hidden = !this._context.globalState.get<boolean>(SESSION_RAIL_HIDDEN_KEY, false);
		await this._context.globalState.update(SESSION_RAIL_HIDDEN_KEY, hidden);
		this._postToWebviews({ type: 'sessionRail', hidden });
	}

	public isSidebarVisible(): boolean {
		return !!this._view?.visible;
	}

	/** Open chat as a draggable editor tab (singleton). */
	public async openInEditor(): Promise<void> {
		const panel = acquireEditorPanel({
			viewType: ChatPanelProvider.editorViewType,
			title: 'Nexora Chat',
			extensionUri: this._extensionUri
		});
		const isNew = this._editorPanel !== panel;
		this._editorPanel = panel;

		if (!isNew) {
			return;
		}

		this._editorAttached = false;
		panel.onDidDispose(() => {
			if (this._editorPanel !== panel) {
				return;
			}
			this._editorPanel = undefined;
			this._editorAttached = false;
		});

		gateEditorPanel(panel, (ready) => {
			if (this._editorAttached && this._editorPanel === ready) {
				return;
			}
			this._editorAttached = true;
			this._editorPanel = ready;
			this._attachChatHtml(ready.webview);
			ready.webview.onDidReceiveMessage((data: WebviewInboundMessage) => {
				void this._onWebviewMessage(data);
			});
			this._checkBackendStatus();
			this._checkAuthStatus();
			if (!this._wsUnsubscribe) {
				this._setupWebSocketListener();
			}
			void this._pushFirstRunCard();
			void this._broadcastSessions();
		});
	}

	private _readSessionRailWidth(): number {
		const raw = this._context.globalState.get(SESSION_RAIL_WIDTH_KEY);
		if (typeof raw !== 'number' || !Number.isFinite(raw)) {
			return SESSION_RAIL_WIDTH_DEFAULT;
		}
		const rounded = Math.round(raw);
		if (rounded < SESSION_RAIL_WIDTH_MIN) {
			return SESSION_RAIL_WIDTH_MIN;
		}
		if (rounded > SESSION_RAIL_WIDTH_MAX) {
			return SESSION_RAIL_WIDTH_MAX;
		}
		return rounded;
	}

	private async _persistSessionRailWidth(width: number): Promise<void> {
		if (typeof width !== 'number' || !Number.isFinite(width)) {
			return;
		}
		const rounded = Math.round(width);
		let clamped = rounded;
		if (clamped < SESSION_RAIL_WIDTH_MIN) {
			clamped = SESSION_RAIL_WIDTH_MIN;
		} else if (clamped > SESSION_RAIL_WIDTH_MAX) {
			clamped = SESSION_RAIL_WIDTH_MAX;
		}
		await this._context.globalState.update(SESSION_RAIL_WIDTH_KEY, clamped);
	}

	private _getActiveSession() {
		return this._sessions.find(s => s.id === this._activeSessionId);
	}

	private _isDefaultChatName(name: string): boolean {
		const n = String(name || '').trim();
		if (!n) {
			return true;
		}
		if (/^new chat$/i.test(n)) {
			return true;
		}
		return /^chat(?:\s+\d+)?$/i.test(n);
	}

	private _titleFromPrompt(text: string): string {
		const collapsed = String(text || '').replace(/\s+/g, ' ').trim();
		const max = 44;
		if (!collapsed) {
			return '';
		}
		if (collapsed.length <= max) {
			return collapsed;
		}
		let cut = collapsed.slice(0, max);
		const sp = cut.lastIndexOf(' ');
		if (sp >= 20) {
			cut = cut.slice(0, sp);
		}
		cut = cut.replace(/[\s.,;:!?-]+$/g, '');
		if (!cut) {
			cut = collapsed.slice(0, max).trim();
		}
		return cut + '...';
	}

	private _maybeApplyFirstPromptTitle(session: ChatSessionRecord): boolean {
		if (!this._isDefaultChatName(session.name)) {
			return false;
		}
		const firstUser = session.messages.find((m) => m.role === 'user' && String(m.content || '').trim());
		if (!firstUser) {
			return false;
		}
		const title = this._titleFromPrompt(firstUser.content);
		if (!title || title === session.name) {
			return false;
		}
		session.name = title;
		return true;
	}

	private _retitleDefaultSessions(): boolean {
		let changed = false;
		for (const session of this._sessions) {
			if (this._maybeApplyFirstPromptTitle(session)) {
				changed = true;
			}
		}
		return changed;
	}

	private async _recordUserMessage(content: string, mode?: ChatMode): Promise<ChatSessionRecord | undefined> {
		const session = this._getActiveSession();
		if (!session) {
			return undefined;
		}
		const entry: ChatSessionMessage = { role: 'user', content };
		if (this._pendingContextTags.length) {
			entry.context = this._pendingContextTags;
			this._pendingContextTags = [];
		}
		if (mode) {
			entry.mode = mode;
			entry.timestamp = Date.now();
		}
		session.messages.push(entry);
		this._maybeApplyFirstPromptTitle(session);
		void this._persistSessions();
		void this._broadcastSessions();
		return session;
	}

	/** Id, name and times only; the webview groups and sorts by updatedAt (last message, else creation). */
	private _sessionSummaries(): ChatSessionSummary[] {
		return this._sessions.map((s) => {
			let updatedAt = s.createdAt;
			for (let i = s.messages.length - 1; i >= 0; i--) {
				const ts = s.messages[i].timestamp;
				if (typeof ts === 'number') {
					updatedAt = Math.max(ts, s.createdAt);
					break;
				}
			}
			return { id: s.id, name: s.name, createdAt: s.createdAt, updatedAt };
		});
	}

	private async _broadcastSessions(): Promise<void> {
		if (!this._hasChatSurface()) {
			return;
		}
		this._postToWebviews({
			type: 'updateSessions',
			sessions: this._sessionSummaries(),
			activeSessionId: this._activeSessionId
		});
	}

	/** Re-sync webview message list from in-memory session (e.g. after sidebar visibility changes). */
	private _pushActiveSessionToWebview(): void {
		const session = this._getActiveSession();
		if (!this._hasChatSurface() || !session) {
			return;
		}
		this._postToWebviews({
			type: 'loadSession',
			sessionId: session.id,
			messages: session.messages ? [...session.messages] : []
		});
	}

	private _cloneActivityItems(items: ChatActivityItem[]): ChatActivityItem[] {
		return items.map((it) => ({ ...it }));
	}

	private _emitChatActivity(items: ChatActivityItem[]): void {
		this._lastActivityItems = this._cloneActivityItems(items);
		if (!this._hasChatSurface()) {
			return;
		}
		this._postToWebviews({
			type: 'chatActivity',
			items,
			caption: this._activityCaption(items)
		});
	}

	private _attachActivityToLastUser(items: ChatActivityItem[]): void {
		if (!items.length) {
			return;
		}
		const session = this._getActiveSession();
		if (!session) {
			return;
		}
		for (let i = session.messages.length - 1; i >= 0; i--) {
			if (session.messages[i].role === 'user') {
				session.messages[i].activity = this._cloneActivityItems(items);
				void this._persistSessions();
				return;
			}
		}
	}

	private _activityCaption(items: ChatActivityItem[]): string {
		const liveTerm = [...items].reverse().find(
			(i) => i.kind === 'terminal' && (i.status === 'running' || i.status === 'confirming')
		);
		if (liveTerm) {
			const cmd = String(liveTerm.command || liveTerm.label || '').replace(/^\$\s*/, '');
			if (liveTerm.status === 'confirming') {
				return `Waiting for Allow - $ ${cmd}`;
			}
			return `$ ${cmd} · ${formatElapsedMs(liveTerm.elapsedMs || 0)}`;
		}
		const running = items.find((i) => !i.done);
		return running?.label || 'Working...';
	}

	private _cancellationTokenFromReply(reply?: InFlightReply): vscode.CancellationToken | undefined {
		if (!reply) {
			return undefined;
		}
		const emitter = new vscode.EventEmitter<void>();
		const fire = () => emitter.fire();
		if (reply.signal.aborted) {
			setTimeout(fire, 0);
		} else {
			reply.signal.addEventListener('abort', fire, { once: true });
		}
		return {
			get isCancellationRequested() {
				return reply.isCancelled();
			},
			onCancellationRequested: emitter.event
		};
	}

	private _applyTerminalProgress(
		activityItems: ChatActivityItem[],
		toolCallId: string,
		progress: TerminalCommandProgress
	): void {
		const item = activityItems.find((a) => a.id === `tool-${toolCallId}`);
		if (!item) {
			return;
		}
		item.kind = 'terminal';
		item.command = progress.command;
		item.elapsedMs = progress.elapsedMs;
		item.preview = progress.preview;
		item.status = progress.status;
		item.exitCode = progress.exitCode;
		item.label = `$ ${progress.command}`.trim();
		item.done = progress.status !== 'running' && progress.status !== 'confirming';
	}

	private _pushToolActivity(activityItems: ChatActivityItem[], tc: ToolCall): void {
		const existingTool = activityItems.find((a) => a.id === `tool-${tc.id}`);
		if (existingTool) {
			return;
		}
		const isTerminal = tc.name === 'run_terminal_command';
		activityItems.push({
			id: `tool-${tc.id}`,
			label: this._formatToolLabel(tc.name, tc.arguments),
			done: false,
			kind: isTerminal ? 'terminal' : 'step',
			command: isTerminal ? String(tc.arguments.command || '') : undefined,
			status: isTerminal ? 'confirming' : undefined
		});
	}

	private _clearChatActivity(): void {
		const items = this._lastActivityItems;
		this._attachActivityToLastUser(items);
		if (this._hasChatSurface()) {
			this._postToWebviews({
				type: 'chatActivityFold',
				items
			});
		}
		this._lastActivityItems = [];
	}

	private async _appendAssistantToSession(content: string): Promise<void> {
		const session = this._getActiveSession();
		if (!session) {
			return;
		}
		session.messages.push({ role: 'assistant', content });
		await this._persistSessions();
	}

	private _mapUiModelToLiteLlm(model?: string): string | undefined {
		// Legacy session aliases only. Catalog ids (including "auto") pass through unchanged.
		const modelMap: Record<string, string> = {
			'claude-haiku': 'anthropic/claude-3-haiku-20240307',
			'claude-sonnet': 'anthropic/claude-3-5-sonnet-20241022',
			'gpt-4o-mini': 'openai/gpt-4o-mini',
			'gpt-4o': 'openai/gpt-4o',
			'anthropic/claude-3.5-sonnet': 'anthropic/claude-3-5-sonnet-20241022'
		};
		const raw = (model || '').trim() || getSettingsService().getPreferences().defaultModel.trim();
		if (!raw) {
			return undefined;
		}
		return modelMap[raw] || raw;
	}

	public resolveWebviewView(
		webviewView: vscode.WebviewView,
		_context: vscode.WebviewViewResolveContext,
		_token: vscode.CancellationToken
	) {
		this._view = webviewView;

		// `retainContextWhenHidden` keeps the webview alive when switching Activity Bar views.
		// Some @types versions don't include it on `WebviewOptions`, but VS Code supports it at runtime.
		const webviewOpts: vscode.WebviewOptions & { retainContextWhenHidden?: boolean } = {
			enableScripts: true,
			localResourceRoots: [this._extensionUri],
			retainContextWhenHidden: true
		};
		webviewView.webview.options = webviewOpts;

		this._attachChatHtml(webviewView.webview);

		webviewView.onDidChangeVisibility(() => {
			if (!webviewView.visible) {
				return;
			}
			this._pushActiveSessionToWebview();
			void this._broadcastSessions();
			void this._pushSuggestions();
			void this._pushFirstRunCard();
			void this._pushModelPicker();
		});

		webviewView.webview.onDidReceiveMessage((data: WebviewInboundMessage) => {
			void this._onWebviewMessage(data);
		});

		this._checkBackendStatus();
		this._checkAuthStatus();
		if (!this._wsUnsubscribe) {
			this._setupWebSocketListener();
		}
		void this._pushFirstRunCard();
		void this._broadcastSessions();
	}

	private _attachChatHtml(webview: vscode.Webview): void {
		const initialState: ChatInitialState = {
			connected: false,
			auth: { github: false, vercel: false, supabase: false, stripe: false, v0: false, elevenlabs: false, tavily: false },
			messages: this._getActiveSession()?.messages || [],
			sessions: this._sessionSummaries(),
			activeSessionId: this._activeSessionId,
			sessionRailWidth: this._readSessionRailWidth(),
			sessionRailHidden: this._context.globalState.get<boolean>(SESSION_RAIL_HIDDEN_KEY, false),
			submitWithCtrlEnter: getSubmitWithCtrlEnter(),
			selectedModelId: getSettingsService(this._context).getPreferences().defaultModel || 'auto'
		};
		webview.html = getChatWebviewHtml(webview, this._extensionUri, initialState);
	}

	private async _onWebviewMessage(data: WebviewInboundMessage): Promise<void> {
		if (data.type === 'chatWebviewReady') {
			this._pushActiveSessionToWebview();
			this._pushChatComposerSettings();
			void this._pushModelPicker();
			void this._broadcastSessions();
			void this._pushSuggestions();
			void this._pushFirstRunCard();
			this._pushComposerState();
			void this._refreshCustomCommands();
			if (this._pendingPrefill) {
				this._postToWebviews({ type: 'prefillInput', ...this._pendingPrefill });
				this._pendingPrefill = undefined;
			}
			return;
		}
		if (data.type === 'requestCustomCommands') {
			await this._refreshCustomCommands();
			return;
		}
		// "/name text" for one of the user's command files: send the command's prompt instead.
		// Then the user's UserPromptSubmit / SessionStart hooks, which may add context or stop it.
		if (data.type === 'sendMessage' || data.type === 'askWorkspace') {
			const mode = data.type === 'sendMessage' ? 'chat' : 'ask';
			const expanded = await this._expandCustomCommand(data.message, mode);
			const ready = expanded === undefined ? undefined : await this._applyPromptHooks(expanded, mode);
			if (ready === undefined) {
				return;
			}
			data.message = ready;
		} else if (data.type === 'generatePlan' || data.type === 'executeRequest' || data.type === 'runAgent') {
			const mode = data.type === 'runAgent' ? 'agent' : 'plan';
			const expanded = await this._expandCustomCommand(data.request, mode);
			const ready = expanded === undefined ? undefined : await this._applyPromptHooks(expanded, mode);
			if (ready === undefined) {
				return;
			}
			data.request = ready;
		}
		if (data.type === 'sendMessage' || data.type === 'askWorkspace' || data.type === 'generatePlan'
			|| data.type === 'executeRequest' || data.type === 'runAgent') {
			this._pendingContextBlocks = this._contextTagBlocks(data.context);
			this._pendingContextTags = (data.context || []).filter((t) => t.kind === 'selection' && t.text);
		}
		if (data.type === 'sendMessage') {
			await this._handleUserMessage(data.message, data.model);
		} else if (data.type === 'requestAtComplete') {
			await this._handleRequestAtComplete(data.prefix);
		} else if (data.type === 'askWorkspace') {
			await this._handleAskWorkspaceMessage(data.message, data.model);
		} else if (data.type === 'newSession') {
			await this._handleNewSession();
		} else if (data.type === 'switchSession') {
			await this._handleSwitchSession(data.sessionId);
		} else if (data.type === 'deleteSession') {
			await this._handleDeleteSession(data.sessionId);
		} else if (data.type === 'renameSession') {
			await this._handleRenameSession(data.sessionId, data.name);
		} else if (data.type === 'persistSessionRailWidth') {
			await this._persistSessionRailWidth(data.width);
		} else if (data.type === 'openPage') {
			const page = Object.prototype.hasOwnProperty.call(CHAT_PAGES, data.page) ? CHAT_PAGES[data.page] : undefined;
			if (page) {
				await vscode.commands.executeCommand(page.command, ...page.args);
			}
		} else if (data.type === 'checkBackend') {
			await this._checkBackendStatus();
		} else if (data.type === 'generateCode') {
			await this._handleCodeGeneration(data.prompt, data.connector);
		} else if (data.type === 'connectGitHub') {
			await this._handleGitHubConnect();
		} else if (data.type === 'connectVercel') {
			await this._handleVercelConnect();
		} else if (data.type === 'toggleSaas') {
			await this._handleSaasToggle(data.provider);
		} else if (data.type === 'openSettings') {
			await this._handleOpenSettings(data.section);
		} else if (data.type === 'openUrl') {
			await openUrlFromChat(data.url);
		} else if (data.type === 'saveFirstRunKey') {
			await this._handleSaveFirstRunKey(data.provider, data.key);
		} else if (data.type === 'dismissFirstRunCard') {
			await this._dismissFirstRunCard();
		} else if (data.type === 'cloudSignIn') {
			await vscode.commands.executeCommand('nexora.cloudSignIn');
		} else if (data.type === 'setRunMode') {
			await this._setRunMode(data.runMode);
		} else if (data.type === 'setEffort') {
			await getSettingsService(this._context).setAgentEffort(data.effort);
			this._pushComposerState();
		} else if (data.type === 'runSlash') {
			await this._runSlash(data.command);
		} else if (data.type === 'requestSelection') {
			this._postSelectionTag();
		} else if (data.type === 'requestOpenEditors') {
			this._postOpenEditorTags();
		} else if (data.type === 'requestFolder') {
			await this._postFolderTag();
		} else if (data.type === 'deployProject') {
			await this._handleDeployment(data.prompt, data.repoName, data.projectName);
		} else if (data.type === 'checkAuthStatus') {
			await this._checkAuthStatus();
		} else if (data.type === 'generatePlan') {
			await this._handlePlanGeneration(data.request, data.model);
		} else if (data.type === 'approvePlan') {
			await this._handleApprovePlan(data.planId);
		} else if (data.type === 'retryPlanTask') {
			await this._handleRetryPlanTask(data.planId, data.taskId);
		} else if (data.type === 'cancelPlan') {
			await this._handleCancelPlan(data.planId);
		} else if (data.type === 'modifyPlan') {
			await this._handleModifyPlan(data.planId, data.modification);
		} else if (data.type === 'runFix') {
			await this._runFix(data.fix);
		} else if (data.type === 'updateStepInputs') {
			if (typeof data.planId === 'string' && typeof data.taskId === 'string'
				&& data.inputs && typeof data.inputs === 'object') {
				await this._handleModifyPlan(data.planId, { update_inputs: { [data.taskId]: data.inputs } });
			}
		} else if (data.type === 'indexWorkspace') {
			await this._handleIndexWorkspace();
		} else if (data.type === 'showEngineOutput') {
			showEngineOutput();
		} else if (data.type === 'executeRequest') {
			await this._handleExecuteRequest(data.request, data.model);
		} else if (data.type === 'runAgent') {
			await this._handleRunAgent(data.request, data.model);
		} else if (data.type === 'rewindTo') {
			await this._rewindTo(data.ordinal, data.text);
		} else if (data.type === 'restoreCheckpoint') {
			await this._restoreCheckpoint(data.id);
		} else if (data.type === 'stopGeneration') {
			this._abortInFlightReply();
		} else if (data.type === 'confirmSaveTemplate') {
			await this._handleConfirmSaveTemplate(data);
		} else if (data.type === 'cancelSaveTemplate') {
			return;
		} else if (data.type === 'acceptSuggestion') {
			await this._handleAcceptSuggestion(data.id);
		} else if (data.type === 'dismissSuggestion') {
			await this._handleDismissSuggestion(data.id, data.permanent);
		} else if (data.type === 'requestSuggestions') {
			void this._pushSuggestions();
		} else if (data.type === 'requestModelPicker') {
			void this._pushModelPicker();
		} else if (data.type === 'selectModel') {
			await this._handleSelectModel(data.modelId);
		}
	}

	private async _handleNewSession(): Promise<void> {
		const id = `s-${Date.now()}`;
		this._sessions.unshift({
			id,
			name: 'New chat',
			messages: [],
			createdAt: Date.now()
		});
		this._activeSessionId = id;
		await this._persistSessions();
		await this._broadcastSessions();
		if (this._hasChatSurface()) {
			this._postToWebviews({
				type: 'loadSession',
				sessionId: id,
				messages: []
			});
		}
	}

	/** Week 12: Public method to create a new session from command */
	public async createNewSession(): Promise<void> {
		await this._handleNewSession();
		// Focus the chat panel
		vscode.commands.executeCommand('nexora.chatPanel.focus');
	}

	/** Week 12: Public method to cancel current operation from command */
	public async cancelCurrentOperation(): Promise<void> {
		this._abortInFlightReply();
		if (this._currentPlanId) {
			await this._handleCancelPlan(this._currentPlanId);
		}
		await vscode.commands.executeCommand('nexora.setOperationInProgress', false);
	}

	/** Week 12: Check if an operation is in progress */
	public isOperationInProgress(): boolean {
		return !!this._currentPlanId || !!this._replyAbort;
	}

	private async _syncOperationContext(): Promise<void> {
		await vscode.commands.executeCommand(
			'nexora.setOperationInProgress',
			!!this._currentPlanId || !!this._replyAbort
		);
	}

	private _abortInFlightReply(): void {
		if (this._replyAbort && !this._replyAbort.signal.aborted) {
			this._replyAbort.abort();
		}
	}

	private _paintWorking(): void {
		if (!this._hasChatSurface()) {
			return;
		}
		this._postToWebviews({
			type: 'addMessage',
			role: 'assistant',
			content: '',
			isLoading: true
		});
		this._emitChatActivity([{ id: 'agent', label: 'Working...', done: false }]);
	}

	private async _backendReady(): Promise<boolean> {
		if (this._backendConnected) {
			return true;
		}
		const ok = await getBackendClient().checkHealth();
		this._backendConnected = ok;
		if (this._hasChatSurface()) {
			this._postToWebviews({
				type: 'backendStatus',
				connected: ok
			});
		}
		return ok;
	}

	private _noteBackendDown(): void {
		this._backendConnected = false;
		getBackendClient().markUnhealthy();
	}

	private _beginReply(): InFlightReply | undefined {
		if (this._replyAbort) {
			return undefined;
		}
		const controller = new AbortController();
		this._replyAbort = controller;
		void this._syncOperationContext();
		if (this._hasChatSurface()) {
			this._postToWebviews({ type: 'generationRunning', running: true });
		}
		return {
			controller,
			signal: controller.signal,
			isCancelled: () => controller.signal.aborted || this._replyAbort !== controller
		};
	}

	private _endReply(reply: InFlightReply): void {
		if (this._replyAbort !== reply.controller) {
			return;
		}
		this._replyAbort = undefined;
		void this._syncOperationContext();
		if (this._hasChatSurface()) {
			this._postToWebviews({ type: 'generationRunning', running: false });
		}
	}

	private _assertReply(reply?: InFlightReply): void {
		if (reply && reply.isCancelled()) {
			throw new RequestCancelledError();
		}
	}

	private async _streamChatToWebview(
		message: string,
		workspacePath: string | undefined,
		llmModel: string | undefined,
		sessionId: string | undefined,
		workspaceId: string | undefined,
		reply: InFlightReply
	): Promise<string> {
		const client = getBackendClient();
		let assembled = '';
		let finished = false;
		for await (const ev of client.chatStream(message, workspacePath, llmModel, {
			session_id: sessionId,
			workspace_id: workspaceId,
			signal: reply.signal,
			effort: getSettingsService(this._context).getPreferences().agentEffort
		})) {
			this._assertReply(reply);
			if (ev.type === 'token' && ev.content) {
				assembled += ev.content;
				this._postToWebviews({ type: 'appendToken', content: ev.content });
			} else if (ev.type === 'remembered') {
				// Chat mode has no tools, so the engine saved this fact itself.
				// Show what it stored: a silent write the user cannot see is
				// a write they cannot correct.
				this._postToWebviews({ type: 'memoryNote', value: ev.value || '' });
			} else if (ev.type === 'done') {
				if (typeof ev.content === 'string' && ev.content.length > 0) {
					assembled = ev.content;
				}
				this._postToWebviews({ type: 'finishMessage' });
				finished = true;
				this._postModelNote(ev.model_switch, reply);
			} else if (ev.type === 'model_unavailable') {
				const failed = (ev.model || llmModel || 'unknown').trim();
				throw new ModelUnavailableSignal(failed);
			} else if (ev.type === 'error') {
				const unavailable = parseModelUnavailable(ev.message);
				if (unavailable) {
					throw new ModelUnavailableSignal(unavailable);
				}
				throw new Error(ev.message || 'Chat stream error');
			}
		}
		if (!finished) {
			this._postToWebviews({ type: 'finishMessage' });
		}
		return assembled;
	}

	/**
	 * Say under the reply that another model answered, and why. A fallback the user
	 * cannot see makes every later answer, cost and measurement look like the model
	 * they picked.
	 */
	private _postModelNote(modelSwitch: ModelSwitch | undefined, reply?: InFlightReply): void {
		if (!modelSwitch || !modelSwitch.used) {
			return;
		}
		const key = `${modelSwitch.requested}>${modelSwitch.used}`;
		if (reply) {
			reply.modelNotes = reply.modelNotes || new Set<string>();
			if (reply.modelNotes.has(key)) {
				return;
			}
			reply.modelNotes.add(key);
		}
		this._postToWebviews({ type: 'modelNote', modelSwitch });
	}

	private async _consumeStreamedAgentTurn(
		messages: AgentMessage[],
		workspaceId: string,
		workspacePath: string,
		model: string | undefined,
		mode: AgentMode,
		sessionId: string | undefined,
		reply?: InFlightReply,
		subagent?: string
	): Promise<AgentTurnResponse> {
		const client = getBackendClient();
		let assembled = '';
		let modelUsed = '';
		let toolCalls: ToolCall[] | undefined;
		let startedTokens = false;
		let usagePromptTokens = 0;
		let usageCompletionTokens = 0;
		let usageCachedTokens = 0;
		let usageCostUsd = 0;
		const liveEdit = workspacePath ? new LiveEditView(workspacePath) : undefined;

		try {
			for await (const ev of client.agentTurnStream(
				messages,
				workspaceId,
				workspacePath,
				model,
				mode,
				sessionId,
				reply?.signal,
				getSettingsService(this._context).getPreferences().agentEffort,
				subagent
			)) {
				this._assertReply(reply);
				if (ev.type === 'tool_delta') {
					liveEdit?.push(ev.index ?? 0, ev.name || '', ev.arguments || '');
				} else if (ev.type === 'token' && ev.content) {
					if (toolCalls && toolCalls.length > 0) {
						continue;
					}
					startedTokens = true;
					assembled += ev.content;
					// A subagent's text goes to its card with its answer, not into the main reply.
					if (!subagent && this._hasChatSurface()) {
						this._postToWebviews({ type: 'appendToken', content: ev.content });
					}
				} else if (ev.type === 'tool_calls' && Array.isArray(ev.tool_calls) && ev.tool_calls.length > 0) {
					toolCalls = ev.tool_calls as ToolCall[];
				} else if (ev.type === 'done') {
					if (typeof ev.content === 'string' && ev.content.length > 0 && !(toolCalls && toolCalls.length > 0)) {
						assembled = ev.content;
					}
					if (ev.model_used) {
						modelUsed = ev.model_used;
					}
					this._postModelNote(ev.model_switch, reply);
					if (ev.usage) {
						usagePromptTokens = ev.usage.prompt_tokens || 0;
						usageCompletionTokens = ev.usage.completion_tokens || 0;
						usageCachedTokens = ev.usage.cached_tokens || 0;
					}
					usageCostUsd = typeof ev.cost_usd === 'number' ? ev.cost_usd : 0;
				} else if (ev.type === 'model_unavailable') {
					const failed = (ev.model || model || modelUsed || 'unknown').trim();
					throw new ModelUnavailableSignal(failed);
				} else if (ev.type === 'error') {
					const unavailable = parseModelUnavailable(ev.message);
					if (unavailable) {
						throw new ModelUnavailableSignal(unavailable);
					}
					throw new Error(ev.message || 'Agent stream error');
				}
			}
		} finally {
			await liveEdit?.finish();
		}

		// Per-turn cost. The engine prices it from its registry, cache reads included.
		if (this._hasChatSurface() && (usagePromptTokens > 0 || usageCompletionTokens > 0)) {
			this._postToWebviews({
				type: 'costUpdate',
				cost_usd: usageCostUsd,
				tokens_in: usagePromptTokens,
				tokens_out: usageCompletionTokens,
				tokens_cached: usageCachedTokens
			});
		}

		if (toolCalls && toolCalls.length > 0) {
			// Keep what the model said before calling tools ("First commit done, now the repo...").
			return { type: 'tool_calls', content: assembled, tool_calls: toolCalls, model_used: modelUsed || 'unknown', cost_usd: usageCostUsd };
		}

		const unavailableFinal = parseModelUnavailable(assembled);
		if (unavailableFinal) {
			throw new ModelUnavailableSignal(unavailableFinal);
		}

		// A subagent's answer belongs to its card and to the main agent, not to the main reply:
		// closing that bubble here would end the reply (and hide Stop) while the run goes on.
		if (subagent) {
			// nothing to post
		} else if (startedTokens && this._hasChatSurface()) {
			this._postToWebviews({ type: 'finishMessage' });
		} else if (this._hasChatSurface()) {
			this._postToWebviews({
				type: 'addMessage',
				role: 'assistant',
				content: assembled || 'No response generated.',
				isLoading: false
			});
		}

		return {
			type: 'final',
			content: assembled || 'No response generated.',
			model_used: modelUsed || 'unknown',
			cost_usd: usageCostUsd
		};
	}

	private async _nextAgentLoopTurn(
		messages: AgentMessage[],
		workspaceId: string,
		workspacePath: string,
		model: string | undefined,
		mode: AgentMode,
		sessionId: string | undefined,
		reply?: InFlightReply,
		subagent?: string
	): Promise<AgentTurnResponse> {
		return this._consumeStreamedAgentTurn(
			messages,
			workspaceId,
			workspacePath,
			model,
			mode,
			sessionId,
			reply,
			subagent
		);
	}

	private async _finishStopped(reply: InFlightReply, mode?: ChatMode): Promise<void> {
		if (this._replyAbort !== reply.controller) {
			return;
		}
		this._clearChatActivity();
		const stopped = 'Stopped.';
		const sessionAfter = this._getActiveSession();
		if (sessionAfter) {
			const entry: ChatSessionMessage = { role: 'assistant', content: stopped };
			if (mode) {
				entry.mode = mode;
				entry.timestamp = Date.now();
			}
			sessionAfter.messages.push(entry);
			await this._persistSessions();
		}
		if (this._hasChatSurface()) {
			this._postToWebviews({
				type: 'addMessage',
				role: 'assistant',
				content: stopped,
				isLoading: false,
				stopped: true
			});
		}
	}

	public showPlanApproval(plan: any): void {
		if (!this._hasChatSurface() || !plan) {
			return;
		}
		if (plan.plan_id) {
			this._currentPlanId = plan.plan_id;
			void this._syncOperationContext();
			const wsClient = getOrchestrationWebSocket('default');
			if (wsClient.isConnected()) {
				wsClient.subscribeToPlan(plan.plan_id);
			}
		}
		this._postToWebviews({
			type: 'showPlanApproval',
			plan
		});
		void vscode.commands.executeCommand('nexora.updateTaskTreeFromPlan', plan);
		void vscode.commands.executeCommand('nexora.updateWorkflowPlan', plan);
		void vscode.commands.executeCommand('nexora.chatPanel.focus');
		void this._maybeAutoApprovePlan(plan.plan_id);
	}

	private async _maybeAutoApprovePlan(planId: string | undefined): Promise<void> {
		if (!planId || !getAgentFlag('autoApproveModeSwitch')) {
			return;
		}
		await this._handleApprovePlan(planId);
	}

	private async _resolveWorkspaceIdForPath(
		workspacePath: string,
		active: ChatSessionRecord | undefined
	): Promise<string> {
		if (this._cachedWorkspaceId && this._cachedWorkspacePath === workspacePath) {
			if (active && active.memoryWorkspaceId !== this._cachedWorkspaceId) {
				active.memoryWorkspaceId = this._cachedWorkspaceId;
				active.memoryWorkspacePath = workspacePath;
				void this._persistSessions();
			}
			return this._cachedWorkspaceId;
		}
		const sessionCached = active?.memoryWorkspaceId;
		if (sessionCached && !sessionCached.startsWith('temp_') && active?.memoryWorkspacePath === workspacePath) {
			this._cachedWorkspaceId = sessionCached;
			this._cachedWorkspacePath = workspacePath;
			return sessionCached;
		}
		const workspaceId = deriveWorkspaceId(workspacePath);
		this._cachedWorkspaceId = workspaceId;
		this._cachedWorkspacePath = workspacePath;
		if (active) {
			active.memoryWorkspaceId = workspaceId;
			active.memoryWorkspacePath = workspacePath;
			void this._persistSessions();
		}
		return workspaceId;
	}

	private async _workspaceContext(): Promise<{ workspaceId?: string; workspacePath?: string }> {
		const workspacePath = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
		const active = this._getActiveSession();
		if (!workspacePath) {
			return { workspaceId: active ? `session_${active.id}` : undefined };
		}
		const workspaceId = await this._resolveWorkspaceIdForPath(workspacePath, active);
		return { workspaceId, workspacePath };
	}

	private _escapeAtGlob(value: string): string {
		return value.replace(/\\/g, '/').replace(/[\[\]\{\}\*\?]/g, '\\$&');
	}

	private _toAtPosixRel(uri: vscode.Uri): string {
		const includeRoot = (vscode.workspace.workspaceFolders?.length || 0) > 1;
		return vscode.workspace.asRelativePath(uri, includeRoot).replace(/\\/g, '/');
	}

	private async _handleRequestAtComplete(prefix: string): Promise<void> {
		if (!this._hasChatSurface()) {
			return;
		}
		const items = await this._collectAtCompleteItems(prefix || '');
		this._postToWebviews({
			type: 'atCompleteResults',
			items
		});
	}

	private async _collectAtCompleteItems(
		prefix: string
	): Promise<Array<{ icon: string; label: string; path: string; kind: 'file' | 'folder' }>> {
		const folders = vscode.workspace.workspaceFolders;
		if (!folders || folders.length === 0) {
			return [];
		}

		const needle = prefix.replace(/\\/g, '/').replace(/^\.\//, '');
		const needleLower = needle.toLowerCase();
		const escaped = this._escapeAtGlob(needle);
		const exclude = '**/node_modules/**';
		const globs = new Set<string>();
		if (!escaped) {
			globs.add('**/*');
		} else {
			globs.add(`${escaped}**`);
			globs.add(`**/${escaped}**`);
			globs.add(`**/*${escaped}*`);
		}

		const fileUris: vscode.Uri[] = [];
		const seenFiles = new Set<string>();
		for (const glob of globs) {
			const matches = await vscode.workspace.findFiles(glob, exclude, 20);
			for (const uri of matches) {
				if (seenFiles.has(uri.fsPath)) {
					continue;
				}
				seenFiles.add(uri.fsPath);
				fileUris.push(uri);
			}
			if (fileUris.length >= 20) {
				break;
			}
		}

		const items: Array<{ icon: string; label: string; path: string; kind: 'file' | 'folder'; score: number }> = [];
		const seenPaths = new Set<string>();

		const scorePath = (rel: string): number => {
			const lower = rel.toLowerCase();
			const base = path.posix.basename(lower);
			if (!needleLower) {
				return 0;
			}
			if (lower === needleLower || base === needleLower) {
				return 0;
			}
			if (lower.startsWith(needleLower) || base.startsWith(needleLower)) {
				return 1;
			}
			if (lower.includes(needleLower) || base.includes(needleLower)) {
				return 2;
			}
			return 3;
		};

		const pushItem = (kind: 'file' | 'folder', rel: string) => {
			if (!rel || seenPaths.has(rel)) {
				return;
			}
			if (needleLower && scorePath(rel) > 2) {
				return;
			}
			seenPaths.add(rel);
			const label = path.posix.basename(rel) || rel;
			items.push({
				icon: kind === 'folder' ? 'dir' : 'file',
				label,
				path: rel,
				kind,
				score: scorePath(rel)
			});
		};

		for (const folder of folders) {
			if (!needleLower || folder.name.toLowerCase().includes(needleLower)) {
				const rel = folders.length > 1 ? folder.name : '.';
				if (!seenPaths.has(rel)) {
					seenPaths.add(rel);
					items.push({
						icon: 'dir',
						label: folder.name,
						path: rel,
						kind: 'folder',
						score: scorePath(folder.name)
					});
				}
			}
		}

		for (const uri of fileUris) {
			const rel = this._toAtPosixRel(uri);
			const dir = path.posix.dirname(rel);
			if (dir && dir !== '.') {
				pushItem('folder', dir);
			}
			pushItem('file', rel);
		}

		items.sort((a, b) => {
			if (a.kind !== b.kind) {
				return a.kind === 'folder' ? -1 : 1;
			}
			if (a.score !== b.score) {
				return a.score - b.score;
			}
			return a.path.length - b.path.length || a.path.localeCompare(b.path);
		});

		return items.slice(0, 20).map(({ icon, label, path: itemPath, kind }) => ({ icon, label, path: itemPath, kind }));
	}

	private _parseAtMentions(text: string): string[] {
		const found: string[] = [];
		const re = /(^|[\s])@(?:"([^"]+)"|'([^']+)'|([^\s@]+))/g;
		let match: RegExpExecArray | null = re.exec(text);
		while (match) {
			const raw = (match[2] || match[3] || match[4] || '').replace(/[.,;:!?)]+$/, '').trim();
			if (raw && !found.includes(raw)) {
				found.push(raw);
			}
			match = re.exec(text);
		}
		return found;
	}

	private async _resolveAtMentionUri(mention: string): Promise<vscode.Uri | undefined> {
		const folders = vscode.workspace.workspaceFolders;
		if (!folders || folders.length === 0) {
			return undefined;
		}
		const normalized = mention.replace(/\\/g, '/').replace(/^\.\//, '');
		if (path.isAbsolute(mention)) {
			return vscode.Uri.file(mention);
		}
		if (normalized === '.' || normalized === '') {
			return folders[0].uri;
		}
		for (const folder of folders) {
			if (folder.name === normalized || this._toAtPosixRel(folder.uri) === normalized) {
				return folder.uri;
			}
		}
		for (const folder of folders) {
			const candidate = vscode.Uri.joinPath(folder.uri, normalized);
			try {
				await vscode.workspace.fs.stat(candidate);
				return candidate;
			} catch {
				// try next folder
			}
		}
		const base = path.posix.basename(normalized);
		if (!base) {
			return undefined;
		}
		const matches = await vscode.workspace.findFiles(`**/${this._escapeAtGlob(base)}`, '**/node_modules/**', 5);
		const exact = matches.find(uri => this._toAtPosixRel(uri) === normalized);
		return exact || matches[0];
	}

	private async _readAtMentionBlock(mention: string): Promise<string | undefined> {
		const uri = await this._resolveAtMentionUri(mention);
		if (!uri) {
			return `[Context: ${mention}]\n(not found in workspace)`;
		}
		let stat: vscode.FileStat;
		try {
			stat = await vscode.workspace.fs.stat(uri);
		} catch {
			return `[Context: ${mention}]\n(not found in workspace)`;
		}

		const rel = this._toAtPosixRel(uri);
		if (stat.type & vscode.FileType.Directory) {
			const entries = await vscode.workspace.fs.readDirectory(uri);
			const names = entries.slice(0, 50).map(([name, type]) => {
				return type & vscode.FileType.Directory ? `${name}/` : name;
			});
			const extra = entries.length > 50 ? `\n... (${entries.length - 50} more)` : '';
			return `[Context: ${rel}]\n${names.join('\n')}${extra}`;
		}

		const bytes = await vscode.workspace.fs.readFile(uri);
		const text = new TextDecoder('utf8').decode(bytes);
		if (text.includes('\u0000')) {
			return `[Context: ${rel}]\n(binary file omitted)`;
		}
		const maxChars = 4000;
		if (text.length <= maxChars) {
			return `[Context: ${rel}]\n\`\`\`\n${text}\n\`\`\``;
		}
		return `[Context: ${rel}]\n\`\`\`\n${text.slice(0, maxChars)}\n\`\`\`\n... (truncated)`;
	}

	// --- composer (src/webview/chat/composer.js) ---------------------------

	private _pushComposerState(): void {
		if (!this._hasChatSurface()) {
			return;
		}
		const editor = vscode.window.activeTextEditor;
		this._postToWebviews({
			type: 'composerState',
			runMode: getAgentRunMode(),
			effort: getSettingsService(this._context).getPreferences().agentEffort,
			hasSelection: !!editor && !editor.selection.isEmpty
		});
	}

	private _scheduleComposerState(): void {
		clearTimeout(this._selectionTimer);
		this._selectionTimer = setTimeout(() => this._pushComposerState(), 300);
	}

	/** The approval chip writes the same setting as Settings; getAgentRunMode() reads it on every tool call. */
	private async _setRunMode(runMode: RunMode): Promise<void> {
		try {
			await vscode.workspace.getConfiguration('nexora').update('agent.runMode', runMode, vscode.ConfigurationTarget.Global);
		} catch (error) {
			void vscode.window.showWarningMessage(`Could not change the approval mode: ${error instanceof Error ? error.message : String(error)}`);
		}
		this._pushComposerState();
	}

	private _contextTagBlocks(tags: ContextTag[] | undefined): string[] {
		return (tags || [])
			.filter((t) => t.kind === 'selection' && t.text)
			.map((t) => `[Context: ${t.label}]\n\`\`\`\n${t.text}\n\`\`\``);
	}

	private _postSelectionTag(): void {
		const editor = vscode.window.activeTextEditor;
		if (!editor || editor.selection.isEmpty) {
			return;
		}
		const sel = editor.selection;
		const label = `${path.basename(editor.document.uri.fsPath || editor.document.fileName)}:${sel.start.line + 1}-${sel.end.line + 1}`;
		const text = editor.document.getText(sel).slice(0, 8000);
		this._postToWebviews({ type: 'contextTags', tags: [{ kind: 'selection', label, text }] });
	}

	/** Workspace-relative POSIX path, or undefined for a file outside the workspace. */
	private _workspaceRel(uri: vscode.Uri): string | undefined {
		if (!vscode.workspace.getWorkspaceFolder(uri)) {
			return undefined;
		}
		const rel = vscode.workspace.asRelativePath(uri, false);
		return rel && !path.isAbsolute(rel) ? rel.replace(/\\/g, '/') : undefined;
	}

	private _postOpenEditorTags(): void {
		const tags: ContextTag[] = [];
		for (const group of vscode.window.tabGroups.all) {
			for (const tab of group.tabs) {
				if (tags.length >= 10 || !(tab.input instanceof vscode.TabInputText)) {
					continue;
				}
				const rel = this._workspaceRel(tab.input.uri);
				if (rel && !tags.some((t) => t.path === rel)) {
					tags.push({ kind: 'file', label: rel, path: rel });
				}
			}
		}
		if (tags.length) {
			this._postToWebviews({ type: 'contextTags', tags });
		}
	}

	private async _postFolderTag(): Promise<void> {
		const picked = await vscode.window.showOpenDialog({
			canSelectFolders: true,
			canSelectFiles: false,
			canSelectMany: false,
			defaultUri: vscode.workspace.workspaceFolders?.[0]?.uri,
			openLabel: 'Add folder'
		});
		if (!picked?.[0]) {
			return;
		}
		const rel = this._workspaceRel(picked[0]);
		if (!rel) {
			void vscode.window.showInformationMessage('Pick a folder inside this workspace.');
			return;
		}
		this._postToWebviews({ type: 'contextTags', tags: [{ kind: 'folder', label: rel, path: rel }] });
	}

	/** The user's command files (built-in names and hidden ones left out), for the / menu. */
	private _customCommands: CustomCommand[] = [];

	private async _refreshCustomCommands(): Promise<void> {
		const folder = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
		const list = await getBackendClient().customize().list(folder);
		this._customCommands = (list?.commands || [])
			.filter((c) => !c.shadowed_by && BUILTIN_SLASH.indexOf(c.name) < 0)
			.map((c) => ({ name: c.name, description: c.description, argument_hint: c.argument_hint }));
		this._postToWebviews({ type: 'customCommands', commands: this._customCommands });
	}

	/**
	 * The prompt to send for a message: the text as typed, or a command file's prompt for
	 * "/name text". undefined when the command could not be expanded (the error is shown).
	 */
	private async _expandCustomCommand(text: string, mode: 'chat' | 'ask' | 'agent' | 'plan'): Promise<string | undefined> {
		let call = customCommandFor(text, this._customCommands);
		const parsed = parseSlash(text);
		if (!call && parsed && BUILTIN_SLASH.indexOf(parsed.name) < 0) {
			// Maybe added since the list was read (Customize New, Examples, Copy): read it again.
			await this._refreshCustomCommands();
			call = customCommandFor(text, this._customCommands);
		}
		if (!call) {
			return text;
		}
		try {
			return await getBackendClient().customize().expandCommand(call.name, call.args, vscode.workspace.workspaceFolders?.[0]?.uri.fsPath);
		} catch (error) {
			const reason = error instanceof Error ? error.message : String(error);
			this._refuseSend(`Could not run /${call.name}: ${reason}`, mode);
			return undefined;
		}
	}

	/** Shows why a message was not sent, closing the loading reply Chat, Ask and Agent already show. */
	private _refuseSend(message: string, mode: 'chat' | 'ask' | 'agent' | 'plan'): void {
		if (mode === 'plan') {
			this._postToWebviews({ type: 'addMessage', role: 'assistant', content: message, isLoading: false });
			return;
		}
		this._clearChatActivity();
		this._postToWebviews({ type: 'appendToken', content: message });
		this._postToWebviews({ type: 'finishMessage' });
		this._postToWebviews({ type: 'generationRunning', running: false });
	}

	// --- hooks (Phase 4): the engine runs them; the IDE asks only for events that have one ---

	private _hookEvents: { at: number; folder: string; events: string[] } | undefined;

	private async _activeHookEvents(): Promise<string[]> {
		const folder = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath || '';
		const cached = this._hookEvents;
		if (cached && cached.folder === folder && Date.now() - cached.at < 5000) {
			return cached.events;
		}
		const events = await getBackendClient().customize().hookEvents(folder || undefined);
		this._hookEvents = { at: Date.now(), folder, events };
		return events;
	}

	/** An event's hooks, or undefined when it has none (no call is made then). */
	private async _runHooks(event: string, payload: Record<string, unknown>, sessionId?: string): Promise<HookOutcome | undefined> {
		if ((await this._activeHookEvents()).indexOf(event) < 0) {
			return undefined;
		}
		const folder = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
		return getBackendClient().customize().runHooks(event, payload, folder, sessionId);
	}

	/** PreToolUse / PostToolUse for the executor, or undefined when neither event has a hook. */
	private async _toolHooks(sessionId?: string): Promise<ExecuteToolCallsOptions['hooks']> {
		const events = await this._activeHookEvents();
		if (events.indexOf('PreToolUse') < 0 && events.indexOf('PostToolUse') < 0) {
			return undefined;
		}
		const gate = (outcome: HookOutcome | undefined) => outcome && (outcome.blocked || outcome.stop) ? (outcome.reason || 'no reason given') : undefined;
		return {
			before: async (tc) => gate(await this._runHooks('PreToolUse', toolHookPayload(tc), sessionId)),
			after: async (tc, result) => gate(await this._runHooks('PostToolUse', { ...toolHookPayload(tc), tool_response: result }, sessionId))
		};
	}

	/**
	 * SessionStart (first message of a chat) and UserPromptSubmit hooks for a message:
	 * the text to send, with any context they add, or undefined when one stopped it.
	 */
	private async _applyPromptHooks(text: string, mode: 'chat' | 'ask' | 'agent' | 'plan'): Promise<string | undefined> {
		const session = this._getActiveSession();
		const outcomes: Array<[string, HookOutcome | undefined]> = [];
		if (session && session.messages.length === 0) {
			outcomes.push(['SessionStart', await this._runHooks('SessionStart', { source: 'startup' }, session.id)]);
		}
		outcomes.push(['UserPromptSubmit', await this._runHooks('UserPromptSubmit', { prompt: text }, session?.id)]);
		const context: string[] = [];
		for (const [event, outcome] of outcomes) {
			if (outcome && (outcome.blocked || outcome.stop)) {
				this._refuseSend(hookRefusal(event, outcome.reason || 'no reason given'), mode);
				return undefined;
			}
			if (outcome?.context) {
				context.push(outcome.context);
			}
		}
		return promptWithHookContext(text, context.join('\n'));
	}

	private async _runSlash(command: string): Promise<void> {
		switch (command) {
			case 'new':
				await this._handleNewSession();
				return;
			case 'reindex':
				await vscode.commands.executeCommand('nexora.reindexWorkspace');
				return;
			case 'undo':
				await this.undoPlatformAction();
				return;
			case 'rules':
				await vscode.commands.executeCommand('nexora.openCustomize', 'rules');
				return;
			case 'customize':
				await vscode.commands.executeCommand('nexora.openCustomize');
				return;
			case 'newCommand':
				await vscode.commands.executeCommand('nexora.openCustomize', 'commands', true);
				return;
			case 'help':
				this._postToWebviews({
					type: 'addMessage',
					role: 'assistant',
					isLoading: false,
					content: [
						'**Commands:** `/new` new chat, `/chat` `/ask` `/agent` `/plan` `/execute` switch mode (text after the command is sent in that mode), `/model` choose a model, `/reindex` re-index the workspace, `/undo` undo a platform action a plan ran, `/rules` open the rules, `/customize` open skills, subagents, commands and rules, `/help` this list.',
						customCommandsHelp(this._customCommands) || 'Add your own commands in Customize (`/customize`), or keep the ones you have in `.claude/commands` or `.cursor/commands`.',
						'**Keys:** Enter send, Shift+Enter new line, Shift+Tab next mode, Esc close a menu or stop a reply, @ add a file, / commands.'
					].join('\n\n')
				});
				return;
			default:
				return;
		}
	}

	private async _injectAtMentionContext(message: string): Promise<string> {
		const mentions = this._parseAtMentions(message);
		const blocks: string[] = this._pendingContextBlocks;
		this._pendingContextBlocks = [];
		for (const mention of mentions) {
			const block = await this._readAtMentionBlock(mention);
			if (block) {
				blocks.push(block);
			}
		}
		blocks.push(...this._openEditorContextBlocks(mentions));
		if (blocks.length === 0) {
			return message;
		}
		return `${blocks.join('\n\n')}\n\n${message}`;
	}

	private _pushChatComposerSettings(): void {
		if (!this._hasChatSurface()) {
			return;
		}
		this._postToWebviews({
			type: 'composerSettings',
			submitWithCtrlEnter: getSubmitWithCtrlEnter()
		});
	}

	private async _pushModelPicker(refresh = false): Promise<void> {
		if (!this._hasChatSurface()) {
			return;
		}
		const settings = getSettingsService(this._context);
		const selectedModelId = settings.getPreferences().defaultModel || 'auto';
		try {
			const catalog = await getBackendClient().getModelCatalog(refresh);
			const enabledModelIds = await settings.resolveEnabledModelIds(catalog);
			this._postToWebviews({
				type: 'modelPickerState',
				catalog,
				enabledModelIds,
				selectedModelId
			});
		} catch (error) {
			console.warn('[Nexora] Failed to push model picker', error);
			this._postToWebviews({
				type: 'modelPickerState',
				catalog: null,
				enabledModelIds: settings.getEnabledModelIds() ?? [],
				selectedModelId,
				error: error instanceof Error ? error.message : 'Catalog unavailable'
			});
		}
	}

	private async _handleSelectModel(modelId: string): Promise<void> {
		const id = (modelId || '').trim();
		if (!id) {
			return;
		}
		await getSettingsService(this._context).setPreference('defaultModel', id);
		if (this._hasChatSurface()) {
			this._postToWebviews({
				type: 'modelSelected',
				modelId: id
			});
		}
	}

	/**
	 * Ask the user to pick another model after 401/403/429. Saves the pick as the
	 * composer default so the rest of the run uses it.
	 */
	private async _generatePlanRetrying(
		request: string,
		model: string | undefined,
		workspacePath: string | undefined,
		sessionId: string | undefined,
		workspaceId: string | undefined
	) {
		const client = getBackendClient();
		let llmModel = this._mapUiModelToLiteLlm(model);
		for (; ;) {
			try {
				return await client.generatePlan(
					request,
					'default',
					workspacePath,
					llmModel,
					{ session_id: sessionId, workspace_id: workspaceId }
				);
			} catch (error) {
				const failed = parseModelUnavailable(error instanceof Error ? error.message : String(error));
				if (!failed) {
					throw error;
				}
				const picked = await this._promptModelToContinue(failed);
				if (!picked) {
					throw new Error(`${failed} is rate-limited. Choose another model to continue.`);
				}
				llmModel = this._mapUiModelToLiteLlm(picked);
			}
		}
	}

	private async _promptModelToContinue(failedModel: string): Promise<string | undefined> {
		const label = (failedModel || 'Selected model').trim() || 'Selected model';
		const placeHolder = `${label} is rate-limited. Choose a model to continue.`;
		const settings = getSettingsService(this._context);
		let enabledIds = settings.getEnabledModelIds() ?? [];
		try {
			const catalog = await getBackendClient().getModelCatalog(false);
			enabledIds = await settings.resolveEnabledModelIds(catalog);
			if (this._hasChatSurface()) {
				this._postToWebviews({
					type: 'modelPickerState',
					catalog,
					enabledModelIds: enabledIds,
					selectedModelId: settings.getPreferences().defaultModel || 'auto'
				});
			}
		} catch {
			// Catalog optional; QuickPick still uses cached enabled ids.
		}

		const seen = new Set<string>();
		const items: vscode.QuickPickItem[] = [];
		const push = (id: string, description?: string) => {
			const trimmed = (id || '').trim();
			if (!trimmed || seen.has(trimmed)) {
				return;
			}
			seen.add(trimmed);
			items.push({ label: trimmed, description });
		};
		push('auto', 'Auto');
		for (const id of enabledIds) {
			push(id, id === failedModel ? 'rate-limited' : undefined);
		}
		if (failedModel && !seen.has(failedModel)) {
			push(failedModel, 'rate-limited');
		}
		if (items.length === 0) {
			return undefined;
		}

		const picked = await vscode.window.showQuickPick(items, {
			placeHolder,
			title: placeHolder,
			ignoreFocusOut: true
		});
		const next = (picked?.label || '').trim();
		if (!next) {
			return undefined;
		}
		await settings.setPreference('defaultModel', next);
		if (this._hasChatSurface()) {
			this._postToWebviews({
				type: 'modelSelected',
				modelId: next
			});
		}
		return next;
	}

	private _openEditorContextBlocks(mentions: string[]): string[] {
		if (!getAgentFlag('includeOpenEditors')) {
			return [];
		}
		const mentioned = new Set(mentions.map((m) => m.replace(/\\/g, '/').replace(/^\.\//, '').toLowerCase()));
		const mentionedMatch = (rel: string): boolean => {
			const n = rel.replace(/\\/g, '/').toLowerCase();
			const base = path.posix.basename(n);
			return mentioned.has(n) || mentioned.has(base) || [...mentioned].some((m) => n.endsWith('/' + m));
		};

		const seen = new Set<string>();
		const docs: vscode.TextDocument[] = [];
		const push = (doc: vscode.TextDocument | undefined) => {
			if (!doc || seen.has(doc.uri.toString())) {
				return;
			}
			if (doc.uri.scheme !== 'file' && doc.uri.scheme !== 'untitled') {
				return;
			}
			seen.add(doc.uri.toString());
			docs.push(doc);
		};
		push(vscode.window.activeTextEditor?.document);
		for (const group of vscode.window.tabGroups.all) {
			for (const tab of group.tabs) {
				if (tab.input instanceof vscode.TabInputText) {
					const uri = tab.input.uri.toString();
					push(vscode.workspace.textDocuments.find((d) => d.uri.toString() === uri));
				}
			}
		}

		const blocks: string[] = [];
		for (const doc of docs) {
			if (blocks.length >= 5) {
				break;
			}
			const rel = doc.uri.scheme === 'untitled' ? doc.fileName : this._toAtPosixRel(doc.uri);
			if (mentionedMatch(rel)) {
				continue;
			}
			const text = doc.getText();
			if (!text || text.includes('\u0000') || text.length > 200_000) {
				continue;
			}
			const maxChars = 4000;
			const body = text.length <= maxChars ? text : `${text.slice(0, maxChars)}\n... (truncated)`;
			blocks.push(`[Context: ${rel}]\n\`\`\`\n${body}\n\`\`\``);
		}
		return blocks;
	}

	private async _appendTranscript(
		sessionId: string | undefined,
		workspaceId: string | undefined,
		role: string,
		content: string,
		mode: string,
		rounds?: TranscriptRound[],
		usage?: { model: string; cost_usd: number }
	): Promise<void> {
		if (!sessionId || !workspaceId) {
			return;
		}
		try {
			await getBackendClient().appendTranscript(workspaceId, sessionId, role, content, mode, rounds, usage);
		} catch {
			// best-effort: local session persist is independent of jsonl
		}
	}

	/**
	 * A run that was stopped or failed before its answer still did work: save its
	 * tool rounds so the next message knows which commands ran (G-46). Empties
	 * `rounds`, so calling it after the answer was saved does nothing.
	 */
	private async _saveUnfinishedRounds(
		ctx: { sessionId?: string; workspaceId?: string },
		rounds: TranscriptRound[],
		mode: string
	): Promise<void> {
		if (rounds.length === 0) {
			return;
		}
		const pending = rounds.splice(0, rounds.length);
		await this._appendTranscript(ctx.sessionId, ctx.workspaceId, 'assistant', '(Stopped before the answer.)', mode, pending);
	}

	private async _pushSuggestions(): Promise<void> {
		if (!this._hasChatSurface()) {
			return;
		}
		const { workspaceId, workspacePath } = await this._workspaceContext();
		if (!workspaceId) {
			this._postToWebviews({ type: 'showSuggestion', suggestion: null });
			return;
		}
		try {
			const result = await getBackendClient().getMemorySuggestions(workspaceId, workspacePath, 'default');
			// Indexing runs on its own (services/workspaceIndex.ts), so it is never offered here.
			const first = (result.suggestions || []).find((s) => s.id !== 'index-workspace') || null;
			this._postToWebviews({ type: 'showSuggestion', suggestion: first });
		} catch {
			this._postToWebviews({ type: 'showSuggestion', suggestion: null });
		}
	}

	private async _offerSaveAsTemplate(planId: string, status: string): Promise<void> {
		if (!planId || this._saveTemplateOfferedFor === planId) {
			return;
		}
		const ok = status === 'completed' || status === 'success';
		if (!ok) {
			return;
		}
		this._saveTemplateOfferedFor = planId;
		const action = await getNotificationService().showInfo(
			'Save this plan as a recipe you can run again from Customize > Recipes?',
			'Save as recipe'
		);
		if (action !== 'Save as recipe') {
			return;
		}
		try {
			const suggested = await getBackendClient().suggestTemplateFromPlan(planId);
			this._postToWebviews({
				type: 'showSaveTemplate',
				planId,
				parameters: suggested.parameters || []
			});
			void vscode.commands.executeCommand('nexora.chatPanel.focus');
		} catch (error) {
			void getNotificationService().showError(
				`Could not infer template parameters: ${error instanceof Error ? error.message : String(error)}`
			);
		}
	}

	private async _handleConfirmSaveTemplate(data: {
		planId: string;
		name: string;
		description: string;
		category: string;
		parameters: Array<{ name: string; source_value: string; type?: string; required?: boolean; description?: string }>;
	}): Promise<void> {
		const notifications = getNotificationService();
		try {
			const saved = await getBackendClient().saveTemplateFromPlan(data.planId, {
				name: data.name,
				description: data.description,
				category: data.category,
				parameters: data.parameters
			});
			void notifications.showSuccess(`Saved recipe "${saved.name}". Run it from Customize > Recipes.`);
			void vscode.commands.executeCommand('nexora.refreshTemplates');
		} catch (error) {
			void notifications.showError(
				`Couldn't save the recipe: ${error instanceof Error ? error.message : String(error)}`
			);
		}
	}

	private async _handleAcceptSuggestion(suggestionId: string): Promise<void> {
		if (suggestionId === 'index-workspace') {
			await vscode.commands.executeCommand('nexora.reindexWorkspace');
			return;
		}
		const notifications = getNotificationService();
		const { workspaceId, workspacePath } = await this._workspaceContext();
		if (!workspaceId) {
			if (suggestionId === 'index-workspace') {
				void notifications.showWarning('Open a folder first, then Index workspace.');
			} else {
				void notifications.showWarning('Index this workspace before running a suggestion.');
			}
			return;
		}
		try {
			const plan = await getBackendClient().acceptSuggestion(
				suggestionId,
				workspaceId,
				workspacePath,
				'default'
			);
			this.showPlanApproval(plan);
		} catch (error) {
			void notifications.showError(
				`Could not accept suggestion: ${error instanceof Error ? error.message : String(error)}`
			);
			void this._pushSuggestions();
		}
	}

	private async _handleDismissSuggestion(suggestionId: string, permanent: boolean): Promise<void> {
		const { workspaceId } = await this._workspaceContext();
		if (!workspaceId) {
			return;
		}
		try {
			await getBackendClient().dismissSuggestion(suggestionId, workspaceId, permanent);
		} catch {
			// Strip already hidden; next fetch will honour persisted dismissals when the call succeeded.
		}
		void this._pushSuggestions();
	}

	private async _handleSwitchSession(sessionId: string): Promise<void> {
		if (!sessionId || !this._sessions.some(s => s.id === sessionId)) {
			return;
		}
		this._activeSessionId = sessionId;
		await this._persistSessions();
		await this._broadcastSessions();
		const session = this._getActiveSession();
		if (this._hasChatSurface() && session) {
			this._postToWebviews({
				type: 'loadSession',
				sessionId: session.id,
				messages: session.messages || []
			});
		}
	}

	/** Rail rename: saved, then the new list goes to every open chat surface. */
	private async _handleRenameSession(sessionId: string, name: string): Promise<void> {
		const session = this._sessions.find(s => s.id === sessionId);
		const trimmed = String(name || '').replace(/\s+/g, ' ').trim().slice(0, SESSION_NAME_MAX);
		if (!session || !trimmed || trimmed === session.name) {
			return;
		}
		session.name = trimmed;
		await this._persistSessions();
		await this._broadcastSessions();
	}

	private async _handleDeleteSession(sessionId: string): Promise<void> {
		if (!sessionId || !this._sessions.some(s => s.id === sessionId)) {
			return;
		}

		const confirm = await vscode.window.showWarningMessage(
			'Delete this chat session? This cannot be undone.',
			{ modal: true },
			'Delete'
		);
		if (confirm !== 'Delete') {
			return;
		}

		this._sessions = this._sessions.filter(s => s.id !== sessionId);

		if (this._sessions.length === 0) {
			const id = `s-${Date.now()}`;
			this._sessions = [{
				id,
				name: 'New chat',
				messages: [],
				createdAt: Date.now()
			}];
			this._activeSessionId = id;
		} else if (this._activeSessionId === sessionId) {
			this._sessions.sort((a, b) => b.createdAt - a.createdAt);
			this._activeSessionId = this._sessions[0].id;
		}

		await this._persistSessions();
		await this._broadcastSessions();

		const session = this._getActiveSession();
		if (this._hasChatSurface() && session) {
			this._postToWebviews({
				type: 'loadSession',
				sessionId: session.id,
				messages: session.messages || []
			});
		}
	}

	private _setupWebSocketListener(): void {
		const wsClient = getOrchestrationWebSocket('default');

		// Ensure connected
		if (!wsClient.isConnected()) {
			wsClient.connect();
		}

		// Subscribe to WebSocket messages and forward to webview
		this._wsUnsubscribe = wsClient.onMessage((message: WebSocketMessage) => {
			if (!this._hasChatSurface()) {
				return;
			}

			// Forward task updates to webview
			if (message.type === 'task_running' || message.type === 'task_success' || message.type === 'task_failed' || message.type === 'task_skipped') {
				const status = message.type.replace('task_', '');
				this._postToWebviews({
					type: 'taskUpdate',
					planId: message.plan_id,
					taskId: message.task_id,
					taskName: message.task_name,
					status: status,
					result: message.result,
					error: message.error,
					cost: message.cost
				});
				// Also update the task tree sidebar
				vscode.commands.executeCommand('nexora.updateTaskStatus', message.task_id, status);
			}

			if (message.type === 'workspace_task') {
				void this._handleWorkspaceTask(message);
			}

			if (message.type === 'plan_snapshot') {
				this._postToWebviews({
					type: 'planSnapshot',
					planId: message.plan_id,
					plan: message.result,
					status: message.status
				});
			}

			// Forward plan completion to webview
			if (message.type === 'plan_completed') {
				this._postToWebviews({
					type: 'planCompleted',
					planId: message.plan_id,
					status: message.status,
					actualCost: message.actual_cost || 0
				});
				if (message.plan_id && message.plan_id === this._currentPlanId) {
					this._currentPlanId = undefined;
					void this._syncOperationContext();
				}
				this._clearChatActivity();
				void this._offerSaveAsTemplate(message.plan_id || '', message.status || '');
			}

			// Forward retry notifications to webview
			if (message.type === 'task_retry') {
				this._postToWebviews({
					type: 'taskRetry',
					planId: message.plan_id,
					taskId: message.task_id,
					taskName: message.task_name,
					attempt: message.attempt,
					maxAttempts: message.max_attempts,
					platform: message.platform
				});
			}

			// Forward user escalation to webview (Week 10 completion)
			if (message.type === 'user_escalation') {
				this._postToWebviews({
					type: 'userEscalation',
					planId: message.plan_id,
					taskId: message.task_id,
					taskName: message.task_name,
					platform: message.platform,
					operation: message.operation,
					platformsTried: message.platforms_tried,
					totalAttempts: message.total_attempts,
					error: message.error,
					message: message.message
				});
			}
		});
	}

	// Webview HTML is now provided by `src/webview/chat/*`.
	// (legacy `_getHtmlContent()` remains but is no longer used.)

	private async _checkBackendStatus(): Promise<void> {
		const client = getBackendClient();
		const isConnected = await client.checkHealth();
		this._backendConnected = isConnected;

		if (this._hasChatSurface()) {
			this._postToWebviews({
				type: 'backendStatus',
				connected: isConnected
			});
		}
	}

	private async _handleUserMessage(message: string, model?: string): Promise<void> {
		if (!this._hasChatSurface()) {
			return;
		}

		const reply = this._beginReply();
		if (!reply) {
			return;
		}

		try {
			this._paintWorking();
			const session = await this._recordUserMessage(message);
			const sessionId = session?.id;

			const isConnected = await this._backendReady();
			this._assertReply(reply);

			if (!isConnected) {
				this._clearChatActivity();
				this._noteBackendDown();
				this._postToWebviews({
					type: 'backendStatus',
					connected: false
				});
				this._postToWebviews({
					type: 'addMessage',
					role: 'assistant',
					content: `Backend is offline. Your message: "${message}"\n\nPlease start the backend server and try again.`,
					isLoading: false
				});
				return;
			}

			const ctx = await this._workspaceContext();
			this._assertReply(reply);
			const llmModel = this._mapUiModelToLiteLlm(model);

			void this._appendTranscript(sessionId, ctx.workspaceId, 'user', message, 'chat');

			const atContextMessage = await this._injectAtMentionContext(message);
			this._assertReply(reply);

			const responseText = await this._streamChatToWebview(
				atContextMessage,
				ctx.workspacePath,
				llmModel,
				sessionId,
				ctx.workspaceId,
				reply
			);

			const sessionAfter = this._getActiveSession();
			if (sessionAfter) {
				sessionAfter.messages.push({ role: 'assistant', content: responseText });
				await this._persistSessions();
			}

			await this._appendTranscript(sessionId, ctx.workspaceId, 'assistant', responseText, 'chat');

			this._clearChatActivity();
		} catch (error) {
			if (isRequestCancelled(error) || reply.isCancelled()) {
				await this._finishStopped(reply, 'chat');
				return;
			}
			const errMsg = error instanceof Error ? error.message : 'Unknown error';
			const errText = `Error: ${errMsg}`;
			if (/fetch|ECONNREFUSED|ENOTFOUND|network|HTTP 5|404 from|Failed to fetch/i.test(errMsg)) {
				this._noteBackendDown();
				this._postToWebviews({
					type: 'backendStatus',
					connected: false
				});
			}
			const sessionAfter = this._getActiveSession();
			if (sessionAfter) {
				sessionAfter.messages.push({ role: 'assistant', content: errText });
				await this._persistSessions();
			}
			this._clearChatActivity();
			this._postToWebviews({
				type: 'addMessage',
				role: 'assistant',
				content: errText,
				isLoading: false
			});
		} finally {
			this._endReply(reply);
		}
	}

	private async _handleAskWorkspaceMessage(message: string, model?: string): Promise<void> {
		if (!this._hasChatSurface()) {
			return;
		}

		const reply = this._beginReply();
		if (!reply) {
			return;
		}
		// Tool rounds of this run, saved with the answer (or alone if it stops first).
		const rounds: TranscriptRound[] = [];
		const saveCtx: { sessionId?: string; workspaceId?: string } = {};

		try {
			this._paintWorking();
			const session = await this._recordUserMessage(message);
			const sessionId = session?.id;

			const isConnected = await this._backendReady();
			this._assertReply(reply);
			if (!isConnected) {
				this._clearChatActivity();
				this._noteBackendDown();
				const offline = `Backend is offline. Your question: "${message}"\n\nPlease start the backend server and try again.`;
				const s0 = this._getActiveSession();
				if (s0) {
					s0.messages.push({ role: 'assistant', content: offline });
					await this._persistSessions();
				}
				this._postToWebviews({
					type: 'addMessage',
					role: 'assistant',
					content: offline,
					isLoading: false
				});
				return;
			}

			const workspaceFolders = vscode.workspace.workspaceFolders;
			if (!workspaceFolders || workspaceFolders.length === 0) {
				this._clearChatActivity();
				const noFolder = 'No workspace folder open. Open a folder to use Ask mode.';
				const s1 = this._getActiveSession();
				if (s1) {
					s1.messages.push({ role: 'assistant', content: noFolder });
					await this._persistSessions();
				}
				this._postToWebviews({
					type: 'addMessage',
					role: 'assistant',
					content: noFolder,
					isLoading: false
				});
				return;
			}

			const workspacePath = workspaceFolders[0].uri.fsPath;
			const active = this._getActiveSession();
			const workspaceId = await this._resolveWorkspaceIdForPath(workspacePath, active);
			this._assertReply(reply);

			const llmModel = this._mapUiModelToLiteLlm(model);
			void this._appendTranscript(sessionId, workspaceId, 'user', message, 'ask');
			saveCtx.sessionId = sessionId;
			saveCtx.workspaceId = workspaceId;
			const atContextMessage = await this._injectAtMentionContext(message);
			this._assertReply(reply);
			const finalAnswer = await this._runAgentLoopWithMode(
				atContextMessage,
				workspaceId,
				workspacePath,
				llmModel,
				'ask',
				sessionId,
				reply,
				{ roundsOut: rounds }
			);

			const sessionAfter = this._getActiveSession();
			if (sessionAfter) {
				sessionAfter.messages.push({ role: 'assistant', content: finalAnswer });
				await this._persistSessions();
			}

			await this._appendTranscript(sessionId, workspaceId, 'assistant', finalAnswer, 'ask', rounds.splice(0, rounds.length));

			this._clearChatActivity();
		} catch (error) {
			if (isRequestCancelled(error) || reply.isCancelled()) {
				await this._finishStopped(reply, 'ask');
				return;
			}
			const errText = `Ask mode error: ${error instanceof Error ? error.message : 'Unknown error'}`;
			if (/fetch|ECONNREFUSED|ENOTFOUND|network|HTTP 5|404 from|Failed to fetch/i.test(errText)) {
				this._noteBackendDown();
			}
			const sessionAfter = this._getActiveSession();
			if (sessionAfter) {
				sessionAfter.messages.push({ role: 'assistant', content: errText });
				await this._persistSessions();
			}
			this._clearChatActivity();
			this._postToWebviews({
				type: 'addMessage',
				role: 'assistant',
				content: errText,
				isLoading: false
			});
		} finally {
			await this._saveUnfinishedRounds(saveCtx, rounds, 'ask');
			this._endReply(reply);
		}
	}

	private _formatToolLabel(toolName: string, args: Record<string, any>): string {
		switch (toolName) {
			case 'search_codebase':
				return `search_codebase: ${args.query || ''}`.slice(0, 60);
			case 'read_file':
				return `read_file: ${args.path || ''}`.slice(0, 60);
			case 'grep':
				return `grep: ${args.pattern || ''}`.slice(0, 60);
			case 'list_files':
				return `list_files: ${args.glob || '**/*'}`.slice(0, 60);
			case 'write_file':
				return `write_file: ${args.path || ''}`.slice(0, 60);
			case 'apply_patch':
				return `apply_patch: ${args.path || ''}`.slice(0, 60);
			case 'insert_lines':
				return `insert_lines: ${args.path || ''}:${args.line_number || ''}`.slice(0, 60);
			case 'run_terminal_command':
				return `$ ${args.command || ''}`.slice(0, 80);
			case 'open_browser':
				return `open_browser: ${args.url || ''}`.slice(0, 80);
			case 'browser_snapshot':
				return 'browser_snapshot';
			case 'browser_click':
				return `browser_click: ${args.selector || args.text || ''}`.slice(0, 80);
			case 'browser_type':
				return `browser_type: ${args.text || ''}`.slice(0, 80);
			case 'browser_select':
				return `browser_select: ${args.option || args.selector || args.text || ''}`.slice(0, 80);
			case 'browser_press':
				return `browser_press: ${args.key || ''}`.slice(0, 80);
			case 'search_chat_history':
				return `search_chat_history: ${args.query || ''}`.slice(0, 60);
			case 'remember_fact':
				return `remember: ${args.key ? `${args.key} - ` : ''}${args.value || ''}`.slice(0, 80);
			default: {
				// A connected platform's tool arrives as <platform>__<tool>.
				// Show it as "github: search_code" so the activity card names
				// the vendor the agent just reached out to.
				const sep = toolName.indexOf('__');
				if (sep > 0 && sep < toolName.length - 2) {
					return `${toolName.slice(0, sep)}: ${toolName.slice(sep + 2)}`.slice(0, 60);
				}
				return `${toolName}`.slice(0, 60);
			}
		}
	}

	private _buildAskMemoryQueries(message: string): string[] {
		const normalized = String(message || '').replace(/\s+\./g, '.');
		const tokens = normalized
			.split(/[^a-zA-Z0-9_.\/-]+/g)
			.map(t => t.trim())
			.filter(Boolean);

		const uniq: string[] = [];
		const push = (q: string) => {
			const s = String(q || '').trim();
			if (!s) {
				return;
			}
			if (!uniq.includes(s)) {
				uniq.push(s);
			}
		};

		for (const t of tokens) {
			if (t.length >= 3) {
				push(t);
			}
		}

		for (const t of tokens) {
			if (t.includes('.')) {
				push(path.basename(t));
				push(path.basename(t).replace(/\.[^.]+$/, ''));
			}
		}

		return uniq.slice(0, 12);
	}

	private _extractLikelyFilenames(message: string): string[] {
		const text = String(message || '').replace(/\s+\./g, '.');
		const exts = ['py', 'ts', 'tsx', 'js', 'jsx', 'java', 'go', 'rs', 'cs', 'cpp', 'c', 'h', 'md', 'json', 'yml', 'yaml', 'toml'];
		const extRe = exts.join('|');
		const re = new RegExp(`([\\w .-]+?\\.(?:${extRe}))`, 'gi');
		const out: string[] = [];
		let m: RegExpExecArray | null;
		while ((m = re.exec(text)) !== null) {
			const name = m[1].replace(/\s+/g, ' ').trim();
			if (name && !out.includes(name)) {
				out.push(name);
			}
		}
		return out.slice(0, 3);
	}

	private _isPathInsideWorkspaceRoot(workspaceRoot: string, candidatePath: string): boolean {
		const root = path.resolve(workspaceRoot);
		const cand = path.resolve(candidatePath);
		if (process.platform === 'win32') {
			return cand.toLowerCase().startsWith(root.toLowerCase() + path.sep) || cand.toLowerCase() === root.toLowerCase();
		}
		return cand.startsWith(root + path.sep) || cand === root;
	}

	private async _readWorkspaceFileByName(
		workspaceRoot: string,
		filename: string
	): Promise<{ resolvedPath: string; contents: string } | { ambiguous: string[] } | null> {
		const direct = path.resolve(workspaceRoot, filename);
		if (this._isPathInsideWorkspaceRoot(workspaceRoot, direct)) {
			try {
				const stat = await fs.stat(direct);
				if (stat.isFile()) {
					const buf = await fs.readFile(direct);
					const contents = buf.toString('utf8');
					return { resolvedPath: direct, contents };
				}
			} catch {
				// fall through to search
			}
		}

		const base = path.basename(filename);
		const matches = await vscode.workspace.findFiles(`**/${base}`, '**/node_modules/**', 25);
		const underRoot = matches
			.map(u => u.fsPath)
			.filter(p => this._isPathInsideWorkspaceRoot(workspaceRoot, p));

		if (underRoot.length === 1) {
			const p = underRoot[0];
			const buf = await fs.readFile(p);
			return { resolvedPath: p, contents: buf.toString('utf8') };
		}
		if (underRoot.length > 1) {
			return { ambiguous: underRoot };
		}
		return null;
	}

	private async _handleCodeGeneration(prompt: string, connector: string): Promise<void> {
		if (!this._hasChatSurface()) {
			return;
		}

		this._postToWebviews({
			type: 'addMessage',
			role: 'assistant',
			content: `Generating code with ${connector}...`,
			isLoading: true
		});

		try {
			const client = getBackendClient();
			const isConnected = await client.checkHealth();

			if (!isConnected) {
				this._postToWebviews({
					type: 'addMessage',
					role: 'assistant',
					content: 'Backend is offline. Please start the backend server and try again.',
					isLoading: false
				});
				return;
			}

			const config = connector === 'openai'
				? { model: 'gpt-4o-mini' }
				: { model: 'claude-3-haiku-20240307' };

			const result = await client.executeConnector(
				connector,
				'generate',
				{ prompt },
				config
			);

			if (result.success && result.data?.content) {
				const usage = result.usage;
				const costStr = usage.estimated_cost > 0
					? `$${usage.estimated_cost.toFixed(6)}`
					: 'free';
				const modelName = connector === 'openai' ? 'GPT-4o-mini' : 'Claude-3-Haiku';

				let response = `**${modelName}** generated in ${result.duration_ms}ms\n\n`;
				response += '```\n' + result.data.content + '\n```\n\n';
				response += ` **${usage.input_tokens}** in -> **${usage.output_tokens}** out | ${costStr}`;

				this._postToWebviews({
					type: 'addMessage',
					role: 'assistant',
					content: response,
					isLoading: false
				});
			} else {
				const errorMsg = result.error || 'Unknown error during code generation';
				let response = `**Generation Failed**\n\n`;
				response += `\`${errorMsg}\`\n\n`;
				response += `**Troubleshooting:**\n`;
				response += `- Check API key is set in \`.env\`\n`;
				response += `- OpenAI: \`OPENAI_API_KEY\`\n`;
				response += `- Anthropic: \`ANTHROPIC_API_KEY\``;

				this._postToWebviews({
					type: 'addMessage',
					role: 'assistant',
					content: response,
					isLoading: false
				});
			}
		} catch (error) {
			this._postToWebviews({
				type: 'addMessage',
				role: 'assistant',
				content: `Error: ${error instanceof Error ? error.message : 'Unknown error'}`,
				isLoading: false
			});
		}
	}

	private async _checkAuthStatus(): Promise<void> {
		if (!this._hasChatSurface()) {
			return;
		}

		const client = getBackendClient();
		const status = await client.getAuthStatus();

		this._postToWebviews({
			type: 'authStatus',
			github: status.github_connected,
			vercel: status.vercel_connected,
			supabase: status.supabase_connected,
			stripe: status.stripe_connected,
			v0: status.v0_connected,
			elevenlabs: !!status.elevenlabs_connected,
			tavily: !!status.tavily_connected,
			backendOffline: !!status.backend_offline
		});

		// Distinguish "backend is down" from "nothing is connected". Announce it once
		// per transition so a stopped backend does not look like revoked credentials.
		if (status.backend_offline !== this._backendOffline) {
			this._backendOffline = !!status.backend_offline;
			if (status.backend_offline) {
				this._noteBackendDown();
				this._postToWebviews({
					type: 'addMessage',
					role: 'assistant',
					content: 'Cannot reach the Nexora engine, so connection badges may be inaccurate. Check the "Nexora Engine" output channel.',
					isLoading: false
				});
			}
		}
	}

	private async _handleGitHubConnect(): Promise<void> {
		if (!this._hasChatSurface()) {
			return;
		}

		await this._handleOAuthConnect('github');
	}

	/**
	 * A plan step's readiness fix from the engine: "connect:<mcp server>",
	 * "oauth:<provider>", "settings:<key group>", "install:<cli>" or "open-folder".
	 * The step's readiness is checked again when it runs.
	 */
	private async _runFix(fix: unknown): Promise<void> {
		if (typeof fix !== 'string' || !fix) {
			return;
		}
		const split = fix.indexOf(':');
		const kind = split < 0 ? fix : fix.slice(0, split);
		const name = split < 0 ? '' : fix.slice(split + 1);
		if (kind === 'connect' && name) {
			const result = await connectMcpServer(name);
			if (result.status === 'connected') {
				void vscode.window.showInformationMessage(`${mcpServerLabel(name)} connected`);
			} else if (result.status === 'needs_setup' || result.status === 'error') {
				void vscode.window.showWarningMessage(result.message);
			}
		} else if (kind === 'oauth' && (name === 'github' || name === 'vercel')) {
			await this._handleOAuthConnect(name);
		} else if (kind === 'settings') {
			await this._handleOpenSettings(name || undefined);
		} else if (kind === 'install' && name) {
			void vscode.window.showInformationMessage(`Install the ${name} command-line tool, then run the step again.`);
		} else if (kind === 'open-folder') {
			await vscode.commands.executeCommand('workbench.action.files.openFolder');
		}
	}

	/**
	 * Ask the engine again whether the waiting plan's steps can run, and redraw the card.
	 *
	 * Readiness is settled when a plan is built. Someone reads "Not ready - Connect
	 * github", connects GitHub, and comes back to a card that still says Not ready,
	 * with Approve still out of reach, because nothing had asked again. This runs
	 * whenever a sign-in finishes, which is exactly when the answer can have changed.
	 */
	private async _recheckWaitingPlan(): Promise<void> {
		const planId = this._currentPlanId;
		if (!planId || !this._hasChatSurface()) {
			return;
		}
		try {
			const response = await getBackendClient().recheckPlan(planId);
			const plan = response?.plan;
			if (!plan || plan.plan_id !== this._currentPlanId) {
				return;
			}
			this._postToWebviews({ type: 'showPlanApproval', plan });
			void vscode.commands.executeCommand('nexora.updateWorkflowPlan', plan);
		} catch {
			// The plan was approved, cancelled or has aged out. Nothing to redraw.
		}
	}

	/** GitHub/Vercel Connect from chat: same browser flow as the platform sidebar. */
	private async _handleOAuthConnect(provider: OAuthProvider): Promise<void> {
		const label = oauthProviderLabel(provider);
		const outcome = await startOAuthConnect(provider);
		const content = outcome.status === 'opened'
			? `Opening ${label} sign-in in your browser. Approve Nexora there; this chat updates when it completes.`
			: outcome.message;
		this._postToWebviews({
			type: 'addMessage',
			role: 'assistant',
			content,
			isLoading: false
		});
		if (outcome.status === 'needs_setup') {
			await vscode.commands.executeCommand('nexora.openSettings', provider);
		}
	}

	private async _handleVercelConnect(): Promise<void> {
		if (!this._hasChatSurface()) {
			return;
		}

		await this._handleOAuthConnect('vercel');
	}

	private async _handleSaasToggle(provider: 'supabase' | 'stripe' | 'v0' | 'elevenlabs' | 'tavily'): Promise<void> {
		if (!this._hasChatSurface()) {
			return;
		}

		const client = getBackendClient();
		const status = await client.getAuthStatus();
		const connectedByProvider: Record<string, boolean> = {
			supabase: status.supabase_connected,
			stripe: status.stripe_connected,
			v0: status.v0_connected,
			elevenlabs: !!status.elevenlabs_connected,
			tavily: !!status.tavily_connected
		};
		const configuredByProvider: Record<string, boolean> = {
			supabase: !!status.supabase_configured,
			stripe: !!status.stripe_configured,
			v0: !!status.v0_configured,
			elevenlabs: !!status.elevenlabs_configured,
			tavily: !!status.tavily_configured
		};
		const connected = connectedByProvider[provider];
		const configured = configuredByProvider[provider];

		const names: Record<string, string> = {
			supabase: 'Supabase',
			stripe: 'Stripe',
			v0: 'v0.dev',
			elevenlabs: 'ElevenLabs',
			tavily: 'Tavily'
		};
		const label = names[provider] || provider;

		if (!configured) {
			await this._handleOpenSettings(provider);
			return;
		}

		const result = await client.toggleSaasConnector(provider, !connected);
		await this._checkAuthStatus();

		if (!result) {
			this._postToWebviews({
				type: 'addMessage',
				role: 'assistant',
				content: `Failed to update ${label} status. Check that the backend is running.`,
				isLoading: false
			});
			return;
		}

		this._postToWebviews({
			type: 'addMessage',
			role: 'assistant',
			content: result.connected
				? `**${label}** is now enabled for orchestration.`
				: `**${label}** is now disabled. Credentials remain in backend settings.`,
			isLoading: false
		});
	}

	private async _handleOpenSettings(section?: string): Promise<void> {
		// Open Nexora settings panel with optional section hint
		await vscode.commands.executeCommand('nexora.openSettings', section);

		if (this._hasChatSurface() && section) {
			// Show a message about which connector needs configuration
			const llmNames: Record<string, string> = {
				'openai': 'OpenAI',
				'anthropic': 'Anthropic',
				'claude': 'Anthropic',
				'gemini': 'Gemini',
				'openrouter': 'OpenRouter',
				'groq': 'Groq',
				'mistral': 'Mistral'
			};
			const connectorNames: Record<string, string> = {
				'supabase': 'Supabase',
				'stripe': 'Stripe',
				'v0': 'v0.dev',
				'elevenlabs': 'ElevenLabs',
				'tavily': 'Tavily'
			};
			const llmName = llmNames[section];
			const connectorName = connectorNames[section];
			if (!llmName && !connectorName) {
				// Not every section is a credential. Sections like Project Memory
				// open on their own; inventing "add your memory credentials" here
				// would just be wrong.
				return;
			}
			const name = llmName || connectorName;
			const content = llmName
				? `**Configure ${name}**\n\nAdd your ${name} key in Settings > LLM API Keys. It is stored in VS Code SecretStorage and used for Chat, Plan, and Agent.`
				: `**Configure ${name}**\n\nOpen Settings panel and add your ${name} credentials in the SaaS Connectors section.`;

			this._postToWebviews({
				type: 'addMessage',
				role: 'assistant',
				content,
				isLoading: false
			});
		}
	}

	private async _pushFirstRunCard(report?: CapabilitiesReport): Promise<void> {
		if (!this._hasChatSurface()) {
			return;
		}
		const caps = report || getCachedCapabilities() || await refreshCapabilities();
		const dismissed = this._context.globalState.get<boolean>(FIRST_RUN_DISMISSED_KEY, false);
		if (caps && !allLlmNotConfigured(caps) && dismissed) {
			await this._context.globalState.update(FIRST_RUN_DISMISSED_KEY, false);
		}
		const show = allLlmNotConfigured(caps) && !this._context.globalState.get<boolean>(FIRST_RUN_DISMISSED_KEY, false);
		this._postToWebviews({ type: 'firstRunKeyCard', show });
	}

	private async _dismissFirstRunCard(): Promise<void> {
		await this._context.globalState.update(FIRST_RUN_DISMISSED_KEY, true);
		if (this._hasChatSurface()) {
			this._postToWebviews({ type: 'firstRunKeyCard', show: false });
		}
	}

	private async _handleSaveFirstRunKey(provider: string, key: string): Promise<void> {
		if (!this._hasChatSurface()) {
			return;
		}
		if (!(FIRST_RUN_PROVIDERS as readonly string[]).includes(provider)) {
			this._postToWebviews({
				type: 'firstRunKeyResult',
				success: false,
				error: 'Choose OpenAI, Anthropic, Gemini, or OpenRouter'
			});
			return;
		}
		const trimmed = (key || '').trim();
		if (!trimmed) {
			this._postToWebviews({
				type: 'firstRunKeyResult',
				success: false,
				error: 'Paste a key to save'
			});
			return;
		}

		const client = getBackendClient();
		const settings = getSettingsService(this._context);
		try {
			const result = await client.validateApiKey(provider, trimmed);
			if (!result?.success) {
				this._postToWebviews({
					type: 'firstRunKeyResult',
					success: false,
					error: result?.error || 'Key validation failed - not saved'
				});
				return;
			}
			await settings.setApiKey(provider as typeof FIRST_RUN_PROVIDERS[number], trimmed);
			await refreshCapabilities();
			this._postToWebviews({ type: 'firstRunKeyResult', success: true });
			void getNotificationService().showSuccess(
				`${provider} key saved - used for Chat, Plan, and Agent`
			);
			await this._pushFirstRunCard();
		} catch (error) {
			this._postToWebviews({
				type: 'firstRunKeyResult',
				success: false,
				error: error instanceof Error ? error.message : 'Save failed'
			});
		}
	}

	private async _handleDeployment(prompt: string, repoName: string, projectName: string): Promise<void> {
		if (!this._hasChatSurface()) {
			return;
		}

		this._postToWebviews({
			type: 'addMessage',
			role: 'assistant',
			content: '**Starting Deployment Pipeline**\n\nStep 1/3: Generating code with LLM...',
			isLoading: true
		});

		try {
			const client = getBackendClient();

			// Check OAuth status first
			const authStatus = await client.getAuthStatus();

			if (!authStatus.github_connected || !authStatus.vercel_connected) {
				let errorMsg = '**Deployment Failed**\n\n';
				errorMsg += 'OAuth connections required:\n';
				if (!authStatus.github_connected) {
					errorMsg += '- [ ] GitHub (open Settings → Connections)\n';
				} else {
					errorMsg += '- [x] GitHub connected\n';
				}
				if (!authStatus.vercel_connected) {
					errorMsg += '- [ ] Vercel (open Settings → Connections)\n';
				} else {
					errorMsg += '- [x] Vercel connected\n';
				}

				this._postToWebviews({
					type: 'addMessage',
					role: 'assistant',
					content: errorMsg,
					isLoading: false
				});
				return;
			}

			// Execute deployment pipeline
			const result = await client.deployGeneratedCode(prompt, repoName, projectName);

			let response = '**Deployment Pipeline Result**\n\n';

			// Show each step with details
			for (const step of result.steps) {
				const icon = step.success ? '[ok]' : '[fail]';
				const stepName = step.step === 'generate' ? 'Generate Code' :
					step.step === 'github' ? 'Push to GitHub' :
						step.step === 'vercel' ? 'Deploy to Vercel' :
							step.step;

				response += `${icon} **${stepName}**: ${step.success ? 'Success' : 'Failed'}\n`;

				if (step.success && step.data) {
					// Show step-specific details
					if (step.step === 'generate' && step.data.length) {
						response += `   Generated ${step.data.length} characters of code\n`;
						if (step.data.cost) {
							response += `   Cost: $${step.data.cost.toFixed(6)}\n`;
						}
					} else if (step.step === 'github' && step.data.repo_url) {
						response += `   Repo: ${step.data.repo_url}\n`;
						if (step.data.commit_sha) {
							response += `   Commit: ${step.data.commit_sha.substring(0, 7)}\n`;
						}
					} else if (step.step === 'vercel' && step.data.url) {
						response += `   URL: https://${step.data.url}\n`;
					}
				}

				if (step.error) {
					response += `   **Error:** ${step.error}\n`;
				}
				response += '\n';
			}

			if (result.success && result.deployment_url) {
				response += `**Deployment successful**\n\n`;
				response += `**Live URL:** ${result.deployment_url}\n\n`;
				response += `Your application is now live. Click the URL to open it.`;
			} else {
				response += `**Deployment Failed**\n\n`;
				response += `Please check the errors above and try again.`;
			}

			this._postToWebviews({
				type: 'addMessage',
				role: 'assistant',
				content: response,
				isLoading: false
			});
		} catch (error) {
			let errorMsg = `**Deployment Error**\n\n`;

			if (error instanceof Error) {
				if (error.message.includes('401')) {
					errorMsg += 'OAuth authentication required. Please connect GitHub and Vercel.\n\n';
					errorMsg += 'Open Settings → Connections to connect GitHub and Vercel.';
				} else if (error.message.includes('400')) {
					errorMsg += 'Invalid request. Check repo name and project name format.\n\n';
					errorMsg += 'Use only alphanumeric characters, hyphens, and underscores.';
				} else {
					errorMsg += `Error: ${error.message}\n\n`;
					errorMsg += 'Make sure the backend is running and try again.';
				}
			} else {
				errorMsg += 'Unknown error occurred during deployment.';
			}

			this._postToWebviews({
				type: 'addMessage',
				role: 'assistant',
				content: errorMsg,
				isLoading: false
			});
		}
	}

	private async _handlePlanGeneration(request: string, model?: string): Promise<void> {
		if (!this._hasChatSurface()) {
			return;
		}

		await this._recordUserMessage(request, 'plan');

		this._postToWebviews({
			type: 'addMessage',
			role: 'assistant',
			content: 'Generating execution plan...',
			isLoading: true
		});

		try {
			const ctx = await this._workspaceContext();
			const session = this._getActiveSession();
			const atContextRequest = await this._injectAtMentionContext(request);
			const plan = await this._generatePlanRetrying(
				atContextRequest,
				model,
				ctx.workspacePath,
				session?.id,
				ctx.workspaceId
			);

			// Store current plan ID and subscribe to WebSocket updates
			this._currentPlanId = plan.plan_id;
			await this._syncOperationContext();
			const wsClient = getOrchestrationWebSocket('default');
			if (wsClient.isConnected()) {
				wsClient.subscribeToPlan(plan.plan_id);
			}

			// Persist plan response
			const planSummary = `**Execution Plan** (${plan.plan_id})\n\nTasks: ${plan.tasks?.length || 0}\nEstimated cost: $${plan.estimated_cost?.toFixed(4) || '0.0000'}`;
			const sessionAfter = this._getActiveSession();
			if (sessionAfter) {
				sessionAfter.messages.push({ role: 'assistant', content: planSummary, mode: 'plan', timestamp: Date.now() });
				await this._persistSessions();
			}

			// Send plan to webview with approval UI
			this._postToWebviews({
				type: 'showPlanApproval',
				plan: plan
			});

			// Update task tree sidebar with plan data
			vscode.commands.executeCommand('nexora.updateTaskTreeFromPlan', plan);

			// Week 11: Update workflow panel with plan visualization
			vscode.commands.executeCommand('nexora.updateWorkflowPlan', plan);

			await this._maybeAutoApprovePlan(plan.plan_id);

		} catch (error) {
			const errMsg = `Error generating plan: ${error instanceof Error ? error.message : 'Unknown error'}`;
			const sessionErr = this._getActiveSession();
			if (sessionErr) {
				sessionErr.messages.push({ role: 'assistant', content: errMsg, mode: 'plan', timestamp: Date.now() });
				await this._persistSessions();
			}
			this._postToWebviews({
				type: 'addMessage',
				role: 'assistant',
				content: errMsg,
				isLoading: false
			});
		}
	}

	/**
	 * Approve may return status "executing" while workspace/platform tasks are still
	 * pending. Treat only terminal statuses as a finished run; otherwise wait for
	 * plan_completed on the WebSocket.
	 */
	private _isPlanStillRunning(status: string | undefined): boolean {
		const s = (status || '').toLowerCase();
		return s === 'executing' || s === 'approved' || s === 'running' || s === 'pending';
	}

	private _postPlanRunningMessage(): void {
		this._postToWebviews({
			type: 'addMessage',
			role: 'assistant',
			content: 'Running the plan...',
			isLoading: true
		});
	}

	/**
	 * Summarise an execution result, comparing the charge against the quote.
	 *
	 * The approval card asks the user to accept an estimate, so the result is where that
	 * estimate is either vindicated or shown to have been wrong. Reporting only the final
	 * cost leaves the estimate unaccountable.
	 */
	private _formatExecutionResult(result: {
		status: string;
		actual_cost?: number;
		estimated_cost?: number;
		cost_delta?: number;
	}): string {
		const actual = result.actual_cost ?? 0;
		const lines = [
			'**Execution Complete**',
			'',
			`Status: ${result.status}`,
			`Cost: $${actual.toFixed(4)}`
		];

		if (result.estimated_cost !== undefined && result.cost_delta !== undefined) {
			const delta = result.cost_delta;
			lines.push(`Estimated: $${result.estimated_cost.toFixed(4)}`);
			if (Math.abs(delta) >= 0.0001) {
				lines.push(
					delta < 0
						? `Saved $${Math.abs(delta).toFixed(4)} vs estimate`
						: `Over estimate by $${delta.toFixed(4)}`
				);
			} else {
				lines.push('Matched the estimate');
			}
		}

		return lines.join('\n');
	}

	/**
	 * Run one failed, timed-out or skipped step of a finished plan again. The
	 * engine reopens that step and the steps after it that never ran, then the
	 * usual task events and plan_completed update the card. No new approval:
	 * the user approved these steps already.
	 */
	private async _handleRetryPlanTask(planId: string, taskId: string): Promise<void> {
		if (!this._hasChatSurface() || !planId || !taskId) {
			return;
		}
		const wsClient = getOrchestrationWebSocket('default');
		if (!wsClient.isConnected()) {
			await wsClient.connect();
		}
		wsClient.subscribeToPlan(planId);
		this._currentPlanId = planId;
		void this._syncOperationContext();
		this._postToWebviews({ type: 'planExecutionStarted', planId });

		const client = getBackendClient();
		try {
			await client.retryPlanTask(planId, taskId);
		} catch (error) {
			const reason = error instanceof Error ? error.message : String(error);
			this._postToWebviews({
				type: 'addMessage',
				role: 'assistant',
				content: `Could not retry that step: ${reason}`,
				isLoading: false
			});
			// Put the card back as the engine has it, Retry buttons included.
			try {
				const plan = await client.getPlan(planId);
				this._postToWebviews({
					type: 'planExecutionComplete',
					planId,
					status: plan.status,
					tasks: plan.tasks,
					actualCost: plan.actual_cost
				});
			} catch {
				// The error message above is enough.
			}
			this._currentPlanId = undefined;
			void this._syncOperationContext();
		}
	}

	/**
	 * Approve failed: the engine refused the plan (a step needs input) or could not be
	 * reached. Put the card back with the reason and Cancel, and forget the plan so a
	 * later Execute request is planned afresh instead of approving it again.
	 * Returns the reason for the chat message.
	 */
	private _restorePlanAfterFailedApprove(planId: string, error: unknown): string {
		const reason = error instanceof Error ? error.message : String(error);
		this._postToWebviews({ type: 'planApproveFailed', planId, message: reason });
		if (this._currentPlanId === planId) {
			this._currentPlanId = undefined;
			void this._syncOperationContext();
		}
		return reason;
	}

	private async _handleApprovePlan(planId: string): Promise<void> {
		if (!this._hasChatSurface()) {
			return;
		}

		// Subscribe to WebSocket for real-time updates
		const wsClient = getOrchestrationWebSocket('default');
		if (!wsClient.isConnected()) {
			await wsClient.connect();
		}
		wsClient.subscribeToPlan(planId);

		// Notify webview that execution is starting
		this._postToWebviews({
			type: 'planExecutionStarted',
			planId: planId
		});

		try {
			const client = getBackendClient();
			const result = await client.approvePlan(planId);

			await this._rememberIndexedWorkspace(result);

			if (this._isPlanStillRunning(result.status)) {
				this._postPlanRunningMessage();
				return;
			}

			this._postToWebviews({
				type: 'planExecutionComplete',
				planId: planId,
				status: result.status,
				tasks: result.tasks,
				actualCost: result.actual_cost,
				// What the run produced, so the finished plan ends with its links.
				artifacts: {
					repo_url: result.repo_url,
					deployment_url: result.deployment_url
				}
			});
			await this._offerSaveAsTemplate(planId, result.status);

		} catch (error) {
			// the plan card shows the reason (planApproveFailed); a chat line would repeat it
			this._restorePlanAfterFailedApprove(planId, error);
		}
	}

	private async _handleCancelPlan(planId: string): Promise<void> {
		if (!this._hasChatSurface()) {
			return;
		}

		try {
			const client = getBackendClient();
			await client.cancelPlan(planId);

			if (this._currentPlanId === planId) {
				this._currentPlanId = undefined;
			}
			await this._syncOperationContext();

			this._postToWebviews({
				type: 'addMessage',
				role: 'assistant',
				content: `Plan ${planId} cancelled.`,
				isLoading: false
			});

		} catch (error) {
			this._postToWebviews({
				type: 'addMessage',
				role: 'assistant',
				content: `Error cancelling plan: ${error instanceof Error ? error.message : 'Unknown error'}`,
				isLoading: false
			});
		}
	}

	private async _handleModifyPlan(planId: string, modification: any): Promise<void> {
		if (!this._hasChatSurface()) {
			return;
		}

		try {
			const client = getBackendClient();
			const result = await client.modifyPlan(planId, modification);

			// Show updated plan
			let response = `**Plan Modified** (ID: ${result.plan_id})\n\n`;
			response += `**New Estimated Cost:** $${result.estimated_cost.toFixed(4)}\n\n`;
			response += `**Updated Tasks (${result.tasks.length}):**\n`;

			for (const task of result.tasks) {
				response += `  - ${task.task_id}: ${task.name} (${task.platform})\n`;
			}

			this._postToWebviews({
				type: 'showPlanApproval',
				plan: result,
				message: response
			});

			// Week 11: Update workflow panel with modified plan
			vscode.commands.executeCommand('nexora.updateWorkflowPlan', result);

		} catch (error) {
			this._postToWebviews({
				type: 'addMessage',
				role: 'assistant',
				content: `Error modifying plan: ${error instanceof Error ? error.message : 'Unknown error'}`,
				isLoading: false
			});
		}
	}

	/**
	 * Undo a platform action a plan ran in this folder (the engine's undo list): pick one,
	 * confirm what the undo will do, run it. File edits are undone with Restore files instead.
	 */
	public async undoPlatformAction(): Promise<void> {
		const errorText = (error: unknown) => error instanceof Error ? error.message : String(error);
		const client = getBackendClient();
		let items;
		try {
			// Only this folder's actions: an undo from folder B must not offer folder A's deploy.
			const { workspaceId } = await this._workspaceContext();
			items = await client.getRollbackable('default', workspaceId);
		} catch (error) {
			void vscode.window.showErrorMessage(`Couldn't load the undo list: ${errorText(error)}`);
			return;
		}
		if (!items.length) {
			void vscode.window.showInformationMessage(
				'Nothing to undo in this folder. Undo covers platform actions a plan ran, such as creating a repository or a deployment; use Restore files under an agent message for file edits.'
			);
			return;
		}
		const picked = await vscode.window.showQuickPick(items.map(item => ({
			label: `$(discard) ${item.platform}: ${item.operation}`,
			description: item.rollback_operation ? `undo runs ${item.rollback_operation}` : undefined,
			// The engine stores UTC without a zone suffix; read it as UTC, show local time.
			detail: item.completed_at
				? `Ran ${new Date(/[zZ]|[+-]\d\d:?\d\d$/.test(item.completed_at) ? item.completed_at : item.completed_at + 'Z').toLocaleString()}`
				: undefined,
			item
		})), { placeHolder: 'Undo a platform action a plan ran in this folder' });
		if (!picked) {
			return;
		}
		const { item } = picked;
		try {
			const info = await client.getRollbackInfo(item.id);
			const what = info.rollback_operation || item.rollback_operation || 'its undo operation';
			const answer = await vscode.window.showWarningMessage(
				`Undo ${item.platform}: ${item.operation}?`,
				{ modal: true, detail: `Nexora will run ${what} on ${item.platform}.${info.warning ? '\n\n' + info.warning : ''}` },
				'Undo'
			);
			if (answer !== 'Undo') {
				return;
			}
			const result = await vscode.window.withProgress(
				{ location: vscode.ProgressLocation.Notification, title: `Undoing ${item.platform}: ${item.operation}` },
				() => client.rollback(item.id, 'default')
			);
			if (result.success) {
				void vscode.window.showInformationMessage(result.message || `Undid ${item.platform}: ${item.operation}.`);
			} else {
				void vscode.window.showErrorMessage(`Couldn't undo ${item.platform}: ${item.operation}. ${result.message || ''}`.trim());
			}
		} catch (error) {
			void vscode.window.showErrorMessage(`Couldn't undo ${item.platform}: ${item.operation}. ${errorText(error)}`);
		}
	}

	private async _handleIndexWorkspace(): Promise<void> {
		if (!this._hasChatSurface()) {
			return;
		}

		const workspaceFolders = vscode.workspace.workspaceFolders;
		if (!workspaceFolders || workspaceFolders.length === 0) {
			const noOpen = 'No workspace folder open. Please open a folder first.';
			await this._appendAssistantToSession(noOpen);
			this._postToWebviews({
				type: 'addMessage',
				role: 'assistant',
				content: noOpen,
				isLoading: false
			});
			return;
		}

		await vscode.commands.executeCommand('nexora.reindexWorkspace');
	}

	private async _rememberIndexedWorkspace(result: { tasks?: Array<{ operation?: string; status?: string; result?: { workspace_id?: string } }> }): Promise<void> {
		const tasks = result.tasks || [];
		const indexed = tasks.find((task) => {
			const op = (task.operation || '').toLowerCase();
			const status = (task.status || '').toLowerCase();
			return (op === 'index' || op === 'index_workspace') && status === 'success' && !!task.result?.workspace_id;
		});
		if (!indexed?.result?.workspace_id) {
			return;
		}
		const folder = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
		const active = this._getActiveSession();
		if (!active || !folder) {
			return;
		}
		active.memoryWorkspaceId = indexed.result.workspace_id;
		active.memoryWorkspacePath = folder;
		this._cachedWorkspaceId = indexed.result.workspace_id;
		this._cachedWorkspacePath = folder;
		void this._persistSessions();
	}

	private async _handleExecuteRequest(request: string, model?: string): Promise<void> {
		if (!this._hasChatSurface()) {
			return;
		}

		await this._recordUserMessage(request, 'execute');

		// Check if there's an existing approved plan to execute
		if (this._currentPlanId) {
			const pendingPlanId = this._currentPlanId;
			this._postToWebviews({
				type: 'addMessage',
				role: 'assistant',
				content: `Executing approved plan (${this._currentPlanId})...`,
				isLoading: true
			});

			try {
				const client = getBackendClient();
				const wsClient = getOrchestrationWebSocket('default');
				if (!wsClient.isConnected()) {
					await wsClient.connect();
				}
				wsClient.subscribeToPlan(this._currentPlanId);

				this._postToWebviews({
					type: 'planExecutionStarted',
					planId: this._currentPlanId
				});

				const result = await client.approvePlan(this._currentPlanId);
				await this._rememberIndexedWorkspace(result);

				if (this._isPlanStillRunning(result.status)) {
					this._postPlanRunningMessage();
					return;
				}

				const resultMsg = this._formatExecutionResult(result);
				const sessionAfter = this._getActiveSession();
				if (sessionAfter) {
					sessionAfter.messages.push({ role: 'assistant', content: resultMsg, mode: 'execute', timestamp: Date.now() });
					await this._persistSessions();
				}

				this._postToWebviews({
					type: 'planExecutionComplete',
					planId: this._currentPlanId,
					status: result.status,
					tasks: result.tasks,
					actualCost: result.actual_cost
				});
				await this._offerSaveAsTemplate(this._currentPlanId, result.status);

				this._currentPlanId = undefined;
				await this._syncOperationContext();
				return;
			} catch (error) {
				const errMsg = `Error executing plan: ${this._restorePlanAfterFailedApprove(pendingPlanId, error)}`;
				const sessionErr = this._getActiveSession();
				if (sessionErr) {
					sessionErr.messages.push({ role: 'assistant', content: errMsg, mode: 'execute', timestamp: Date.now() });
					await this._persistSessions();
				}
				this._postToWebviews({
					type: 'addMessage',
					role: 'assistant',
					content: errMsg,
					isLoading: false
				});
				return;
			}
		}

		// No approved plan - generate and execute immediately
		// autoApproveModeSwitch: Execute already runs without a Plan/Execute confirm.
		this._postToWebviews({
			type: 'addMessage',
			role: 'assistant',
			content: 'Generating and executing plan immediately...',
			isLoading: true
		});

		let newPlanId: string | undefined;
		try {
			const client = getBackendClient();
			const ctx = await this._workspaceContext();
			const session = this._getActiveSession();

			const atContextRequest = await this._injectAtMentionContext(request);
			const plan = await this._generatePlanRetrying(
				atContextRequest,
				model,
				ctx.workspacePath,
				session?.id,
				ctx.workspaceId
			);

			newPlanId = plan.plan_id;
			this._currentPlanId = plan.plan_id;
			await this._syncOperationContext();

			const wsClient = getOrchestrationWebSocket('default');
			if (!wsClient.isConnected()) {
				await wsClient.connect();
			}
			wsClient.subscribeToPlan(plan.plan_id);

			this._postToWebviews({
				type: 'showPlanApproval',
				plan: plan
			});

			vscode.commands.executeCommand('nexora.updateTaskTreeFromPlan', plan);
			vscode.commands.executeCommand('nexora.updateWorkflowPlan', plan);

			this._postToWebviews({
				type: 'planExecutionStarted',
				planId: plan.plan_id
			});

			const result = await client.approvePlan(plan.plan_id);
			await this._rememberIndexedWorkspace(result);

			if (this._isPlanStillRunning(result.status)) {
				this._postPlanRunningMessage();
				return;
			}

			const resultMsg = this._formatExecutionResult(result);
			const sessionAfter = this._getActiveSession();
			if (sessionAfter) {
				sessionAfter.messages.push({ role: 'assistant', content: resultMsg, mode: 'execute', timestamp: Date.now() });
				await this._persistSessions();
			}

			this._postToWebviews({
				type: 'planExecutionComplete',
				planId: plan.plan_id,
				status: result.status,
				tasks: result.tasks,
				actualCost: result.actual_cost
			});
			await this._offerSaveAsTemplate(plan.plan_id, result.status);

		} catch (error) {
			const reason = newPlanId
				? this._restorePlanAfterFailedApprove(newPlanId, error)
				: (error instanceof Error ? error.message : 'Unknown error');
			const errMsg = `Error executing request: ${reason}`;
			const sessionErr = this._getActiveSession();
			if (sessionErr) {
				sessionErr.messages.push({ role: 'assistant', content: errMsg, mode: 'execute', timestamp: Date.now() });
				await this._persistSessions();
			}
			this._postToWebviews({
				type: 'addMessage',
				role: 'assistant',
				content: errMsg,
				isLoading: false
			});
		}
	}

	/** Agent runs an existing plan only when the user asks to execute that plan. */
	/**
	 * Is this message "run the plan I already have", rather than a sentence that merely
	 * contains both words?
	 *
	 * The old test matched any `run|execute|approve|start` within 48 characters of
	 * "plan" anywhere in the message, so "can you make the plan ... in claude run ...
	 * something you can plan" was read as an instruction to execute, and the user was
	 * told to switch modes instead of getting the plan they asked for. Asking *for* a
	 * plan now never matches, and the instruction has to be the message, not buried in one.
	 */
	private _wantsExistingPlanRun(text: string): boolean {
		const trimmed = text.trim();
		if (/\b(make|create|draft|build|write|generate|prepare|propose|suggest)\b[\s\S]{0,32}\bplan\b/i.test(trimmed)) {
			return false;
		}
		return /^(?:please\s+|now\s+|ok(?:ay)?[,\s]+|yes[,\s]+|go\s+ahead(?:\s+and)?[,\s]+)*(execute|run|approve|start)\s+(?:the\s+|this\s+|that\s+|it\s*)?plan\b/i
			.test(trimmed);
	}

	private async _approveCurrentPlan(sessionId: string | undefined, workspaceId: string | undefined): Promise<void> {
		const planId = this._currentPlanId;
		if (!planId) {
			return;
		}
		const client = getBackendClient();
		const wsClient = getOrchestrationWebSocket('default');
		if (!wsClient.isConnected()) {
			await wsClient.connect();
		}
		wsClient.subscribeToPlan(planId);
		this._postToWebviews({
			type: 'planExecutionStarted',
			planId
		});
		let result;
		try {
			result = await client.approvePlan(planId);
		} catch (error) {
			this._restorePlanAfterFailedApprove(planId, error);
			throw error;
		}
		await this._rememberIndexedWorkspace(result);
		if (this._isPlanStillRunning(result.status)) {
			this._postPlanRunningMessage();
			return;
		}
		const resultMsg = this._formatExecutionResult(result);
		const sessionDone = this._getActiveSession();
		if (sessionDone) {
			sessionDone.messages.push({ role: 'assistant', content: resultMsg, mode: 'agent', timestamp: Date.now() });
			await this._persistSessions();
		}
		if (sessionId && workspaceId) {
			await this._appendTranscript(sessionId, workspaceId, 'assistant', resultMsg, 'agent');
		}
		this._postToWebviews({
			type: 'planExecutionComplete',
			planId,
			status: result.status,
			tasks: result.tasks,
			actualCost: result.actual_cost
		});
		await this._offerSaveAsTemplate(planId, result.status);
		this._clearChatActivity();
	}

	private async _handleRunAgent(request: string, model?: string): Promise<void> {
		if (!this._hasChatSurface()) {
			return;
		}

		// Stop cancels this run and every subagent it started (until 9 Nov 2026 Agent mode had no reply to cancel).
		const reply = this._beginReply();
		if (!reply) {
			return;
		}
		// Tool rounds of this run, saved with the answer (or alone if it stops first).
		const rounds: TranscriptRound[] = [];
		const saveCtx: { sessionId?: string; workspaceId?: string } = {};
		try {
			const session = await this._recordUserMessage(request, 'agent');
			const sessionId = session?.id;
			// Files the agent edits from here on can be restored to how they are now.
			const checkpointId = agentCheckpoints.begin(request);
			agentEditHighlights.clearAll();
			const sent = session?.messages[session.messages.length - 1];
			if (sent?.role === 'user') {
				sent.checkpointId = checkpointId;
			}
			this._postToWebviews({ type: 'checkpointStarted', id: checkpointId });

			const isConnected = await this._backendReady();
			if (!isConnected) {
				this._noteBackendDown();
				const offline = `Backend is offline. Your request: "${request}"\n\nPlease start the backend server and try again.`;
				const s0 = this._getActiveSession();
				if (s0) {
					s0.messages.push({ role: 'assistant', content: offline, mode: 'agent', timestamp: Date.now() });
					await this._persistSessions();
				}
				this._postToWebviews({
					type: 'addMessage',
					role: 'assistant',
					content: offline,
					isLoading: false
				});
				return;
			}

			const workspaceFolders = vscode.workspace.workspaceFolders;
			if (!workspaceFolders || workspaceFolders.length === 0) {
				const noFolder = 'No workspace folder open. Open a folder to use Agent mode.';
				const s1 = this._getActiveSession();
				if (s1) {
					s1.messages.push({ role: 'assistant', content: noFolder, mode: 'agent', timestamp: Date.now() });
					await this._persistSessions();
				}
				this._postToWebviews({
					type: 'addMessage',
					role: 'assistant',
					content: noFolder,
					isLoading: false
				});
				return;
			}

			const workspacePath = workspaceFolders[0].uri.fsPath;
			const active = this._getActiveSession();
			const workspaceId = await this._resolveWorkspaceIdForPath(workspacePath, active);

			void this._appendTranscript(sessionId, workspaceId, 'user', request, 'agent');

			if (this._wantsExistingPlanRun(request)) {
				if (!this._currentPlanId) {
					const none = 'There is no plan waiting to run. Describe what you want built and Nexora will plan it first: in **Plan** mode it always plans and waits for your approval, and in **Agent** mode you can ask for a plan ("plan this first") when the work touches platforms or several steps.';
					const sNone = this._getActiveSession();
					if (sNone) {
						sNone.messages.push({ role: 'assistant', content: none, mode: 'agent', timestamp: Date.now() });
						await this._persistSessions();
					}
					this._postToWebviews({
						type: 'addMessage',
						role: 'assistant',
						content: none,
						isLoading: false
					});
					return;
				}
				await this._approveCurrentPlan(sessionId, workspaceId);
				return;
			}

			const llmModel = this._mapUiModelToLiteLlm(model);
			saveCtx.sessionId = sessionId;
			saveCtx.workspaceId = workspaceId;
			const atContextRequest = await this._injectAtMentionContext(request);
			const runCost = { usd: 0 };
			const runModel = { id: '' };
			const finalAnswer = await this._runAgentLoopWithMode(
				atContextRequest,
				workspaceId,
				workspacePath,
				llmModel,
				'agent',
				sessionId,
				reply,
				{ roundsOut: rounds, costOut: runCost, modelOut: runModel }
			);

			const sessionAfter = this._getActiveSession();
			if (sessionAfter) {
				sessionAfter.messages.push({ role: 'assistant', content: finalAnswer, mode: 'agent', timestamp: Date.now() });
				await this._persistSessions();
			}
			await this._appendTranscript(sessionId, workspaceId, 'assistant', finalAnswer, 'agent', rounds.splice(0, rounds.length),
				{ model: runModel.id, cost_usd: runCost.usd });
			// The answer is already on screen: the agent loop streams it as it
			// arrives and closes the bubble with finishMessage. Posting it here
			// as well rendered every agent reply twice. Ask mode has always
			// ended this way, persisting the turn without re-sending it.
			this._clearChatActivity();
		} catch (error) {
			if (isRequestCancelled(error) || reply.isCancelled()) {
				await this._finishStopped(reply, 'agent');
				return;
			}
			const errText = `Agent error: ${error instanceof Error ? error.message : 'Unknown error'}`;
			if (/fetch|ECONNREFUSED|ENOTFOUND|network|HTTP 5|404 from|Failed to fetch/i.test(errText)) {
				this._noteBackendDown();
			}
			const sessionAfter = this._getActiveSession();
			if (sessionAfter) {
				sessionAfter.messages.push({ role: 'assistant', content: errText, mode: 'agent', timestamp: Date.now() });
				await this._persistSessions();
			}
			this._clearChatActivity();
			this._postToWebviews({
				type: 'addMessage',
				role: 'assistant',
				content: errText,
				isLoading: false
			});
		} finally {
			await this._saveUnfinishedRounds(saveCtx, rounds, 'agent');
			// A stopped or failed run may still have edited files.
			this._postCheckpoints();
			this._endReply(reply);
		}
	}

	/**
	 * Edit or retry a message: the chat goes back to just before it (here and in
	 * the engine's transcript, so the model forgets the dropped answers), the
	 * agent's file edits since then are restored if the user wants, and `text`
	 * is sent again in the message's own mode.
	 */
	private async _rewindTo(ordinal: number, text: string): Promise<void> {
		const session = this._getActiveSession();
		const message = text.trim();
		if (!session || !message || this._replyAbort) {
			return;
		}
		const index = session.messages.map((m, i) => (m.role === 'user' ? i : -1)).filter((i) => i >= 0)[ordinal];
		const original = index === undefined ? undefined : session.messages[index];
		if (index === undefined || !original) {
			return;
		}

		const preview = original.checkpointId ? agentCheckpoints.preview(original.checkpointId) : undefined;
		if (original.checkpointId && preview && preview.files.length > 0) {
			const count = preview.files.length;
			const choice = await vscode.window.showWarningMessage(
				`The agent changed ${count} file${count === 1 ? '' : 's'} after this message.`,
				{ modal: true, detail: 'Restore puts them back as they were before the message. Changes made by terminal commands are not undone.' },
				'Restore files and resend',
				'Keep files and resend'
			);
			if (!choice) {
				return;
			}
			if (choice === 'Restore files and resend') {
				await agentCheckpoints.restore(original.checkpointId);
			}
		}

		const occurrence = session.messages.slice(0, index).filter((m) => m.role === 'user' && m.content === original.content).length;
		session.messages = session.messages.slice(0, index);
		await this._persistSessions();
		this._pushActiveSessionToWebview();
		this._postCheckpoints();

		const ctx = await this._workspaceContext();
		if (ctx.workspaceId) {
			try {
				await getBackendClient().rewindTranscript(ctx.workspaceId, session.id, original.content, occurrence);
			} catch {
				// The local chat is already rewound; the engine copy is best effort, like appending.
			}
		}
		this._postToWebviews({ type: 'resend', text: message, mode: original.mode, context: original.context ?? [] });
	}

	/** Tell the chat which messages have agent edits to restore. */
	private _postCheckpoints(): void {
		this._postToWebviews({ type: 'checkpoints', restorable: agentCheckpoints.restorableIds() });
	}

	/**
	 * Put the files the agent edited back as they were before a message, after
	 * the user confirms the list. Only agent file edits are undone; the chat
	 * history stays as it is.
	 */
	private async _restoreCheckpoint(id: string): Promise<void> {
		const preview = agentCheckpoints.preview(id);
		if (!preview || (preview.files.length === 0 && preview.unavailable.length === 0)) {
			void vscode.window.showInformationMessage('Nothing to restore: the agent has not changed any files since that message.');
			this._postCheckpoints();
			return;
		}
		const root = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
		const label = (file: string) => (root ? path.relative(root, file) : file) || file;
		const shown = preview.files.slice(0, 15).map(f => `• ${label(f)}`);
		if (preview.files.length > shown.length) {
			shown.push(`• and ${preview.files.length - shown.length} more`);
		}
		const detail = [
			...shown,
			'',
			'Files the agent created are deleted. Your own edits to these files since then are lost too.',
			'Changes made by terminal commands are not undone.'
		];
		if (preview.unavailable.length) {
			detail.push(`Can't restore (too large or unreadable): ${preview.unavailable.map(label).join(', ')}`);
		}
		const choice = await vscode.window.showWarningMessage(
			`Restore ${preview.files.length} file${preview.files.length === 1 ? '' : 's'} to how they were before this message?`,
			{ modal: true, detail: detail.join('\n') },
			'Restore'
		);
		if (choice !== 'Restore') {
			return;
		}

		const result = await agentCheckpoints.restore(id);
		this._postCheckpoints();
		if (!result) {
			return;
		}
		const parts = [`Restored ${result.restored.length} file${result.restored.length === 1 ? '' : 's'}`];
		if (result.deleted.length) {
			parts.push(`deleted ${result.deleted.length} the agent created`);
		}
		let note = `${parts.join(', ')} to how they were before that message.`;
		if (result.failed.length) {
			note += ` Could not restore: ${result.failed.map(label).join(', ')}.`;
		}
		if (result.unavailable.length) {
			note += ` Not restored (too large or unreadable): ${result.unavailable.map(label).join(', ')}.`;
		}
		this._postToWebviews({ type: 'addMessage', role: 'assistant', content: note, isLoading: false });
	}

	/**
	 * Hand a workspace step to a third-party coding agent.
	 *
	 * The agent works in a throwaway git worktree and its edits reach the user
	 * only through the normal diff preview, so delegating the work does not
	 * delegate the approval. Reports the agent's own cost when it gives one:
	 * that spend is on the user's vendor account, not Nexora's model keys, and
	 * hiding it would make the cost panel wrong.
	 */
	private async _runWorkspaceTaskWithLocalAgent(
		agentId: LocalAgentId,
		task: {
			planId: string;
			taskId: string;
			firstLine: string;
			instruction: string;
			context: string;
			workspacePath: string;
			model?: string;
		}
	): Promise<void> {
		const spec = localAgentSpec(agentId);
		const label = spec?.name || agentId;
		const client = getBackendClient();

		this._emitChatActivity([
			{ id: `ws-task-${task.taskId}`, label: `${label}: ${task.firstLine}`, done: false }
		]);

		const outcome = await runWorkspaceTaskWithAgent({
			agentId,
			instruction: task.context ? `${task.context}\n\n${task.instruction}` : task.instruction,
			workspacePath: task.workspacePath,
			runId: deriveRunId(`${task.planId}:${task.taskId}`),
			context: this._context,
			model: task.model && task.model !== 'auto' ? task.model : undefined,
			maxTurns: getAgentMaxTurns(),
			maxBudgetUsd: getAgentMaxBudgetUsd() || undefined
		});

		if (typeof outcome.costUsd === 'number' && outcome.costUsd > 0) {
			this._postToWebviews({
				type: 'addMessage',
				role: 'assistant',
				content: `${label} finished this step. Its own cost: $${outcome.costUsd.toFixed(4)}.`,
				isLoading: false
			});
		}

		await client.submitTaskResult({
			plan_id: task.planId,
			task_id: task.taskId,
			success: outcome.success,
			summary: (outcome.error ? `${outcome.summary} - ${outcome.error}` : outcome.summary).slice(0, 200),
			files: outcome.files,
			cost_usd: typeof outcome.costUsd === 'number' ? outcome.costUsd : 0
		});
		this._emitChatActivity([
			{ id: `ws-task-${task.taskId}`, label: `${label}: ${task.firstLine}`, done: true }
		]);
	}

	/**
	 * Run a single workspace_task from the orchestration DAG via the existing agent tool loop.
	 * Does not call connectors; posts task-result when the loop finishes.
	 */
	private async _handleWorkspaceTask(message: WebSocketMessage): Promise<void> {
		const planId = message.plan_id;
		const taskId = message.task_id;
		if (!planId || !taskId) {
			return;
		}
		if (this._workspaceTaskInFlight.has(taskId)) {
			return;
		}
		this._workspaceTaskInFlight.add(taskId);

		const instruction = (message.instruction || '').trim();
		const context = (message.context || '').trim();
		const firstLine = (instruction.split(/\r?\n/).find((l) => l.trim()) || 'Workspace task').trim();
		const workspacePath =
			(message.workspace_path || '').trim()
			|| vscode.workspace.workspaceFolders?.[0]?.uri.fsPath
			|| '';

		const client = getBackendClient();
		const modifiedFiles = new Set<string>();

		try {
			if (!workspacePath) {
				await client.submitTaskResult({
					plan_id: planId,
					task_id: taskId,
					success: false,
					summary: 'No workspace folder open',
					files: []
				});
				return;
			}

			this._emitChatActivity([{ id: `ws-task-${taskId}`, label: firstLine, done: false }]);

			// A plan step may name the agent; otherwise the user's setting does. A subagent step
			// always runs in Nexora's own loop.
			const executor = message.agent ? 'nexora' : getCodeExecutor(message.executor);
			if (executor !== 'nexora') {
				await this._runWorkspaceTaskWithLocalAgent(
					executor,
					{ planId, taskId, firstLine, instruction, context, workspacePath, model: message.model }
				);
				return;
			}

			const active = this._getActiveSession();
			const workspaceId = await this._resolveWorkspaceIdForPath(workspacePath, active);
			const sessionId = active?.id;
			// Prefer composer default so a mid-run model pick applies to later DAG steps.
			const preferred = getSettingsService(this._context).getPreferences().defaultModel?.trim();
			const llmModel = this._mapUiModelToLiteLlm(preferred || message.model);
			const userMessage = context ? `${context}\n\n${instruction}` : instruction;

			// The step's own LLM spend, reported with the result so the plan records it.
			const stepCost = { usd: 0 };
			if (message.agent) {
				// A subagent step (agent.sub.*): the subagent's own loop, shown as its card in the chat.
				const result = await this._runSubagent(
					{ id: 'plan-' + taskId, agent: message.agent, task: instruction, model: message.agent_model || '' },
					{ workspaceId, workspacePath, mode: 'agent', model: llmModel, modifiedFiles, costOut: stepCost, context }
				);
				const answer = String((result.data as { answer?: string } | undefined)?.answer || result.error || '');
				await client.submitTaskResult({
					plan_id: planId,
					task_id: taskId,
					success: result.success !== false,
					summary: answer || 'Done',
					files: Array.from(modifiedFiles),
					cost_usd: stepCost.usd
				});
				this._emitChatActivity([{ id: `ws-task-${taskId}`, label: firstLine, done: true }]);
				return;
			}
			// The same turn budget as Agent mode: one step may build a whole app.
			const outcome = { unfinished: false };
			const finalAnswer = await this._runAgentLoopWithMode(
				userMessage,
				workspaceId,
				workspacePath,
				llmModel,
				'agent',
				sessionId,
				undefined,
				{ modifiedFilesOut: modifiedFiles, costOut: stepCost, outcome }
			);

			const summaryLine = (finalAnswer.split(/\r?\n/).find((l) => l.trim()) || 'Done').trim().slice(0, 200);
			await client.submitTaskResult({
				plan_id: planId,
				task_id: taskId,
				// Unfinished work is not a success: the steps after it would build on half an app.
				success: !outcome.unfinished,
				summary: summaryLine,
				files: Array.from(modifiedFiles),
				cost_usd: stepCost.usd
			});
			this._emitChatActivity([{ id: `ws-task-${taskId}`, label: firstLine, done: true }]);
		} catch (error) {
			const errText = error instanceof Error ? error.message : 'Workspace task failed';
			try {
				await client.submitTaskResult({
					plan_id: planId,
					task_id: taskId,
					success: false,
					summary: errText.slice(0, 200),
					files: Array.from(modifiedFiles)
				});
			} catch {
				// Do not crash the chat if task-result itself fails.
			}
			this._postToWebviews({
				type: 'taskUpdate',
				planId,
				taskId,
				status: 'failed',
				error: errText
			});
		} finally {
			this._workspaceTaskInFlight.delete(taskId);
			// A plan's code step records into the checkpoint of the message that ran the plan.
			this._postCheckpoints();
		}
	}

	/**
	 * Run the agent loop with specified mode.
	 * mode='ask' for read-only, mode='agent' for read+write.
	 */
	/**
	 * Runs one delegate call as a subagent: a second agent loop with its own messages,
	 * whose turns carry the agent's name so the engine uses its prompt, tools and model.
	 * Shown as a card (subagentUpdate) with its tools and cost; its edits count as the
	 * main run's edits and its cost in the turn. Stop cancels it through the shared reply.
	 */
	private async _runSubagent(
		call: DelegateCall,
		ctx: {
			workspaceId: string;
			workspacePath: string;
			mode: AgentMode;
			reply?: InFlightReply;
			model: string | undefined;
			modifiedFiles: Set<string>;
			costOut?: { usd: number };
			/** Read before the task (a plan step's skills and context); the card shows only the task. */
			context?: string;
		}
	): Promise<ToolResult> {
		const cost = { usd: 0 };
		const files = new Set<string>();
		let activity: ChatActivityItem[] = [];
		let turns = 0;
		const post = (state: SubagentState, answer?: string, error?: string) => {
			const tools = activity.filter((a) => a.id !== 'agent');
			this._postToWebviews({
				type: 'subagentUpdate',
				id: 'sub-' + call.id,
				agent: call.agent,
				task: call.task,
				state,
				title: subagentCardTitle(call.agent, state, tools.length, cost.usd),
				activity: tools,
				answer,
				error
			});
		};
		post('running');
		try {
			const outcome = { unfinished: false };
			const answer = await this._runAgentLoopWithMode(
				ctx.context ? ctx.context + '\n\n' + call.task : call.task,
				ctx.workspaceId,
				ctx.workspacePath,
				call.model || ctx.model,
				ctx.mode,
				undefined,
				ctx.reply,
				{
					maxTurns: Math.min(getAgentMaxTurns(), SUBAGENT_MAX_TURNS),
					modifiedFilesOut: files,
					costOut: cost,
					outcome,
					subagent: {
						name: call.agent,
						onActivity: (items) => {
							activity = items.map((a) => ({ ...a }));
							turns = Math.max(turns, items.find((a) => a.id === 'agent')?.turn || 0);
							post('running');
						}
					}
				}
			);
			if (outcome.unfinished) {
				const error = `Subagent ${call.agent} stopped before it finished. Its file changes are kept.`;
				post('failed', undefined, error);
				return { success: false, error, data: { files_modified: Array.from(files) } };
			}
			post('done', answer);
			return subagentResult({ agent: call.agent, answer, turns, costUsd: cost.usd, files: Array.from(files) });
		} catch (error) {
			const stopped = error instanceof RequestCancelledError || !!ctx.reply?.isCancelled();
			const message = error instanceof Error ? error.message : String(error);
			post(stopped ? 'stopped' : 'failed', undefined, stopped ? undefined : message);
			if (stopped) {
				throw error;
			}
			return { success: false, error: `Subagent ${call.agent} failed: ${message}` };
		} finally {
			for (const f of files) {
				ctx.modifiedFiles.add(f);
			}
			if (ctx.costOut) {
				ctx.costOut.usd += cost.usd;
			}
		}
	}

	private async _runAgentLoopWithMode(
		userMessage: string,
		workspaceId: string,
		workspacePath: string,
		model: string | undefined,
		mode: AgentMode,
		sessionId?: string,
		reply?: InFlightReply,
		options?: {
			maxTurns?: number;
			modifiedFilesOut?: Set<string>;
			costOut?: { usd: number };
			modelOut?: { id: string };
			roundsOut?: TranscriptRound[];
			/** Set when the loop ended without finishing: out of turns, or only empty replies. */
			outcome?: { unfinished: boolean };
			/** Run as a subagent: activity goes to its card, nothing is posted to the main reply. */
			subagent?: { name: string; onActivity: (items: ChatActivityItem[]) => void };
		}
	): Promise<string> {
		const maxTurns = options?.maxTurns ?? getAgentMaxTurns();
		let turn = 0;
		let activeModel = model;
		const roundsOut = options?.roundsOut;
		const subagent = options?.subagent;
		let stopContinuations = 0;
		let emptyReplies = 0;
		let unfinishedReplies = 0;
		let openTodos: string[] = [];
		const emit = (items: ChatActivityItem[]) => subagent ? subagent.onActivity(items) : this._emitChatActivity(items);
		// A subagent shares the main agent's command folder, so it does not reset it.
		if (!subagent) {
			resetAgentCwd(workspacePath);
		}

		// Build initial messages
		const messages: AgentMessage[] = [
			{ role: 'user', content: userMessage }
		];

		// Track files modified during this agent loop
		const modifiedFiles = options?.modifiedFilesOut ?? new Set<string>();

		// Track activity items for UI
		const activityItems: ChatActivityItem[] = [
			{ id: 'agent', label: 'Working...', done: false }
		];

		while (turn < maxTurns) {
			turn++;
			// Update turn counter in activity item fields
			const agentItem = activityItems.find(a => a.id === 'agent');
			if (agentItem) {
				agentItem.turn = turn;
				agentItem.totalTurns = maxTurns;
			}
			emit(activityItems);
			this._assertReply(reply);

			let response: AgentTurnResponse;
			for (; ;) {
				try {
					response = await this._nextAgentLoopTurn(
						messages,
						workspaceId,
						workspacePath,
						activeModel,
						mode,
						sessionId,
						reply,
						subagent?.name
					);
					break;
				} catch (error) {
					let signal: ModelUnavailableSignal | undefined;
					if (error instanceof ModelUnavailableSignal) {
						signal = error;
					} else {
						const fromMsg = parseModelUnavailable(error instanceof Error ? error.message : String(error));
						if (fromMsg) {
							signal = new ModelUnavailableSignal(fromMsg);
						}
					}
					if (!signal) {
						throw error;
					}
					const picked = await this._promptModelToContinue(signal.modelId);
					if (!picked) {
						throw new Error(`${signal.modelId} is rate-limited. No model selected.`);
					}
					activeModel = this._mapUiModelToLiteLlm(picked);
					this._assertReply(reply);
				}
			}
			this._assertReply(reply);
			if (options?.costOut && typeof response.cost_usd === 'number') {
				options.costOut.usd += response.cost_usd;
			}
			if (options?.modelOut && response.model_used && response.model_used !== 'unknown') {
				options.modelOut.id = response.model_used;
			}

			const unavailableContent = response.type === 'final'
				? parseModelUnavailable(response.content)
				: undefined;
			if (unavailableContent) {
				const picked = await this._promptModelToContinue(unavailableContent);
				if (!picked) {
					throw new Error(`${unavailableContent} is rate-limited. No model selected.`);
				}
				activeModel = this._mapUiModelToLiteLlm(picked);
				turn--;
				continue;
			}

			if (response.type === 'final') {
				// Some models (often free ones) now and then answer with nothing at all. That is
				// not a finished job, so ask again before giving up.
				if (!(response.content || '').trim()) {
					if (emptyReplies < MAX_EMPTY_REPLIES) {
						emptyReplies++;
						messages.push({ role: 'user', content: 'Your last reply was empty. Continue the task from where you stopped, or give the final answer if it is done.' });
						continue;
					}
					if (options?.outcome) {
						options.outcome.unfinished = true;
					}
				} else {
					emptyReplies = 0;
				}
				// Models also stop in the middle of a build. Their own checklist says so.
				if (openTodos.length > 0) {
					if (unfinishedReplies < MAX_UNFINISHED_REPLIES) {
						unfinishedReplies++;
						if (response.content) {
							messages.push({ role: 'assistant', content: response.content });
						}
						messages.push({
							role: 'user',
							content: `Your checklist still has open items: ${openTodos.join('; ')}. Continue with them now. If an item is already done or no longer needed, update the list with todo_write and then give the final answer. If you cannot go on without the user, say exactly what you need.`
						});
						continue;
					}
					if (options?.outcome) {
						options.outcome.unfinished = true;
					}
				}
				// The user's Stop hooks may send the main agent back to work (not a subagent).
				if (!subagent && stopContinuations < MAX_STOP_CONTINUATIONS) {
					const stop = await this._runHooks('Stop', { stop_hook_active: stopContinuations > 0, last_message: response.content || '' }, sessionId);
					if (stop?.blocked && !stop.stop) {
						stopContinuations++;
						messages.push({ role: 'assistant', content: response.content || '' });
						messages.push({ role: 'user', content: stopContinuation(stop.reason || 'no reason given') });
						continue;
					}
				}
				// Agent is done, return the answer
				activityItems.find(a => a.id === 'agent')!.done = true;
				emit(activityItems);
				return response.content || 'The model sent only empty replies. Your files are saved: pick another model and send "continue".';
			}

			// Handle tool calls
			if (response.type === 'tool_calls' && response.tool_calls) {
				for (const tc of response.tool_calls) {
					this._pushToolActivity(activityItems, tc);
				}
				const agentBusy = activityItems.find(a => a.id === 'agent');
				if (agentBusy) {
					agentBusy.done = true;
				}
				emit(activityItems);

				const executed = await executeToolCalls(response.tool_calls, workspacePath, {
					cancellationToken: this._cancellationTokenFromReply(reply),
					onTodos: (todos) => {
						openTodos = todos.filter((t) => t.status !== 'completed').map((t) => t.content);
						this._postToWebviews({ type: 'todoUpdate', todos });
					},
					// Depth 1: a subagent cannot start another one.
					runSubagent: subagent ? undefined : (call) => this._runSubagent(call, {
						workspaceId, workspacePath, mode, reply, model: activeModel, modifiedFiles, costOut: options?.costOut
					}),
					hooks: await this._toolHooks(sessionId),
					onToolProgress: (toolCallId, name, progress) => {
						if (name !== 'run_terminal_command') {
							return;
						}
						this._applyTerminalProgress(activityItems, toolCallId, progress);
						emit(activityItems);
					}
				});
				this._assertReply(reply);

				for (const ex of executed) {
					const item = activityItems.find(a => a.id === `tool-${ex.id}`);
					if (item) {
						item.done = true;
						if (item.kind === 'terminal' && !item.status) {
							item.status = ex.result.success ? 'succeeded' : 'failed';
						}
					}
				}
				if (agentBusy) {
					agentBusy.done = false;
				}
				emit(activityItems);

				// Add assistant message with tool_calls, keeping the text it wrote before them
				const callMessages = response.tool_calls.map(tc => ({
					id: tc.id,
					type: 'function' as const,
					function: {
						name: tc.name,
						arguments: JSON.stringify(tc.arguments)
					}
				}));
				messages.push({
					role: 'assistant',
					content: response.content || '',
					tool_calls: callMessages
				});

				// Add tool result messages
				const toolMessages = formatToolResultsAsMessages(executed);
				for (const tm of toolMessages) {
					messages.push(tm);
				}
				// Saved with the answer, so the next message knows what already ran (G-46).
				roundsOut?.push({
					content: response.content || '',
					tool_calls: callMessages,
					results: toolMessages.map(tm => ({ tool_call_id: tm.tool_call_id, name: tm.name, content: tm.content }))
				});

				// Track modified files for multi-file awareness
				const writeToolNames = new Set(['write_file', 'apply_patch', 'insert_lines']);
				for (const tc of response.tool_calls) {
					if (writeToolNames.has(tc.name) && tc.arguments.path) {
						const ex = executed.find(e => e.id === tc.id);
						if (ex && ex.result.success) {
							modifiedFiles.add(tc.arguments.path as string);
						}
					}
				}

				// Inject modified-file context before the next LLM turn
				if (modifiedFiles.size > 0) {
					messages.push({
						role: 'system',
						content: `[Files modified so far: ${Array.from(modifiedFiles).join(', ')}]`
					});
				}
			}
		}

		if (options?.outcome) {
			options.outcome.unfinished = true;
		}
		const maxMsg = `Nexora used all ${maxTurns} turns before it finished. Your files are saved: send "continue" to carry on from here, or raise nexora.agent.maxTurns in Settings.`;
		if (!subagent && this._hasChatSurface()) {
			this._postToWebviews({
				type: 'addMessage',
				role: 'assistant',
				content: maxMsg,
				isLoading: false
			});
		}
		return maxMsg;
	}

	private _getHtmlContent(): string {
		// Legacy: kept only for reference. Not used anymore.
		return `<!DOCTYPE html>
<html lang="en">
<head>
	<meta charset="UTF-8">
	<meta name="viewport" content="width=device-width, initial-scale=1.0">
	<style>
		* { box-sizing: border-box; }
		body {
			font-family: var(--vscode-font-family);
			font-size: var(--vscode-font-size);
			color: var(--vscode-foreground);
			padding: 0;
			margin: 0;
			display: flex;
			flex-direction: column;
			height: 100vh;
			background: var(--vscode-sideBar-background);
		}
		.status-bar {
			padding: 8px 12px;
			font-size: 11px;
			border-bottom: 1px solid var(--vscode-panel-border);
			display: flex;
			align-items: center;
			gap: 8px;
			background: var(--vscode-titleBar-activeBackground);
		}
		.status-dot {
			width: 8px;
			height: 8px;
			border-radius: 50%;
			background: var(--vscode-charts-red);
			animation: pulse 2s infinite;
		}
		.status-dot.connected {
			background: var(--vscode-charts-green);
			animation: none;
		}
		.auth-status {
			margin-left: auto;
			display: flex;
			gap: 8px;
			align-items: center;
		}
		.auth-badge {
			display: flex;
			align-items: center;
			gap: 4px;
			padding: 2px 6px;
			border-radius: 3px;
			background: var(--vscode-badge-background);
			font-size: 10px;
			cursor: pointer;
		}
		.auth-badge .auth-dot {
			width: 6px;
			height: 6px;
			border-radius: 50%;
			background: var(--vscode-charts-red);
		}
		.auth-badge.connected .auth-dot {
			background: var(--vscode-charts-green);
		}
		@keyframes pulse {
			0%, 100% { opacity: 1; }
			50% { opacity: 0.5; }
		}
		@keyframes spin {
			to { transform: rotate(360deg); }
		}
		.messages {
			flex: 1;
			overflow-y: auto;
			padding: 12px;
			display: flex;
			flex-direction: column;
			gap: 12px;
		}
		.message {
			padding: 12px;
			border-radius: 8px;
			word-wrap: break-word;
			line-height: 1.5;
			animation: fadeIn 0.2s ease-out;
		}
		@keyframes fadeIn {
			from { opacity: 0; transform: translateY(4px); }
			to { opacity: 1; transform: translateY(0); }
		}
		.user {
			background: var(--vscode-button-background);
			color: var(--vscode-button-foreground);
			align-self: flex-end;
			max-width: 85%;
			border-radius: 12px 12px 4px 12px;
		}
		.assistant {
			background: var(--vscode-editor-background);
			border: 1px solid var(--vscode-panel-border);
			align-self: flex-start;
			max-width: 95%;
			border-radius: 12px 12px 12px 4px;
		}
		.assistant.loading {
			opacity: 0.7;
		}
		.assistant.loading::after {
			content: '';
			display: inline-block;
			width: 12px;
			height: 12px;
			border: 2px solid var(--vscode-foreground);
			border-top-color: transparent;
			border-radius: 50%;
			animation: spin 0.8s linear infinite;
			margin-left: 8px;
			vertical-align: middle;
		}
		.message-header {
			font-size: 10px;
			opacity: 0.6;
			margin-bottom: 6px;
			display: flex;
			align-items: center;
			gap: 6px;
		}
		.message-content {
			white-space: pre-wrap;
		}
		.code-block {
			background: var(--vscode-textCodeBlock-background);
			border: 1px solid var(--vscode-panel-border);
			border-radius: 6px;
			padding: 12px;
			margin: 8px 0;
			overflow-x: auto;
			font-family: var(--vscode-editor-font-family), monospace;
			font-size: 12px;
			line-height: 1.4;
		}
		.code-header {
			display: flex;
			justify-content: space-between;
			align-items: center;
			padding: 6px 10px;
			background: var(--vscode-titleBar-activeBackground);
			border-radius: 6px 6px 0 0;
			margin: 8px 0 0 0;
			font-size: 11px;
		}
		.copy-btn {
			padding: 4px 8px;
			font-size: 10px;
			background: var(--vscode-button-secondaryBackground);
			color: var(--vscode-button-secondaryForeground);
			border: none;
			border-radius: 3px;
			cursor: pointer;
		}
		.copy-btn:hover {
			background: var(--vscode-button-secondaryHoverBackground);
		}
		.usage-info {
			font-size: 10px;
			opacity: 0.7;
			padding: 6px 10px;
			background: var(--vscode-textBlockQuote-background);
			border-radius: 4px;
			margin-top: 8px;
			display: flex;
			gap: 12px;
			flex-wrap: wrap;
		}
		.usage-item {
			display: flex;
			align-items: center;
			gap: 4px;
		}
		.input-area {
			padding: 12px;
			border-top: 1px solid var(--vscode-panel-border);
			background: var(--vscode-sideBar-background);
		}
		.input-row {
			display: flex;
			gap: 8px;
			margin-bottom: 8px;
		}
		.connector-row {
			display: flex;
			gap: 8px;
			align-items: center;
			flex-wrap: wrap;
		}
		input {
			flex: 1;
			padding: 10px 12px;
			border: 1px solid var(--vscode-input-border);
			background: var(--vscode-input-background);
			color: var(--vscode-input-foreground);
			border-radius: 6px;
			outline: none;
			font-size: 13px;
		}
		input:focus {
			border-color: var(--vscode-focusBorder);
			box-shadow: 0 0 0 1px var(--vscode-focusBorder);
		}
		input::placeholder {
			opacity: 0.6;
		}
		select {
			padding: 8px 10px;
			border: 1px solid var(--vscode-input-border);
			background: var(--vscode-input-background);
			color: var(--vscode-input-foreground);
			border-radius: 6px;
			outline: none;
			cursor: pointer;
			font-size: 12px;
		}
		select:focus {
			border-color: var(--vscode-focusBorder);
		}
		button {
			padding: 10px 16px;
			background: var(--vscode-button-background);
			color: var(--vscode-button-foreground);
			border: none;
			border-radius: 6px;
			cursor: pointer;
			font-weight: 500;
			font-size: 12px;
			transition: background 0.15s ease;
		}
		button:hover {
			background: var(--vscode-button-hoverBackground);
		}
		button:active {
			transform: scale(0.98);
		}
		button.secondary {
			background: var(--vscode-button-secondaryBackground);
			color: var(--vscode-button-secondaryForeground);
		}
		button.secondary:hover {
			background: var(--vscode-button-secondaryHoverBackground);
		}
		button.generate {
			background: linear-gradient(135deg, #6366f1, #8b5cf6);
			color: white;
		}
		button.generate:hover {
			background: linear-gradient(135deg, #4f46e5, #7c3aed);
		}
		button.deploy {
			background: linear-gradient(135deg, #10b981, #059669);
			color: white;
		}
		button.deploy:hover {
			background: linear-gradient(135deg, #059669, #047857);
		}
		.connector-label {
			font-size: 11px;
			opacity: 0.7;
		}
		.welcome {
			text-align: center;
			padding: 30px 20px;
			opacity: 0.9;
		}
		.welcome-icon {
			font-size: 40px;
			margin-bottom: 12px;
		}
		.welcome h3 {
			margin: 0 0 8px 0;
			font-size: 18px;
			font-weight: 600;
		}
		.welcome p {
			margin: 4px 0;
			font-size: 12px;
			opacity: 0.8;
		}
		.welcome .hint {
			margin-top: 20px;
			padding: 10px;
			background: var(--vscode-textBlockQuote-background);
			border-radius: 6px;
			font-size: 11px;
		}
		.badge {
			display: inline-block;
			padding: 2px 6px;
			font-size: 10px;
			border-radius: 3px;
			background: var(--vscode-badge-background);
			color: var(--vscode-badge-foreground);
		}
		.badge.success { background: var(--vscode-charts-green); color: white; }
		.badge.info { background: var(--vscode-charts-blue); color: white; }
	</style>
</head>
<body>
	<div class="status-bar">
		<span class="status-dot" id="statusDot"></span>
		<span id="statusText">Checking backend...</span>
		<div class="auth-status">
			<span class="auth-badge" id="githubBadge" title="Click to connect GitHub">
				<span>GH</span>
				<span class="auth-dot"></span>
			</span>
			<span class="auth-badge" id="vercelBadge" title="Click to connect Vercel">
				<span>Vc</span>
				<span class="auth-dot"></span>
			</span>
		</div>
	</div>
	<div class="messages" id="messages">
		<div class="welcome">
			<div class="welcome-icon">*</div>
			<h3>Nexora AI</h3>
			<p>Universal AI Orchestration System</p>
			<div class="hint">
				<strong>Plan:</strong> Enter + describe what to build<br/>
				<strong>Generate:</strong> Shift+Enter or click Generate
			</div>
		</div>
	</div>
	<div class="input-area">
		<div class="input-row">
			<input type="text" id="input" placeholder="What would you like to build?" />
			<button id="send">Plan</button>
		</div>
		<div class="connector-row">
			<span class="connector-label">AI:</span>
			<select id="connector">
				<option value="openai">GPT-4o-mini</option>
				<option value="anthropic">Claude-3-Haiku</option>
			</select>
			<button id="generate" class="generate">Generate Code</button>
			<button id="deploy" class="deploy" title="Generate, push to GitHub, deploy to Vercel">Deploy</button>
		</div>
	</div>
	<script>
		const vscode = acquireVsCodeApi();
		const messages = document.getElementById('messages');
		const input = document.getElementById('input');
		const send = document.getElementById('send');
		const generate = document.getElementById('generate');
		const deploy = document.getElementById('deploy');
		const connector = document.getElementById('connector');
		const statusDot = document.getElementById('statusDot');
		const statusText = document.getElementById('statusText');
		const githubBadge = document.getElementById('githubBadge');
		const vercelBadge = document.getElementById('vercelBadge');
		let lastLoadingMessage = null;

		function updateStatus(connected) {
			if (connected) {
				statusDot.classList.add('connected');
				statusText.textContent = 'Backend connected';
			} else {
				statusDot.classList.remove('connected');
				statusText.textContent = 'Backend offline';
			}
		}

		function updateAuthStatus(github, vercel) {
			if (github) {
				githubBadge.classList.add('connected');
				githubBadge.title = 'GitHub connected';
			} else {
				githubBadge.classList.remove('connected');
				githubBadge.title = 'Click to connect GitHub';
			}

			if (vercel) {
				vercelBadge.classList.add('connected');
				vercelBadge.title = 'Vercel connected';
			} else {
				vercelBadge.classList.remove('connected');
				vercelBadge.title = 'Click to connect Vercel';
			}
		}

		function escapeHtml(text) {
			const div = document.createElement('div');
			div.textContent = text;
			return div.innerHTML;
		}

		function formatContent(content) {
			let html = escapeHtml(content);

			// Handle code blocks
			const codeBlockRegex = /\x60\x60\x60([\\s\\S]*?)\x60\x60\x60/g;
			html = html.replace(codeBlockRegex, function(match, code) {
				const trimmed = code.trim();
				const copyId = 'code-' + Math.random().toString(36).substr(2, 9);
				return '<div class="code-header"><span>Code</span><button class="copy-btn" onclick="copyCode(\\'' + copyId + '\\')">Copy</button></div><pre class="code-block" id="' + copyId + '">' + trimmed + '</pre>';
			});

			// Handle inline code
			html = html.replace(/\x60([^\x60]+)\x60/g, '<code style="background: var(--vscode-textCodeBlock-background); padding: 2px 6px; border-radius: 3px; font-family: monospace;">$1</code>');

			// Handle bold
			html = html.replace(/\\*\\*([^*]+)\\*\\*/g, '<strong>$1</strong>');

			// Handle line breaks
			html = html.replace(/\\n/g, '<br/>');

			return html;
		}

		function copyCode(id) {
			const el = document.getElementById(id);
			if (el) {
				navigator.clipboard.writeText(el.textContent);
				const btn = el.previousElementSibling.querySelector('.copy-btn');
				if (btn) {
					btn.textContent = 'Copied!';
					setTimeout(function() { btn.textContent = 'Copy'; }, 1500);
				}
			}
		}
		window.copyCode = copyCode;

		function addMessage(role, content, isLoading) {
			const welcome = messages.querySelector('.welcome');
			if (welcome) welcome.remove();

			if (isLoading && lastLoadingMessage) {
				lastLoadingMessage.remove();
			}

			const div = document.createElement('div');
			div.className = 'message ' + role + (isLoading ? ' loading' : '');

			if (isLoading) {
				div.textContent = content;
			} else {
				div.innerHTML = formatContent(content);
			}

			messages.appendChild(div);
			messages.scrollTop = messages.scrollHeight;

			if (isLoading) {
				lastLoadingMessage = div;
			} else if (lastLoadingMessage) {
				lastLoadingMessage.remove();
				lastLoadingMessage = null;
			}
		}

		function sendMessage() {
			const text = input.value.trim();
			if (!text) return;
			addMessage('user', text, false);
			vscode.postMessage({ type: 'sendMessage', message: text });
			input.value = '';
		}

		function generateCode() {
			const text = input.value.trim();
			if (!text) return;
			const selectedConnector = connector.value;
			addMessage('user', '[Generate] ' + text, false);
			vscode.postMessage({ type: 'generateCode', prompt: text, connector: selectedConnector });
			input.value = '';
		}

		function deployProject() {
			const text = input.value.trim();
			if (!text) return;
			
			// Simple repo/project name generation from prompt
			const baseName = text.toLowerCase().replace(/[^a-z0-9-]/g, '-').substring(0, 30);
			const timestamp = Date.now().toString().slice(-4);
			const repoName = 'nexora-' + baseName + '-' + timestamp;
			const projectName = repoName;

			addMessage('user', '[Deploy] ' + text, false);
			vscode.postMessage({ 
				type: 'deployProject', 
				prompt: text, 
				repoName: repoName,
				projectName: projectName
			});
			input.value = '';
		}

		send.onclick = sendMessage;
		generate.onclick = generateCode;
		deploy.onclick = deployProject;

		githubBadge.onclick = () => {
			vscode.postMessage({ type: 'connectGitHub' });
		};

		vercelBadge.onclick = () => {
			vscode.postMessage({ type: 'connectVercel' });
		};
		input.onkeypress = (e) => {
			if (e.key === 'Enter') {
				if (e.shiftKey) {
					generateCode();
				} else {
					sendMessage();
				}
			}
		};

		window.addEventListener('message', e => {
			if (e.data.type === 'addMessage') {
				addMessage(e.data.role, e.data.content, e.data.isLoading);
			} else if (e.data.type === 'backendStatus') {
				updateStatus(e.data.connected);
			} else if (e.data.type === 'authStatus') {
				updateAuthStatus(e.data.github, e.data.vercel);
			}
		});

		vscode.postMessage({ type: 'checkBackend' });
		vscode.postMessage({ type: 'checkAuthStatus' });
	</script>
</body>
</html>`;
	}
}
