import { check, record } from '@ra2remake/engine/packages/contracts/data.js'
import type { InputPort } from '@ra2remake/engine/packages/contracts/protocol.js'
import type { Pack } from '@ra2remake/engine/packages/content/index.js'
import { NetworkOutput } from '@ra2remake/engine/apps/network-output.js'
import {
  maxClientMessageLength,
  maxInputBatch,
  networkVersion,
  type Inventory,
  type ClientMessage,
  type ServerMessage,
  type Start,
  type ViewGrant,
} from '@ra2remake/engine/apps/network.js'
import { scenario } from '@ra2remake/engine/apps/play.js'
import { briefing } from '@ra2remake/engine/apps/briefing.js'
import type { LocalMatch } from '@ra2remake/engine/apps/local-match.js'
export * from '@ra2remake/engine/apps/network.js'

export type LobbyMessage =
  | Exclude<ServerMessage, { type: 'frame' | 'results' | 'projection' }>
  | { type: 'disconnect'; reason: string }

// The only writable side of an online seat. The server assigns actual
// command sequence numbers, including after resuming a saved game.
export class NetworkInput implements InputPort {
  private next = 0
  constructor(
    private readonly room: string,
    private readonly send: (message: ClientMessage) => void,
  ) {}
  submit(intent: Parameters<InputPort['submit']>[0]) {
    this.send({ type: 'input', room: this.room, intent })
    return ++this.next
  }
}
function serverOnly(): never {
  throw Error('SERVER_AUTHORITY')
}

// Compile local presentation and public rules for the verified map. No local
// simulation, bot or player-switching grant is created for a live session.
export class OnlineSeat {
  onSignal: (message: Extract<ServerMessage, { type: 'beacons' | 'taunt' }>) => void = () => {}
  signal(message: import('@ra2remake/engine/apps/network.js').FieldMessage) {
    if (this.live && !this.result && !this.grant.readOnly && this.canPlay())
      this.send({ ...message, room: this.start.room.id })
  }
  output: NetworkOutput
  grant: ViewGrant
  onView: () => void = () => {}
  readonly input: NetworkInput
  readonly match: LocalMatch
  private result: Extract<ServerMessage, { type: 'results' }>['results'] | undefined
  private live = true
  onFrame: () => void = () => {}
  constructor(
    readonly start: Start,
    packs: readonly Pack[],
    map: string,
    private readonly send: (message: ClientMessage) => void,
    private readonly canPlay: () => boolean,
  ) {
    const { compiled } = scenario(packs, map, true)
    const { rules, lock } = compiled
    check(lock.simulationHash === start.hash, 'INCOMPATIBLE_RULES')
    const { room, player } = start
    this.grant = start.grant
    this.output = new NetworkOutput(player, start.view)
    this.input = new NetworkInput(room.id, send)
    const strategies = room.seats.map((s) => s.bot ?? 'manual')
    const self = this
    const port: LocalMatch = {
      rules,
      labels: compiled.presentation,
      terrain: briefing(rules),
      players: rules.map.players,
      simulationHash: lock.simulationHash,
      presentationHash: lock.presentationHash,
      presentationChanged: false,
      strategies,
      replay: undefined,
      initialNotes: () => null,
      get nextTick() {
        return self.output.port.query().nextTick
      },
      get ended() {
        return !!self.result
      },
      overview() {
        check(self.grant.focus === 0, 'FORBIDDEN_SEAT')
        return self.output.port
      },
      observe(id) {
        check(id === self.output.player, 'FORBIDDEN_SEAT')
        return self.output.port
      },
      chart(id) {
        return port.observe(id).query()
      },
      send: (id, intent) => {
        if (this.grant.readOnly || id !== player || !this.live || this.result || !canPlay()) return false
        this.input.submit(intent)
        return true
      },
      automated: (id) => strategies[id - 1] !== 'manual',
      sendBatch: (id, intents) => {
        if (this.grant.readOnly || id !== player || !this.live || this.result || !canPlay()) return false
        for (const intent of intents) this.input.submit(intent)
        return true
      },
      advance: serverOnly,
      saveGame: serverOnly,
      recording: serverOnly,
      rewind: serverOnly,
      bookmark: serverOnly,
      stateHash: serverOnly,
      results: () => {
        check(this.result, 'MATCH_IN_PROGRESS')
        return this.result
      },
      close: () => {
        this.live = false
        this.onSignal = () => {}
        this.onFrame = () => {}
        this.onView = () => {}
        this.output.close()
      },
    }
    this.match = Object.freeze(port)
  }
  focus(player: number) {
    check(this.grant.readOnly && this.grant.choices.includes(player), 'FORBIDDEN_SEAT')
    this.send({ type: 'focus', room: this.start.room.id, player })
  }
  apply(packet: Extract<ServerMessage, { type: 'frame' | 'results' | 'projection' }>) {
    if (!this.live) return
    if (packet.type === 'frame') {
      this.output.accept(packet)
      this.onFrame()
    } else if (packet.type === 'projection') {
      this.output.close()
      this.grant = packet.grant
      this.output = new NetworkOutput(packet.view.info.player, packet.view)
      this.onView()
    } else this.result = packet.results
  }
}

