'use strict'

const { EventEmitter } = require('node:events')
const fs = require('node:fs')
const { isMainThread } = require('node:worker_threads')
const onExit = require('on-exit-leak-free')
const { asyncDestinationSym } = require('./symbols')

const DEFAULT_MAX_BUFFER_BYTES = 8 * 1024 * 1024
const DEFAULT_MAX_PENDING_RECORDS = 65536

function byteLength (value) {
  return typeof value === 'string' ? Buffer.byteLength(value) : value.length
}

class AsyncDestination extends EventEmitter {
  constructor (destination, opts = {}) {
    super()

    if (!destination || typeof destination.write !== 'function') {
      throw new TypeError('destination must be a writable stream')
    }

    this.destination = destination
    this.maxBufferBytes = opts.maxBufferBytes == null
      ? DEFAULT_MAX_BUFFER_BYTES
      : opts.maxBufferBytes
    this.maxPendingRecords = opts.maxPendingRecords == null
      ? DEFAULT_MAX_PENDING_RECORDS
      : opts.maxPendingRecords

    this.queue = []
    this.queuedBytes = 0
    this.flushing = false
    this.flushCallbacks = []
    this.scheduled = false
    this.ended = false
    this.destroyed = false
    this.closed = false
    this.ready = false
    this.exiting = false
    this.syncWrote = false
    this.error = null
    this[asyncDestinationSym] = true

    this._onClose = () => {
      if (this.closed) return
      this.closed = true
      this._settleFlushCallbacks()
      onExit.unregister(this)
      this.emit('close')
    }
    this._onError = (err) => {
      this.error = err
      this._settleFlushCallbacks(err)
      this.emit('error', err)
    }

    if (typeof destination.on === 'function') {
      destination.on('close', this._onClose)
      destination.on('error', this._onError)
    }

    if (isMainThread) {
      onExit.register(this, autoEnd)
      onExit.registerBeforeExit(this, flushBeforeExit)
    }

    process.nextTick(() => {
      this.ready = true
      this.emit('ready')
    })
  }

  get writable () {
    return !this.ended && !this.destroyed
  }

  write (chunk, encoding, cb) {
    if (this.ended || this.destroyed) {
      const err = new Error('write after end')
      if (typeof cb === 'function') process.nextTick(cb, err)
      else this.emit('error', err)
      return false
    }

    if (typeof chunk !== 'string' && !Buffer.isBuffer(chunk)) {
      chunk = String(chunk)
    }

    this.queue.push(chunk)
    this.queuedBytes += byteLength(chunk)

    if (this.queuedBytes >= this.maxBufferBytes ||
        this.queue.length >= this.maxPendingRecords) {
      this.flushSync()
      return false
    }

    this._schedule()
    return true
  }

  flush (cb) {
    if (cb != null && typeof cb !== 'function') {
      throw new TypeError('callback must be a function')
    }

    if (cb) this.flushCallbacks.push(cb)

    if (this.error) {
      this._settleFlushCallbacks(this.error)
      return
    }

    if (this.queue.length !== 0) {
      this._flush()
    } else if (!this.flushing) {
      this._settleFlushCallbacks()
    }
  }

  flushSync () {
    if (this.destroyed) return

    const queued = this.queue
    this.queue = []
    this.queuedBytes = 0

    if (queued.length !== 0) {
      const data = queued.length === 1 ? queued[0] : queued.join('')
      if (this.exiting && this.destination.constructor?.name === 'WriteStream') {
        this._writeFileSync(data)
      } else {
        this.destination.write(data)
      }
    }

    if (typeof this.destination.flushSync === 'function') {
      this.destination.flushSync()
    }
  }

  end (cb) {
    if (this.ended) {
      if (typeof cb === 'function') process.nextTick(cb)
      return
    }

    this.ended = true
    this.flush((err) => {
      if (err) {
        if (typeof cb === 'function') cb(err)
        return
      }

      if (typeof this.destination.end !== 'function') {
        this._finish()
        if (typeof cb === 'function') cb()
        return
      }

      let done = false
      const finish = () => {
        if (done) return
        done = true
        this._finish()
        if (typeof cb === 'function') cb()
      }

      if (typeof this.destination.once === 'function') {
        this.destination.once('finish', finish)
      }
      this.destination.end(finish)
    })
  }

  destroy (err) {
    if (this.destroyed) return
    this.destroyed = true
    this.ended = true
    this.queue = []
    this.queuedBytes = 0
    this._settleFlushCallbacks(err)
    onExit.unregister(this)

    if (typeof this.destination.destroy === 'function') {
      this.destination.destroy(err)
    } else {
      this._finish()
    }
  }

  _schedule () {
    if (this.scheduled || this.flushing || this.queue.length === 0) {
      return
    }

    this.scheduled = true
    process.nextTick(() => {
      this.scheduled = false
      this._flush()
    })
  }

  _writeFileSync (data) {
    const destination = this.destination
    const fd = typeof destination.fd === 'number' ? destination.fd : -1

    if (fd >= 0) {
      fs.writeSync(fd, data)
      this.syncWrote = true
      return
    }

    const path = destination.path
    if (typeof path !== 'string') {
      destination.write(data)
      return
    }

    const flags = destination.flags || 'a'
    const openedFd = fs.openSync(path, flags, destination.mode)
    try {
      fs.writeSync(openedFd, data)
      this.syncWrote = true
    } finally {
      fs.closeSync(openedFd)
    }
  }

  _flush () {
    if (this.flushing || this.queue.length === 0 || this.destroyed) return

    const queued = this.queue
    this.queue = []
    this.queuedBytes = 0
    const data = queued.length === 1 ? queued[0] : queued.join('')
    this.flushing = true

    const finish = (err) => {
      this.flushing = false

      if (err) {
        this.error = err
        this._settleFlushCallbacks(err)
        this.emit('error', err)
        return
      }

      if (this.queue.length !== 0) {
        this._schedule()
      } else {
        this._settleFlushCallbacks()
      }
    }

    try {
      if (this.destination._writableState) {
        this.destination.write(data, finish)
      } else {
        this.destination.write(data)
        finish()
      }
    } catch (err) {
      finish(err)
    }
  }

  _settleFlushCallbacks (err) {
    if (this.flushing || this.queue.length !== 0 || this.flushCallbacks.length === 0) {
      return
    }

    const callbacks = this.flushCallbacks
    this.flushCallbacks = []
    for (const cb of callbacks) {
      process.nextTick(cb, err)
    }
  }

  _finish () {
    if (this.closed) return
    this.closed = true
    onExit.unregister(this)
    this.emit('close')
  }
}

function flushBeforeExit (stream) {
  stream.flush(() => {
    if (!stream.closed) stream.end()
  })
}

/* c8 ignore start */
function autoEnd (stream) {
  if (stream.destroyed || stream.closed) return
  stream.exiting = true
  stream.flushSync()
  if (!stream.syncWrote && typeof stream.destination.end === 'function' && !stream.ended) {
    stream.ended = true
    stream.destination.end()
  }
}
/* c8 ignore stop */

module.exports = AsyncDestination
