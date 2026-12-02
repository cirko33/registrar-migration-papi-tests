import { blake2AsHex } from "@polkadot/util-crypto"
import { AccountId } from "polkadot-api"
import { getFakeTxCreator } from "polkadot-api/tx-creator"
import { mergeUint8, toHex } from "polkadot-api/utils"
import { filter, firstValueFrom } from "rxjs"
import { CORETIME_ID, type Chain, type Net } from "./chains"

export type ChainEvent = { type: string; value: { type: string; value: any } }

const account = AccountId(0)

/** Public key of an address, to compare accounts across chains. */
export const pk = (address: string) => toHex(account.enc(address))

/** `para` + id on the relay becomes `sibl` + id on Coretime; every other account stays. */
export const translateManager = (address: string): string => {
  const bytes = account.enc(address)
  const isPara =
    new TextDecoder().decode(bytes.slice(0, 4)) === "para" && bytes.slice(8).every((b) => b === 0)
  if (!isPara) return address
  const sibling = new Uint8Array(32)
  sibling.set(new TextEncoder().encode("sibl"))
  sibling.set(bytes.slice(4, 8), 4)
  return account.dec(sibling)
}

/** Account of a pallet id such as `py/xcmch`. */
export const palletAccount = (id: string): string => {
  const bytes = new Uint8Array(32)
  bytes.set(new TextEncoder().encode("modl" + id))
  return account.dec(bytes)
}

export const pick = (events: ChainEvent[], pallet: string, name: string) =>
  events.filter((e) => e.type === pallet && e.value.type === name).map((e) => e.value.value)

/** Wait until the client has seen the fork's head as finalized, so reads default to it. */
const sync = async (chain: Chain) => {
  const head = chain.ctx.chain.head.hash
  await firstValueFrom(chain.client.finalizedBlock$.pipe(filter((b) => b.hash === head)))
}

/** Build one block and return its events. Fails if a queued message failed in it. */
export const build = async (chain: Chain, params?: Record<string, unknown>): Promise<ChainEvent[]> => {
  await chain.ctx.chain.newBlock(params as any)
  await sync(chain)
  const records: { event: ChainEvent }[] = await (chain.api as any).query.System.Events.getValue()
  const events = records.map((r) => r.event)

  const failed = [
    ...pick(events, "MessageQueue", "ProcessingFailed"),
    ...pick(events, "MessageQueue", "Processed").filter((e) => !e.success),
  ]
  if (failed.length > 0) {
    throw new Error(
      `${chain.name} #${chain.ctx.chain.head.number}: a message failed: ${json(failed)}\n${json(events)}`,
    )
  }
  return events
}

/** One relay block, then one block on each parachain, which takes what the relay sent. */
export const round = async (net: Net) => ({
  relay: await build(net.relay),
  coretime: await build(net.coretime),
  assetHub: await build(net.assetHub),
})

/** Queue `call` to run as Root in the next relay block. */
export const rootOnRelay = async (net: Net, call: Uint8Array) => {
  if (call.length > 128) throw new Error(`call is ${call.length} bytes, over the inline limit of 128`)
  const at = net.relay.ctx.chain.head.number + 1
  await net.relay.ctx.dev.setStorage({
    Scheduler: {
      Agenda: [[[at], [{ call: { Inline: toHex(call) }, origin: { system: "Root" } }]]],
    },
  })
}

/** The Root call queued by `rootOnRelay` ran in this block and succeeded. */
export const expectRootOk = (events: ChainEvent[]) => {
  const [dispatched] = pick(events, "Scheduler", "Dispatched")
  if (!dispatched) throw new Error(`the scheduled Root call did not run:\n${json(events)}`)
  if (!dispatched.result.success) throw new Error(`the Root call failed: ${json(dispatched.result)}`)
}

/** Queue `call` to run as Root on Coretime: the next relay block sends it, the Coretime block after runs it. */
export const rootOnCoretime = async (net: Net, call: Uint8Array) => {
  const send = net.relay.api.tx.XcmPallet.send({
    dest: { type: "V5", value: { parents: 0, interior: { type: "X1", value: { type: "Parachain", value: CORETIME_ID } } } },
    message: {
      type: "V5",
      value: [
        { type: "UnpaidExecution", value: { weight_limit: { type: "Unlimited", value: undefined }, check_origin: undefined } },
        { type: "Transact", value: { origin_kind: { type: "Superuser", value: undefined }, fallback_max_weight: undefined, call } },
      ],
    },
  } as any)
  await rootOnRelay(net, await send.getEncodedData())
}

/** `tx` signed for `who`. The forks accept the placeholder signature, so `who` can be any account. */
export const signedBy = async (tx: any, who: string): Promise<string> => toHex(await tx.create(getFakeTxCreator(who)))

const compact = (n: number) => {
  if (n < 1 << 6) return new Uint8Array([n << 2])
  if (n < 1 << 14) return new Uint8Array([((n << 2) | 1) & 0xff, n >> 6])
  throw new Error(`${n} bytes is more than this helper encodes`)
}

/**
 * `call` as a general (v5) transaction: no signer, the relay's extensions at their defaults
 * (immortal, nonce 0, no tip, no metadata hash), which is one zero byte each.
 */
export const generalTx = (call: Uint8Array): string => {
  const body = mergeUint8([new Uint8Array([0b0100_0101, 0]), new Uint8Array(4), call])
  return toHex(mergeUint8([compact(body.length), body]))
}

/** Why each failed extrinsic of the block failed, as `Pallet.Error`. */
export const failures = (events: ChainEvent[]): string[] =>
  pick(events, "System", "ExtrinsicFailed").map(({ dispatch_error: e }) =>
    e.type === "Module" ? `${e.value.type}.${e.value.value.type}` : e.type,
  )

export const blake2 = (bytes: Uint8Array) => blake2AsHex(bytes, 256)

export const json = (value: unknown) =>
  JSON.stringify(
    value,
    (_, v) => (typeof v === "bigint" ? v.toString() : v instanceof Uint8Array ? toHex(v) : v),
    2,
  )
