import { CacheProvider } from "./CacheProvider";
import { PlatformTools } from "../../platform/PlatformTools";
import { timeout as promiseTimeout } from "promise-timeout";
import { isDebug } from "../../util/IsDebug";
import { v4 as uuid } from "uuid";

const REDIS_TIMEOUT =
    process.env.FIRESTORE_CACHE_TIMEOUT as unknown as number || 2000
const REDIS_RECONNECT: number =
    process.env.FIRESTORE_CACHE_RECONNECTINSECONDSAFTERTIMEOUT as unknown as number || 30
const DEFAULT_TTL_IN_SECONDS = 24 * 60 * 60
const LARGE_VALUE_BYTES = 5 * 1024 * 1024
const LARGE_VALUE_TTL_IN_SECONDS = 5 * 60

export class RedisCacheProvider implements CacheProvider {

    /**
     * Redis module instance loaded dynamically.
     */
    private redis: any

    /**
     * Connected redis client.
     */
    private client: any

    private isRedisReady = false;

    constructor() {
        if (!this.redis) {
            const url = process.env.FIRESTORE_CACHE_REDISURL

            if (!url) {
                console.error(`[ERROR] Redis Caching > environtment variable "firestore.cache.redisUrl" was not found!`)
                return
            }

            if (process.env.JEST_WORKER_ID !== undefined) {
                return
            }

            this.redis = this.loadRedis()

            this.client = this.redis.createClient({ url })

            this.client.on('error', (err: any) => {
                this.isRedisReady = false
                if (isDebug) {
                    console.warn('[WARN] Redis error', err)
                }
            });

            this.client.on('ready', () => {
                this.isRedisReady = true
                if (isDebug) {
                    console.log('[DEBUG] Redis Caching > Redis is ready')
                }
            })

            this.client.connect()
        }
    }

    private handleTimeoutError(error: Error) {
        if (error.message === 'Timeout' && this.isRedisReady) {
            console.log('Setting isRedisReady as false')
            this.isRedisReady = false;
            // Stop everything for a while to unburden Redis
            setTimeout(() => {
                console.log('Setting isRedisReady as true')
                this.isRedisReady = true;
            }, REDIS_RECONNECT * 1000)
        }
    }

    private buildVersionKey(repositoryKey: string) {
        return `${repositoryKey}:__version`
    }

    /**
     * The version is a uuid (not a counter): if the key is removed externally, an old version is never reused.
     */
    async getNamespace(repositoryKey: string, createIfMissing: boolean): Promise<string | null> {
        try {
            if (this.isRedisReady) {
                const versionKey = this.buildVersionKey(repositoryKey)
                let version = await promiseTimeout(this.client.get(versionKey), REDIS_TIMEOUT)

                if (!version && createIfMissing) {
                    version = uuid()
                    await promiseTimeout(this.client.set(versionKey, version), REDIS_TIMEOUT)
                }

                return version ? `${repositoryKey}:${version}` : null
            }
        } catch (error) {
            this.handleTimeoutError(error)
            console.log(`[DEBUG] Redis Caching > Error when getting cache version: ${repositoryKey}, error: ${error}`)
        }
        return null
    }

    async revokeNamespace(repositoryKey: string): Promise<void> {
        try {
            if (this.isRedisReady) {
                await promiseTimeout(this.client.set(this.buildVersionKey(repositoryKey), uuid()), REDIS_TIMEOUT)
            }
        } catch (error) {
            this.handleTimeoutError(error)
            console.log(`[DEBUG] Redis Caching > Error when revoking cache: ${repositoryKey}, error: ${error}`)
        }
    }

    async getCacheResult(key: string): Promise<any | null> {
        try {
            if (this.isRedisReady) {
                const result: string = await promiseTimeout(this.client.get(key), REDIS_TIMEOUT)
        
                if (isDebug) {
                    if (result) {
                        console.debug('[DEBUG] Redis Caching >', `Return value in cache from key: ${key}`)
                    } else {
                        console.log("[DEBUG] Redis Caching > ", `Key [${key}] is not found in the cache`)
                    }
                }
        
                if (result) {
                    return JSON.parse(result)
                }

                return null
            }            
        } catch (error) {
            this.handleTimeoutError(error)
            console.log(`[DEBUG] Redis Caching > Error when getting key from redis. ${key}`, { error })
            return null
        }
    }

    async saveCacheResult(key: string, valueToCache: any, ttl: number | undefined): Promise<void> {
        if (this.isRedisReady) {
            try {
                const value = JSON.stringify(valueToCache)
                let expiresInSeconds = ttl || DEFAULT_TTL_IN_SECONDS

                // Old versions stay in Redis until they expire: large values must expire quickly
                if (Buffer.byteLength(value) > LARGE_VALUE_BYTES) {
                    expiresInSeconds = Math.min(expiresInSeconds, LARGE_VALUE_TTL_IN_SECONDS)
                }

                await promiseTimeout(this.client.set(key, value, {
                    EX: expiresInSeconds
                }), REDIS_TIMEOUT)     
                if (isDebug) {
                    console.debug('[DEBUG] Redis Caching >', `Storage cache from key: ${key}`)
                }
            } catch (error) {
                this.handleTimeoutError(error)                
                console.log(`[DEBUG] Redis Caching > Error when saving cache. Key: ${key}, error: ${error}`)
            }            
        }
    }

    async delete(key: string): Promise<void> {
        try {
            if (this.isRedisReady) {
                await promiseTimeout(this.client.del(key), REDIS_TIMEOUT)
            }            
        } catch (error) {
            this.handleTimeoutError(error)
            console.log(`[DEBUG] Redis Caching > Error when deleting key from redis. ${key}`)
        }
    }

    private loadRedis(): any {
        try {
            return PlatformTools.load("redis")
        } catch (e) {
            throw new Error(
                `Cannot use cache because redis is not installed. Please run "npm i redis@4.0.6 --save-exact".`,
            )
        }
    }
}