'use strict'

const { createWriteStream } = require('node:fs')
const pino = require('../..')

const destination = pino.destination({
  dest: createWriteStream(process.argv[2], { flags: 'a' }),
  sync: false
})
const logger = pino({ timestamp: false, base: null }, destination)

for (let i = 0; i < 2000; i++) {
  logger.info({ i })
}

process.exit(0)
