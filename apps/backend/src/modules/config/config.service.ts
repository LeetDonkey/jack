import type { z } from 'zod'
import type { AppConfig, IgnoredSecurityEntry } from '../../lib/config'
import type { ConnectorManager } from '../../lib/servers'
import type { DownloadsRepository } from '../downloads/downloads.repository'
import type { DestinationRegistration } from '../registration/registration.service'
import { jsonc } from 'jsonc'
import { atomicWriteFile } from '../../lib/atomic-write'
import { BandwidthConfig, DiscoveryConfig, DownloadsConfig, ExternalJackConfig, HistoryConfig, ignoredSecurityEntries, JackConfig, NotificationsConfig, PeerConfig, RawBandwidthConfig, RawDiscoveryConfig, RawDownloadsConfig, RawExternalJackConfig, RawHistoryConfig, RawJackConfig, RawJackConfigPatch, RawNotificationsConfig, RawPeerConfig, RawSecurityConfig, RawServerConfig, RawTorznabConfig, SecurityConfig, ServerConfig, TorznabConfig, withoutIgnoredSecurityEntries } from '../../lib/config'
import { BadRequestError } from '../../lib/errors/BadRequestError'
import { ConflictError } from '../../lib/errors/ConflictError'
import { NotFoundError } from '../../lib/errors/NotFoundError'
import { isWritableDirectory } from '../../lib/fs-checks'
import { generateId } from '../../lib/servers/base'
import { ValidationError } from '../../lib/validation'

type RawConfig = z.input<typeof AppConfig>
// Both peers and servers carry a plain-string `url` + `name` in their raw form —
// the only fields the generic add/remove/update helpers below need to reason about.
interface RawEntry { url: string, name: string }
type Slice = 'peers' | 'servers'

/** Re-registers jack in the saved server; resolves to the result, or null when it isn't registrable. */
export type ServerSavedListener = (id: string) => Promise<DestinationRegistration | null> | void
/** Called with the saved peer's id, and its id before the save (null for a new peer; differs when the url changed). */
export type PeerSavedListener = (id: string, previousId: string | null) => void
export type JackSavedListener = (previous: RawJackConfig | null, next: RawJackConfig) => void
export type DownloadsSavedListener = (previous: RawDownloadsConfig | null, next: RawDownloadsConfig) => void

export class ConfigService {
  private path: string
  private raw: RawConfig
  private connectorManager: ConnectorManager
  private downloadsRepository?: DownloadsRepository
  private readonly isWritable: (path: string) => Promise<boolean>
  // Serialized write queue: one async mutex every mutation chains onto, so file
  // read-modify-write + map mutation never interleave between concurrent calls.
  private queue: Promise<unknown> = Promise.resolve()
  private readonly subscribers = new Set<() => void>()
  private readonly serverSavedListeners = new Set<ServerSavedListener>()
  private readonly peerSavedListeners = new Set<PeerSavedListener>()
  private readonly peerRemovedListeners = new Set<(id: string) => void>()
  private readonly jackSavedListeners = new Set<JackSavedListener>()
  private readonly downloadsSavedListeners = new Set<DownloadsSavedListener>()

  constructor(params: { path: string, raw: RawConfig, connectorManager: ConnectorManager, downloadsRepository?: DownloadsRepository, isWritable?: (path: string) => Promise<boolean> }) {
    this.path = params.path
    this.raw = params.raw
    this.connectorManager = params.connectorManager
    this.downloadsRepository = params.downloadsRepository
    this.isWritable = params.isWritable ?? isWritableDirectory
  }

  /**
   * Load the raw (refs-intact) config object from disk to seed the service.
   * Production wiring (`index.ts`) instead passes the already-parsed `raw` object
   * from `getAppConfig` to the constructor; this convenience factory is for
   * standalone / test construction from just a path.
   */
  static async fromFile(params: { path: string, connectorManager: ConnectorManager, downloadsRepository?: DownloadsRepository, isWritable?: (path: string) => Promise<boolean> }): Promise<ConfigService> {
    const text = await Bun.file(params.path).text()
    const raw = jsonc.parse(text) as RawConfig
    return new ConfigService({ ...params, raw })
  }

