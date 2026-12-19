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

const targetA = { id: 'alpha', name: 'Docker alpha', url: 'https://docker-a.example' }
const targetB = { id: 'beta', name: 'Docker beta', url: 'https://docker-b.example' }

function fixture() {
  const database = openDatabase(':memory:')
  databases.push(database)
  const repository = new SqliteInventoryRepository(database.connection)
  return { database, repository }
}

function container(overrides: Partial<DockerContainer> = {}): DockerContainer {
  return { id: 'container-1', names: ['/web'], image: 'nginx:1', state: 'running', ports: [], mounts: [], networks: ['bridge'], ...overrides }
}

function client(containers: () => Promise<DockerContainer[]>, publicUrl = targetA.url, name = targetA.name): PreviewClient {
  return {
    environments: vi.fn(async () => [{ id: 1, name, containerEngine: 'docker', publicUrl }]),
    info: vi.fn(async () => ({ name, operatingSystem: 'Linux', osType: 'linux', architecture: 'amd64' })),
    version: vi.fn(async () => ({ version: '28.0.0', apiVersion: '1.48' })),
    containers: vi.fn(containers),
  }
}

function docker(repository: SqliteInventoryRepository, previewClient: PreviewClient, target = targetA, now: () => number = () => 1_000) {
  return new DockerSyncService(target, previewClient, repository, { now, intervalMs: 300_000, baseBackoffMs: 1_000, maxBackoffMs: 8_000 })
}

function portainer(repository: SqliteInventoryRepository, previewClient: PreviewClient, now: () => number = () => 1_000) {
  return new PortainerSyncService(previewClient, 'read-only-token', repository, 'https://portainer.example', { now, intervalMs: 300_000 })
}

