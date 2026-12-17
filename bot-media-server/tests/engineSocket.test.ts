import { jest } from '@jest/globals'
import http from 'http'
import type { AddressInfo } from 'net'
import { Server as SocketIOServer, Socket as ServerSocket } from 'socket.io'
import { createEngineSocket, EngineSocketHooks, AudioChunk } from '../engineSocket.js'
import { ENVELOPE_WINDOW_MS } from '../audioEnvelope.js'
import buildTestWav from './wavTestHelper.js'
import type { AuthManager } from '../auth.js'

// Stands in for llm_engine: a real socket.io server createEngineSocket connects out to, so
// the whole protocol round trip (conversation:join, message:chunk, message:new) is exercised
// against real sockets — no real llm_engine, and no browser-side app.ts wiring involved (see
// app.test.ts for that layer; this file is the engine-side connection in isolation).
function startFakeLlmEngine() {
  return new Promise<{ url: string; io: SocketIOServer; httpServer: http.Server }>((resolve) => {
    const httpServer = http.createServer()
    const io = new SocketIOServer(httpServer, { cors: { origin: '*' } })
    httpServer.listen(0, () => {
      const { port } = httpServer.address() as AddressInfo
      resolve({ url: `ws://localhost:${port}`, io, httpServer })
    })
  })
}

function waitForServerEvent<T = unknown>(socket: ServerSocket, event: string, timeoutMs = 2000): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`timed out waiting for "${event}"`)), timeoutMs)
    socket.once(event, (payload: T) => {
      clearTimeout(timer)
      resolve(payload)
    })
  })
}

function wait(ms: number) {
  return new Promise<void>((resolve) => setTimeout(resolve, ms))
}

function makeAuth(getAccessToken: () => string = () => 'token-1') {
  const refreshAccessToken = jest.fn<() => Promise<void>>().mockResolvedValue(undefined)
  const auth: AuthManager = {
    async login() {
      // no-op — this file never exercises a real login
    },
    getAccessToken,
    refreshAccessToken,
    stop() {
      // no-op
    }
  }
  return { auth, refreshAccessToken }
}

function makeHooks(): EngineSocketHooks & {
  onStateChange: jest.Mock<(state: 'idle' | 'hand-raised' | 'thinking' | 'speaking') => void>
  onChime: jest.Mock<() => void>
  onThinkingChime: jest.Mock<() => void>
  onAudioChunk: jest.Mock<(chunk: AudioChunk) => void>
  onQuestion: jest.Mock<(text: string) => void>
} {
  return {
    onStateChange: jest.fn<(state: 'idle' | 'hand-raised' | 'thinking' | 'speaking') => void>(),
    onChime: jest.fn<() => void>(),
    onThinkingChime: jest.fn<() => void>(),
    onAudioChunk: jest.fn<(chunk: AudioChunk) => void>(),
    onQuestion: jest.fn<(text: string) => void>()
  }
}

const fakeTts = async (text: string) => Buffer.from(text)