  private enqueue<T>(task: () => Promise<T>): Promise<T> {
    const run = this.queue.then(task, task)
    const notified = run.finally(() => this.notifyChanged())
    // Swallow this task's result/error on the chain so a rejection doesn't poison
    // the next enqueued task; the original promise still rejects to the caller.
    this.queue = notified.then(() => {}, () => {})
    return notified
  }

  subscribe(subscriber: () => void): () => void {
    this.subscribers.add(subscriber)
    return () => this.subscribers.delete(subscriber)
  }

  /**
   * Called with the connector id after a server is added or updated, so the
   * caller can re-register jack in that *arr without a restart. A listener may
   * return the registration as a promise; the save hands it to its caller.
   */
  onServerSaved(listener: ServerSavedListener): () => void {
    this.serverSavedListeners.add(listener)
    return () => this.serverSavedListeners.delete(listener)
  }

  /**
   * Called after a peer is added or updated (also when `force` kept a peer whose
   * handshake failed), so the caller can check its health at once.
   */
  onPeerSaved(listener: PeerSavedListener): () => void {
    this.peerSavedListeners.add(listener)
    return () => this.peerSavedListeners.delete(listener)
  }

  /** Called with a peer's id after it is removed, so what jack stored about it can go too. */
  onPeerRemoved(listener: (id: string) => void): () => void {
    this.peerRemovedListeners.add(listener)
    return () => this.peerRemovedListeners.delete(listener)
  }

  /** Called after the jack block is saved, with the stored block before and after. */
  onJackSaved(listener: JackSavedListener): () => void {
    this.jackSavedListeners.add(listener)
    return () => this.jackSavedListeners.delete(listener)
  }

  /** Called after the downloads block is saved; `previous` is null when it was just created. */
  onDownloadsSaved(listener: DownloadsSavedListener): () => void {
    this.downloadsSavedListeners.add(listener)
    return () => this.downloadsSavedListeners.delete(listener)
  }

  // Resolves to the first registration a listener returns. A failing listener
  // must not make a committed save look failed, so errors resolve to null. Never
  // rejects.
  private async notifyServerSaved(id: string): Promise<DestinationRegistration | null> {
    const pending: Array<Promise<DestinationRegistration | null>> = []
    for (const listener of this.serverSavedListeners) {
      try {
        const result = listener(id)
        if (result)
          pending.push(result.catch(() => null))
      }
      catch {
        // See above.
      }
    }
    const results = await Promise.all(pending)
    return results.find(result => result !== null) ?? null
  }

  private notifyListeners<A extends unknown[]>(listeners: Set<(...args: A) => void>, ...args: A): void {
    for (const listener of listeners) {
      try {
        listener(...args)
      }
      catch {
        // A failing listener must not make a committed save look failed.
      }
    }
  }

  private notifyChanged(): void {
    for (const subscriber of this.subscribers) {
      try {
        subscriber()
      }
      catch {
        // Observers must not affect config persistence or rollback semantics.
      }
    }
  }

  // Rollback-safe persist: write the CANDIDATE raw to disk first; the caller only
  // assigns `this.raw = next` AFTER this resolves, so a failed write never leaves
  // in-memory state diverged from the file.
  private async persist(next: RawConfig): Promise<void> {
    await atomicWriteFile(this.path, jsonc.stringify(next, { space: 2 }))
  }

  private slice(slice: Slice): RawEntry[] {
    return (this.raw[slice] ?? []) as RawEntry[]
  }

