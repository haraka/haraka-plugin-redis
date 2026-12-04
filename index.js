/* global server */

import redis from 'redis'

export function register() {
  this.load_redis_ini()

  // another plugin has called us with: inherits('haraka-plugin-redis')
  if (this.name !== 'redis') return

  // register when 'redis' is declared in config/plugins
  this.register_hook('init_master', 'init_redis_shared')
  this.register_hook('init_child', 'init_redis_shared')
}

const DEFAULT_SOCKET = Object.freeze({ host: '127.0.0.1', port: '6379' })
const socketOpts = [
  'host',
  'port',
  'path',
  'tls',
  'connectTimeout',
  'noDelay',
  'keepAlive',
  'reconnectStrategy',
]

/**
 * Normalize one endpoint section (server, pubsub, or a merged plugin [redis]).
 * Pure: returns a fresh object. Promotes legacy top-level fields into .socket.
 * @param {Record<string, any>} [section]
 * @param {Record<string, any>} [opts] defaults, overridden by section
 * @returns {Record<string, any> & { socket: Record<string, any> }} node-redis client options
 */
function normalize_endpoint(section = {}, opts = {}) {
  const merged = { ...opts, ...section }
  const socket = { ...DEFAULT_SOCKET, ...merged.socket }

  if (merged.ip && !merged.host) merged.host = merged.ip // legacy: ip → host
  delete merged.ip

  const rest = {}
  for (const [k, v] of Object.entries(merged)) {
    if (k === 'socket') continue
    if (socketOpts.includes(k)) {
      if (v != null && v !== '') socket[k] = v
    } else {
      rest[k] = v
    }
  }
  return { ...rest, socket }
}

/**
 * Normalize the whole redis.ini blob. Pure: returns a fresh object so the
 * caller cannot accidentally mutate haraka-config's cached value.
 * @param {Record<string, any>} [raw] redis.ini as read
 */
function normalize_redis_ini(raw = {}) {
  const out = {
    main: { ...raw.main },
    opts: { ...raw.opts },
    server: normalize_endpoint(raw.server, raw.opts),
    pubsub: normalize_endpoint(raw.pubsub, raw.opts),
  }
  // [pubsub] connects where [server] does unless it names its own host or
  // port. 2.0.x did this by accident, through a socket object they shared.
  const named = { ...raw.opts, ...raw.pubsub }
  if (!named.host && !named.ip) out.pubsub.socket.host = out.server.socket.host
  if (!named.port) out.pubsub.socket.port = out.server.socket.port
  // legacy: top-level db → database. Keep both when both are set.
  if (raw.database !== undefined) out.database = raw.database
  else if (raw.db !== undefined) out.database = raw.db
  if (raw.db !== undefined && raw.database !== undefined) out.db = raw.db
  return out
}

export { normalize_redis_ini, normalize_endpoint }

export function load_redis_ini() {
  // store redis cfg at redisCfg, to avoid conflicting with plugins that
  // inherit this plugin and have *their* config at plugin.cfg
  this.redisCfg = normalize_redis_ini(
    this.config.get('redis.ini', () => this.load_redis_ini()),
  )
}

export function merge_redis_ini() {
  if (!this.cfg) this.cfg = {} // no <plugin>.ini loaded?
  if (!this.cfg.redis) this.cfg.redis = {} // no [redis] in <plugin>.ini file
  if (!this.redisCfg) this.load_redis_ini()

  this.cfg.redis = normalize_endpoint({
    ...this.redisCfg.server,
    ...this.cfg.redis,
  })

  if (this.cfg.redis.db && !this.cfg.redis.database) {
    this.cfg.redis.database = this.cfg.redis.db
    delete this.cfg.redis.db
  }
}

export async function init_redis_shared(next, server) {
  // server-wide redis, shared by plugins that don't specify a db ID.
  if (server.notes.redis?.isOpen) {
    // an open client is still managed by node-redis (connected or
    // reconnecting) and other plugins hold a reference to it, so a ping
    // failure is only logged: a replacement client would not fare any better.
    try {
      await server.notes.redis.ping()
      this.loginfo('already connected')
    } catch (e) {
      this.logerror(`Redis error: ${e.message}`)
    }
    return next()
  }

  // no client yet, or a closed one (node-redis gave up reconnecting)
  try {
    server.notes.redis = await this.get_redis_client(this.redisCfg.server)
  } catch (e) {
    this.logerror(`Redis error: ${e.message}`)
  }
  next()
}

