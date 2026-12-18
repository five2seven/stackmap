import { randomBytes } from 'node:crypto'
import { isIP } from 'node:net'
import type { Exposure, InventoryService } from './inventory.js'
import type { InventorySnapshot, SqliteInventoryRepository } from './repository.js'

/**
 * Reconciliation of an operator-supplied Cloudflare route snapshot.
 *
 * No Cloudflare API is called and no credential is accepted: the snapshot is a
 * verified export the operator already trusts. Matching is exact (origin host
 * identity plus published host port). Access configuration from the export is
 * reported, but enforcement is always unknown because configuration is not
 * proof that a policy is applied.
 */

export const DEFAULT_MAX_AGE_MS = 24 * 60 * 60 * 1000
const MAX_ROUTES = 1000
const MAX_FIELD = 253
const PREVIEW_TTL_MS = 5 * 60 * 1000
const PREVIEW_CAPACITY = 8
const FUTURE_TOLERANCE_MS = 5 * 60 * 1000

export class CloudflareSnapshotValidationError extends Error {}
export class CloudflareSnapshotStaleError extends Error {}
export class CloudflarePreviewInvalidError extends Error {}

export interface CloudflareRoute {
  hostname: string
  originHost: string
  originPort: number
  accessConfigured?: boolean
}

export interface CloudflareSnapshot {
  accountId?: string
  source: string
  capturedAt: string
  routes: CloudflareRoute[]
}

export interface SnapshotFreshness {
  state: 'fresh' | 'stale'
  capturedAt: string
  ageSeconds: number
  maxAgeSeconds: number
}

export interface CloudflareAccess {
  configured: 'configured' | 'not-configured' | 'unknown'
  enforcement: 'unknown'
}

export interface CloudflareRecord {
  serviceId: string
  serviceName: string
  serviceRevision: number
  hostId: string
  route: { hostname: string; originHost: string; originPort: number }
  access: CloudflareAccess
  before: { applicationUrl: string; exposure: Exposure }
  after: { applicationUrl: string; exposure: Exposure }
  changes: Array<'applicationUrl' | 'exposure'>
  decision: 'update' | 'unchanged' | 'manual-preserved' | 'skipped'
  reasons: string[]
}

export interface CloudflareRejection {
  hostname: string
  originHost: string
  originPort: number
  reason: string
}

export interface CloudflarePlan {
  expectedInventoryRevision: number
  snapshot: {
    accountId?: string
    source: string
    capturedAt: string
    routeCount: number
    freshness: SnapshotFreshness
    provenance: string
  }
  records: CloudflareRecord[]
  unmatched: CloudflareRejection[]
  ambiguous: CloudflareRejection[]
  skipped: CloudflareRejection[]
  summary: {
    routes: number
    matchedRoutes: number
    servicesMatched: number
    updates: number
    unchanged: number
    manualPreserved: number
    urlConflicts: number
    unmatched: number
    ambiguous: number
    skipped: number
  }
}

export interface CloudflarePreviewResult {
  previewToken: string
  expectedInventoryRevision: number
  snapshot: CloudflarePlan['snapshot']
  records: CloudflareRecord[]
  unmatched: CloudflareRejection[]
  ambiguous: CloudflareRejection[]
  skipped: CloudflareRejection[]
  summary: CloudflarePlan['summary']
}

export interface CloudflareApplyResult {
  applied: number
  snapshot: CloudflarePlan['snapshot']
  summary: CloudflarePlan['summary']
  appliedServices: Array<{ serviceId: string; serviceName: string; changes: CloudflareRecord['changes'] }>
}

/** Strict, bounded parsing. Unknown keys and any partial route are rejected. */
export function parseCloudflareSnapshot(value: unknown): CloudflareSnapshot {
  const body = exactObject(value, ['capturedAt', 'routes'], ['accountId', 'source'])
  const capturedAt = timestamp(body.capturedAt)
  const accountId = body.accountId === undefined ? undefined : boundedPattern(body.accountId, /^[A-Za-z0-9_-]{1,128}$/)
  const source = body.source === undefined ? 'verified-route-snapshot' : boundedPattern(body.source, /^[A-Za-z0-9._:-]{1,64}$/)
  if (!Array.isArray(body.routes) || body.routes.length > MAX_ROUTES) throw invalid()
  const routes: CloudflareRoute[] = []
  for (const item of body.routes) {
    const route = exactObject(item, ['hostname', 'originHost', 'originPort'], ['accessConfigured'])
    const hostname = hostnameValue(route.hostname)
    const originHost = originHostValue(route.originHost)
    const originPort = portValue(route.originPort)
    const accessConfigured = route.accessConfigured === undefined ? undefined : booleanValue(route.accessConfigured)
    routes.push({ hostname, originHost, originPort, ...(accessConfigured === undefined ? {} : { accessConfigured }) })
  }
  return { ...(accountId === undefined ? {} : { accountId }), source, capturedAt, routes }
}