  /**
   * Persisted, refs-intact secret fields for a live connector, looked up by id.
   * Returns `apiKey`/`headers` exactly as stored — `{env}`/`{file}` refs are
   * preserved, never resolved — so the management UI can prefill an edit form
   * without the server ever resolving a secret into the response. Returns
   * `undefined` for an unknown id (e.g. a connector seeded outside the file).
   */
  getRawSecrets(kind: Slice, id: string): { apiKey: unknown, headers: Record<string, unknown> } | undefined {
    const entry = this.slice(kind).find(e => generateId(e.url) === id) as
      | (RawEntry & { apiKey?: unknown, headers?: Record<string, unknown> })
      | undefined
    if (!entry)
      return undefined
    return { apiKey: entry.apiKey, headers: entry.headers ?? {} }
  }

  /**
   * Persisted, refs-intact jack config for the management edit form, or null when
   * unset. Re-parsing through RawJackConfig keeps `{env}`/`{file}` refs unresolved
   * and drops an absent apiKey (no `apiKey` key) instead of emitting `undefined`.
   */
  getRawJack(): RawJackConfig | null {
    const jack = this.raw.jack
    if (!jack)
      return null
    return RawJackConfig.parse(jack)
  }

  /**
   * The stored internal URL, or null when the file has no jack block. Read per
   * registration and per Torznab feed, so it resolves no secrets: it is a plain
   * URL, validated when saved.
   */
  getInternalUrl(): string | null {
    return this.raw.jack?.internalUrl ?? null
  }

  /** The whole stored config, refs intact. A copy: changing it changes nothing. */
  getRaw(): RawConfig {
    return structuredClone(this.raw)
  }

  /** Resolve the saved external access profile only when a quick link needs it. */
  getResolvedExternalJack(): ExternalJackConfig | null {
    const external = this.raw.jack?.external
    if (!external)
      return null
    return ExternalJackConfig.parse(external)
  }

  /**
   * The persisted `downloads` block, or null when the file has none (downloads are
   * disabled). Read straight from the file — no secrets live in this block — so the
   * management UI and the import watcher both see the current values, not the ones
   * captured at boot.
   */
  getRawDownloads(): RawDownloadsConfig | null {
    const downloads = this.raw.downloads
    if (!downloads)
      return null
    return RawDownloadsConfig.parse(downloads)
  }

  /** Parsed bandwidth block (defaults applied), or undefined when unset. */
  getBandwidth(): BandwidthConfig | undefined {
    const bandwidth = this.raw.bandwidth
    return bandwidth ? BandwidthConfig.parse(bandwidth) : undefined
  }

  private indexById(entries: RawEntry[], id: string): number {
    return entries.findIndex(e => generateId(e.url) === id)
  }

  // ── Generic CRUD over a config slice ─────────────────────────────────────────
  // Each helper runs inside the serialized queue and follows the same rollback-safe
  // order: build the candidate `next`, persist it, commit `this.raw`, then reconcile
  // the live connector map. `addConnector` instantiates the right connector type;
  // `onRekey` lets peers cascade their download rows on a URL change (servers pass none).

  private addEntry(slice: Slice, label: string, resolved: RawEntry, rawEntry: unknown, addConnector: () => Promise<void>): Promise<void> {
    return this.enqueue(async () => {
      const entries = this.slice(slice)
      if (entries.some(e => e.url === resolved.url))
        throw new ConflictError(`A ${label} with url "${resolved.url}" already exists`)
      if (entries.some(e => e.name === resolved.name))
        throw new ConflictError(`A ${label} named "${resolved.name}" already exists`)

      const previous = this.raw
      const next = { ...this.raw, [slice]: [...entries, rawEntry] } as RawConfig
      await this.persist(next)
      this.raw = next
      try {
        await addConnector()
      }
      catch (err) {
        // The connectivity check failed (interactive add). Roll the file + in-memory
        // config back so a peer that never connected isn't left half-added; the
        // connector evicts its own map entry (see ConnectorManager.addPeerConnector).
        await this.persist(previous)
        this.raw = previous
        throw err
      }
    })
  }

