// @vitest-environment node
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { DockerContainer, PreviewClient } from './portainer.js'
import { PortainerSyncService } from './portainer-sync.js'
import { DockerSyncService, dockerSyncOrigin } from './docker-sync.js'
import { buildApp } from './app.js'
import { openDatabase, type StackMapDatabase } from './database.js'
import { SqliteInventoryRepository } from './repository.js'

const databases: StackMapDatabase[] = []
afterEach(() => { for (const database of databases.splice(0)) database.checkpointAndClose() })

const target = { id: 'lab', name: 'Docker lab', url: 'https://docker.example' }

function fixture() {
  const database = openDatabase(':memory:')
  databases.push(database)
  const repository = new SqliteInventoryRepository(database.connection)
  return { database, repository }
}

function container(overrides: Partial<DockerContainer> = {}): DockerContainer {
  return { id: 'container-1', names: ['/web'], image: 'nginx:1', state: 'running', ports: [], mounts: [], networks: ['bridge'], ...overrides }
}

function client(containers: () => Promise<DockerContainer[]>, environments: Array<{ id: number; name: string; containerEngine: string; publicUrl: string }> = [{ id: 1, name: 'Docker lab', containerEngine: 'docker', publicUrl: target.url }]): PreviewClient {
  return {
    environments: vi.fn(async () => environments),
    info: vi.fn(async () => ({ name: 'Docker lab', operatingSystem: 'Linux', osType: 'linux', architecture: 'amd64' })),
    version: vi.fn(async () => ({ version: '28.0.0', apiVersion: '1.48' })),
    containers: vi.fn(containers),
  }
}

function service(repository: SqliteInventoryRepository, previewClient: PreviewClient, now: () => number = () => 1_000) {
  return new DockerSyncService(target, previewClient, repository, { now, intervalMs: 300_000, baseBackoffMs: 1_000, maxBackoffMs: 8_000 })
}

describe('DockerSyncService', () => {
  it('is opt-in per target and reconciles under its own origin', async () => {
    const { repository } = fixture()
    const synced = service(repository, client(async () => [container({
      ports: [{ privatePort: 80, publicPort: 8080, type: 'tcp', ip: '0.0.0.0' }],
      mounts: [{ type: 'bind', source: '/srv/web', destination: '/config', readWrite: true }],
    })]))

    const first = await synced.syncNow()
    expect(first.summary).toMatchObject({ createdHosts: 1, createdServices: 1 })
    expect(repository.listServices()).toHaveLength(1)
    expect(repository.portainerSyncRecords(dockerSyncOrigin('lab'))).toHaveLength(1)

    const second = await synced.syncNow()
    expect(second.summary).toMatchObject({ createdServices: 0, unchangedServices: 1 })
    expect(repository.inventoryRevision()).toBe(1)
    synced.stop()
  })

  it('resolves one service across Docker and Portainer sources by container id', async () => {
    const { repository } = fixture()
    const portainer = new PortainerSyncService(
      client(async () => [container({ id: 'shared-container', names: ['/original-name'] })]),
      'token',
      repository,
      'https://portainer.example',
      { now: () => 1_000, intervalMs: 300_000 },
    )
    await portainer.syncNow()
    const original = repository.listServices()[0]
    expect(repository.listServices()).toHaveLength(1)

    const docker = service(repository, client(async () => [container({ id: 'shared-container', names: ['/renamed-container'], image: 'nginx:2' })]))
    const status = await docker.syncNow()

    const services = repository.listServices()
    expect(services).toHaveLength(1)
    expect(services[0].id).toBe(original.id)
    expect(status.summary).toMatchObject({ createdServices: 0 })
    portainer.stop()
    docker.stop()
  })

  it('keeps inventory unchanged on failure and backs off', async () => {
    const { repository } = fixture()
    let fail = false
    const synced = service(repository, client(async () => {
      if (fail) throw new Error('discovery failed')
      return [container()]
    }))
    await synced.syncNow()
    const before = repository.listServices()

    fail = true
    await expect(synced.syncNow()).rejects.toMatchObject({ code: 'DOCKER_SYNC_FAILED' })
    expect(repository.listServices()).toEqual(before)
    expect(repository.portainerSyncState(dockerSyncOrigin('lab'))).toMatchObject({ consecutiveFailures: 1 })
    const status = synced.status()
    expect(status.consecutiveFailures).toBe(1)
    expect(status.backoffMs).toBe(1_000)
    expect(status.nextAttemptAt).toBeTruthy()
    synced.stop()
  })

  it('preserves manual fields and retains missing containers without retiring', async () => {
    const { repository } = fixture()
    let current = [container()]
    const synced = service(repository, client(async () => current))
    await synced.syncNow()
    const observed = repository.listServices()[0]
    const { revision, ...record } = observed
    repository.updateService({ ...record, dockerImage: 'manual:1' }, revision)

    current = []
    const status = await synced.syncNow()
    const retained = repository.listServices()
    expect(retained).toHaveLength(1)
    expect(retained[0].dockerImage).toBe('manual:1')
    expect(retained[0].status).not.toBe('retired')
    expect(status.summary.missingContainers).toBe(1)
    synced.stop()
  })

  it('skips sensitive mounts and named volumes', async () => {
    const { repository } = fixture()
    const synced = service(repository, client(async () => [container({
      mounts: [
        { type: 'bind', source: '/home/rae/.secrets', destination: '/run/secrets', readWrite: false },
        { type: 'volume', source: 'data', destination: '/data', readWrite: true },
      ],
    })]))
    const status = await synced.syncNow()
    expect(repository.listServices()[0].paths).toEqual([])
    expect(status.summary.secretMountsSkipped).toBe(1)
    expect(status.summary.namedVolumesSkipped).toBe(1)
    synced.stop()
  })
})

