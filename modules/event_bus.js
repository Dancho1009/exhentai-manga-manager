const { EventEmitter } = require('node:events')

const createEventBus = () => new EventEmitter()

module.exports = { createEventBus }