  private removeEntry(slice: Slice, label: string, id: string): Promise<void> {
    return this.enqueue(async () => {
      const entries = this.slice(slice)
      const index = this.indexById(entries, id)
      if (index === -1)
        throw new NotFoundError(`No ${label} found with id "${id}"`)

      // File is the source of truth: persist without the entry first, commit, then
      // disable the live connector. It stays resident (disabled) so in-flight
      // downloads holding its reference finish; new fan-outs skip it; restart prunes it.
      const next = { ...this.raw, [slice]: entries.filter((_, i) => i !== index) } as RawConfig
      await this.persist(next)
      this.raw = next
      this.connectorManager.removeConnector(id)
    })
  }

  private updateEntry(
    slice: Slice,
    label: string,
    id: string,
    resolved: RawEntry,
    rawEntry: unknown,
    addConnector: () => Promise<void>,
    onRekey?: (oldId: string, newId: string) => void,
  ): Promise<void> {
    const newId = generateId(resolved.url)
    return this.enqueue(async () => {
      const entries = this.slice(slice)
      const index = this.indexById(entries, id)
      if (index === -1)
        throw new NotFoundError(`No ${label} found with id "${id}"`)

      // Name must stay unique against every OTHER entry.
      if (entries.some((e, i) => i !== index && e.name === resolved.name))
        throw new ConflictError(`A ${label} named "${resolved.name}" already exists`)

      // A URL change re-derives the id; reject a collision with another entry's url
      // before touching the file.
      if (newId !== id && entries.some((e, i) => i !== index && generateId(e.url) === newId))
        throw new ConflictError(`A ${label} with url "${resolved.url}" already exists`)

      const previous = this.raw
      const next = { ...this.raw, [slice]: entries.map((e, i) => (i === index ? rawEntry : e)) } as RawConfig
      await this.persist(next)
      this.raw = next

      // Same url → addConnector overwrites the map entry under the stable id and
      // re-inits. URL change → it lands under the new id; then drain the old
      // connector and let peers cascade their download rows to the new id.
      try {
        await addConnector()
      }
      catch (err) {
        // The connectivity check failed (interactive update). Roll the file +
        // in-memory config back so the edit isn't half-applied; the connector restores
        // the live map to its prior state (see ConnectorManager.add*Connector).
        await this.persist(previous)
        this.raw = previous
        throw err
      }
      if (newId !== id) {
        this.connectorManager.removeConnector(id)
        onRekey?.(id, newId)
      }
    })
  }

  // ── Peers ────────────────────────────────────────────────────────────────────

  async addPeer(input: unknown, { force = false }: { force?: boolean } = {}): Promise<void> {
    // Validate + resolve secrets up front (bad shape / unresolvable ref → 400 before
    // any write); persist the ref-preserving `RawPeerConfig` parse, not the resolved value.
    const resolved = PeerConfig.parse(input)
    const rawPeer = RawPeerConfig.parse(input)
    // rethrowInitError: a peer that fails its handshake aborts the add (and rolls the
    // config back) so the UI can report the cause, rather than persisting a dead peer.
    // `force` flips this off: keep the peer even when it can't connect — it stays
    // resident and auto-retries lazily (init() is retry-aware).
    await this.addEntry('peers', 'peer', resolved, rawPeer, () => this.connectorManager.addPeerConnector(resolved, { rethrowInitError: !force }))
    this.notifyListeners(this.peerSavedListeners, generateId(resolved.url), null)
  }

  async removePeer(id: string): Promise<void> {
    await this.removeEntry('peers', 'peer', id)
    this.notifyListeners(this.peerRemovedListeners, id)
  }

  async updatePeer(id: string, input: unknown, { force = false }: { force?: boolean } = {}): Promise<void> {
    const resolved = PeerConfig.parse(input)
    const rawPeer = RawPeerConfig.parse(input)
    await this.updateEntry(
      'peers',
      'peer',
      id,
      resolved,
      rawPeer,
      () => this.connectorManager.addPeerConnector(resolved, { rethrowInitError: !force }),
      (oldId, newId) => this.downloadsRepository?.reassignPeerId(oldId, newId),
    )
    this.notifyListeners(this.peerSavedListeners, generateId(resolved.url), id)
  }

