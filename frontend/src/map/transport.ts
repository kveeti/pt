import { Effect, Schema, Stream } from "effect"
import type { LiveMessage, VehicleInfoMessage } from "./protocol.ts"

export const ConnectionStatus = Schema.Literals(["connecting", "connected", "reconnecting", "unsupported"])
export type ConnectionStatus = typeof ConnectionStatus.Type

const RECONNECT_BASE_MS = 1000
const RECONNECT_MAX_MS = 15_000

const textEncoder = new TextEncoder()
const textDecoder = new TextDecoder()

export interface LiveTransportHandle {
  readonly sendWanted: (line: string) => void
  readonly reconnect: () => void
  readonly getState: () => "connecting" | "connected"
  readonly getConnectCount: () => number
}

export interface LiveTransportCallbacks {
  readonly signal: AbortSignal
  readonly onStatus: (status: ConnectionStatus) => void
  readonly onConnected: (transport: WebTransport) => void
  readonly onDisconnected: () => void
  readonly onBinary: (bytes: Uint8Array) => void
  readonly onMessage: (message: LiveMessage) => void
  readonly onOverview: (vehicles: VehicleInfoMessage["vehicles"], binary: Uint8Array) => void
  readonly onStreamBytes: (byteLength: number) => void
  readonly onStreamMessage: () => void
}

const waitUntilOnlineAndVisible = () =>
  Effect.callback<void>((resume) => {
    const check = () => {
      if (!document.hidden && navigator.onLine !== false) {
        cleanup()
        resume(Effect.void)
      }
    }
    const cleanup = () => {
      document.removeEventListener("visibilitychange", check)
      window.removeEventListener("online", check)
    }
    if (!document.hidden && navigator.onLine !== false) {
      resume(Effect.void)
      return
    }
    document.addEventListener("visibilitychange", check)
    window.addEventListener("online", check)
    return Effect.sync(cleanup)
  })

export const forkLiveTransport = (callbacks: LiveTransportCallbacks) =>
  Effect.gen(function*() {
    let activeTransport: WebTransport | null = null
    let sendLine: ((line: string) => void) | null = null
    let sentWanted = ""
    let connectionState: "connecting" | "connected" = "connecting"
    let connectCount = 0
    let failedAttempts = 0
    let reportedStatus: ConnectionStatus = "connecting"

    const emitStatus = (status: ConnectionStatus) => {
      if (status === reportedStatus) return
      reportedStatus = status
      callbacks.onStatus(status)
    }

    const handle: LiveTransportHandle = {
      sendWanted: (line) => {
        if (sendLine === null || line === sentWanted) return
        sentWanted = line
        sendLine(line)
      },
      reconnect: () => {
        activeTransport?.close()
      },
      getState: () => connectionState,
      getConnectCount: () => connectCount
    }

    if (typeof WebTransport === "undefined") {
      emitStatus("unsupported")
      return handle
    }

    let backoffMs = RECONNECT_BASE_MS

    const connectOnce = Effect.scoped(
      Effect.gen(function*() {
        yield* waitUntilOnlineAndVisible()
        if (connectCount > 0 || failedAttempts >= 2) emitStatus("reconnecting")
        const { port, certificateHash } = yield* Effect.tryPromise(async () => {
          const response = await fetch("/api/webtransport", { signal: callbacks.signal })
          if (!response.ok) throw new Error(`webtransport config: ${response.status}`)
          return await response.json() as { readonly port: number; readonly certificateHash: Array<number> }
        })
        const transport = yield* Effect.acquireRelease(
          Effect.sync(() =>
            new WebTransport(`https://${location.hostname}:${port}`, {
              serverCertificateHashes: [{ algorithm: "sha-256", value: new Uint8Array(certificateHash) }]
            })
          ),
          (transport) =>
            Effect.sync(() => {
              if (activeTransport === transport) {
                activeTransport = null
                callbacks.onDisconnected()
              }
              sendLine = null
              connectionState = "connecting"
              transport.close()
            })
        )
        yield* Effect.tryPromise(() => transport.ready)
        const liveStream = yield* Effect.tryPromise(() => transport.createBidirectionalStream())
        const writer = liveStream.writable.getWriter()

        activeTransport = transport
        connectionState = "connected"
        failedAttempts = 0
        backoffMs = RECONNECT_BASE_MS
        connectCount++
        sentWanted = ""
        sendLine = (line) => {
          writer.write(textEncoder.encode(line + "\n")).catch(() => {
            if (activeTransport === transport) transport.close()
          })
        }
        emitStatus("connected")
        callbacks.onConnected(transport)

        const liveUpdates = Stream.fromReadableStream({
          evaluate: () => liveStream.readable as ReadableStream<Uint8Array>,
          onError: (error) => error
        }).pipe(
          Stream.tap((chunk) => Effect.sync(() => callbacks.onStreamBytes(chunk.byteLength))),
          Stream.decodeText,
          Stream.splitLines,
          Stream.runForEach((line) =>
            Effect.try(() => {
              if (line.length === 0) return
              callbacks.onStreamMessage()
              callbacks.onMessage(JSON.parse(line) as LiveMessage)
            })
          ),
          Effect.andThen(Effect.fail(new Error("webtransport live stream closed")))
        )

        const datagramLoop = Effect.tryPromise(async () => {
          const reader = (transport.datagrams.readable as ReadableStream<Uint8Array>).getReader()
          try {
            for (;;) {
              const { done, value } = await reader.read()
              if (done) throw new Error("webtransport datagrams closed")
              if (value !== undefined) callbacks.onBinary(value)
            }
          } finally {
            reader.releaseLock()
          }
        })

        const overviewLoop = Effect.tryPromise(async () => {
          const reader = (transport.incomingUnidirectionalStreams as ReadableStream<ReadableStream<Uint8Array>>).getReader()
          try {
            for (;;) {
              const { done, value: stream } = await reader.read()
              if (done) throw new Error("webtransport overview streams closed")
              if (stream === undefined) continue
              const bytes = new Uint8Array(await new Response(stream).arrayBuffer())
              const lineEnd = bytes.indexOf(10)
              if (lineEnd < 0) throw new Error("malformed overview stream")
              const message = JSON.parse(textDecoder.decode(bytes.subarray(0, lineEnd))) as VehicleInfoMessage
              callbacks.onOverview(message.vehicles, bytes.subarray(lineEnd + 1))
            }
          } finally {
            reader.releaseLock()
          }
        })

        yield* Effect.raceAll([liveUpdates, datagramLoop, overviewLoop])
      })
    )

    const connectLoop = Effect.forever(
      connectOnce.pipe(
        Effect.catch(() =>
          Effect.gen(function*() {
            failedAttempts++
            if (connectCount > 0 || failedAttempts >= 2) emitStatus("reconnecting")
            const jitter = 0.8 + Math.random() * 0.4
            const sleepMs = Math.round(backoffMs * jitter)
            backoffMs = Math.min(RECONNECT_MAX_MS, backoffMs * 2)
            yield* Effect.sleep(`${sleepMs} millis`)
          })
        )
      )
    )

    yield* connectLoop.pipe(Effect.forkScoped)
    return handle
  })
