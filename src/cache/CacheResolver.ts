import { CacheableOptions } from "../model/CacheableOptions"
import { CacheProvider, InMemoryCacheProvider } from "./providers"
import { RedisCacheProvider } from "./providers/RedisCacheProvider"
import { CacheProviders } from "../model/CacheProviders"
import { currentEnv } from "../util/CurrentEnv"
import { QueryPredicateFunctionTransform } from "../query/QueryPredicateFunctionTransform"
import { isDebug } from "../util/IsDebug"

export class CacheResolver {

    private static instance: CacheResolver = new CacheResolver

    private repositorys: Map<string, CacheableOptions> = new Map

    private providersImplMap: Map<string, any> = new Map

    private cacheProvider: CacheProvider

    private constructor() {
        this.providersImplMap.set(CacheProviders.LOCAL, InMemoryCacheProvider)
        this.providersImplMap.set(CacheProviders.REDIS, RedisCacheProvider)
    }

    static getInstance(): CacheResolver {
        return this.instance
    }

    addRepository(repository: string, option?: CacheableOptions) {
        const options = option || new CacheableOptions
        const implementation = options.cacheProvider || CacheProviders.LOCAL
        const providerImpl = this.providersImplMap.get(implementation)
        this.cacheProvider = new providerImpl()
        this.repositorys.set(repository, options)
    }

    private buildKey(namespace: string, methodSignature: string, ...paramValue: any[]) {
        return `${namespace}:${methodSignature}:${paramValue.join(',')}`
    }

    public buildRepositoryKey(repositoryClassName: string) {
        return `${currentEnv}:${repositoryClassName}`
    }

    /**
     * Must be called before reading the database and passed to cacheResult: if the cache is revoked
     * during the read, the old value is stored in the old namespace, which is never read again.
     */
    async getNamespace(repositoryClassName: string): Promise<string | null> {
        if (!this.repositorys.get(repositoryClassName)) {
            return null
        }

        return this.cacheProvider.getNamespace(this.buildRepositoryKey(repositoryClassName))
    }

    async getCacheResult(namespace: string | null, methodSignature: string, ...paramValue: any[]): Promise<any | null | any[]> {
        if (!namespace) {
            return null
        }

        const key = this.buildKey(namespace, methodSignature, paramValue)
        return this.cacheProvider.getCacheResult(key)
    }

    async revokeCacheFromRepository(repositoryClassName: string) {
        const key = this.buildRepositoryKey(repositoryClassName)

        if (!this.repositorys.get(repositoryClassName)) {
            return
        }

        if (isDebug) {
            console.debug('[DEBUG] Caching >', `Revoking: ${key}`)
        }
        await this.cacheProvider.revokeNamespace(key)

        // REVOGAR CACHE DO ARCHIVE PARA A MESMA COLLECTION
        await this.revokeArchiveCacheForRepository(repositoryClassName)
    }

    async cacheResult(repositoryClassName: string, namespace: string | null, methodSignature: string, valueToCache: any, ...paramValue: any[]): Promise<boolean> {
        const option: CacheableOptions | undefined = this.repositorys.get(repositoryClassName)

        if (option && namespace) {
            const excludesMethod = Array.isArray(option?.excludesMethods) && option?.excludesMethods?.find(me => me == methodSignature)
            const notIncludeOnlyMethod = Array.isArray(option?.includeOnlyMethods) && option?.includeOnlyMethods?.length > 0 && option?.includeOnlyMethods?.find(me => me == methodSignature) == undefined
            const notContainResult = option?.cacheOnlyContainResults ? ((Array.isArray(valueToCache) && valueToCache.length == 0) || !valueToCache) : false

            if (excludesMethod || notIncludeOnlyMethod || notContainResult) {
                return false
            }

            const key = this.buildKey(namespace, methodSignature, paramValue)
            await this.cacheProvider.saveCacheResult(key, valueToCache, option.cacheExpiresInSeconds)

            return true
        }

        return false
    }

    // Revoga todo o namespace do archive: apagar por collection/doc exigiria varrer as chaves
    async revokeArchiveCache(_collectionName?: string, _docId?: string): Promise<void> {
        const repositoryKey = this.buildRepositoryKey('ArchiveService')
        
        if (!this.repositorys.get('ArchiveService')) {
            return
        }
    
        await this.cacheProvider.revokeNamespace(repositoryKey)
    }

    private async revokeArchiveCacheForRepository(repositoryClassName: string): Promise<void> {
        // Verificar se ArchiveService está registrado
        if (!this.repositorys.get('ArchiveService')) {
            return
        }
    
        // Obter a collection do repositório que está sendo revogado
        const repositoryOptions = QueryPredicateFunctionTransform.classConfig.get(repositoryClassName)
        if (!repositoryOptions || !repositoryOptions.collection) {
            return
        }
    
        await this.revokeArchiveCache()
    }
}