  // ── Servers ──────────────────────────────────────────────────────────────────

  /**
   * Resolves once the server is saved. `registration` settles when jack has
   * registered itself in the server (null when it isn't an auto-register
   * destination); it never rejects.
   */
  async addServer(input: unknown): Promise<{ registration: Promise<DestinationRegistration | null> }> {
    const resolved = ServerConfig.parse(input)
    const rawServer = RawServerConfig.parse(input)
    // rethrowInitError: a server that fails its status check aborts the add (and rolls
    // the config back) so the UI can report the cause, rather than persisting a dead one.
    await this.addEntry('servers', 'server', resolved, rawServer, () => this.connectorManager.addServerConnector(resolved, { rethrowInitError: true }))
    return { registration: this.notifyServerSaved(generateId(resolved.url)) }
  }

  async removeServer(id: string): Promise<void> {
    return this.removeEntry('servers', 'server', id)
  }

  async updateServer(id: string, input: unknown): Promise<{ registration: Promise<DestinationRegistration | null> }> {
    // A URL change rekeys the connector. There is no download cascade (downloads
    // key off peers, not servers), so no onRekey. Listeners re-register jack in
    // the saved *arr, which applies a new indexer priority right away.
    const resolved = ServerConfig.parse(input)
    const rawServer = RawServerConfig.parse(input)
    await this.updateEntry('servers', 'server', id, resolved, rawServer, () => this.connectorManager.addServerConnector(resolved, { rethrowInitError: true }))
    return { registration: this.notifyServerSaved(generateId(resolved.url)) }
  }

  // ── Jack ───────────────────────────────────────────────────────────────────
  // jack is a singular object (not an array slice), so it bypasses the generic
  // CRUD helpers. There is no live connector to reconcile. The internal URL
  // applies at once (onJackSaved listeners re-register jack in every *arr); the
  // main key and the TMDB key are read at boot.
  /**
   * Patch the jack block with the same merge rules as `updateDownloads`: an absent
   * key keeps its stored value and `null` removes it. `internalUrl` can't be
   * removed, and the first patch of a file without a jack block must set it.
   */
  async updateJack(input: unknown): Promise<void> {
    const patch = RawJackConfigPatch.parse(input)
    const { previous, next } = await this.enqueue(async () => {
      const previous = RawJackConfig.safeParse(this.raw.jack).data ?? null
      const merged: Record<string, unknown> = { ...(this.raw.jack ?? {}), ...patch }
      for (const [key, value] of Object.entries(merged)) {
        if (value === null || value === undefined)
          delete merged[key]
      }
      // Resolve secrets to validate them (bad shape / unresolvable ref → 400 before
      // any write, mirroring addPeer); persist the ref-preserving RawJackConfig
      // parse so {env}/{file} refs survive the round-trip to disk.
      JackConfig.parse(merged)
      const jack = RawJackConfig.parse(merged)
      const nextRaw = { ...this.raw, jack } as RawConfig
      await this.persist(nextRaw)
      this.raw = nextRaw
      return { previous, next: jack }
    })
    this.notifyListeners(this.jackSavedListeners, previous, next)
  }

  /** Atomically replace or remove only jack.external, preserving every sibling field. */
  async updateJackExternal(input: unknown): Promise<void> {
    const rawExternal = input === null ? null : RawExternalJackConfig.parse(input)
    if (rawExternal)
      ExternalJackConfig.parse(rawExternal)

    return this.enqueue(async () => {
      const current = this.raw.jack
      if (!current)
        throw new BadRequestError('Save the address Radarr/Sonarr use to reach jack first')

      const { external: _external, ...jackWithoutExternal } = current
      const merged = rawExternal ? { ...jackWithoutExternal, external: rawExternal } : jackWithoutExternal
      JackConfig.parse(merged)
      const next = { ...this.raw, jack: RawJackConfig.parse(merged) } as RawConfig
      await this.persist(next)
      this.raw = next
    })
  }