describe('engineSocket', () => {
  let fakeLlmEngine: Awaited<ReturnType<typeof startFakeLlmEngine>>
  let engineServerSocketPromise: Promise<ServerSocket>
  let ackJoin = true
  // Tracked so afterEach can always disconnect it, even when a test's own assertions throw
  // partway through — otherwise a stray open connection blocks httpServer.close() below and
  // the whole suite hangs until Jest's hook timeout, rather than failing fast.
  let activeSocket: ReturnType<typeof createEngineSocket>['socket'] | undefined

  // Re-arms the connection listener so the next incoming connection (the initial one, or a
  // later reconnection) resolves engineServerSocketPromise — auto-acking conversation:join
  // unless a test has turned that off.
  function armNextConnection() {
    let resolveConnected: (socket: ServerSocket) => void
    engineServerSocketPromise = new Promise((resolve) => {
      resolveConnected = resolve
    })
    fakeLlmEngine.io.once('connection', (socket) => {
      socket.on('conversation:join', (_payload, ack) => {
        if (ackJoin) ack?.({ ok: true })
      })
      resolveConnected(socket)
    })
  }

  function makeEngineSocket(config: Parameters<typeof createEngineSocket>[0], hooks: EngineSocketHooks) {
    const engineSocket = createEngineSocket(config, hooks)
    activeSocket = engineSocket.socket
    return engineSocket
  }

  beforeEach(async () => {
    fakeLlmEngine = await startFakeLlmEngine()
    ackJoin = true
    activeSocket = undefined
    armNextConnection()
  })

  afterEach(async () => {
    activeSocket?.disconnect()
    activeSocket = undefined
    await new Promise<void>((resolve) => fakeLlmEngine.httpServer.close(() => resolve()))
  })

  test('joins the transcript channel with no passcode when none is configured', async () => {
    const hooks = makeHooks()
    const { auth } = makeAuth(() => 'token-abc')
    makeEngineSocket(
      { llmEngineWsUrl: fakeLlmEngine.url, conversationId: 'conv-1', botName: 'Bot', auth, tts: fakeTts },
      hooks
    )

    const engineSocket = await engineServerSocketPromise
    // observer: true — a server-side Zoom bridge, not a human viewer, so it must not count
    // toward the live participant count or trigger membership/welcome side effects a real join
    // would (see conversationHandlers.ts's joinConversation).
    const payload = await waitForServerEvent<{
      conversationId: string
      token: string
      channels: unknown[]
      observer: boolean
    }>(engineSocket, 'conversation:join')
    expect(payload).toEqual({
      conversationId: 'conv-1',
      token: 'token-abc',
      channels: [{ name: 'transcript' }],
      observer: true
    })
  })

  test('includes the transcript channel with its passcode when configured', async () => {
    const hooks = makeHooks()
    const { auth } = makeAuth()
    makeEngineSocket(
      {
        llmEngineWsUrl: fakeLlmEngine.url,
        conversationId: 'conv-1',
        botName: 'Bot',
        transcriptPasscode: 'secret-pass',
        auth,
        tts: fakeTts
      },
      hooks
    )

    const engineSocket = await engineServerSocketPromise
    const payload = await waitForServerEvent<{ channels: { name: string; passcode?: string }[] }>(
      engineSocket,
      'conversation:join'
    )
    expect(payload.channels).toEqual([{ name: 'transcript', passcode: 'secret-pass' }])
  })

  test('agent:responding sets state to thinking and plays the thinking chime', async () => {
    const hooks = makeHooks()
    const { auth } = makeAuth()
    makeEngineSocket(
      { llmEngineWsUrl: fakeLlmEngine.url, conversationId: 'conv-1', botName: 'TestBot', auth, tts: fakeTts },
      hooks
    )

    const engineSocket = await engineServerSocketPromise
    engineSocket.emit('agent:responding', {})
    await wait(20)

    expect(hooks.onStateChange).toHaveBeenCalledWith('thinking')
    expect(hooks.onThinkingChime).toHaveBeenCalledTimes(1)
  })

  test('agent:responding fires onQuestion with the question llm_engine sent along with it', async () => {
    const hooks = makeHooks()
    const { auth } = makeAuth()
    makeEngineSocket(
      { llmEngineWsUrl: fakeLlmEngine.url, conversationId: 'conv-1', botName: 'TestBot', auth, tts: fakeTts },
      hooks
    )

    const engineSocket = await engineServerSocketPromise
    engineSocket.emit('agent:responding', { question: 'Hey TestBot, what event is this?' })
    await wait(20)

    expect(hooks.onQuestion).toHaveBeenCalledWith('Hey TestBot, what event is this?')
  })

  test('onQuestion fires with an empty string if agent:responding arrives with no question', async () => {
    const hooks = makeHooks()
    const { auth } = makeAuth()
    makeEngineSocket(
      { llmEngineWsUrl: fakeLlmEngine.url, conversationId: 'conv-1', botName: 'TestBot', auth, tts: fakeTts },
      hooks
    )

    const engineSocket = await engineServerSocketPromise
    engineSocket.emit('agent:responding', {})
    await wait(20)

    expect(hooks.onQuestion).toHaveBeenCalledWith('')
  })

  test('gives up and goes idle if no message:chunk arrives within the thinking timeout', async () => {
    const hooks = makeHooks()
    const { auth } = makeAuth()
    makeEngineSocket(
      {
        llmEngineWsUrl: fakeLlmEngine.url,
        conversationId: 'conv-1',
        botName: 'TestBot',
        auth,
        tts: fakeTts,
        thinkingTimeoutMs: 30
      },
      hooks
    )

    const engineSocket = await engineServerSocketPromise
    engineSocket.emit('agent:responding', {})
    await wait(20)
    hooks.onStateChange.mockClear()

    await wait(40)

    expect(hooks.onStateChange).toHaveBeenCalledWith('idle')
  })

  test('does not give up on thinking once a real message:chunk arrives in time', async () => {
    const hooks = makeHooks()
    const { auth } = makeAuth()
    makeEngineSocket(
      {
        llmEngineWsUrl: fakeLlmEngine.url,
        conversationId: 'conv-1',
        botName: 'TestBot',
        auth,
        tts: fakeTts,
        thinkingTimeoutMs: 30
      },
      hooks
    )

    const engineSocket = await engineServerSocketPromise
    engineSocket.emit('agent:responding', {})
    await wait(10)
    engineSocket.emit('message:chunk', { requestId: 'r1', text: 'Hello there', done: false })
    await wait(10)
    hooks.onStateChange.mockClear()

    await wait(40)

    expect(hooks.onStateChange).not.toHaveBeenCalledWith('idle')
  })

  test('an empty done:true chunk with nothing pending clears thinking immediately, without waiting for the timeout', async () => {
    const hooks = makeHooks()
    const { auth } = makeAuth()
    makeEngineSocket(
      { llmEngineWsUrl: fakeLlmEngine.url, conversationId: 'conv-1', botName: 'TestBot', auth, tts: fakeTts },
      hooks
    )

    const engineSocket = await engineServerSocketPromise
    engineSocket.emit('agent:responding', {})
    await wait(20)
    expect(hooks.onStateChange).toHaveBeenCalledWith('thinking')
    hooks.onStateChange.mockClear()

    // answerQuestion threw/returned nothing, or there was no transcript channel to stream onto
    // at all (see voiceAssistant.ts's respond()) — either way, only the empty done marker ever
    // arrives, with no preceding real chunk ever registered for this requestId.
    engineSocket.emit('message:chunk', { requestId: 'r1', text: '', done: true })
    await wait(20)

    expect(hooks.onStateChange).toHaveBeenCalledWith('idle')
  })

  test('an empty done:true marker does not force idle while its own chunk is still converting to audio', async () => {
    const hooks = makeHooks()
    const { auth } = makeAuth()
    let resolveTts: (buf: Buffer) => void
    const slowTts = (text: string) =>
      new Promise<Buffer>((resolve) => {
        resolveTts = () => resolve(Buffer.from(text))
      })
    makeEngineSocket(
      { llmEngineWsUrl: fakeLlmEngine.url, conversationId: 'conv-1', botName: 'TestBot', auth, tts: slowTts },
      hooks
    )

    const engineSocket = await engineServerSocketPromise
    engineSocket.emit('agent:responding', {})
    await wait(20)
    expect(hooks.onStateChange).toHaveBeenCalledWith('thinking')

    // The text stream finishes (done:true) before this chunk's TTS conversion resolves —
    // queue.hasPending() is still true (registered via startResponse), so this must not force
    // a premature idle: the response is still genuinely on its way to hand-raised.
    engineSocket.emit('message:chunk', { requestId: 'r1', text: 'Hello there', done: false })
    engineSocket.emit('message:chunk', { requestId: 'r1', text: '', done: true })
    await wait(20)

    expect(hooks.onStateChange).not.toHaveBeenCalledWith('idle')

    resolveTts!(Buffer.from('Hello there'))
    await wait(20)

    expect(hooks.onStateChange).toHaveBeenCalledWith('hand-raised')
  })

  test('a second agent:responding while already hand-raised does not revert the state to thinking', async () => {
    const hooks = makeHooks()
    const { auth } = makeAuth()
    makeEngineSocket(
      { llmEngineWsUrl: fakeLlmEngine.url, conversationId: 'conv-1', botName: 'TestBot', auth, tts: fakeTts },
      hooks
    )

    const engineSocket = await engineServerSocketPromise
    await waitForServerEvent(engineSocket, 'conversation:join')

    // First question's own agent:responding, then its chunk raises the hand.
    engineSocket.emit('agent:responding', {})
    await wait(10)
    engineSocket.emit('message:chunk', { requestId: 'r1', text: 'Hello there', done: false })
    await wait(50)
    expect(hooks.onStateChange).toHaveBeenCalledWith('hand-raised')

    hooks.onStateChange.mockClear()
    hooks.onThinkingChime.mockClear()

    // A second question (its own respond() call) can fire its own agent:responding while the
    // first is still hand-raised, not yet called upon — must not drop the UI back to
    // 'thinking' mid-first-response, or chime over it.
    engineSocket.emit('agent:responding', {})
    await wait(20)

    expect(hooks.onStateChange).not.toHaveBeenCalledWith('thinking')
    expect(hooks.onThinkingChime).not.toHaveBeenCalled()
  })

  test('a message chunk announces hand-raised + chime, and a call-upon flushes it as speaking audio', async () => {
    const hooks = makeHooks()
    const { auth } = makeAuth()
    makeEngineSocket(
      { llmEngineWsUrl: fakeLlmEngine.url, conversationId: 'conv-1', botName: 'TestBot', auth, tts: fakeTts },
      hooks
    )

    const engineSocket = await engineServerSocketPromise
    await waitForServerEvent(engineSocket, 'conversation:join')

    engineSocket.emit('message:chunk', { requestId: 'r1', text: 'Hello there', done: false })
    await wait(50)
    expect(hooks.onChime).toHaveBeenCalledTimes(1)
    expect(hooks.onStateChange).toHaveBeenCalledWith('hand-raised')

    engineSocket.emit('message:chunk', { requestId: 'r1', text: '', done: true })
    await wait(20)

    engineSocket.emit('message:new', { channels: ['transcript'], body: 'go ahead TestBot' })
    await wait(20)

    expect(hooks.onStateChange).toHaveBeenCalledWith('speaking')
    // fakeTts's output isn't a real WAV, so envelope computation fails and falls back to []
    // (see the dedicated envelope-computation test below, and audioEnvelope.test.ts, for the
    // real-WAV path).
    expect(hooks.onAudioChunk).toHaveBeenCalledWith({
      audio: Buffer.from('Hello there'),
      envelope: [],
      envelopeWindowMs: ENVELOPE_WINDOW_MS
    })
  })

  test('a chunk with real WAV audio gets a non-empty amplitude envelope', async () => {
    const hooks = makeHooks()
    const { auth } = makeAuth()
    const wavTts = async () => buildTestWav([0, 16384, 32767, 16384, 0, -16384, -32768, -16384])
    makeEngineSocket(
      { llmEngineWsUrl: fakeLlmEngine.url, conversationId: 'conv-1', botName: 'TestBot', auth, tts: wavTts },
      hooks
    )

    const engineSocket = await engineServerSocketPromise
    await waitForServerEvent(engineSocket, 'conversation:join')

    engineSocket.emit('message:chunk', { requestId: 'r1', text: 'Hello there', done: false })
    await wait(50)
    engineSocket.emit('message:chunk', { requestId: 'r1', text: '', done: true })
    engineSocket.emit('message:new', { channels: ['transcript'], body: 'go ahead TestBot' })
    await wait(20)

    expect(hooks.onAudioChunk).toHaveBeenCalledTimes(1)
    const [chunk] = hooks.onAudioChunk.mock.calls[0]
    expect(chunk.envelope.length).toBeGreaterThan(0)
    expect(chunk.envelope[0]).toBeGreaterThan(0)
    expect(chunk.envelopeWindowMs).toBe(ENVELOPE_WINDOW_MS)
  })

  test('message:new on a channel other than transcript is ignored', async () => {
    const hooks = makeHooks()
    const { auth } = makeAuth()
    const { queue } = makeEngineSocket(
      { llmEngineWsUrl: fakeLlmEngine.url, conversationId: 'conv-1', botName: 'TestBot', auth, tts: fakeTts },
      hooks
    )

    const engineSocket = await engineServerSocketPromise
    await waitForServerEvent(engineSocket, 'conversation:join')

    engineSocket.emit('message:chunk', { requestId: 'r1', text: 'Hello there', done: false })
    await wait(50)

    engineSocket.emit('message:new', { channels: ['moderator'], body: 'go ahead TestBot' })
    await wait(50)

    expect(hooks.onAudioChunk).not.toHaveBeenCalled()
    expect(queue.hasPending()).toBe(true)
  })

  test('message:new with nothing pending is a no-op', async () => {
    const hooks = makeHooks()
    const { auth } = makeAuth()
    makeEngineSocket(
      { llmEngineWsUrl: fakeLlmEngine.url, conversationId: 'conv-1', botName: 'TestBot', auth, tts: fakeTts },
      hooks
    )

    const engineSocket = await engineServerSocketPromise
    await waitForServerEvent(engineSocket, 'conversation:join')

    expect(() => engineSocket.emit('message:new', { channels: ['transcript'], body: 'go ahead TestBot' })).not.toThrow()
    await wait(50)

    expect(hooks.onAudioChunk).not.toHaveBeenCalled()
    expect(hooks.onStateChange).not.toHaveBeenCalledWith('speaking')
  })

  test('message:new without a matching call-upon phrase does not flush', async () => {
    const hooks = makeHooks()
    const { auth } = makeAuth()
    const { queue } = makeEngineSocket(
      { llmEngineWsUrl: fakeLlmEngine.url, conversationId: 'conv-1', botName: 'TestBot', auth, tts: fakeTts },
      hooks
    )

    const engineSocket = await engineServerSocketPromise
    await waitForServerEvent(engineSocket, 'conversation:join')

    engineSocket.emit('message:chunk', { requestId: 'r1', text: 'Hello there', done: false })
    await wait(50)

    engineSocket.emit('message:new', { channels: ['transcript'], body: 'just chatting, nothing directed at the bot' })
    await wait(50)

    expect(hooks.onAudioChunk).not.toHaveBeenCalled()
    expect(queue.hasPending()).toBe(true)
  })

  test('a TTS failure for the only chunk so far is logged and never raises the hand for nothing', async () => {
    const hooks = makeHooks()
    const { auth } = makeAuth()
    const onLog = jest.fn<(message: string) => void>()
    const failingTts = async (): Promise<Buffer> => {
      throw new Error('tts boom')
    }
    makeEngineSocket(
      { llmEngineWsUrl: fakeLlmEngine.url, conversationId: 'conv-1', botName: 'TestBot', auth, tts: failingTts, onLog },
      hooks
    )

    const engineSocket = await engineServerSocketPromise
    await waitForServerEvent(engineSocket, 'conversation:join')

    engineSocket.emit('message:chunk', { requestId: 'r1', text: 'Hello there', done: false })
    await wait(50)

    // The hand only raises once a chunk actually has audio ready — a chunk that failed to
    // synthesize is nothing to announce, not just a delayed one.
    expect(hooks.onChime).not.toHaveBeenCalled()
    expect(hooks.onStateChange).not.toHaveBeenCalledWith('hand-raised')
    expect(hooks.onAudioChunk).not.toHaveBeenCalled()
    expect(onLog).toHaveBeenCalledWith(expect.stringContaining('TTS error'))
  })

  test('a later chunk still announces normally after an earlier one in the same response failed', async () => {
    const hooks = makeHooks()
    const { auth } = makeAuth()
    let callCount = 0
    const flakyTts = async (text: string): Promise<Buffer> => {
      callCount += 1
      if (callCount === 1) throw new Error('tts boom')
      return Buffer.from(text)
    }
    makeEngineSocket(
      { llmEngineWsUrl: fakeLlmEngine.url, conversationId: 'conv-1', botName: 'TestBot', auth, tts: flakyTts },
      hooks
    )

    const engineSocket = await engineServerSocketPromise
    await waitForServerEvent(engineSocket, 'conversation:join')

    engineSocket.emit('message:chunk', { requestId: 'r1', text: 'first chunk fails', done: false })
    await wait(50)
    expect(hooks.onChime).not.toHaveBeenCalled()

    engineSocket.emit('message:chunk', { requestId: 'r1', text: 'second chunk succeeds', done: false })
    await wait(50)
    expect(hooks.onChime).toHaveBeenCalledTimes(1)
    expect(hooks.onStateChange).toHaveBeenCalledWith('hand-raised')
  })

  test('a call-upon before TTS finishes still speaks the audio once it does, instead of losing it', async () => {
    const hooks = makeHooks()
    const { auth } = makeAuth()
    let resolveTts: (buf: Buffer) => void
    const slowTts = (text: string) =>
      new Promise<Buffer>((resolve) => {
        resolveTts = () => resolve(Buffer.from(text))
      })
    makeEngineSocket(
      { llmEngineWsUrl: fakeLlmEngine.url, conversationId: 'conv-1', botName: 'TestBot', auth, tts: slowTts },
      hooks
    )

    const engineSocket = await engineServerSocketPromise
    await waitForServerEvent(engineSocket, 'conversation:join')

    engineSocket.emit('message:chunk', { requestId: 'r1', text: 'Hello there', done: false })
    engineSocket.emit('message:chunk', { requestId: 'r1', text: '', done: true })
    await wait(20)

    // Called upon before the (still-pending) TTS conversion has resolved.
    engineSocket.emit('message:new', { channels: ['transcript'], body: 'go ahead TestBot' })
    await wait(20)

    expect(hooks.onStateChange).toHaveBeenCalledWith('speaking')
    expect(hooks.onAudioChunk).not.toHaveBeenCalled() // nothing to send yet — not lost, just not ready

    resolveTts!(Buffer.from('Hello there'))
    await wait(20)

    // Delivered once it's ready, with no further call-upon needed — this is the fix: a slow
    // chunk no longer gets silently dropped just because it wasn't ready at call-upon time.
    expect(hooks.onAudioChunk).toHaveBeenCalledWith(expect.objectContaining({ audio: Buffer.from('Hello there') }))
  })

  test('the server disconnecting resets the queue and goes idle', async () => {
    const hooks = makeHooks()
    const { auth } = makeAuth()
    const { queue } = makeEngineSocket(
      { llmEngineWsUrl: fakeLlmEngine.url, conversationId: 'conv-1', botName: 'TestBot', auth, tts: fakeTts },
      hooks
    )

    const engineSocket = await engineServerSocketPromise
    await waitForServerEvent(engineSocket, 'conversation:join')

    engineSocket.emit('message:chunk', { requestId: 'r1', text: 'Hello there', done: false })
    await wait(50)
    expect(hooks.onStateChange).toHaveBeenCalledWith('hand-raised')

    hooks.onStateChange.mockClear()
    engineSocket.disconnect()
    await wait(50)

    expect(hooks.onStateChange).toHaveBeenCalledWith('idle')
    expect(queue.hasPending()).toBe(false)
  })

  test('a reconnection refreshes the access token, then rejoins', async () => {
    const hooks = makeHooks()
    const { auth, refreshAccessToken } = makeAuth()
    const { socket } = makeEngineSocket(
      { llmEngineWsUrl: fakeLlmEngine.url, conversationId: 'conv-1', botName: 'TestBot', auth, tts: fakeTts },
      hooks
    )

    const engineSocket = await engineServerSocketPromise
    await waitForServerEvent(engineSocket, 'conversation:join')

    // 'reconnect' is fired by the Manager (socket.io), not the namespaced Socket — see the
    // comment in engineSocket.ts. Triggering it directly on the real object the code listens
    // on exercises the exact same wiring a genuine reconnection does, deterministically and
    // without waiting out socket.io's real (2s+) reconnection backoff.
    let rejoined = false
    engineSocket.once('conversation:join', (_payload, ack) => {
      rejoined = true
      ack?.({ ok: true })
    })
    // Manager#emit is typed to only accept its own reserved-event names, which excludes
    // 'reconnect' from the public signature — it's normally raised via the internal
    // emitReserved() helper. The underlying Emitter is untyped at runtime, so this still
    // triggers the real listener.
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    ;(socket.io as any).emit('reconnect', 1)
    await wait(20)

    expect(refreshAccessToken).toHaveBeenCalled()
    expect(rejoined).toBe(true)
  })
})
