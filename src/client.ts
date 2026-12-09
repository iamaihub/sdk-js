import type {
  AssetsResult,
  DAIClientOptions,
  NodeConfig,
  FetchFn,
  ScanOptions,
  ScanResult,
  BulkScanResult,
  JobStatus,
  BrainVerdict,
  BrainPollOptions,
  ScanWithVerdict,
  Method,
  PollOptions,
  AskOptions,
  AskJobRef,
  AskJobStatus,
  AskJobResult,
  ChatOptions,
  EstimateInput,
  EstimateResult,
  ChatResult,
  ComputeOptions,
  FeedbackResult,
  NodeInfo,
  Skill,
  WalletBalance,
  AccountNonce,
  TxHistoryResult,
  PendingTxResult,
  TxSubmitResult,
  RegisterKeyResult,
  MinerInfo,
  DAITxRecord,
  HfDatasetListResult,
  HfDatasetDownloadResult,
  McpStatusResult,
} from './types.js'
import type { KeyPair, DAITx } from './signing.js'
import { createSigningProof } from './signing.js'
import { deriveEncryptionKeypair, open as openSealed, isEnvelope } from './chatcrypto.js'
import { DEFAULT_NODES } from './types.js'
import { pollUntilDone, watchJob as watchJobGen } from './poller.js'

// ── Error ─────────────────────────────────────────────────────────────────────

export class DAIError extends Error {
  readonly status: number
  /** Full JSON body when the miner returned structured error data (e.g. 412 dataset prompt). */
  readonly body?: unknown
  constructor(message: string, status: number, body?: unknown) {
    super(message)
    this.name   = 'DAIError'
    this.status = status
    this.body   = body
  }
}

// ── Node discovery ─────────────────────────────────────────────────────────────

/**
 * Probe a node with a lightweight HEAD /healthz request.
 * Returns the URL on success, rejects on failure or timeout.
 */
async function probeNode(url: string, fetchFn: FetchFn, timeoutMs: number): Promise<string> {
  const ctrl  = typeof AbortController !== 'undefined' ? new AbortController() : undefined
  const timer = ctrl ? setTimeout(() => ctrl.abort(), timeoutMs) : undefined
  try {
    const res = await fetchFn(`${url}/healthz`, {
      method: 'HEAD',
      signal: ctrl?.signal as AbortSignal | undefined,
    })
    if (!res.ok && res.status !== 404) throw new Error(`status ${res.status}`)
    return url
  } finally {
    if (timer) clearTimeout(timer)
  }
}

/** Race all nodes and return the URL of the first that responds. */
async function pickFastestNode(nodes: string[], fetchFn: FetchFn): Promise<string> {
  if (nodes.length === 1) return nodes[0]
  const probes = nodes.map(url =>
    probeNode(url, fetchFn, 4_000).catch(() => null as string | null),
  )
  // Promise.any polyfill: settle all but return first non-null
  return new Promise((resolve, reject) => {
    let remaining = probes.length
    let resolved  = false
    probes.forEach(p =>
      p.then(url => {
        if (!resolved && url !== null) { resolved = true; resolve(url) }
        else if (!resolved && --remaining === 0) reject(new Error('All nodes unreachable'))
      }),
    )
  })
}

/** Try nodes in declared order, return first one that is alive. */
async function pickFirstAlive(nodes: string[], fetchFn: FetchFn): Promise<string> {
  for (const url of nodes) {
    try { return await probeNode(url, fetchFn, 4_000) } catch { /* try next */ }
  }
  throw new Error('All configured DAI nodes are unreachable')
}

// ── Client ────────────────────────────────────────────────────────────────────

export class DAIClient {
  private readonly _nodes:        string[]
  private readonly _strategy:     'fastest' | 'first-alive'
  private readonly apiKey:        string | undefined
  private readonly walletAddress: string | undefined
  private readonly _fetch:        FetchFn
  private readonly timeout:       number
  private readonly _localBaseUrl:  string | undefined
  /** Resolved after construction; awaited by every request. */
  private readonly _baseUrlReady: Promise<string>
  /** Cached after first resolution so subsequent requests skip the promise chain. */
  private _cachedBaseUrl: string | undefined

  constructor(options: DAIClientOptions) {
    // Resolve fetch: explicit override → globalThis.fetch → error
    const f = options.fetch
      ?? (typeof globalThis !== 'undefined' && (globalThis as { fetch?: FetchFn }).fetch)
      ?? undefined

    if (!f) {
      throw new Error(
        'DAIClient: fetch is unavailable in this environment. ' +
        'Pass a fetch implementation via options.fetch (e.g. node-fetch or cross-fetch).',
      )
    }
    this._fetch        = f.bind(globalThis)
    this.apiKey        = options.apiKey
    this.walletAddress = options.walletAddress
    this.timeout       = options.timeout ?? 30_000
    this._localBaseUrl = options.localBaseUrl?.replace(/\/$/, '')
    this._strategy     = options.pickStrategy ?? 'fastest'

    if (options.baseUrl) {
      // Legacy single-node path — no discovery needed.
      const url = options.baseUrl.replace(/\/$/, '')
      this._nodes         = [url]
      this._cachedBaseUrl = url
      this._baseUrlReady  = Promise.resolve(url)
    } else {
      const raw  = options.nodes ?? DEFAULT_NODES
      this._nodes = raw
        .map(n => (typeof n === 'string' ? n : (n as NodeConfig).url))
        .map(u => u.replace(/\/$/, ''))

      this._baseUrlReady = (
        this._strategy === 'first-alive'
          ? pickFirstAlive(this._nodes, this._fetch)
          : pickFastestNode(this._nodes, this._fetch)
      ).then(url => {
        this._cachedBaseUrl = url
        return url
      })
    }
  }