  // ── Downloads ──────────────────────────────────────────────────────────────
  /**
   * Patch the `downloads` block: the body is merged onto what's stored (so a UI that
   * knows about one toggle can't drop the other knobs), and the merged result must
   * parse as a full DownloadsConfig — a file with no downloads block therefore
   * requires `completedPath` in the very first patch, or this rejects with a 400.
   *
   * A `null` value drops that key from the file, so the schema default applies again —
   * this is what the UI's empty field means. `undefined` (absent) leaves the stored
   * value alone.
   *
   * `unlinkImportedFiles` and `maxConcurrentDownloads` take effect immediately; the
   * rest are captured at boot and land on the next restart.
   *
   * A patch that sets `completedPath` is refused with a 400 unless jack can write to
   * that folder, so a typo or a missing container mount shows up here rather than
   * as the first failed download.
   */
  async updateDownloads(input: unknown): Promise<void> {
    const patch = RawDownloadsConfig.parse(input)
    const { previous, next } = await this.enqueue(async () => {
      const previous = this.getRawDownloads()
      const merged: Record<string, unknown> = { ...(this.raw.downloads ?? {}), ...patch }
      for (const [key, value] of Object.entries(merged)) {
        if (value === null)
          delete merged[key]
      }
      // Validate the merged block, but persist `merged` — writing the parsed value
      // would bake every default into the file.
      const parsed = DownloadsConfig.parse(merged)
      if (patch.completedPath !== undefined && !(await this.isWritable(parsed.completedPath)))
        throw ValidationError.forField('completedPath', `jack can't write to ${parsed.completedPath}. Check the Downloads path in the jack template.`)
      const nextRaw = { ...this.raw, downloads: merged } as RawConfig
      await this.persist(nextRaw)
      this.raw = nextRaw
      return { previous, next: RawDownloadsConfig.parse(merged) }
    })
    this.notifyListeners(this.downloadsSavedListeners, previous, next)
  }

  // ── Bandwidth ──────────────────────────────────────────────────────────────
  /**
   * Patch the `bandwidth` block with the same merge rules as `updateDownloads`:
   * absent leaves a key alone, `null` drops it, and `schedule` is replaced whole.
   * Every key applies immediately; subscribers re-read via getBandwidth().
   */
  async updateBandwidth(input: unknown): Promise<void> {
    const patch = RawBandwidthConfig.parse(input)
    return this.enqueue(async () => {
      const merged: Record<string, unknown> = { ...(this.raw.bandwidth ?? {}), ...patch }
      for (const [key, value] of Object.entries(merged)) {
        if (value === null)
          delete merged[key]
      }
      BandwidthConfig.parse(merged)
      const next = { ...this.raw, bandwidth: merged } as RawConfig
      await this.persist(next)
      this.raw = next
    })
  }

  // ── Torznab ────────────────────────────────────────────────────────────────
  /** Torznab feed settings with defaults applied (an absent block means defaults). */
  getTorznab(): TorznabConfig {
    return TorznabConfig.parse(this.raw.torznab ?? {})
  }

  /** Patch the torznab block with the same merge rules as updateBandwidth. Applies immediately. */
  async updateTorznab(input: unknown): Promise<void> {
    const patch = RawTorznabConfig.parse(input)
    return this.enqueue(async () => {
      const merged: Record<string, unknown> = { ...(this.raw.torznab ?? {}), ...patch }
      for (const [key, value] of Object.entries(merged)) {
        if (value === null)
          delete merged[key]
      }
      TorznabConfig.parse(merged)
      const next = { ...this.raw, torznab: merged } as RawConfig
      await this.persist(next)
      this.raw = next
    })
  }

  // ── History ────────────────────────────────────────────────────────────────
  /** Transfer history settings with defaults applied (an absent block means defaults). */
  getHistory(): HistoryConfig {
    return HistoryConfig.parse(this.raw.history ?? {})
  }

