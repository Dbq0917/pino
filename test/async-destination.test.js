'use strict'

const test = require('node:test')
const assert = require('node:assert')
const { performance } = require('node:perf_hooks')
const { Writable } = require('node:stream')
const { once: onceEvent } = require('node:events')
const { join } = require('node:path')
const { execFileSync } = require('node:child_process')
const { createWriteStream, readFileSync, statSync } = require('node:fs')

const pino = require('../')
const AsyncDestination = require('../lib/async-destination')
const { file } = require('./helper')

function destinationFor (sink, opts = {}) {
  return pino.destination({ dest: sink, sync: false, ...opts })
}

function blockingSink (onWrite) {
  let writes = 0
  return new Writable({
    write (chunk, encoding, cb) {
      writes++
      if (writes === 1) {
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 300)
      }
      if (onWrite) onWrite(chunk)
      cb()
    }
  })
}

test('async destination does not mutate the logged object', async () => {
  let received = ''
  const destination = pino.destination({
    dest: blockingSink((chunk) => { received += chunk }),
    sync: false
  })
  const logger = pino({ timestamp: false, base: null }, destination)
  const value = {
    orderId: 'order-1',
    nested: { amount: 10 },
    tags: ['a', 'b']
  }
  const keys = Reflect.ownKeys(value)
  const nestedKeys = Reflect.ownKeys(value.nested)
  const serialized = JSON.stringify(value)

  logger.info(value)
  await new Promise((resolve, reject) => {
    logger.flush((err) => err ? reject(err) : resolve())
  })

  assert.deepStrictEqual(Reflect.ownKeys(value), keys)
  assert.deepStrictEqual(Reflect.ownKeys(value.nested), nestedKeys)
  assert.equal(JSON.stringify(value), serialized)
  assert.equal(Object.prototype.hasOwnProperty.call(value, '__seen'), false)
  assert.equal(JSON.parse(received).orderId, 'order-1')
})

test('default mixin merge does not mutate the mixin object', async () => {
  let received = ''
  const destination = pino.destination({
    dest: new Writable({
      write (chunk, encoding, cb) {
        received += chunk
        cb()
      }
    }),
    sync: false
  })
  const mixin = { service: 'orders', __seen: false }
  const logger = pino({
    timestamp: false,
    base: null,
    mixin: () => mixin
  }, destination)

  const value = { orderId: 'order-2' }
  const serialized = JSON.stringify(value)
  const mixinBefore = { ...mixin }

  logger.info(value)
  await new Promise((resolve, reject) => {
    logger.flush((err) => err ? reject(err) : resolve())
  })

  assert.deepStrictEqual(mixin, mixinBefore)
  assert.equal(JSON.stringify(value), serialized)
  assert.equal(JSON.parse(received).orderId, 'order-2')
  assert.equal(JSON.parse(received).service, 'orders')
})

test('async destination keeps a blocked remote off the logging path', async () => {
  let received = ''
  const destination = pino.destination({
    dest: blockingSink((chunk) => { received += chunk }),
    sync: false
  })
  const logger = pino({ timestamp: false, base: null }, destination)

  for (let i = 0; i < 100; i++) logger.info({ i })
  await new Promise((resolve, reject) => {
    logger.flush((err) => err ? reject(err) : resolve())
  })
  received = ''

  const started = performance.now()
  for (let i = 0; i < 2000; i++) logger.info({ i })
  const elapsed = performance.now() - started

  assert.equal(received, '')
  assert.ok(elapsed < 1000, `logging took ${elapsed}ms`)

  await new Promise((resolve, reject) => {
    logger.flush((err) => err ? reject(err) : resolve())
  })

  assert.equal(received.trim().split('\n').length, 2000)
})

test('async destination bounds the queue without dropping records', async () => {
  const records = []
  const destination = pino.destination({
    dest: new Writable({
      write (chunk, encoding, cb) {
        records.push(...chunk.toString().trim().split('\n'))
        cb()
      }
    }),
    sync: false,
    maxBufferBytes: 16 * 1024,
    maxPendingRecords: Infinity
  })
  const logger = pino({ timestamp: false, base: null }, destination)
  const padding = 'x'.repeat(512)
  let maxQueued = 0

  for (let i = 0; i < 2000; i++) {
    logger.info({ i, padding })
    if (destination.queuedBytes > maxQueued) {
      maxQueued = destination.queuedBytes
    }
  }

  await new Promise((resolve, reject) => {
    logger.flush((err) => err ? reject(err) : resolve())
  })

  assert.ok(maxQueued <= 16 * 1024)
  assert.equal(records.length, 2000)
})

test('async destination drains on process exit', () => {
  const destination = file()
  execFileSync(process.execPath, [
    join(__dirname, 'fixtures', 'async-destination-exit.js'),
    destination
  ])

  assert.ok(statSync(destination).size > 0)
  const lines = readFileSync(destination, 'utf8').trim().split('\n')
  assert.equal(lines.length, 2000)
  assert.equal(JSON.parse(lines[0]).i, 0)
  assert.equal(JSON.parse(lines[1999]).i, 1999)
})

test('async destination validates input and flushes synchronous sinks', () => {
  assert.throws(() => {
    return new AsyncDestination({})
  }, /writable stream/)

  let received = ''
  let flushes = 0
  const destination = destinationFor({
    write (chunk) {
      received += chunk
    },
    flushSync () {
      flushes++
    }
  })
  const logger = pino({ timestamp: false, base: null }, destination)

  assert.throws(() => destination.flush('not a callback'), /callback/)
  logger.info({ value: 1 })
  destination.flushSync()

  assert.equal(flushes, 1)
  assert.equal(JSON.parse(received).value, 1)
})