describe('Docker sync API', () => {
  it('reports per-target status and triggers a synthetic sync end to end', async () => {
    const database = openDatabase(':memory:')
    const fetcher = vi.fn(async (input: string) => {
      if (input.endsWith('/info')) return new Response(JSON.stringify({ Name: 'Docker lab', OperatingSystem: 'Linux', OSType: 'linux', Architecture: 'amd64' }), { headers: { 'content-type': 'application/json' } })
      if (input.endsWith('/version')) return new Response(JSON.stringify({ Version: '28.0.0', ApiVersion: '1.48' }), { headers: { 'content-type': 'application/json' } })
      return new Response(JSON.stringify([{ Id: 'container-1', Names: ['/web'], Image: 'nginx:1', State: 'running', Ports: [], Mounts: [], NetworkSettings: { Networks: { bridge: {} } } }]), { headers: { 'content-type': 'application/json' } })
    })
    const app = await buildApp({
      database,
      staticRoot: path.join(process.cwd(), '.no-static'),
      dockerTargets: [target],
      dockerSyncEnabled: true,
      dockerSyncIntervalMs: 60_000,
      dockerFetcher: fetcher,
    })
    try {
      const status = await app.inject({ method: 'GET', url: '/api/v1/docker/sync/status' })
      expect(status.statusCode).toBe(200)
      expect(status.json().data).toMatchObject({ enabled: true, targets: [{ id: 'lab', name: 'Docker lab' }] })

      const trigger = await app.inject({ method: 'POST', url: '/api/v1/docker/sync', payload: { targetId: 'lab' } })
      expect(trigger.statusCode).toBe(200)
      expect(trigger.json().data.summary).toMatchObject({ createdServices: 1 })

      const services = await app.inject({ method: 'GET', url: '/api/v1/services' })
      expect(services.json().data).toHaveLength(1)

      const invalid = await app.inject({ method: 'POST', url: '/api/v1/docker/sync', payload: { targetId: 'unknown' } })
      expect(invalid.statusCode).toBe(400)
      expect(invalid.json().error.code).toBe('DOCKER_TARGET_INVALID')
    } finally {
      await app.close()
    }
  })
})