// A selection can submit hundreds of commands synchronously. Capture the
// intent immediately, then write them in order before the next event, a
// control message or a disconnect. Never combine rooms or socket lifetimes.
export class ClientSender {
  private pending: { room: string; prefix: string; intents: string[]; length: number } | undefined
  constructor(private readonly write: (data: string) => void) {}
  send(packet: ClientMessage) {
    if (packet.type !== 'input') {
      this.flush()
      this.write(JSON.stringify(packet))
      return
    }
    const intent = JSON.stringify(packet.intent)
    check(intent, 'INVALID_INPUT')
    const p = this.pending
    if (
      p &&
      p.room === packet.room &&
      p.intents.length < maxInputBatch &&
      p.length + 1 + intent.length <= maxClientMessageLength
    ) {
      p.intents.push(intent)
      p.length += 1 + intent.length
      return
    }
    this.flush()
    const room = packet.room
    const prefix = '{"type":"inputs","room":' + JSON.stringify(room) + ',"intents":['
    const batch = (this.pending = {
      room,
      prefix,
      intents: [intent],
      length: prefix.length + intent.length + 2,
    })
    queueMicrotask(() => {
      if (batch === this.pending) this.flush()
    })
  }
  flush() {
    const p = this.pending
    if (!p) return
    this.pending = undefined
    this.write(
      p.intents.length === 1
        ? '{"type":"input","room":' + JSON.stringify(p.room) + ',"intent":' + p.intents[0] + '}'
        : p.prefix + p.intents.join(',') + ']}',
    )
  }
}

export class Connection {
  private socket: WebSocket | undefined
  private sender: ClientSender | undefined
  private active: OnlineSeat | undefined
  private playing = false
  private pendingResult: Extract<ServerMessage, { type: 'results' }> | undefined
  private start: Start | undefined
  constructor(private readonly receive: (message: LobbyMessage) => void) {}
  private release() {
    this.playing = false
    this.pendingResult = undefined
    this.start = undefined
    this.active?.match.close()
    this.active = undefined
  }
  get connected() {
    return this.socket?.readyState === WebSocket.OPEN
  }
  connect(address: string, user: string, inventory: Inventory) {
    const url = new URL(address)
    check(['ws:', 'wss:'].includes(url.protocol) && !url.username && !url.password, 'INVALID_ADDRESS')
    this.close()
    const socket = (this.socket = new WebSocket(url))
    this.sender = new ClientSender((data) => {
      if (socket.readyState === WebSocket.OPEN) socket.send(data)
    })
    let reason = 'CONNECTION_LOST'
    socket.addEventListener('open', () => {
      if (socket === this.socket)
        this.send({ type: 'hello', version: networkVersion, user, ...inventory })
    })
    socket.addEventListener('message', (event) => {
      if (socket !== this.socket) return
      try {
        const packet: ServerMessage = JSON.parse(String(event.data))
        check(record(packet as unknown) && typeof packet.type === 'string', 'INVALID_MESSAGE')
        if (packet.type === 'welcome') check(packet.version === networkVersion, 'INCOMPATIBLE_PROTOCOL')
        if (packet.type === 'taunt' || packet.type === 'beacons') {
          this.active?.onSignal(packet)
          return
        }
        if (packet.type === 'results' && !this.active && this.start) {
          this.pendingResult = packet
          return
        }
        if (packet.type === 'frame' || packet.type === 'results' || packet.type === 'projection') {
          check(this.active, 'NOT_PLAYING')
          this.active.apply(packet)
          return
        }
        if (packet.type === 'begin') {
          check(!this.start, 'UNEXPECTED_START')
          this.start = packet
        }
        if (packet.type === 'room')
          this.playing = packet.room.id === this.start?.room.id && packet.room.phase === 'playing'
        if (packet.type === 'left') {
          this.playing = false
          try {
            this.receive(packet)
          } finally {
            this.release()
          }
        } else this.receive(packet)
      } catch (error) {
        reason = error instanceof Error ? error.message : 'INVALID_MESSAGE'
        socket.close()
      }
    })
    socket.addEventListener('error', () => {
      reason = 'CONNECTION_FAILED'
    })
    socket.addEventListener('close', () => {
      if (socket !== this.socket) return
      this.socket = undefined
      this.sender = undefined
      this.playing = false
      try {
        this.receive({ type: 'disconnect', reason })
      } finally {
        this.release()
      }
    })
  }
  bind(start: Start, packs: readonly Pack[], map: string) {
    check(start === this.start && this.connected && !this.active, 'STALE_START')
    const seat = new OnlineSeat(
      start,
      packs,
      map,
      (m) => this.send(m),
      () => this.playing && this.connected,
    )
    if (this.pendingResult) seat.apply(this.pendingResult)
    this.active = seat
    return seat
  }
  ready(seat: OnlineSeat) {
    check(seat === this.active && seat.start === this.start, 'STALE_START')
    if (seat.match.ended) return
    this.send({ type: 'ready', room: seat.start.room.id, hash: seat.match.simulationHash })
  }
  send(packet: ClientMessage) {
    check(this.sender && this.connected, 'NOT_CONNECTED')
    this.sender.send(packet)
  }
  close() {
    const socket = this.socket
    this.sender?.flush()
    this.sender = undefined
    this.socket = undefined
    this.release()
    socket?.close()
  }
}
