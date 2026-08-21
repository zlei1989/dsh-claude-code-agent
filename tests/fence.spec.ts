import { expect, it } from 'vitest'
import { isLoopbackRequest } from '../src/host/fence'
import { IncomingMessage } from 'node:http'
import { Socket } from 'node:net'

function req(remote: string | undefined, host: string | undefined): IncomingMessage {
  const socket = new Socket()
  if (remote !== undefined) {
    Object.defineProperty(socket, 'remoteAddress', { value: remote })
  }
  return Object.assign(Object.create(IncomingMessage.prototype), {
    socket,
    headers: host === undefined ? {} : { host },
  }) as IncomingMessage
}

it('accepts loopback sources with a loopback Host', () => {
  expect(isLoopbackRequest(req('127.0.0.1', '127.0.0.1:3080'))).toBe(true)
  expect(isLoopbackRequest(req('::1', '[::1]:3080'))).toBe(true)
  expect(isLoopbackRequest(req('::ffff:127.0.0.1', 'localhost:3080'))).toBe(true)
})

it('rejects non-loopback remotes and non-loopback Hosts', () => {
  expect(isLoopbackRequest(req('10.0.0.5', '127.0.0.1:3080'))).toBe(false)
  expect(isLoopbackRequest(req('127.0.0.1', undefined))).toBe(false)
  expect(isLoopbackRequest(req('127.0.0.1', 'attacker.example'))).toBe(false)
})

it('rejects requests with undefined remoteAddress', () => {
  expect(isLoopbackRequest(req(undefined, '127.0.0.1:3080'))).toBe(false)
})
