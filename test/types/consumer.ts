import * as redisPlugin from '@haraka/plugin-redis'
import { normalize_endpoint, normalize_redis_ini } from '@haraka/plugin-redis'

const cfg = normalize_redis_ini({
  server: { host: '10.0.0.1' },
  opts: { database: 2 },
})
const ep = normalize_endpoint({ port: 6380 })
const host: unknown = ep.socket.host

const hooks: Array<(...args: any[]) => unknown> = [
  redisPlugin.register,
  redisPlugin.init_redis_shared,
  redisPlugin.init_redis_plugin,
  redisPlugin.shutdown,
]
const client: Promise<unknown> = redisPlugin.get_redis_client.call(
  { loginfo() {}, logerror() {} },
  ep,
)
const channel: string = redisPlugin.get_redis_pub_channel({ uuid: 'abc' })

// @ts-expect-error not an object
normalize_redis_ini('redis.ini')

export { cfg, host, hooks, client, channel }