  // ── Resolved base URL ─────────────────────────────────────────────────────

  private _getBaseUrl(): Promise<string> {
    return this._cachedBaseUrl
      ? Promise.resolve(this._cachedBaseUrl)
      : this._baseUrlReady
  }

  /** The URL of the node currently in use (undefined before first request resolves). */
  get activeNode(): string | undefined { return this._cachedBaseUrl }

  private _needsLocalNode(method: string, path: string): boolean {
    const m = method.toUpperCase()
    if (m === 'GET' || m === 'HEAD' || m === 'OPTIONS') return false
    const p = path.split('?')[0]
    if (m === 'POST' && (p === '/gossip' || p === '/api/estimate')) return false   // read-only
    return true
  }

  private _isLoopbackUrl(url: string): boolean {
    try {
      const host = new URL(url).hostname
      return host === 'localhost' || host === '127.0.0.1' || host === '[::1]'
    } catch { return false }
  }

  private async _resolveBaseUrl(method: string, path: string): Promise<string> {
    if (!this._needsLocalNode(method, path)) return this._getBaseUrl()
    if (this._localBaseUrl) return this._localBaseUrl
    const remote = await this._getBaseUrl()
    if (this._isLoopbackUrl(remote)) return remote
    throw new DAIError(
      'This operation requires a local miner node. Set localBaseUrl: "http://127.0.0.1:3456" in DAIClient options.',
      403,
    )
  }

  // ── Internal request ───────────────────────────────────────────────────────

  private async request<T>(
    method: string,
    path: string,
    body?: unknown,
  ): Promise<T> {
    const baseUrl = await this._resolveBaseUrl(method, path)
    const url     = `${baseUrl}${path}`
    const headers: Record<string, string> = {}

    if (body !== undefined) headers['Content-Type'] = 'application/json'
    if (this.apiKey) headers['x-api-key'] = this.apiKey

    let controller: AbortController | undefined
    let timer: ReturnType<typeof setTimeout> | undefined

    if (typeof AbortController !== 'undefined') {
      controller = new AbortController()
      timer      = setTimeout(() => controller!.abort(), this.timeout)
    }

    try {
      const res = await this._fetch(url, {
        method,
        headers,
        body:   body !== undefined ? JSON.stringify(body) : undefined,
        signal: controller?.signal as AbortSignal | undefined,
      })

      if (!res.ok) {
        const text = await res.text().catch(() => '')
        let msg    = text
        let parsed: unknown
        try {
          parsed = JSON.parse(text)
          msg = (parsed as { error?: string }).error ?? text
        } catch { /* raw */ }
        throw new DAIError(msg || `HTTP ${res.status}`, res.status, parsed)
      }

      return res.json() as Promise<T>
    } catch (err) {
      if ((err as Error).name === 'AbortError') {
        throw new DAIError(`Request timed out after ${this.timeout}ms`, 408)
      }
      throw err
    } finally {
      if (timer) clearTimeout(timer)
    }
  }

  // ── Scan ───────────────────────────────────────────────────────────────────

  /**
   * Scan a single wallet address synchronously.
   *
   * @example
   * const { result, brainKey } = await dai.scan('0xabc...')
   * // result: true = human, false = not human, null = inconclusive
   */
  async scan(input: string, options: ScanOptions = {}): Promise<ScanResult> {
    return this.request<ScanResult>('POST', '/checker', {
      input,
      walletAddress: this.walletAddress,
      ...options,
    })
  }

  /**
   * Submit a bulk scan for multiple addresses.
   * Returns a {jobId} immediately; use pollJob() or watchJob() to get results.
   *
   * @example
   * const { jobId } = await dai.scanBulk(['0xaaa...', '0xbbb...'])
   * const results   = await dai.pollJob(jobId)
   */
  async scanBulk(
    inputs: string[],
    options: ScanOptions = {},
  ): Promise<BulkScanResult> {
    if (inputs.length === 0) throw new Error('scanBulk: inputs array must not be empty')
    return this.request<BulkScanResult>('POST', '/checker', {
      input: inputs,
      walletAddress: this.walletAddress,
      ...options,
    })
  }

  // ── Job polling ────────────────────────────────────────────────────────────

  /** Fetch the current snapshot of an async scan job. */
  async getJob(jobId: string): Promise<JobStatus> {
    return this.request<JobStatus>('GET', `/checker/job/${encodeURIComponent(jobId)}`)
  }