export function snapshotFreshness(snapshot: CloudflareSnapshot, now: number, maxAgeMs = DEFAULT_MAX_AGE_MS): SnapshotFreshness {
  const captured = Date.parse(snapshot.capturedAt)
  if (!Number.isFinite(captured) || captured > now + FUTURE_TOLERANCE_MS) throw invalid()
  const ageMs = Math.max(0, now - captured)
  return {
    state: ageMs <= maxAgeMs ? 'fresh' : 'stale',
    capturedAt: snapshot.capturedAt,
    ageSeconds: Math.floor(ageMs / 1000),
    maxAgeSeconds: Math.floor(maxAgeMs / 1000),
  }
}

/**
 * Build a plan without mutating anything. A route is only considered matched
 * when exactly one host and one service can be identified. Blank fields are
 * filled; anything already set by a human is preserved and reported.
 */
export function planCloudflareSnapshot(
  snapshot: CloudflareSnapshot,
  inventory: InventorySnapshot,
  now: number,
  maxAgeMs = DEFAULT_MAX_AGE_MS,
): CloudflarePlan {
  const freshness = snapshotFreshness(snapshot, now, maxAgeMs)
  const routes = dedupeRoutes(snapshot.routes)
  const hostnamesByOrigin = new Map<string, Set<string>>()
  for (const route of routes) {
    const key = `${route.originHost.toLowerCase()}\0${route.originPort}`
    hostnamesByOrigin.set(key, (hostnamesByOrigin.get(key) ?? new Set()).add(route.hostname))
  }
  const records: CloudflareRecord[] = []
  const unmatched: CloudflareRejection[] = []
  const ambiguous: CloudflareRejection[] = []
  const skipped: CloudflareRejection[] = []

  for (const route of routes) {
    const routeRef = { hostname: route.hostname, originHost: route.originHost, originPort: route.originPort }
    const hosts = inventory.hosts.filter((host) =>
      host.ipAddress === route.originHost || host.name.trim().toLowerCase() === route.originHost.toLowerCase())
    if (hosts.length === 0) {
      unmatched.push({ ...routeRef, reason: 'No host matches the origin host exactly.' })
      continue
    }
    if (hosts.length > 1) {
      ambiguous.push({ ...routeRef, reason: 'More than one host matches the origin host.' })
      continue
    }
    const host = hosts[0]
    const services = inventory.services.filter((service) =>
      service.hostId === host.id && service.ports.some((port) => port.hostPort === route.originPort))
    if (services.length === 0) {
      unmatched.push({ ...routeRef, reason: 'No service on the host publishes the origin port.' })
      continue
    }
    if (services.length > 1) {
      ambiguous.push({ ...routeRef, reason: 'More than one service on the host publishes the origin port.' })
      continue
    }
    const service = services[0]
    if (service.status === 'planned' || service.status === 'retired') {
      skipped.push({ ...routeRef, reason: `Service ${service.name} is ${service.status}.` })
      continue
    }
    records.push(planRecord(service, route))
  }

  // A service reached by more than one tunnel hostname cannot get an automatic
  // application URL: choosing one would be a guess.
  const hostnamesPerService = new Map<string, Set<string>>()
  for (const record of records) {
    hostnamesPerService.set(record.serviceId, (hostnamesPerService.get(record.serviceId) ?? new Set()).add(record.route.hostname))
  }
  let urlConflicts = 0
  for (const record of records) {
    const conflict = (hostnamesPerService.get(record.serviceId)?.size ?? 0) > 1
    const originConflict = (hostnamesByOrigin.get(`${record.route.originHost.toLowerCase()}\0${record.route.originPort}`)?.size ?? 0) > 1
    if (!conflict && !originConflict) continue
    urlConflicts += 1
    record.reasons.push(conflict
      ? 'Multiple tunnel hostnames map to this service; the application URL was not chosen.'
      : 'Multiple hostnames share this origin; the application URL was not chosen.')
    if (record.changes.includes('applicationUrl')) {
      record.after.applicationUrl = record.before.applicationUrl
      record.changes = record.changes.filter((change) => change !== 'applicationUrl')
    }
    record.decision = record.changes.length ? 'update' : 'unchanged'
    if (!record.changes.length) record.decision = 'manual-preserved'
  }

  const servicesMatched = new Set(records.map((record) => record.serviceId)).size
  return {
    expectedInventoryRevision: inventory.revision,
    snapshot: {
      ...(snapshot.accountId === undefined ? {} : { accountId: snapshot.accountId }),
      source: snapshot.source,
      capturedAt: snapshot.capturedAt,
      routeCount: routes.length,
      freshness,
      provenance: 'Operator-supplied verified route snapshot; no live Cloudflare API call was made.',
    },
    records,
    unmatched,
    ambiguous,
    skipped,
    summary: {
      routes: routes.length,
      matchedRoutes: records.length,
      servicesMatched,
      updates: records.filter((record) => record.decision === 'update').length,
      unchanged: records.filter((record) => record.decision === 'unchanged').length,
      manualPreserved: records.filter((record) => record.decision === 'manual-preserved').length,
      urlConflicts,
      unmatched: unmatched.length,
      ambiguous: ambiguous.length,
      skipped: skipped.length,
    },
  }
}

