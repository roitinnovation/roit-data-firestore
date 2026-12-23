import { CacheResolver } from "../src/cache/CacheResolver";
import { RedisCacheProvider } from "../src/cache/providers/RedisCacheProvider";
import { BaseRepository } from "../src/config/BaseRepository";
import { FirestoreInstance } from "../src/config/FirestoreInstance";
import { Cacheable } from "../src/decorators/Cacheable";
import { Query } from "../src/decorators/Query";
import { Repository } from "../src/decorators/Repository";
import { CacheProviders } from "../src/model/CacheProviders";
import { QueryPredicateFunctionTransform } from "../src/query/QueryPredicateFunctionTransform";
import { User } from "./example/model/User";

// Client em memória por padrão; com REDIS_TEST_URL (somente localhost) usa um Redis real.
const url = process.env.REDIS_TEST_URL
if (url && !['localhost', '127.0.0.1'].includes(new URL(url).hostname)) {
    throw new Error('REDIS_TEST_URL must be localhost')
}

const fakeClient = () => {
    const data = new Map<string, string>()
    return {
        get: async (key: string) => data.get(key) ?? null,
        set: async (key: string, value: string, _options?: any) => { data.set(key, value); return 'OK' },
        del: async (key: string) => Number(data.delete(key)),
    }
}

@Repository({ collection: 'race', validateModel: User })
@Cacheable({ cacheProvider: CacheProviders.REDIS })
class RaceRepository extends BaseRepository<User> {
    @Query()
    findByName: (name: string) => Promise<Array<User>>
}

