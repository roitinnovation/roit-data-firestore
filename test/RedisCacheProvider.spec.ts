import { CacheResolver } from "../src/cache/CacheResolver";
import { RedisCacheProvider } from "../src/cache/providers/RedisCacheProvider";
import { CacheProviders } from "../src/model/CacheProviders";
import { QueryPredicateFunctionTransform } from "../src/query/QueryPredicateFunctionTransform";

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

describe('Redis cache by version', () => {
    const resolver = CacheResolver.getInstance()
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
        await resolver.cacheResult('User', 'findAll', ['old'], 'Any')
        await resolver.cacheResult('UserX', 'findAll', ['x'], 'Any')
        expect(await resolver.getCacheResult('User', 'findAll', 'Any')).toEqual(['old'])

        set.mockClear()
        await resolver.revokeCacheFromRepository('User')

        expect(set).toHaveBeenCalledTimes(1)
        expect(del).not.toHaveBeenCalled()
        expect(await resolver.getCacheResult('User', 'findAll', 'Any')).toBeNull()
        expect(await resolver.getCacheResult('UserX', 'findAll', 'Any')).toEqual(['x'])
    })

    it('never returns an old value when the version key is removed externally', async () => {
        await resolver.cacheResult('User', 'findAll', ['old'], 'Any')
        await client.del(`${resolver.buildRepositoryKey('User')}:__version`)

        expect(await resolver.getCacheResult('User', 'findAll', 'Any')).toBeNull()
        await resolver.cacheResult('User', 'findById', 'new', '1')
        expect(await resolver.getCacheResult('User', 'findAll', 'Any')).toBeNull()
    })

    it('uses the default ttl only when the repository has none', async () => {
        await resolver.cacheResult('User', 'ttl', 1, 'a')
        expect(set.mock.calls.pop()[2]).toEqual({ EX: 86400 })
        await resolver.cacheResult('UserX', 'ttl', 1, 'a')
        expect(set.mock.calls.pop()[2]).toEqual({ EX: 600 })
    })

    it.each([21, 42])('stores a %i MB value with a short ttl', async (megabytes) => {
        const value = 'a'.repeat(megabytes * 1024 * 1024)
        await resolver.cacheResult('User', 'big', value, 'a')
        expect(set.mock.calls.pop()[2]).toEqual({ EX: 300 })
        expect((await resolver.getCacheResult('User', 'big', 'a')) === value).toBe(true)
    })

    it('keeps an explicit ttl shorter than the large value ttl', async () => {
        resolver.addRepository('Short', { cacheProvider: CacheProviders.REDIS, cacheExpiresInSeconds: 30 })
        connect()
        await resolver.cacheResult('Short', 'big', 'a'.repeat(6 * 1024 * 1024), 'a')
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
            await expect(resolver.getCacheResult('User', 'findAll', 'Any')).resolves.toBeNull()
            get.mockRejectedValueOnce(new Error(message))
            await expect(resolver.cacheResult('User', 'findAll', ['a'], 'Any')).resolves.toBe(false)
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
            await resolver.cacheResult('ArchiveService', 'getArchivedDocument', { id: '1' }, 'archived_users_1')
            expect(await resolver.getCacheResult('ArchiveService', 'getArchivedDocument', 'archived_users_1')).toEqual({ id: '1' })

            set.mockClear()
            await resolver.revokeCacheFromRepository('User')

            expect(set.mock.calls.map(([key]) => key)).toEqual([versionKey('User'), versionKey('ArchiveService')])
            expect(del).not.toHaveBeenCalled()
            expect(await resolver.getCacheResult('ArchiveService', 'getArchivedDocument', 'archived_users_1')).toBeNull()
        })

        it('does nothing when ArchiveService is not registered', async () => {
            await resolver.revokeCacheFromRepository('User')
            await resolver.revokeArchiveCache('users', '1')

            expect(set.mock.calls.map(([key]) => key)).toEqual([versionKey('User')])
        })
    })
})