describe('DockerSyncService', () => {
  it('is opt-in per target and reconciles under its own origin', async () => {
    const { repository } = fixture()
    const synced = docker(repository, client(async () => [container({
      ports: [{ privatePort: 80, publicPort: 8080, type: 'tcp', ip: '0.0.0.0' }],
      mounts: [{ type: 'bind', source: '/srv/web', destination: '/config', readWrite: true }],
    })]))

    const first = await synced.syncNow()
    expect(first.summary).toMatchObject({ createdHosts: 1, createdServices: 1 })
    expect(repository.listServices()).toHaveLength(1)
    expect(repository.portainerSyncRecords(dockerSyncOrigin('alpha'))).toHaveLength(1)

    const second = await synced.syncNow()
    expect(second.summary).toMatchObject({ createdServices: 0, unchangedServices: 1 })
    expect(repository.inventoryRevision()).toBe(1)
    synced.stop()
  })

  it('keeps disjoint Docker targets from erasing each other observations', async () => {
    const { repository } = fixture()
    let clock = 1_000
    const now = () => clock
    const alpha = docker(repository, client(async () => [container({ id: 'alpha-container', names: ['/alpha'] })], targetA.url, targetA.name), targetA, now)
    const beta = docker(repository, client(async () => [container({ id: 'beta-container', names: ['/beta'] })], targetB.url, targetB.name), targetB, now)

    clock = 1_000
    await alpha.syncNow()
    const alphaId = repository.listServices().find((item) => item.containerName === 'alpha')!.id
    expect(repository.listServices().find((item) => item.id === alphaId)!.observation).toMatchObject({ containerPresent: true })

    clock = 2_000
    await beta.syncNow()
    // beta's final absence pass must not write over alpha's positive evidence.
    expect(repository.listServices().find((item) => item.id === alphaId)!.observation).toMatchObject({ containerPresent: true })
    expect(repository.listServices().find((item) => item.containerName === 'beta')!.observation).toMatchObject({ containerPresent: true })

    clock = 3_000
    await alpha.syncNow()
    expect(repository.listServices().find((item) => item.id === alphaId)!.observation).toMatchObject({ containerPresent: true })
    expect(repository.listServices()).toHaveLength(2)
    alpha.stop()
    beta.stop()
  })

  it('alternates overlapping Docker and Portainer sources without fighting over fields', async () => {
    const { repository } = fixture()
    let clock = 1_000
    const now = () => clock
    let image = 'nginx:1'
    const shared = () => [container({ id: 'shared-container', names: ['/shared'], image })]
    const fromPortainer = portainer(repository, client(shared), now)
    const fromDocker = docker(repository, client(shared), targetA, now)

    await fromPortainer.syncNow()
    const serviceId = repository.listServices()[0].id
    expect(repository.listServices()).toHaveLength(1)

    clock = 2_000
    image = 'nginx:2'
    await fromDocker.syncNow()
    expect(repository.listServices()[0]).toMatchObject({ id: serviceId, dockerImage: 'nginx:2' })
    expect(repository.listServices()[0].observation).toMatchObject({ containerPresent: true })

    clock = 3_000
    image = 'nginx:3'
    await fromPortainer.syncNow()
    expect(repository.listServices()[0]).toMatchObject({ id: serviceId, dockerImage: 'nginx:3' })

    // A manual edit is preserved by whichever source observes next.
    const current = repository.listServices()[0]
    const { revision, ...record } = current
    repository.updateService({ ...record, dockerImage: 'manual:1' }, revision)
    clock = 4_000
    image = 'nginx:4'
    await fromDocker.syncNow()
    expect(repository.listServices()[0]).toMatchObject({ id: serviceId, dockerImage: 'manual:1' })

    fromPortainer.stop()
    fromDocker.stop()
  })

  it('does not erase evidence when a source disappears but another still holds the service', async () => {
    const { repository } = fixture()
    let clock = 1_000
    const now = () => clock
    let alphaContainers = [container({ id: 'shared-container', names: ['/shared'] })]
    const alpha = docker(repository, client(async () => alphaContainers, targetA.url, targetA.name), targetA, now)
    // A second source for the same verified host (Portainer-style origin).
    const watcher = portainer(repository, client(async () => [container({ id: 'shared-container', names: ['/shared'] })], targetA.url, targetA.name), now)

    await alpha.syncNow()
    const serviceId = repository.listServices()[0].id
    clock = 2_000
    await watcher.syncNow()
    expect(repository.listServices()).toHaveLength(1)

    alphaContainers = []
    clock = 3_000
    await alpha.syncNow()
    // The other source observed more recently, so alpha must not downgrade it.
    expect(repository.listServices().find((item) => item.id === serviceId)!.observation).toMatchObject({ containerPresent: true })
    alpha.stop()
    watcher.stop()
  })

  it('keeps inventory and observations unchanged on failure and resumes backoff after restart', async () => {
    const { repository } = fixture()
    let fail = false
    const previewClient = client(async () => {
      if (fail) throw new Error('discovery failed')
      return [container()]
    })
    const synced = docker(repository, previewClient)
    await synced.syncNow()
    const beforeServices = repository.listServices()
    const beforeObservation = beforeServices[0].observation

    fail = true
    await expect(synced.syncNow()).rejects.toMatchObject({ code: 'DOCKER_SYNC_FAILED' })
    expect(repository.listServices()).toEqual(beforeServices)
    expect(repository.listServices()[0].observation).toEqual(beforeObservation)
    expect(repository.portainerSyncState(dockerSyncOrigin('alpha'))).toMatchObject({ consecutiveFailures: 1 })

    // A fresh instance (restart) must read the persisted failure state, not reset it.
    const restarted = docker(repository, previewClient)
    const status = restarted.status()
    expect(status.consecutiveFailures).toBe(1)
    expect(status.backoffMs).toBe(1_000)
    expect(status.nextAttemptAt).toBeTruthy()

    fail = false
    const recovered = await restarted.syncNow()
    expect(recovered.consecutiveFailures).toBe(0)
    synced.stop()
    restarted.stop()
  })

  it('fails closed when sources disagree about a container identity', async () => {
    const { database, repository } = fixture()
    const first = docker(repository, client(async () => [container({ id: 'conflict-container', names: ['/one'] })]), targetA)
    await first.syncNow()
    const second = docker(repository, client(async () => [container({ id: 'other-container', names: ['/two'] })], targetB.url, targetB.name), targetB)
    await second.syncNow()
    expect(repository.listServices()).toHaveLength(2)

    const [one, two] = repository.listServices()
    const pointAtSameContainer = database.connection.prepare(`
      UPDATE portainer_sync_services SET container_id = 'conflict-container', service_id = ?
      WHERE origin = ? AND identity = ?
    `)
    pointAtSameContainer.run(one.id, dockerSyncOrigin('alpha'), 'one')
    pointAtSameContainer.run(two.id, dockerSyncOrigin('beta'), 'two')

    const third = docker(repository, client(async () => [container({ id: 'conflict-container', names: ['/three'] })]), { id: 'gamma', name: 'Docker gamma', url: 'https://docker-c.example' })
    const status = await third.syncNow()
    expect(status.summary.conflicts).toBeGreaterThanOrEqual(1)
    expect(repository.listServices()).toHaveLength(2)
    first.stop(); second.stop(); third.stop()
  })

  it('keeps same container names on distinct hosts separate and fails closed on ambiguity', async () => {
    const { repository } = fixture()
    const alpha = docker(repository, client(async () => [container({ id: 'alpha-web', names: ['/web'] })], targetA.url, targetA.name), targetA)
    await alpha.syncNow()
    const beta = docker(repository, client(async () => [container({ id: 'beta-web', names: ['/web'] })], targetB.url, targetB.name), targetB)
    const status = await beta.syncNow()
    expect(repository.listServices()).toHaveLength(1)
    expect(status.summary.conflicts).toBeGreaterThanOrEqual(1)
    alpha.stop(); beta.stop()
  })

  it('re-keys a renamed container and updates a recreated one without stale missing records', async () => {
    const { repository } = fixture()
    let clock = 1_000
    let current = [container({ id: 'container-1', names: ['/web'] })]
    const synced = docker(repository, client(async () => current), targetA, () => clock)
    await synced.syncNow()
    const serviceId = repository.listServices()[0].id

    clock = 2_000
    current = [container({ id: 'container-1', names: ['/renamed'] })]
    await synced.syncNow()
    expect(repository.listServices()).toHaveLength(1)
    expect(repository.portainerSyncRecords(dockerSyncOrigin('alpha')).map((item) => item.identity)).toEqual(['renamed'])
    expect(repository.portainerSyncRecords(dockerSyncOrigin('alpha'))[0].missingSince).toBeUndefined()

    clock = 3_000
    current = [container({ id: 'container-recreated', names: ['/renamed'], image: 'nginx:2' })]
    await synced.syncNow()
    expect(repository.listServices()).toHaveLength(1)
    expect(repository.listServices()[0]).toMatchObject({ id: serviceId, dockerImage: 'nginx:2' })
    const records = repository.portainerSyncRecords(dockerSyncOrigin('alpha'))
    expect(records).toHaveLength(1)
    expect(records[0]).toMatchObject({ identity: 'renamed', containerId: 'container-recreated' })
    expect(records[0].missingSince).toBeUndefined()
    synced.stop()
  })

  it('skips sensitive mounts and named volumes', async () => {
    const { repository } = fixture()
    const synced = docker(repository, client(async () => [container({
      mounts: [
        { type: 'bind', source: '/srv/private/credentials', destination: '/run/secrets', readWrite: false },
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
      dockerTargets: [targetA],
      dockerSyncEnabled: true,
      dockerSyncIntervalMs: 60_000,
      dockerFetcher: fetcher,
    })
    try {
      const status = await app.inject({ method: 'GET', url: '/api/v1/docker/sync/status' })
      expect(status.statusCode).toBe(200)
      expect(status.json().data).toMatchObject({ enabled: true, targets: [{ id: 'alpha', name: 'Docker alpha' }] })

      const trigger = await app.inject({ method: 'POST', url: '/api/v1/docker/sync', payload: { targetId: 'alpha' } })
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
