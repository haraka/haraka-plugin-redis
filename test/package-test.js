import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { describe, it } from 'node:test'

const require = createRequire(import.meta.url)

describe('package entry', () => {
  it('import() exposes the plugin', async () => {
    const plugin = await import('@haraka/plugin-redis')
    assert.equal(typeof plugin.register, 'function')
    assert.equal(typeof plugin.init_redis_plugin, 'function')
    assert.equal(typeof plugin.normalize_redis_ini, 'function')
  })

  it('require() returns the same module, as plugin loaders do', async () => {
    const plugin = require('@haraka/plugin-redis')
    const esm = await import('@haraka/plugin-redis')
    assert.equal(plugin.register, esm.register)
  })

  it('rejects deep imports', async () => {
    await assert.rejects(import('@haraka/plugin-redis/config/redis.ini'), {
      code: 'ERR_PACKAGE_PATH_NOT_EXPORTED',
    })
  })
})