function planRecord(service: InventoryService, route: CloudflareRoute): CloudflareRecord {
  const reasons: string[] = []
  let applicationUrl = service.applicationUrl
  let exposure: Exposure = service.exposure
  const desiredUrl = `https://${route.hostname}`

  if (!service.applicationUrl.trim()) {
    applicationUrl = desiredUrl
    reasons.push(`Filled the blank application URL from the verified tunnel hostname ${route.hostname}.`)
  } else if (service.applicationUrl.trim() !== desiredUrl) {
    reasons.push('Existing application URL differs from the snapshot and was preserved as manual.')
  } else {
    reasons.push('Application URL already matches the snapshot.')
  }

  if (service.exposure === 'unknown') {
    exposure = 'reverse-proxy'
    reasons.push('Exposure was unknown; set to reverse-proxy because the route terminates at Cloudflare. It is never classified public.')
  } else if (service.exposure === 'reverse-proxy') {
    reasons.push('Exposure is already reverse-proxy.')
  } else {
    reasons.push(`Existing exposure ${service.exposure} was preserved as manual.`)
  }

  const changes: CloudflareRecord['changes'] = []
  if (applicationUrl !== service.applicationUrl) changes.push('applicationUrl')
  if (exposure !== service.exposure) changes.push('exposure')
  const manual = (service.applicationUrl.trim() && service.applicationUrl.trim() !== desiredUrl) ||
    (service.exposure !== 'unknown' && service.exposure !== 'reverse-proxy')

  return {
    serviceId: service.id,
    serviceName: service.name,
    serviceRevision: service.revision,
    hostId: service.hostId ?? '',
    route: { hostname: route.hostname, originHost: route.originHost, originPort: route.originPort },
    access: {
      configured: route.accessConfigured === true ? 'configured' : route.accessConfigured === false ? 'not-configured' : 'unknown',
      enforcement: 'unknown',
    },
    before: { applicationUrl: service.applicationUrl, exposure: service.exposure },
    after: { applicationUrl, exposure },
    changes,
    decision: changes.length ? 'update' : manual ? 'manual-preserved' : 'unchanged',
    reasons,
  }
}

export interface CloudflarePreviewStoreOptions {
  now?: () => number
  maxAgeMs?: number
  ttlMs?: number
  capacity?: number
}

export class CloudflarePreviewStore {
  private readonly previews = new Map<string, { expiresAt: number; plan: CloudflarePlan }>()
  private readonly now: () => number
  private readonly maxAgeMs: number
  private readonly ttlMs: number
  private readonly capacity: number

  constructor(options: CloudflarePreviewStoreOptions = {}) {
    this.now = options.now ?? Date.now
    this.maxAgeMs = options.maxAgeMs ?? DEFAULT_MAX_AGE_MS
    this.ttlMs = options.ttlMs ?? PREVIEW_TTL_MS
    this.capacity = options.capacity ?? PREVIEW_CAPACITY
  }

  preview(snapshotValue: unknown, inventory: InventorySnapshot): CloudflarePreviewResult {
    this.cleanup()
    if (this.previews.size >= this.capacity) throw new CloudflarePreviewInvalidError('Too many active previews.')
    const snapshot = parseCloudflareSnapshot(snapshotValue)
    const plan = planCloudflareSnapshot(snapshot, inventory, this.now(), this.maxAgeMs)
    const previewToken = randomBytes(32).toString('base64url')
    this.previews.set(previewToken, { expiresAt: this.now() + this.ttlMs, plan })
    return {
      previewToken,
      expectedInventoryRevision: plan.expectedInventoryRevision,
      snapshot: plan.snapshot,
      records: plan.records,
      unmatched: plan.unmatched,
      ambiguous: plan.ambiguous,
      skipped: plan.skipped,
      summary: plan.summary,
    }
  }

