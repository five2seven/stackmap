// @vitest-environment node
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { DockerContainer, PreviewClient } from './portainer.js'
import { PortainerSyncService } from './portainer-sync.js'
import { openDatabase, type StackMapDatabase } from './database.js'
import { SqliteInventoryRepository } from './repository.js'

const databases: StackMapDatabase[] = []
afterEach(() => { for (const database of databases.splice(0)) database.checkpointAndClose() })

const origin = 'https://portainer.example'

function fixture() {
  const database = openDatabase(':memory:')
  databases.push(database)
  const repository = new SqliteInventoryRepository(database.connection)
  return { database, repository }
}

function container(overrides: Partial<DockerContainer> = {}): DockerContainer {
  return { id: 'container-1', names: ['/web'], image: 'nginx:1', state: 'running', ports: [], mounts: [], networks: ['bridge'], ...overrides }
}

function manualService(overrides: Record<string, unknown> = {}) {
  const timestamp = '2026-12-15T12:00:00.000Z'
  return {
    id: 'manual-service', name: 'Manual', containerName: 'manual', dockerImage: '', description: '',
    applicationUrl: '', status: 'active' as const, internalUrl: '', ports: [], paths: [], network: '',
    exposure: 'unknown' as const, dependencyIds: [], notes: '', createdAt: timestamp, updatedAt: timestamp,
    ...overrides,
  }
}

function client(containers: () => Promise<DockerContainer[]>, environments: Array<{ id: number; name: string; containerEngine: string; publicUrl: string }> = [{ id: 1, name: 'OMV', containerEngine: 'docker', publicUrl: origin }]): PreviewClient {
  return {
    environments: vi.fn(async () => environments),
    info: vi.fn(async () => ({ name: 'OMV', operatingSystem: 'Linux', osType: 'linux', architecture: 'amd64' })),
    version: vi.fn(async () => ({ version: '28.0.0', apiVersion: '1.48' })),
    containers: vi.fn(containers),
  }
}

function service(repository: SqliteInventoryRepository, previewClient: PreviewClient, now: () => number = () => 1_000) {
  return new PortainerSyncService(previewClient, 'read-only-token', repository, origin, { now, intervalMs: 300_000, baseBackoffMs: 1_000, maxBackoffMs: 8_000 })
}

