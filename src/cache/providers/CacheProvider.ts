
export interface CacheProvider {
    getCacheResult(key: string): Promise<any | null | any[]>
    getNamespace(repositoryKey: string, createIfMissing: boolean): Promise<string | null>
    revokeNamespace(repositoryKey: string): Promise<void>
    saveCacheResult(key: string, valueToCache: any, ttl: number | undefined): Promise<void>
    delete(key: string): Promise<void>
}