  apply(
    previewToken: string,
    expectedInventoryRevision: number,
    repository: SqliteInventoryRepository,
  ): CloudflareApplyResult {
    this.cleanup()
    const preview = this.previews.get(previewToken)
    if (!preview) throw new CloudflarePreviewInvalidError('The preview is invalid or expired.')
    if (preview.plan.expectedInventoryRevision !== expectedInventoryRevision) {
      throw new CloudflarePreviewInvalidError('The preview does not match the inventory revision.')
    }
    if (preview.plan.snapshot.freshness.state !== 'fresh') {
      throw new CloudflareSnapshotStaleError('The snapshot is stale. Capture a fresh verified snapshot.')
    }
    const updates = preview.plan.records
      .filter((record) => record.decision === 'update')
      .map((record) => ({
        id: record.serviceId,
        expectedRevision: record.serviceRevision,
        expectedApplicationUrl: record.before.applicationUrl,
        expectedExposure: record.before.exposure,
        applicationUrl: record.after.applicationUrl,
        exposure: record.after.exposure,
      }))
    const applied = repository.applyServiceClassificationUpdates(updates, expectedInventoryRevision)
    this.previews.delete(previewToken)
    return {
      applied,
      snapshot: preview.plan.snapshot,
      summary: preview.plan.summary,
      appliedServices: preview.plan.records
        .filter((record) => record.decision === 'update')
        .map((record) => ({ serviceId: record.serviceId, serviceName: record.serviceName, changes: record.changes })),
    }
  }

  private cleanup(): void {
    const now = this.now()
    for (const [token, preview] of this.previews) if (preview.expiresAt <= now) this.previews.delete(token)
  }
}

function dedupeRoutes(routes: CloudflareRoute[]): CloudflareRoute[] {
  const seen = new Map<string, CloudflareRoute>()
  for (const route of routes) {
    const key = `${route.hostname}\0${route.originHost.toLowerCase()}\0${route.originPort}`
    const existing = seen.get(key)
    if (!existing) seen.set(key, route)
    else if (existing.accessConfigured !== route.accessConfigured && route.accessConfigured !== undefined) {
      // Identical route with conflicting Access evidence: keep the conservative
      // unknown value rather than claiming a policy exists.
      seen.set(key, { ...existing, accessConfigured: existing.accessConfigured === true && route.accessConfigured === true })
    }
  }
  return [...seen.values()]
}

function exactObject(value: unknown, required: string[], optional: string[] = []): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw invalid()
  const record = value as Record<string, unknown>
  const keys = Object.keys(record)
  const allowed = new Set([...required, ...optional])
  if (keys.some((key) => !allowed.has(key)) || required.some((key) => record[key] === undefined)) throw invalid()
  return record
}

function timestamp(value: unknown): string {
  if (typeof value !== 'string' || value.length > 64) throw invalid()
  const parsed = Date.parse(value)
  if (!Number.isFinite(parsed)) throw invalid()
  return new Date(parsed).toISOString()
}

function boundedPattern(value: unknown, pattern: RegExp): string {
  if (typeof value !== 'string' || !pattern.test(value)) throw invalid()
  return value
}

function hostnameValue(value: unknown): string {
  if (typeof value !== 'string' || value.length < 3 || value.length > MAX_FIELD) throw invalid()
  const normalized = value.trim().toLowerCase()
  const labels = normalized.split('.')
  if (labels.length < 2 || labels.some((label) =>
    !/^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/.test(label))) throw invalid()
  return normalized
}

function originHostValue(value: unknown): string {
  if (typeof value !== 'string' || value.length < 1 || value.length > MAX_FIELD) throw invalid()
  const trimmed = value.trim()
  if (isIP(trimmed)) return trimmed
  const labels = trimmed.toLowerCase().split('.')
  if (labels.length < 2 || labels.some((label) => !/^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/.test(label))) throw invalid()
  return trimmed
}

function portValue(value: unknown): number {
  if (!Number.isSafeInteger(value) || Number(value) < 1 || Number(value) > 65535) throw invalid()
  return Number(value)
}

function booleanValue(value: unknown): boolean {
  if (typeof value !== 'boolean') throw invalid()
  return value
}

function invalid(): CloudflareSnapshotValidationError {
  return new CloudflareSnapshotValidationError('The Cloudflare route snapshot is invalid.')
}