  /** Patch the history block with the same merge rules as updateTorznab. Applies at the next prune. */
  async updateHistory(input: unknown): Promise<void> {
    const patch = RawHistoryConfig.parse(input)
    return this.enqueue(async () => {
      const merged: Record<string, unknown> = { ...(this.raw.history ?? {}), ...patch }
      for (const [key, value] of Object.entries(merged)) {
        if (value === null)
          delete merged[key]
      }
      HistoryConfig.parse(merged)
      const next = { ...this.raw, history: merged } as RawConfig
      await this.persist(next)
      this.raw = next
    })
  }

  // ── Notifications ──────────────────────────────────────────────────────────
  /**
   * Notification settings with secrets resolved, for sending. Undefined when the
   * block is absent or a webhook URL reference can't be resolved.
   */
  getNotifications(): NotificationsConfig | undefined {
    const parsed = NotificationsConfig.safeParse(this.raw.notifications ?? {})
    return parsed.success ? parsed.data : undefined
  }

  /** The block as stored, with {env}/{file} references intact (for the UI). */
  getRawNotifications(): RawNotificationsConfig {
    return RawNotificationsConfig.parse(this.raw.notifications ?? {})
  }

  /** Patch the notifications block: `null` restores a default; `webhooks` is replaced whole. Applies immediately. */
  async updateNotifications(input: unknown): Promise<void> {
    const patch = RawNotificationsConfig.parse(input)
    return this.enqueue(async () => {
      const merged: Record<string, unknown> = { ...(this.raw.notifications ?? {}), ...patch }
      for (const [key, value] of Object.entries(merged)) {
        if (value === null)
          delete merged[key]
      }
      NotificationsConfig.parse(merged)
      const next = { ...this.raw, notifications: merged } as RawConfig
      await this.persist(next)
      this.raw = next
    })
  }

  // ── Discovery ──────────────────────────────────────────────────────────────
  /** Friends-of-friends settings with defaults applied. */
  getDiscovery(): DiscoveryConfig {
    return DiscoveryConfig.parse(this.raw.discovery ?? {})
  }

  /** Patch the discovery block: `null` restores a default. Applies immediately. */
  async updateDiscovery(input: unknown): Promise<void> {
    const patch = RawDiscoveryConfig.parse(input)
    return this.enqueue(async () => {
      const merged: Record<string, unknown> = { ...(this.raw.discovery ?? {}), ...patch }
      for (const [key, value] of Object.entries(merged)) {
        if (value === null)
          delete merged[key]
      }
      DiscoveryConfig.parse(merged)
      const next = { ...this.raw, discovery: merged } as RawConfig
      await this.persist(next)
      this.raw = next
    })
  }

  // ── Security ───────────────────────────────────────────────────────────────
  /** Ban settings with defaults applied. */
  getSecurity(): SecurityConfig {
    return SecurityConfig.parse(this.raw.security ?? {})
  }

  /** Stored list entries jack ignores because they aren't an address or range (see StoredAddressList). */
  getIgnoredSecurityEntries(): IgnoredSecurityEntry[] {
    return ignoredSecurityEntries(this.raw.security)
  }

  /**
   * Patch the security block: `null` restores a default; lists are replaced whole.
   * Stored entries jack ignores are removed from every list. Applies immediately.
   */
  async updateSecurity(input: unknown): Promise<void> {
    const patch = RawSecurityConfig.parse(input)
    return this.enqueue(async () => {
      const merged: Record<string, unknown> = { ...withoutIgnoredSecurityEntries(this.raw.security ?? {}), ...patch }
      for (const [key, value] of Object.entries(merged)) {
        if (value === null)
          delete merged[key]
      }
      SecurityConfig.parse(merged)
      const next = { ...this.raw, security: merged } as RawConfig
      await this.persist(next)
      this.raw = next
    })
  }
}
