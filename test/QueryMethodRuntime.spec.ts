import { BaseRepository } from "../src/config/BaseRepository";
import { FirestoreInstance } from "../src/config/FirestoreInstance";
import { Query } from "../src/decorators/Query";
import { Repository } from "../src/decorators/Repository";
import { User } from "./example/model/User";

@Repository({ collection: 'runtime', validateModel: User })
class RuntimeRepository extends BaseRepository<User> {
    @Query()
    findByName: (name: string) => Promise<Array<User>>
}

describe('Generated methods runtime', () => {
    const repository = new RuntimeRepository()
    const globals = global as any
    const awaiter = Object.getOwnPropertyDescriptor(globals, '__awaiter')
    let databaseGet: jest.Mock

    beforeEach(() => {
        // tslib (CommonJS), loaded by some dependencies, registers the helper as a global
        delete globals.__awaiter
        const doc = { id: '1', data: () => ({ name: 'any' }) }
        databaseGet = jest.fn(async () => ({ forEach: (callback: any) => callback(doc) }))
        const collection: any = { get: databaseGet, doc: () => collection, where: () => collection, limit: () => collection }
        jest.spyOn(FirestoreInstance, 'getInstance').mockReturnValue({ collection: () => collection } as any)
        jest.spyOn(globals.instances.environmentUtil, 'areWeTesting').mockReturnValue(false)
    })

    afterEach(() => {
        jest.restoreAllMocks()
        if (awaiter) {
            Object.defineProperty(globals, '__awaiter', awaiter)
        }
    })

    it('runs a query method without a global __awaiter', async () => {
        expect(typeof globals.__awaiter).toBe('undefined')
        await expect(repository.findByName('any')).resolves.toEqual([{ id: '1', name: 'any' }])
    })

    it.each<[string, () => Promise<any>]>([
        ['findAll', () => repository.findAll()],
        ['findById', () => repository.findById('1')],
        ['query method', () => repository.findByName('any')],
        ['manual query', () => repository.query({ query: [{ name: 'any' }] })],
    ])('%s rejects with the original error when there is no tracer', async (_name, read) => {
        const error = new Error('9 FAILED_PRECONDITION: The query requires an index')
        databaseGet.mockRejectedValue(error)

        await expect(read()).rejects.toBe(error)
    })
})