  /**
   * Poll a job until it reaches 'done' or 'error', then return the final status.
   *
   * @example
   * const final = await dai.pollJob(jobId, {
   *   interval: 2000,
   *   onProgress: j => console.log(`${j.percent}%`),
   * })
   */
  async pollJob(jobId: string, options: PollOptions = {}): Promise<JobStatus> {
    return pollUntilDone(id => this.getJob(id), jobId, options)
  }

  /**
   * Async generator that yields a status snapshot on every poll tick.
   * Terminates automatically when the job is 'done' or 'error'.
   * The caller may `break` early to cancel without throwing.
   *
   * @example
   * for await (const snap of dai.watchJob(jobId)) {
   *   process.stdout.write(`\r${snap.percent}% (${snap.done}/${snap.total})`)
   * }
   */
  watchJob(jobId: string, options: PollOptions = {}): AsyncGenerator<JobStatus, void, unknown> {
    return watchJobGen(id => this.getJob(id), jobId, options)
  }

  /**
   * Convenience: submit a bulk scan and wait for all results in one call.
   *
   * @example
   * const { results } = await dai.scanAndWait(['0xaaa...', '0xbbb...'])
   */
  async scanAndWait(
    inputs: string[],
    options: ScanOptions & PollOptions = {},
  ): Promise<JobStatus> {
    const { interval, timeout, onProgress, ...scanOpts } = options
    const job = await this.scanBulk(inputs, scanOpts)
    return this.pollJob(job.jobId, { interval, timeout, onProgress })
  }

  // ── Brain verdict ──────────────────────────────────────────────────────────

  /**
   * Retrieve the AI brain verdict for a completed scan.
   * brainKey is returned by scan() once the AI evaluation is ready.
   *
   * @example
   * const { verdict, confidence, reasoning } = await dai.getBrainVerdict(brainKey)
   */
  async getBrainVerdict(brainKey: string): Promise<BrainVerdict> {
    return this.request<BrainVerdict>(
      'GET',
      `/checker/brain/${encodeURIComponent(brainKey)}`,
    )
  }

  /**
   * Poll the brain verdict endpoint until the status leaves `pending`,
   * then return the final verdict.
   *
   * @example
   * const verdict = await dai.pollBrainVerdict(scan.brainKey!)
   * console.log(verdict.verdict, verdict.confidence)
   */
  async pollBrainVerdict(
    brainKey: string,
    options: BrainPollOptions = {},
  ): Promise<BrainVerdict> {
    const interval = options.interval ?? 1_500
    const timeout  = options.timeout  ?? 30_000
    const deadline = Date.now() + timeout

    while (true) {
      const v = await this.getBrainVerdict(brainKey)
      if (v.status !== 'pending') return v
      if (Date.now() + interval > deadline) {
        throw new DAIError(`Brain verdict for ${brainKey} did not resolve within ${timeout}ms`, 408)
      }
      await new Promise(r => setTimeout(r, interval))
    }
  }

  /**
   * Convenience: scan a single address and wait for the AI brain verdict.
   * Returns both the raw scan result and the resolved verdict.
   *
   * @example
   * const { scan, verdict } = await dai.scanAndVerdict('0xabc...')
   * console.log(verdict.verdict, verdict.confidence)
   */
  async scanAndVerdict(
    input: string,
    scanOptions: ScanOptions = {},
    brainOptions: BrainPollOptions = {},
  ): Promise<ScanWithVerdict> {
    const scan = await this.scan(input, scanOptions)
    if (!scan.brainKey) {
      return { scan, verdict: { status: 'not_found' } }
    }
    const verdict = await this.pollBrainVerdict(scan.brainKey, brainOptions)
    return { scan, verdict }
  }

  // ── Methods ────────────────────────────────────────────────────────────────

  /**
   * List available signal verification methods, ordered by weighted vote score.
   * Pass a walletAddress to annotate each method with your vote history.
   */
  async getMethods(walletAddress?: string): Promise<Method[]> {
    const addr = walletAddress ?? this.walletAddress
    const qs   = addr ? `?address=${encodeURIComponent(addr)}` : ''
    return this.request<Method[]>('GET', `/verifyer${qs}`)
  }

  /** Fetch a single signal method by its ID. */
  async getMethod(methodId: string): Promise<Method> {
    return this.request<Method>('GET', `/verifyer/${encodeURIComponent(methodId)}`)
  }

  // ── Natural language jobs ──────────────────────────────────────────────────