test('async destination ends sinks with or without end support', async () => {
  const withoutEnd = destinationFor({
    write () {}
  })
  await new Promise((resolve) => withoutEnd.end(resolve))
  assert.equal(withoutEnd.closed, true)
  await new Promise((resolve) => withoutEnd.end(resolve))

  let ended = 0
  const withEnd = destinationFor(new Writable({
    write (chunk, encoding, cb) {
      cb()
    },
    final (cb) {
      ended++
      cb()
    }
  }))
  await new Promise((resolve) => withEnd.end(resolve))
  assert.equal(ended, 1)
  assert.equal(withEnd.closed, true)
})

test('async destination reports write and flush failures', async () => {
  const destination = destinationFor({
    write () {
      throw new Error('remote unavailable')
    }
  })
  const logger = pino({ timestamp: false, base: null }, destination)
  const error = new Promise((resolve) => destination.once('error', resolve))

  logger.info({ value: 1 })
  const flushError = await new Promise((resolve) => {
    logger.flush(resolve)
  })
  const emitted = await error

  assert.equal(flushError.message, 'remote unavailable')
  assert.equal(emitted.message, 'remote unavailable')

  const endError = await new Promise((resolve) => destination.end(resolve))
  assert.equal(endError.message, 'remote unavailable')
})

test('async destination destroy is idempotent', () => {
  let received = ''
  const destination = destinationFor({
    write (chunk) {
      received += chunk
    }
  })
  destination.write('before-destroy')
  destination.destroy()
  destination.destroy()

  assert.equal(destination.destroyed, true)
  assert.equal(destination.writable, false)
  assert.equal(destination.closed, true)
  assert.equal(received, '')

  let error
  destination.write('after-destroy', null, (err) => {
    error = err
  })
  return new Promise((resolve) => {
    setImmediate(() => {
      assert.match(error.message, /write after end/)
      resolve()
    })
  })
})

test('async destination destroys its writable destination', () => {
  const sink = new Writable({
    write (chunk, encoding, cb) {
      cb()
    }
  })
  const destination = destinationFor(sink)
  destination.on('error', () => {})
  sink.on('close', () => {})
  destination.destroy(new Error('stop'))

  assert.equal(destination.destroyed, true)
  assert.equal(sink.destroyed, true)
})

test('async destination flushes records queued during an in-flight write', async () => {
  let received = ''
  const destination = destinationFor(new Writable({
    write (chunk, encoding, cb) {
      received += chunk
      setTimeout(cb, 5)
    }
  }))

  destination.write({ toString: () => 'first\n' })
  const flushed = new Promise((resolve, reject) => {
    destination.flush((err) => err ? reject(err) : resolve())
  })
  destination.write('second\n')
  await flushed

  assert.equal(received, 'first\nsecond\n')
})

test('async destination synchronously drains file streams', async () => {
  const openedPath = file()
  const opened = createWriteStream(openedPath, { flags: 'a' })
  await onceEvent(opened, 'open')
  const openedDestination = destinationFor(opened)
  openedDestination.exiting = true
  openedDestination.write('opened\n')
  openedDestination.flushSync()
  await new Promise((resolve) => opened.end(resolve))
  assert.equal(readFileSync(openedPath, 'utf8'), 'opened\n')

  const pendingPath = file()
  const pending = createWriteStream(pendingPath, { flags: 'a' })
  const pendingDestination = destinationFor(pending)
  pendingDestination.exiting = true
  pendingDestination.write('pending\n')
  pendingDestination.flushSync()
  pending.destroy()
  assert.equal(readFileSync(pendingPath, 'utf8'), 'pending\n')

  let received = ''
  class WriteStream {
    constructor () {
      this.fd = null
      this.path = null
    }

    write (chunk) {
      received += chunk
    }
  }
  const noPathDestination = destinationFor(new WriteStream())
  noPathDestination.exiting = true
  noPathDestination.write('no-path\n')
  noPathDestination.flushSync()
  assert.equal(received, 'no-path\n')
})

test('async destination forwards destination errors', async () => {
  const sink = new Writable({
    write (chunk, encoding, cb) {
      cb(new Error('socket closed'))
    }
  })
  const destination = destinationFor(sink)
  destination.on('error', () => {})

  const emitted = new Promise((resolve) => destination.once('error', resolve))
  destination.write('line\n')
  const err = await emitted

  assert.equal(err.message, 'socket closed')
})

test('async destination reports writes after end without a callback', async () => {
  const destination = destinationFor({
    write () {}
  })
  await new Promise((resolve) => destination.end(resolve))
  const emitted = new Promise((resolve) => destination.once('error', resolve))
  destination.write('late')
  const err = await emitted
  assert.match(err.message, /write after end/)
})

test('async destination handles buffers and terminal states', () => {
  let received = ''
  const destination = destinationFor({
    write (chunk) {
      received += chunk
    }
  })
  assert.equal(destination.writable, true)
  destination.write(Buffer.from('buffer\n'))
  destination.flushSync()
  assert.equal(received, 'buffer\n')

  destination.destroy()
  destination.flushSync()
  destination._finish()
  assert.equal(destination.writable, false)

  const path = file()
  class WriteStream {
    constructor (output) {
      this.fd = null
      this.path = output
    }

    write () {}
  }
  const fileDestination = destinationFor(new WriteStream(path))
  fileDestination.exiting = true
  fileDestination.write('file\n')
  fileDestination.flushSync()
  fileDestination.destroy()
  assert.equal(readFileSync(path, 'utf8'), 'file\n')
})
