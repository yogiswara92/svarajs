/**
 * @internal
 * Internal types for the SvaraJS framework engine.
 * These are NOT exported to users - see src/types.ts for the public API.
 */

// ─── LLM Internals ───────────────────────────────────────────────────────────

export type LLMProviderName = 'openai' | 'anthropic' | 'ollama' | 'groq';

export interface LLMConfig {
  provider: LLMProviderName;
  model: string;
  apiKey?: string;
  baseURL?: string;
  temperature?: number;
  maxTokens?: number;
  timeout?: number;
  /**
   * Whether the model can read images. `undefined` = decide from the model name (gpt-4o, claude, gemini...);
   * `true`/`false` overrides it. Images sent to a text-only model make the API reject the request, so unknown
   * models default to NOT receiving them (the user's message still tells the agent where the file was saved).
   */
  vision?: boolean;
}

/** An image attached to a user message, sent to vision-capable models as an inline data URL. */
export interface LLMImage {
  mimeType: string;
  base64: string;
}

export interface LLMMessage {
  role: 'system' | 'user' | 'assistant' | 'tool';
  content: string;
  /** Images for this (user) message - only sent when the model supports vision; never stored in history. */
  images?: LLMImage[];
  /** Set on the user message that carries pictures a tool returned (a screenshot): only the newest keeps its pictures. */
  toolImages?: boolean;
  toolCallId?: string;
  toolCalls?: LLMToolCall[];
  name?: string;
}

export interface LLMResponse {
  content: string;
  /** The model's own reasoning, when the provider returns it (OpenRouter/DeepSeek `reasoning`, Anthropic thinking). */
  reasoning?: string;
  toolCalls?: LLMToolCall[];
  usage: TokenUsage;
  model: string;
  finishReason: 'stop' | 'tool_calls' | 'length' | 'error';
}

export interface LLMToolCall {
  id: string;
  name: string;
  arguments: Record<string, unknown>;
}

export interface TokenUsage {
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
  /** What the provider billed, in USD, when it says (OpenRouter returns usage.cost). Summed over a turn. */
  cost?: number;
}

// ─── Tool Internals ───────────────────────────────────────────────────────────

export interface InternalTool {
  name: string;
  description: string;
  parameters: Record<string, InternalToolParam>;
  run: (args: Record<string, unknown>, ctx: InternalAgentContext) => Promise<unknown>;
  category?: string;
  timeout?: number;
  /** Raw JSON Schema sent to the LLM as-is instead of one built from `parameters`. */
  inputSchema?: Record<string, unknown>;
}

export interface InternalToolParam {
  type: 'string' | 'number' | 'boolean' | 'object' | 'array';
  description: string;
  required?: boolean;
  enum?: string[];
  default?: unknown;
}

export interface ToolExecution {
  toolCallId: string;
  name: string;
  result: unknown;
  error?: string;
  duration: number;
}

// ─── Agent Internals ──────────────────────────────────────────────────────────

export interface InternalAgentContext {
  sessionId: string;
  userId: string;
  agentName: string;
  history: LLMMessage[];
  metadata: Record<string, unknown>;
}

export interface AgentRunOptions {
  sessionId?: string;
  userId?: string;
  /** Images attached to this message. Sent to the model only if it supports vision. */
  images?: LLMImage[];
  metadata?: Record<string, unknown>;
  /**
   * Conversation history owned by the caller (e.g. a host app that keeps its own
   * message store). When set, the agent uses exactly this history for the turn and
   * does not read, track or persist the session itself - the turn is stateless.
   */
  history?: Array<{ role: 'user' | 'assistant'; content: string }>;
}

export interface RetrievedDocument {
  source: string;
  score: number;
  excerpt: string;
  /** Where to open it, when the source has an address (e.g. a Svaramind document). */
  link?: string;
}

/**
 * Looks something up before the model is called, for every message (e.g. a search of the user's notes app), so the
 * answer is grounded even when the model would not have thought to search. Returns text for the prompt and the
 * documents to show as sources; null or an empty result adds nothing. Failures are recorded and skipped.
 */