  /**
   * Route a natural language question and submit it as a skill job.
   * Throws DAIError(422) if the router does not match a skill.
   *
   * Skill jobs always require a fee — pass `budget`, `walletAddress`, and
   * `privateKeyPem` so the request can be signed. The node verifies the
   * signature and debits the fee before it will run the job at all.
   */
  async submitJob(question: string, options: AskOptions = {}): Promise<AskJobRef> {
    const feeCurrency = options.currency && options.currency !== 'DAI' ? options.currency : undefined
    // Budget scales at the fee currency's decimals (μDAI for DAI, ×100 for stables)
    const { decimalsOf } = await import('./signing.js')
    const budgetRaw = Math.round((options.budget ?? 0) * 10 ** decimalsOf(feeCurrency))
    const route = await this.request<{
      type: 'skill' | 'chat' | 'cascade' | 'tasks' | 'dataset' | 'hf-model' | 'sequence'
      skillId?: string
      input?: object
      reason?: string
      jobs?: { skillId: string; input?: object }[]
    }>('POST', '/chat/route', { message: question, budget: budgetRaw })

    // Multi-step cascade / dataset / media — free path via chat() (runs on the miner)
    if (route.type === 'cascade' || route.type === 'tasks' || route.type === 'dataset' || route.type === 'hf-model' || route.type === 'sequence') {
      throw new DAIError(
        `Route type "${route.type}" is free (task cascade / dataset / media). Use dai.chat() instead of submitJob().`,
        422,
        route,
      )
    }

    if (route.type !== 'skill' || !route.skillId) {
      throw new DAIError(
        route.reason ?? 'No skill matched the question',
        422,
      )
    }

    const requesterAddress = options.walletAddress ?? this.walletAddress
    const jobId = `job-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`

    let paymentTx: { txHash: string; signature: string } | undefined
    if (budgetRaw > 0) {
      if (!requesterAddress || !options.privateKeyPem) {
        throw new DAIError(
          'submitJob: walletAddress and privateKeyPem are required when budget > 0 — skill jobs always require a signed fee.',
          402,
        )
      }
      const { signJobPayment } = await import('./signing.js')
      const [{ minerAddress }, { nonce }] = await Promise.all([
        this.getMinerInfo(),
        this.getNonce(requesterAddress),
      ])
      paymentTx = await signJobPayment(
        { jobId, requesterAddress, minerAddress, amount: budgetRaw, nonce, currency: feeCurrency },
        options.privateKeyPem,
      )
    }

    return this.request<AskJobRef>('POST', '/job', {
      id:               jobId,
      type:             'skill',
      skillId:          route.skillId,
      payload:          route.input ?? {},
      maxBudget:        budgetRaw,
      currency:         feeCurrency,
      requesterAddress,
      model:            options.model,
      paymentTx,
    })
  }