describe('Redis cache by version', () => {
    const resolver = CacheResolver.getInstance()
    const cacheResult = async (repository: string, method: string, value: any, param: string) =>
        resolver.cacheResult(repository, await resolver.getNamespace(repository), method, value, param)
    const getCacheResult = async (repository: string, method: string, param: string) =>
        resolver.getCacheResult(await resolver.getNamespace(repository), method, param)
    let client: any
    let set: jest.SpyInstance
    let del: jest.SpyInstance

    const connect = () => {
        const provider = (resolver as any).cacheProvider
        provider.client = client
        provider.isRedisReady = true
        return provider as RedisCacheProvider
    }

    beforeAll(async () => {
        process.env.FIRESTORE_CACHE_REDISURL = 'redis://localhost'
        client = url ? require('redis').createClient({ url }) : fakeClient()
        if (url) {
            await client.connect()
        }
    })

    beforeEach(() => {
        jest.restoreAllMocks()
        jest.spyOn(console, 'log').mockImplementation(() => undefined)
        set = jest.spyOn(client, 'set')
        del = jest.spyOn(client, 'del')
        resolver.addRepository('User', { cacheProvider: CacheProviders.REDIS })
        resolver.addRepository('UserX', { cacheProvider: CacheProviders.REDIS, cacheExpiresInSeconds: 600 })
        connect()
    })

    afterAll(async () => {
        if (url) {
            await client.quit()
        }
    })

    it('revokes with a single SET and does not affect repositories with the same prefix', async () => {
        await cacheResult('User', 'findAll', ['old'], 'Any')
        await cacheResult('UserX', 'findAll', ['x'], 'Any')
        expect(await getCacheResult('User', 'findAll', 'Any')).toEqual(['old'])

        set.mockClear()
        await resolver.revokeCacheFromRepository('User')

        expect(set).toHaveBeenCalledTimes(1)
        expect(del).not.toHaveBeenCalled()
        expect(await getCacheResult('User', 'findAll', 'Any')).toBeNull()
        expect(await getCacheResult('UserX', 'findAll', 'Any')).toEqual(['x'])
    })

    it('never returns an old value when the version key is removed externally', async () => {
        await cacheResult('User', 'findAll', ['old'], 'Any')
        await client.del(`${resolver.buildRepositoryKey('User')}:__version`)

        expect(await getCacheResult('User', 'findAll', 'Any')).toBeNull()
        await cacheResult('User', 'findById', 'new', '1')
        expect(await getCacheResult('User', 'findAll', 'Any')).toBeNull()
    })

    it('uses the default ttl only when the repository has none', async () => {
        await cacheResult('User', 'ttl', 1, 'a')
        expect(set.mock.calls.pop()[2]).toEqual({ EX: 86400 })
        await cacheResult('UserX', 'ttl', 1, 'a')
        expect(set.mock.calls.pop()[2]).toEqual({ EX: 600 })
    })

    it.each([21, 42])('stores a %i MB value with a short ttl', async (megabytes) => {
        const value = 'a'.repeat(megabytes * 1024 * 1024)
        await cacheResult('User', 'big', value, 'a')
        expect(set.mock.calls.pop()[2]).toEqual({ EX: 300 })
        expect((await getCacheResult('User', 'big', 'a')) === value).toBe(true)
    })

    it('keeps an explicit ttl shorter than the large value ttl', async () => {
        resolver.addRepository('Short', { cacheProvider: CacheProviders.REDIS, cacheExpiresInSeconds: 30 })
        connect()
        await cacheResult('Short', 'big', 'a'.repeat(6 * 1024 * 1024), 'a')
        expect(set.mock.calls.pop()[2]).toEqual({ EX: 30 })
    })

    it('does not reject when Redis fails or times out on revoke', async () => {
        for (const message of ['Timeout', 'boom']) {
            const provider = connect()
            jest.spyOn(provider as any, 'handleTimeoutError').mockImplementation(() => undefined)
            set.mockRejectedValueOnce(new Error(message))
            await expect(resolver.revokeCacheFromRepository('User')).resolves.toBeUndefined()
        }
    })

    it('does not reject when Redis fails or times out on reading the version', async () => {
        const get = jest.spyOn(client, 'get')
        for (const message of ['Timeout', 'boom']) {
            const provider = connect()
            jest.spyOn(provider as any, 'handleTimeoutError').mockImplementation(() => undefined)
            get.mockRejectedValueOnce(new Error(message))
            await expect(getCacheResult('User', 'findAll', 'Any')).resolves.toBeNull()
            get.mockRejectedValueOnce(new Error(message))
            await expect(cacheResult('User', 'findAll', ['a'], 'Any')).resolves.toBe(false)
        }
    })

    describe('archive', () => {
        const versionKey = (repository: string) => `${resolver.buildRepositoryKey(repository)}:__version`

        beforeEach(() => {
            QueryPredicateFunctionTransform.classConfig.set('User', { collection: 'users' } as any)
        })

        afterEach(() => {
            QueryPredicateFunctionTransform.classConfig.delete('User');
            (resolver as any).repositorys.delete('ArchiveService')
        })

        it('revokes the archive cache when ArchiveService is registered', async () => {
            resolver.addRepository('ArchiveService', { cacheProvider: CacheProviders.REDIS })
            connect()
            await cacheResult('ArchiveService', 'getArchivedDocument', { id: '1' }, 'archived_users_1')
            expect(await getCacheResult('ArchiveService', 'getArchivedDocument', 'archived_users_1')).toEqual({ id: '1' })

            set.mockClear()
            await resolver.revokeCacheFromRepository('User')

            expect(set.mock.calls.map(([key]) => key)).toEqual([versionKey('User'), versionKey('ArchiveService')])
            expect(del).not.toHaveBeenCalled()
            expect(await getCacheResult('ArchiveService', 'getArchivedDocument', 'archived_users_1')).toBeNull()
        })

        it('does nothing when ArchiveService is not registered', async () => {
            await resolver.revokeCacheFromRepository('User')
            await resolver.revokeArchiveCache('users', '1')

            expect(set.mock.calls.map(([key]) => key)).toEqual([versionKey('User')])
        })
    })

    describe('race between read and revoke', () => {
        const repository = new RaceRepository()
        let stored: string
        let afterRead: () => Promise<void>
        let databaseGet: jest.Mock

        const reads: Array<[string, () => Promise<any>]> = [
            ['findAll', () => repository.findAll()],
            ['findById', () => repository.findById('1')],
            ['query method', () => repository.findByName('any')],
            ['manual query', () => repository.query({ query: [{ name: 'any' }] })],
        ]
        const ageOf = (result: any) => [result].flat()[0].age

        const write = async (value: string) => {
            stored = value
            await resolver.revokeCacheFromRepository('RaceRepository')
        }

        beforeEach(async () => {
            stored = 'A'
            afterRead = async () => undefined
            databaseGet = jest.fn(async () => {
                const age = stored
                const doc = { id: '1', data: () => ({ age }) }
                await afterRead()
                return { ...doc, forEach: (callback: any) => callback(doc) }
            })
            const collection: any = { get: databaseGet, doc: () => collection, where: () => collection, limit: () => collection }
            jest.spyOn(FirestoreInstance, 'getInstance').mockReturnValue({ collection: () => collection } as any)
            jest.spyOn((global as any).instances.environmentUtil, 'areWeTesting').mockReturnValue(false)
            await resolver.revokeCacheFromRepository('RaceRepository')
        })

        it.each(reads)('%s does not keep the old value when revoked during the read', async (_name, read) => {
            afterRead = () => write('B')
            expect(ageOf(await read())).toBe('A')

            afterRead = async () => undefined
            expect(ageOf(await read())).toBe('B')
            expect(ageOf(await read())).toBe('B')
            expect(databaseGet).toHaveBeenCalledTimes(2)
        })

        it.each(reads)('%s keeps one namespace per concurrent call', async (_name, read) => {
            let release: () => void = () => undefined
            const blocked = new Promise<void>(resolve => { release = resolve })
            let started: () => void = () => undefined
            const reading = new Promise<void>(resolve => { started = resolve })
            afterRead = () => { started(); return blocked }
            const slow = read()
            await reading

            await write('B')
            afterRead = async () => undefined
            expect(ageOf(await read())).toBe('B')
            release()
            expect(ageOf(await slow)).toBe('A')

            expect(ageOf(await read())).toBe('B')
            expect(databaseGet).toHaveBeenCalledTimes(2)
        })

        it.each(reads)('%s does not store when the version could not be read', async (_name, read) => {
            jest.spyOn(client, 'get').mockRejectedValueOnce(new Error('boom'))
            set.mockClear()

            expect(ageOf(await read())).toBe('A')
            expect(set).not.toHaveBeenCalled()
        })
    })
})