export interface ContextProvider {
  name: string;
  /** null = nothing to do for this message (skipped); it then leaves no trace step. */
  run(message: string, ctx: { sessionId: string; metadata: Record<string, unknown> }): Promise<{ text?: string; documents?: RetrievedDocument[]; note?: string } | null>;
}

/**
 * A file the agent produced this turn (via the `send_file` tool) and wants
 * handed back to whoever it's replying to. `token` addresses the file in the
 * in-process registry (src/tools/builtin/sendFile.ts) - channels resolve it
 * back to a real path to upload the bytes; `url` is the same file served
 * over HTTP for the web dashboard, mounted wherever the dashboard is.
 */
export interface Attachment {
  token: string;
  filename: string;
  mimeType?: string;
  size: number;
  url: string;
}

export interface AgentRunResult {
  response: string;
  sessionId: string;
  toolsUsed: string[];
  iterations: number;
  usage: TokenUsage;
  duration: number;
  retrievedDocuments?: RetrievedDocument[];
  attachments?: Attachment[];
  /** Step-by-step record of the turn (see core/trace.ts). */
  trace?: import('./trace.js').TurnTrace;
  /** Set when the turn ended early (step limit, time limit, a repeating tool) and the response is a progress report. */
  stopped?: 'steps' | 'time' | 'loop';
}

// ─── Memory Internals ────────────────────────────────────────────────────────

export interface SessionStore {
  messages: LLMMessage[];
  createdAt: Date;
  updatedAt: Date;
}

// ─── RAG Internals ───────────────────────────────────────────────────────────

export type DocumentType = 'text' | 'markdown' | 'pdf' | 'html' | 'json' | 'docx';

export interface Document {
  id: string;
  content: string;
  type: DocumentType;
  source: string;
  metadata: {
    filename: string;
    extension: string;
    size: number;
    lastModified: string;
  };
}

export interface DocumentChunk {
  id: string;
  documentId: string;
  content: string;
  source: string;
  index: number;
  metadata: {
    filename: string;
    extension: string;
    size: number;
    lastModified: string;
    chunkIndex: number;
    strategy: 'fixed' | 'sentence' | 'paragraph';
    charCount: number;
  };
}

export interface RAGConfig {
  embeddings?: {
    provider: 'openai' | 'ollama';
    apiKey?: string;
    model?: string;
    /** Custom endpoint - an OpenAI-compatible host for `provider: 'openai'` (if one exists that also serves embeddings), or a non-default Ollama server URL for `provider: 'ollama'`. */
    baseURL?: string;
  };
  chunking?: {
    strategy?: 'fixed' | 'sentence' | 'paragraph';
    size?: number;
    overlap?: number;
  };
  retrieval?: {
    threshold?: number;
  };
}

export interface ChunkWithScore {
  chunk: DocumentChunk;
  score: number;
}

export interface RetrievedContext {
  chunks: ChunkWithScore[];
  query: string;
  totalFound: number;
}

export interface KnowledgeDocument {
  documentId: string;
  source: string;
  chunkCount: number;
}

export interface RAGRetriever {
  init(config: RAGConfig): Promise<void>;
  addDocuments(filePaths: string[]): Promise<void>;
  retrieve(query: string, topK?: number): Promise<string>;
  retrieveChunks(query: string, topK?: number): Promise<RetrievedContext>;
  listDocuments?(): Promise<KnowledgeDocument[]>;
  removeDocument?(documentId: string): Promise<void>;
}

// ─── Channel Internals ───────────────────────────────────────────────────────

export type ChannelName = 'web' | 'whatsapp' | 'telegram' | 'discord' | 'slack';

export interface IncomingMessage {
  id: string;
  sessionId: string;
  userId: string;
  channel: ChannelName;
  text: string;
  timestamp: Date;
  raw?: unknown;
  /** Images the user attached (already downloaded). Used when the model supports vision. */
  images?: LLMImage[];
}