  /**
   * Submit a paid compute job that runs a user-specified model (and, optionally,
   * grounds the answer in a Hugging Face dataset already installed on the node).
   * Compute jobs are never free — the node rejects the request outright unless
   * it carries a valid signed fee payment.
   *
   * @example
   * const { jobId } = await dai.runCompute('Summarize the top 5 rows', {
   *   model: 'llama3.1:8b',
   *   dataset: 'some-org/some-dataset',
   *   budget: 0.5,
   *   walletAddress: myAddress,
   *   privateKeyPem: myPrivateKey,
   * })
   * const result = await dai.pollJobResult(jobId)
   */
  async runCompute(prompt: string, options: ComputeOptions): Promise<AskJobRef> {
    const { model, dataset, budget, walletAddress, privateKeyPem } = options
    if (!(budget > 0)) {
      throw new DAIError('runCompute: budget must be > 0 — compute jobs always require a fee', 402)
    }
    if (!prompt && !(options.attachments?.length)) {
      throw new DAIError('runCompute: prompt or attachments required', 400)
    }
    const jobId  = options.jobId ?? `job-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
    const feeCurrency = options.currency && options.currency !== 'DAI' ? options.currency : undefined
    const { signJobPayment, decimalsOf } = await import('./signing.js')
    const amount = Math.round(budget * 10 ** decimalsOf(feeCurrency))
    const [{ minerAddress }, { nonce }] = await Promise.all([
      this.getMinerInfo(),
      this.getNonce(walletAddress),
    ])
    const paymentTx = await signJobPayment(
      { jobId, requesterAddress: walletAddress, minerAddress, amount, nonce, currency: feeCurrency },
      privateKeyPem,
    )

    const payload: Record<string, unknown> = {
      prompt: prompt || 'Please analyze the attached file(s).',
    }
    if (options.history?.length) payload.history = options.history
    if (options.attachments?.length) payload.attachments = options.attachments
    if (options.route === false) payload.route = false

    return this.request<AskJobRef>('POST', '/job', {
      id:               jobId,
      type:             'compute',
      model,
      dataset,
      payload,
      maxBudget:        amount,
      currency:         feeCurrency,
      requesterAddress: walletAddress,
      paymentTx,
      ...(options.exec ? { exec: options.exec } : {}),
      ...(options.route === false ? { route: false } : {}),
      ...(options.maxOutputTokens != null ? { maxOutputTokens: options.maxOutputTokens } : {}),
      ...(options.contextTokens != null ? { contextTokens: options.contextTokens } : {}),
      ...(options.programId ? { programId: options.programId } : {}),
    })
  }

  /**
   * Send a free-form chat message and get a direct LLM reply — no job queue, no fee.
   * Private by default: the connected node only uses its own local LLM. Pass
   * `{ private: false }` to allow falling back to a peer miner or a configured
   * cloud AI provider, which is also required when requesting a `model` that
   * isn't installed locally on the node.
   *
   * Task cascade (skills + MCP + datasets + media) runs automatically when the
   * message needs it — e.g. "weather yesterday and generate an image…".
   *
   * Attachments (≤1 MB): text is inlined; images use a vision model path.
   *
   * On HTTP 412 with `code: 'HF_DATASET_DOWNLOAD_REQUIRED'`, throws DAIError
   * whose `.body` has `{ datasetId, installInstructions }` — call
   * {@link downloadDataset} then retry with `{ datasetId }`.
   *
   * @example
   * const { message } = await dai.chat('What is decentralized artificial intelligence?')
   *
   * @example
   * const { message, cascade } = await dai.chat(
   *   'what was the weather yesterday and generate an image with the degree on it'
   * )
   *
   * @example
   * // Image attachment (data URL)
   * await dai.chat('What is in this image?', {
   *   attachments: [{ name: 'shot.png', dataUrl: 'data:image/png;base64,...' }],
   * })
   */
  async chat(message: string, options: ChatOptions = {}): Promise<ChatResult> {
    if (!message && !(options.attachments?.length)) {
      throw new DAIError('chat: message or attachments required', 400)
    }
    return this.request<ChatResult>('POST', '/chat/ask', {
      message: message || 'Please analyze the attached file(s).',
      history: options.history ?? [],
      model:   options.model,
      private: options.private ?? true,
      attachments: options.attachments,
      datasetId: options.datasetId,
      requesterAddress: options.requesterAddress ?? this.walletAddress,
    })
  }

  // ── Fee estimation ─────────────────────────────────────────────────────────

  /**
   * Estimate what a job or chat request will cost — the `eth_estimateGas` of DAI.
   *
   * Send the same fields you would submit (prompt, attachments, a skill, MCP tools, a
   * dataset). The node sizes the whole pipeline — attachment text, skill and MCP output,
   * dataset rows, planner and synthesis calls — and returns the AI tokens it will use, the
   * minimum fee it accepts, and a recommended budget. Read-only: nothing runs or is paid.
   *
   * Sizes that only exist after running (what a skill fetches) come back as `{min, max}`
   * bounded by the executor's own caps, each tagged `measured | bounded | assumed`.
   *
   * Needs a node newer than 0.4.36 (it adds `POST /api/estimate`); older nodes answer 404.
   *
   * @example
   * const est = await dai.estimate({
   *   prompt: 'Summarise this report',
   *   attachments: [{ name: 'report.md', content: text }],
   * })
   * est.fees.minimum.raw       // μDAI the node will accept, at minimum
   * est.fees.recommended.raw   // μDAI to escrow (covers the worst case)
   * await dai.runCompute('Summarise this report', {
   *   model: 'qwen3-1.7b', walletAddress, privateKeyPem,
   *   budget: est.fees.recommended.raw! / 1e9,   // runCompute takes DAI, estimate returns μDAI
   * })
   */
  async estimate(input: EstimateInput): Promise<EstimateResult> {
    const hasBody = !!(input?.prompt || input?.messages?.length || input?.attachments?.length)
    if (!hasBody && !(input?.type === 'skill' && input.skillId)) {
      throw new DAIError('estimate: prompt, messages or attachments required', 400)
    }
    return this.request<EstimateResult>('POST', '/api/estimate', {
      ...input,
      requesterAddress: input.requesterAddress ?? this.walletAddress,
    })
  }

  /**
   * List Hugging Face datasets installed on the connected miner.
   * @example const { datasets } = await dai.listDatasets()
   */
  async listDatasets(): Promise<HfDatasetListResult> {
    return this.request<HfDatasetListResult>('GET', '/api/hf-dataset')
  }

  /**
   * Download + install a Hugging Face dataset on the miner (row-capped).
   * @example await dai.downloadDataset('dair-ai/emotion')
   */
  async downloadDataset(datasetId: string): Promise<HfDatasetDownloadResult> {
    if (!datasetId) throw new DAIError('downloadDataset: datasetId required', 400)
    return this.request<HfDatasetDownloadResult>(
      'POST',
      `/api/hf-dataset/${encodeURIComponent(datasetId)}/download`,
    )
  }

  /**
   * Remove an installed HF dataset from the miner.
   */
  async deleteDataset(datasetId: string): Promise<{ ok: boolean }> {
    if (!datasetId) throw new DAIError('deleteDataset: datasetId required', 400)
    return this.request<{ ok: boolean }>(
      'DELETE',
      `/api/hf-dataset/${encodeURIComponent(datasetId)}`,
    )
  }

  /**
   * Register a file that is already on the node. `path` is an absolute path
   * on that machine. This method does not upload bytes.
   * `POST /api/datasets` is local to the node.
   */
  async createDataset(meta: import('./types.js').LocalDatasetCreate): Promise<{ ok: boolean; dataset?: unknown }> {
    if (!meta?.path || !meta.title || !meta.sensitivity) {
      throw new DAIError('createDataset: path, title, and sensitivity are required', 400)
    }
    return this.request('POST', '/api/datasets', {
      path: meta.path,
      title: meta.title,
      description: meta.description ?? '',
      sensitivity: meta.sensitivity,
      ...(meta.id ? { id: meta.id } : {}),
      ...(meta.columns ? { columns: meta.columns } : {}),
      ...(meta.infohash ? { infohash: meta.infohash } : {}),
    })
  }

  /**
   * Status of configured MCP servers and their tools on the miner.
   * @example const { servers, tools } = await dai.getMcpStatus()
   */
  async getMcpStatus(): Promise<McpStatusResult> {
    return this.request<McpStatusResult>('GET', '/api/mcp/status')
  }

  /** Fetch the current status of a natural language job. */
  async getJobStatus(jobId: string): Promise<AskJobStatus> {
    return this.request<AskJobStatus>('GET', `/job/${encodeURIComponent(jobId)}/status`)
  }

  /**
   * Fetch the result of a completed natural language job.
   * Returns `{ jobId, status: 'computing', output: null }` when the job is not yet done (HTTP 202).
   */
  async getJobResult(jobId: string): Promise<AskJobResult> {
    const baseUrl = await this._getBaseUrl()
    const url     = `${baseUrl}/job/${encodeURIComponent(jobId)}/result`
    const headers: Record<string, string> = {}
    if (this.apiKey) headers['x-api-key'] = this.apiKey

    let controller: AbortController | undefined
    let timer: ReturnType<typeof setTimeout> | undefined
    if (typeof AbortController !== 'undefined') {
      controller = new AbortController()
      timer      = setTimeout(() => controller!.abort(), this.timeout)
    }

    try {
      const res = await this._fetch(url, {
        method: 'GET',
        headers,
        signal: controller?.signal as AbortSignal | undefined,
      })

      if (res.status === 202) {
        return { jobId, status: 'computing', output: null }
      }

      if (!res.ok) {
        const text = await res.text().catch(() => '')
        let msg    = text
        try { msg = (JSON.parse(text) as { error?: string }).error ?? text } catch { /* raw */ }
        throw new DAIError(msg || `HTTP ${res.status}`, res.status)
      }

      const data = await res.json() as {
        jobId: string
        verdict?: string
        profile?: {
          skillOutput?: unknown
          skillId?: string
          tokensUsed?: number
          nlResponse?: string
          computeOutput?: string | null
          replyCipher?: unknown
          encrypted?: boolean
        }
        evidence?: unknown
        minerWallet?: string
        error?: string
      }

      // skill jobs → skillOutput / nlResponse; compute jobs → computeOutput.
      // Public jobs seal the reply: computeOutput is null and replyCipher is set.
      const replyCipher = data.profile?.replyCipher ?? null
      const output =
        data.profile?.skillOutput ??
        data.profile?.computeOutput ??
        data.profile?.nlResponse ??
        null

      return {
        jobId:      data.jobId,
        status:     (data.error ? 'error' : 'done') as 'done' | 'error',
        output,
        nlResponse: data.profile?.nlResponse ?? (typeof data.profile?.computeOutput === 'string' ? data.profile.computeOutput : undefined),
        skillId:    data.profile?.skillId,
        tokensUsed: data.profile?.tokensUsed,
        encrypted:  !!(replyCipher && output == null) || data.profile?.encrypted === true,
        replyCipher: replyCipher ?? undefined,
        error:      data.error,
      }
    } catch (err) {
      if ((err as Error).name === 'AbortError') {
        throw new DAIError(`Request timed out after ${this.timeout}ms`, 408)
      }
      throw err
    } finally {
      if (timer) clearTimeout(timer)
    }
  }

  /**
   * Poll a natural language job until 'done' or 'error', then return the result.
   */
  async pollJobResult(
    jobId: string,
    options: PollOptions = {},
  ): Promise<AskJobResult> {
    const interval = options.interval ?? 1_500
    const timeout  = options.timeout  ?? 120_000
    const deadline = Date.now() + timeout

    while (true) {
      const s = await this.getJobStatus(jobId)
      if (s.status === 'done' || s.status === 'error') return this.getJobResult(jobId)
      if (Date.now() + interval > deadline) {
        throw new DAIError(`Job ${jobId} did not complete within ${timeout}ms`, 408)
      }
      await new Promise(r => setTimeout(r, interval))
    }
  }

  /**
   * Route, submit, and wait for a natural language job, returning the final result.
   *
   * @example
   * const result = await dai.askAndWait('Summarise the latest posts from vitalik.eth', {
   *   budget: 0.5,
   *   walletAddress: 'dai...',
   * })
   * console.log(result.nlResponse ?? result.output)
   */
  async askAndWait(
    question: string,
    options: AskOptions & PollOptions = {},
  ): Promise<AskJobResult> {
    const { interval, timeout, budget, walletAddress, model, privateKeyPem } = options
    const ref = await this.submitJob(question, { budget, walletAddress, model, privateKeyPem })
    return this.pollJobResult(ref.jobId, { interval, timeout })
  }

  /**
   * Rate a completed job 1-5 stars. Feeds the miner's reputation score and
   * (for verdict-scoring jobs) corrects the AI brain's weights.
   * Each job can only be rated once — a second call returns HTTP 409.
   *
   * `stepId` is optional and is not inside the signature bytes.
   * Pass `signing` so the body carries the Ed25519 signature the node requires.
   * Stars 1 or 2 sign a penalty of 5. Any other star signs a penalty of 0.
   *
   * @example
   * await dai.submitFeedback(jobId, 5)
   * await dai.submitFeedback(jobId, 4, 'useful', 'step-1', {
   *   minerAddress, privateKeyPem,
   * })
   */
  async submitFeedback(
    jobId: string,
    stars: number,
    comment?: string,
    stepId?: string,
    signing?: { minerAddress: string; privateKeyPem: string; requesterAddress?: string; prompt?: string; reply?: string },
  ): Promise<FeedbackResult> {
    const body: Record<string, unknown> = {
      stars,
      comment,
      requesterAddress: signing?.requesterAddress ?? this.walletAddress,
    }
    if (stepId) body.stepId = stepId
    if (signing?.privateKeyPem && signing.minerAddress) {
      const { feedbackSignBytes, signData, signingPublicKeyFromPem, deriveAddressFromSigningKey } = await import('./signing.js')
      const signingPublicKey = await signingPublicKeyFromPem(signing.privateKeyPem)
      const requesterAddress = (signing.requesterAddress ?? this.walletAddress) || await deriveAddressFromSigningKey(signingPublicKey)
      body.requesterAddress = requesterAddress
      body.minerAddress = signing.minerAddress
      const signed = feedbackSignBytes({
        jobId,
        minerAddress: signing.minerAddress,
        requesterAddress,
        stars,
      })
      body.penalty = signed.penalty
      body.signature = await signData(signed.bytes, signing.privateKeyPem)
      body.signingPublicKey = signingPublicKey
      if (signing.prompt) body.prompt = signing.prompt
      if (signing.reply) body.reply = signing.reply
    }
    return this.request<FeedbackResult>('POST', `/api/jobs/${encodeURIComponent(jobId)}/feedback`, body)
  }

  // ── Node info ──────────────────────────────────────────────────────────────

  /**
   * Fetch metadata about the currently connected node.
   * Returns node ID, version, wallet address, reputation, and peer count.
   */
  async getNodeInfo(): Promise<NodeInfo> {
    return this.request<NodeInfo>('GET', '/healthz')
  }

  /**
   * List all skills available on the connected node.
   * Each skill entry includes its ID, description, and trigger phrases.
   */
  async listSkills(): Promise<Skill[]> {
    const data = await this.request<Skill[] | { skills: Skill[] }>('GET', '/api/skills')
    return Array.isArray(data) ? data : (data.skills ?? [])
  }

  // ── Wallet / blockchain ────────────────────────────────────────────────────

  /**
   * Get the DAI balance for an address.
   * Balance is returned in μDAI (1 DAI = 1 000 000 000 μDAI).
   */
  async getBalance(address: string): Promise<WalletBalance> {
    return this.request<WalletBalance>('GET', `/api/wallet/balance?address=${encodeURIComponent(address)}`)
  }

  /**
   * List every on-chain asset (DAI + stablecoins) with decimals, display names
   * and the node's per-currency gas prices.
   */
  async getAssets(): Promise<AssetsResult> {
    return this.request<AssetsResult>('GET', '/api/assets')
  }

  /**
   * Get the current transaction nonce for an address.
   * Increment by 1 when building your next transaction.
   */
  async getNonce(address: string): Promise<AccountNonce> {
    return this.request<AccountNonce>('GET', `/api/wallet/nonce?address=${encodeURIComponent(address)}`)
  }

  /**
   * Get the balance journal history (sent / received / mining rewards) for an address.
   * @param limit Max entries to return (default 30).
   */
  async getTransactionHistory(address: string, limit = 30): Promise<TxHistoryResult> {
    const qs = `address=${encodeURIComponent(address)}&limit=${limit}`
    return this.request<TxHistoryResult>('GET', `/api/wallet/history?${qs}`)
  }

  /**
   * Get all raw transaction records involving an address
   * (both submissions by this node and transfers).
   */
  async getTransactions(address: string): Promise<{ address: string; transactions: DAITxRecord[] }> {
    return this.request('GET', `/api/wallet/transactions?address=${encodeURIComponent(address)}`)
  }

  /**
   * Get all transactions currently pending in the mempool.
   */
  async getPendingTransactions(): Promise<PendingTxResult> {
    return this.request<PendingTxResult>('GET', '/api/tx/pending')
  }

  /**
   * Submit a pre-signed DAI transaction to the network.
   *
   * Build and sign the transaction client-side using `buildTransfer()` and
   * `signTransaction()` from `@poh_network/sdk/signing`, then pass the result here.
   *
   * The node validates the signature and nonce, then gossips the transaction
   * to all peers.
   *
   * @example
   * import { buildTransfer, signTransaction } from '@poh_network/sdk'
   *
   * const { nonce } = await dai.getNonce(myAddress)
   * const tx = await buildTransfer(myAddress, recipient, 1.5, nonce + 1)
   * const signed = await signTransaction(tx, myPrivateKeyPem)
   * const { txHash } = await dai.submitTransaction(signed)
   */
  async submitTransaction(tx: DAITx): Promise<TxSubmitResult> {
    return this.request<TxSubmitResult>('POST', '/api/tx/submit', tx)
  }

  /**
   * Register an Ed25519 public key for a wallet address on this node.
   *
   * The address must equal `deriveAddressFromSigningKey(signingPublicKey)`.
   * The `proof` is a signature of the wallet address — use `createSigningProof()`.
   * Pass `rotationProof` when replacing an existing registered key.
   *
   * @example
   * import { generateKeyPair, createSigningProof } from '@poh_network/sdk'
   *
   * const kp = await generateKeyPair()
   * const proof = await createSigningProof(kp.address, kp.signingPrivateKey)
   * await dai.registerSigningKey(kp.address, kp.signingPublicKey, proof)
   */
  async registerSigningKey(
    address: string,
    signingPublicKey: string,
    proof: string,
    rotationProof?: string,
    encryptionPublicKey?: string,
    mlkemPublicKey?: string,
  ): Promise<RegisterKeyResult> {
    const body: Record<string, string> = { address, signingPublicKey, proof }
    if (rotationProof) body.rotationProof = rotationProof
    // Publish the wallet's X25519 encryption key so miners can seal public-job chat
    // records to it (only this wallet can then decrypt them). The ML-KEM-768 key
    // makes those envelopes v2; without it they stay v1.
    if (encryptionPublicKey) body.encryptionPublicKey = encryptionPublicKey
    if (mlkemPublicKey) body.mlkemPublicKey = mlkemPublicKey
    return this.request<RegisterKeyResult>('POST', '/api/wallet/register-key', body)
  }

  /**
   * Decrypt a sealed public-job field (a promptCipher / replyCipher envelope) with the
   * wallet's X25519 private scalar (derive it via {@link deriveEncryptionKeypair}).
   * Cleartext input is returned unchanged, so it's safe to call on any field.
   */
  decryptSealed(envelopeOrText: unknown, privateScalarB64: string, mlkemSeedB64?: string): string {
    if (isEnvelope(envelopeOrText)) return openSealed(envelopeOrText, privateScalarB64, mlkemSeedB64)
    return envelopeOrText == null ? '' : String(envelopeOrText)
  }

  /**
   * Register a keypair generated by `generateKeyPair()` (address is pre-derived).
   * Also derives and registers the wallet's X25519 encryption key so it can receive
   * sealed public-job chat records.
   */
  async registerKeyPair(keyPair: KeyPair, rotationProof?: string): Promise<RegisterKeyResult> {
    const proof = await createSigningProof(keyPair.address, keyPair.signingPrivateKey)
    const { publicKeyB64, mlkemPublicKeyB64 } = deriveEncryptionKeypair(keyPair.signingPrivateKey)
    return this.registerSigningKey(
      keyPair.address,
      keyPair.signingPublicKey,
      proof,
      rotationProof,
      publicKeyB64,
      mlkemPublicKeyB64,
    )
  }

  /**
   * Convenience: build, sign, and submit a DAI transfer in one call.
   *
   * Fetches the current nonce automatically, builds the transaction, signs it,
   * and submits it to the network.
   *
   * ⚠️ Retry safety: do NOT wrap `transfer()` in a blind retry — each call fetches
   * a fresh nonce and builds a NEW tx, so a retry after a timeout would send twice.
   * To retry safely, build+sign once and resubmit the SAME tx via
   * `submitTransaction()` (the node treats a duplicate as an idempotent success).
   *
   * @param from           Sender address.
   * @param to             Recipient address.
   * @param amountDAI      Amount in DAI units (e.g. 1.5 = 1.5 DAI).
   * @param privateKeyPem  PKCS8 PEM private key for signing.
   * @param fee            Miner fee in μDAI (default 0).
   * @param memo           Optional memo string.
   * @param currency       Asset ticker. Omit for DAI.
   * @param openapi        OpenAPI 3 instruction for the receiving agent.
   *
   * @example
   * const { txHash } = await dai.transfer('daiAbc...', 'daiXyz...', 5.0, myPrivKey)
   */
  async transfer(
    from: string,
    to: string,
    amountDAI: number,
    privateKeyPem: string,
    fee = 0,
    memo = '',
    currency?: string,
    openapi?: unknown,
  ): Promise<TxSubmitResult> {
    const { buildTransfer, signTransaction } = await import('./signing.js')
    const { nonce, pendingNonce } = await this.getNonce(from)
    const nextNonce = (pendingNonce ?? nonce) + 1
    // amount is in DISPLAY units of `currency` (DAI by default) — buildTransfer
    // scales by the asset's own decimals and applies the omit-when-DAI hash rule.
    const tx     = await buildTransfer(from, to, amountDAI, nextNonce, fee, memo, currency, openapi)
    const signed = await signTransaction(tx, privateKeyPem)
    return this.submitTransaction(signed)
  }

  /**
   * Get detailed info about the connected miner node:
   * wallet address, gas price, LLM model, queue length, and reputation.
   */
  async getMinerInfo(): Promise<MinerInfo> {
    return this.request<MinerInfo>('GET', '/api/miner/info')
  }
}