describe('PortainerSyncService', () => {
  it('creates one host and service, then is idempotent without advancing inventory', async () => {
    const { repository } = fixture()
    const synced = service(repository, client(async () => [container({
      ports: [{ privatePort: 80, publicPort: 8080, type: 'tcp', ip: '0.0.0.0' }],
      mounts: [{ type: 'bind', source: '/srv/web', destination: '/config', readWrite: true }],
    })]))

    const first = await synced.syncNow()
    expect(first.summary).toMatchObject({ createdHosts: 1, createdServices: 1, updatedServices: 0 })
    expect(repository.listHosts()).toHaveLength(1)
    expect(repository.listServices()).toHaveLength(1)
    expect(repository.listServices()[0]).toMatchObject({
      containerName: 'web', dockerImage: 'nginx:1', network: 'bridge', status: 'active',
      ports: [{ hostPort: 8080, containerPort: 80, protocol: 'tcp' }],
      paths: [{ hostPath: '/srv/web', containerPath: '/config', purpose: 'Configuration' }],
      observation: { source: 'sync', containerPresent: true, ports: 'observed', mounts: 'bind', network: 'observed' },
    })
    expect(repository.inventoryRevision()).toBe(1)

    const second = await synced.syncNow()
    expect(second.summary).toMatchObject({ createdHosts: 0, createdServices: 0, updatedServices: 0, unchangedServices: 1 })
    expect(repository.listHosts()).toHaveLength(1)
    expect(repository.listServices()).toHaveLength(1)
    expect(repository.inventoryRevision()).toBe(1)
    synced.stop()
  })

  it('keeps identity stable across container recreation and updates owned fields', async () => {
    const { repository } = fixture()
    let current = [container()]
    const synced = service(repository, client(async () => current))

    await synced.syncNow()
    const original = repository.listServices()[0]
    current = [container({ id: 'container-recreated', image: 'nginx:2' })]
    const second = await synced.syncNow()

    const services = repository.listServices()
    expect(services).toHaveLength(1)
    expect(services[0].id).toBe(original.id)
    expect(services[0].dockerImage).toBe('nginx:2')
    expect(services[0].revision).toBe(2)
    expect(second.summary).toMatchObject({ createdServices: 0, updatedServices: 1 })
    expect(repository.portainerSyncRecords(origin)[0].containerId).toBe('container-recreated')
    synced.stop()
  })

  it('preserves fields a user changed after the observed value', async () => {
    const { repository } = fixture()
    let current = [container()]
    const synced = service(repository, client(async () => current))
    await synced.syncNow()
    const observed = repository.listServices()[0]
    const { revision, ...record } = observed
    repository.updateService({ ...record, dockerImage: 'manual:1', applicationUrl: 'http://manual' }, revision)

    current = [container({ id: 'container-2', image: 'nginx:2' })]
    const status = await synced.syncNow()
    const updated = repository.listServices()[0]
    expect(updated.dockerImage).toBe('manual:1')
    expect(updated.applicationUrl).toBe('http://manual')
    expect(status.summary.manualFieldsPreserved).toBeGreaterThanOrEqual(1)
    synced.stop()
  })

  it('records named volumes and no-mount containers without inventing paths', async () => {
    const { repository } = fixture()
    const synced = service(repository, client(async () => [
      container({ id: 'named', names: ['/named'], mounts: [{ type: 'volume', source: 'cache', destination: '/cache', readWrite: true }] }),
      container({ id: 'bare', names: ['/bare'], mounts: [] }),
    ]))

    const status = await synced.syncNow()
    const named = repository.listServices().find((item) => item.containerName === 'named')!
    const bare = repository.listServices().find((item) => item.containerName === 'bare')!
    expect(named.paths).toEqual([])
    expect(bare.paths).toEqual([])
    expect(named.observation?.mounts).toBe('named-volume')
    expect(bare.observation?.mounts).toBe('none')
    expect(status.summary.namedVolumesSkipped).toBeGreaterThanOrEqual(1)
    synced.stop()
  })

  it('excludes secret mounts from projected paths', async () => {
    const { repository } = fixture()
    const synced = service(repository, client(async () => [container({
      mounts: [
        { type: 'bind', source: '/home/rae/.secrets/portainer-token', destination: '/run/secrets/token', readWrite: false },
        { type: 'bind', source: '/srv/app/config', destination: '/config', readWrite: true },
      ],
    })]))

    const status = await synced.syncNow()
    const created = repository.listServices()[0]
    expect(created.paths).toEqual([expect.objectContaining({ hostPath: '/srv/app/config', containerPath: '/config' })])
    expect(status.summary.secretMountsSkipped).toBe(1)
    synced.stop()
  })

  it('leaves inventory untouched when any environment discovery fails', async () => {
    const { repository } = fixture()
    const previewClient = client(async () => [container()], [
      { id: 1, name: 'OMV', containerEngine: 'docker', publicUrl: origin },
      { id: 2, name: 'Other', containerEngine: 'docker', publicUrl: origin },
    ])
    previewClient.containers = vi.fn(async (environmentId: number) => {
      if (environmentId === 2) throw new Error('Portainer rejected the request')
      return [container()]
    })
    const synced = service(repository, previewClient)

    await expect(synced.syncNow()).rejects.toMatchObject({ code: 'PORTAINER_SYNC_FAILED' })
    expect(repository.listHosts()).toEqual([])
    expect(repository.listServices()).toEqual([])
    expect(repository.inventoryRevision()).toBe(0)
    expect(repository.portainerSyncState(origin)).toMatchObject({ consecutiveFailures: 1 })
    synced.stop()
  })

  it('backs off after repeated failures and resets on success', async () => {
    const { repository } = fixture()
    let now = 1_000
    let healthy = false
    const previewClient = client(async () => { if (!healthy) throw new Error('temporarily unavailable'); return [container()] })
    const synced = service(repository, previewClient, () => now)

    await expect(synced.syncNow()).rejects.toMatchObject({ code: 'PORTAINER_SYNC_FAILED' })
    const first = repository.portainerSyncState(origin)
    now += 1_000
    await expect(synced.syncNow()).rejects.toMatchObject({ code: 'PORTAINER_SYNC_FAILED' })
    const second = repository.portainerSyncState(origin)
    expect(second?.consecutiveFailures).toBe(2)
    expect(Date.parse(second!.nextAttemptAt!) - now).toBeGreaterThan(Date.parse(first!.nextAttemptAt!) - 1_000)

    healthy = true
    now += 10_000
    const status = await synced.syncNow()
    expect(status.consecutiveFailures).toBe(0)
    expect(status.lastError).toBe('')
    expect(status.nextAttemptAt).toBe(new Date(now + 300_000).toISOString())
    synced.stop()
  })

  it('never deletes or retires a service whose container disappears', async () => {
    const { repository } = fixture()
    let current = [container()]
    const synced = service(repository, client(async () => current))
    await synced.syncNow()
    const created = repository.listServices()[0]

    current = []
    const status = await synced.syncNow()
    expect(status.summary.missingContainers).toBe(1)
    const after = repository.listServices()
    expect(after).toHaveLength(1)
    expect(after[0]).toMatchObject({ id: created.id, name: created.name, status: created.status, ports: created.ports, paths: created.paths })
    expect(after[0].observation).toMatchObject({ containerPresent: false, ports: 'unknown', mounts: 'unknown', network: 'unknown' })
    expect(repository.portainerSyncRecords(origin)[0].missingSince).toBeTruthy()
    synced.stop()
  })

  it('persists explicit unknown observations for manual and legacy records', async () => {
    const { repository } = fixture()
    const manual = repository.createService(manualService())
    const legacy = repository.createService(manualService({ id: 'legacy-service', containerName: 'legacy' }))
    const timestamp = '2026-12-15T12:00:00.000Z'
    repository.connection.prepare("INSERT INTO portainer_sources (origin, created_at, last_imported_at) VALUES (?, ?, ?)").run(origin, timestamp, timestamp)
    const sourceId = repository.connection.prepare('SELECT id FROM portainer_sources WHERE origin = ?').pluck().get(origin)
    repository.connection.prepare("INSERT INTO portainer_container_bindings (source_id, environment_id, container_id, service_id, imported_at) VALUES (?, 1, 'legacy-container', ?, ?)").run(sourceId, legacy.id, timestamp)

    const synced = service(repository, client(async () => []))
    await synced.syncNow()

    expect(repository.getService(manual.id)?.observation).toMatchObject({ source: 'manual', containerPresent: false, ports: 'unknown', mounts: 'unknown', network: 'unknown' })
    expect(repository.getService(legacy.id)?.observation).toMatchObject({ source: 'legacy', containerPresent: false, ports: 'unknown', mounts: 'unknown', network: 'unknown' })
    synced.stop()
  })

  it('does not expose the server-side token in status', async () => {
    const { repository } = fixture()
    const synced = service(repository, client(async () => []))
    expect(JSON.stringify(synced.status())).not.toContain('read-only-token')
    synced.stop()
  })

  it('rolls back the whole plan when one entry is stale', () => {
    const { repository } = fixture()
    const timestamp = '2026-12-15T12:00:00.000Z'
    const existing = repository.createService({
      id: 'existing', name: 'Existing', containerName: 'existing', dockerImage: 'app:1', description: '',
      applicationUrl: '', status: 'active', internalUrl: '', ports: [], paths: [], network: '', exposure: 'unknown',
      dependencyIds: [], notes: '', createdAt: timestamp, updatedAt: timestamp,
    })
    const before = repository.inventorySnapshot()
    expect(() => repository.applyPortainerSync({
      origin,
      expectedRevision: before.revision,
      attemptedAt: timestamp,
      nextAttemptAt: timestamp,
      hosts: [],
      services: [
        {
          environmentId: 1, identity: 'new', containerId: 'new-container',
          create: {
            id: 'new', name: 'New', containerName: 'new', dockerImage: 'app:2', description: '',
            applicationUrl: '', status: 'active', internalUrl: '', ports: [], paths: [], network: '',
            exposure: 'unknown', dependencyIds: [], notes: '', createdAt: timestamp, updatedAt: timestamp,
          },
          observed: '{}',
        },
        {
          environmentId: 1, identity: 'existing', containerId: 'existing-container',
          update: { service: { ...existing, notes: 'changed' }, expectedRevision: existing.revision + 5 },
          observed: '{}',
        },
      ],
      observations: [],
      missing: [],
      summary: {},
    })).toThrow()
    expect(repository.inventorySnapshot()).toEqual(before)
  })
})