export async function init_redis_plugin(next, server) {
  // this function is called by plugins at init_*, to establish their
  // shared or unique redis db handle.

  // for tests that do not load a shared config
  if (!this.cfg) {
    this.cfg = { redis: {} }
    if (this.redisCfg)
      this.cfg.redis = JSON.parse(JSON.stringify(this.redisCfg))
  }
  if (!server) server = { notes: {} }

  const pidb = this.cfg.redis.database
  if (server.notes.redis?.isOpen) {
    // server-wide redis is available
    // and the DB not specified or is the same as server-wide
    if (pidb === undefined || pidb === this.redisCfg.server.database) {
      server.loginfo(this, 'using server.notes.redis')
      this.db = server.notes.redis
      return next()
    }
  }

  try {
    this.db = await this.get_redis_client(this.cfg.redis)
  } catch (e) {
    this.logerror(`Redis error: ${e.message}`)
  }
  next()
}

export function shutdown() {
  // Haraka fires plugins.shutdown while connections are still being torn
  // down, and their hooks (hook_disconnect, ...) keep using these clients.
  // quit() would race those commands ("The client is closed"), and leaving
  // the sockets open would keep the event loop alive until Haraka's
  // force-kill timeout. unref() does neither: the clients stay usable while
  // connections drain, and the process exits on its own once they are gone.
  for (const client of [this.db, server?.notes?.redis]) {
    if (client?.isOpen) client.unref()
  }
}

export async function redis_ping() {
  this.redis_pings = false
  if (!this.db) throw new Error('redis not initialized')

  const r = await this.db.ping()
  if (r !== 'PONG') throw new Error('not PONG')
  this.redis_pings = true

  return true
}

function getUriStr(client, opts) {
  let msg = `redis://${opts?.socket?.host}:${opts?.socket?.port}`
  if (opts?.database) msg += `/${opts?.database}`
  if (client?.server_info?.redis_version) {
    msg += `\tv${client?.server_info?.redis_version}`
  }
  return msg
}

/**
 * @param {Record<string, any>} [opts] node-redis client options
 */
export async function get_redis_client(opts) {
  const client = redis.createClient(opts)

  let urlStr

  client
    .on('error', (err) => {
      this.logerror(err.message)
    })
    .on('end', () => {
      this.loginfo(`Disconnected from ${urlStr}`)
    })

  try {
    await client.connect()

    if (opts?.database) client.dbid = opts?.database

    client.server_info = await client.info()
    urlStr = getUriStr(client, opts)
    this.loginfo(`connected to ${urlStr}`)

    return client
  } catch (e) {
    this.logerror(`Redis connect failed: ${e.message}`)
    throw e
  }
}

export function get_redis_pub_channel(conn) {
  return `result-${conn.transaction ? conn.transaction.uuid : conn.uuid}`
}

export function get_redis_sub_channel(conn) {
  return `result-${conn.uuid}*`
}

// formerly used by pi-watch
export async function redis_subscribe_pattern(pattern, onMessage) {
  if (this.redis) return // already subscribed?

  this.redis = redis.createClient(this.redisCfg.pubsub)
  this.redis.on('error', (err) => {
    this.logerror(err.message)
  })
  await this.redis.connect()

  await this.redis.pSubscribe(pattern, onMessage)
  this.logdebug(this, `pSubscribed to ${pattern}`)
}

// the next two functions are use by pi-karma
export async function redis_subscribe(connection, onMessage) {
  if (connection.notes.redis) {
    connection.logdebug(this, `redis already subscribed`)
    return // another plugin has already called this.
  }

  const timer = setTimeout(() => {
    connection.logerror('redis subscribe timed out')
  }, 3 * 1000)

  connection.notes.redis = redis.createClient(this.redisCfg.pubsub)
  connection.notes.redis.on('error', (err) => {
    this.logerror(err.message)
  })
  await connection.notes.redis.connect()

  clearTimeout(timer)

  const pattern = this.get_redis_sub_channel(connection)
  connection.notes.redis.pSubscribe(pattern, onMessage)
  connection.logdebug(this, `pSubscribed to ${pattern}`)
}

export async function redis_unsubscribe(connection) {
  if (!connection.notes.redis) {
    connection.logerror(this, `redis_unsubscribe called when no redis`)
    return
  }

  const pattern = this.get_redis_sub_channel(connection)
  try {
    await connection.notes.redis.pUnsubscribe(pattern)
    connection.logdebug(this, `unsubscribed from ${pattern}`)
    await connection.notes.redis.quit()
  } catch (err) {
    connection.logerror(this, `redis_unsubscribe error: ${err.message}`)
  }
  connection.notes.redis = null
}
