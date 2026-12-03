import { AccountId } from "polkadot-api"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { type Net, setup } from "./chains"
import {
  blake2,
  build,
  expectRootOk,
  failures,
  generalTx,
  json,
  palletAccount,
  pick,
  pk,
  rootOnCoretime,
  rootOnRelay,
  round,
  signedBy,
  translateManager,
} from "./helpers"

type Para = {
  id: number
  manager: string
  deposit: bigint
  locked: boolean | undefined
  /** Length of the head the relay holds for it; undefined when nothing is registered. */
  headLen: number | undefined
}

type Balance = { free: bigint; reserved: bigint }

let net: Net
const pre = {
  paras: [] as Para[],
  nextFreeParaId: 0,
  relayAccounts: new Map<string, Balance>(),
  coretimeAccounts: new Map<string, Balance>(),
  issuance: { relay: 0n, coretime: 0n, assetHub: 0n },
  ahChecking: 0n,
}
/** Deposits Coretime's registrar could not take while the paras arrived, by para id. */
const depositsNotTaken = new Map<number, number>()
/** The para the registration flow creates. */
let newPara = 0
/** A migrated para the relay runs, for the head and code steps. */
let live = 0

const total = (b: Balance) => b.free + b.reserved
const AH_CHECKING = palletAccount("py/xcmch")

// Coretime's registrar prices, as `ahm_v2.rs` in its runtime sets them.
const UNIT = 10_000_000_000n
const PARA_ID_DEPOSIT = 100n * UNIT
const BYTE_DEPOSIT = UNIT / 1_000n
const FIRST_PUBLIC_PARA_ID = 2000

// Nobody on the live chain. The forks accept a placeholder signature for any account.
const NEWCOMER = AccountId(0).dec(new Uint8Array(32).fill(0xaa))
const CODE = new Uint8Array(32).fill(7)
const GENESIS_HEAD = new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8])
const NEXT_HEAD = new Uint8Array([9, 9, 9, 9])
const SET_HEAD = new Uint8Array([4, 3, 2, 1])
const NEW_CODE = new Uint8Array(32).fill(8)

const balancesOf = async (api: any, who: string[]): Promise<Balance[]> =>
  (await api.query.System.Account.getValues(who.map((w) => [w]))).map((a: any) => a.data)

const ids = (events: any[], pallet: string, name: string): number[] =>
  pick(events, pallet, name).map((e) => e.para_id)

/** What `who` has on hold on Coretime for `pallet`'s `reason`. */
const heldOnCoretime = async (who: string, pallet: string, reason: string): Promise<bigint> =>
  (await net.coretime.api.query.Balances.Holds.getValue(who))
    .filter((h: any) => h.id.type === pallet && h.id.value.type === reason)
    .reduce((sum: bigint, h: any) => sum + h.amount, 0n)

const registrationDeposit = async (headLen: number) => {
  const config = await net.coretime.api.query.ParachainSystem.HostConfiguration.getValue()
  return BigInt(headLen + config!.max_code_size) * BYTE_DEPOSIT
}

/** Add `amount` to what `who` has free on Coretime, leaving the rest of the account as it is. */
const fundOnCoretime = async (who: string, amount: bigint) => {
  const account = await net.coretime.api.query.System.Account.getValue(who)
  const data = Object.fromEntries(
    Object.entries({ ...account.data, free: account.data.free + amount }).map(([k, v]) => [k, v.toString()]),
  )
  await net.coretime.ctx.dev.setStorage({ System: { Account: [[[who], { ...account, data }]] } })
}

/**
 * `manager` registers the reserved `id` from Coretime, the code lands on the relay and the verdict
 * comes back. Returns the registration deposit taken.
 */
const registerThroughRelay = async (id: number, manager: string): Promise<bigint> => {
  const { relay, coretime } = net
  const held = await heldOnCoretime(manager, "RegistrarPara", "Registration")

  // Coretime takes the registration deposit and asks the relay, which waits for the code.
  const register = coretime.api.tx.RegistrarPara.register({
    para_id: id,
    genesis_head: GENESIS_HEAD,
    code_len: CODE.length,
    code_hash: blake2(CODE),
  })
  let events = await build(coretime, { transactions: [await signedBy(register, manager)] })
  expect(failures(events)).toEqual([])
  expect(ids(events, "RegistrarPara", "RegisterRequested")).toEqual([id])
  expect((await coretime.api.query.RegistrarPara.Paras.getValue(id))?.state.type).toBe("Pending")
  const deposit = await registrationDeposit(GENESIS_HEAD.length)
  expect(await heldOnCoretime(manager, "RegistrarPara", "Registration")).toBe(held + deposit)

  // Trusted code needs no validator vote. Same relay block as the request.
  const trust = relay.api.tx.Paras.add_trusted_validation_code({ validation_code: CODE })
  await rootOnRelay(net, await trust.getEncodedData())
  events = await build(relay)
  expectRootOk(events)
  expect(ids(events, "RegistrarRelay", "RegistrationPending")).toEqual([id])

  // Anyone uploads the code, with no signer.
  const upload = relay.api.tx.RegistrarRelay.apply_authorized_code({ para_id: id, validation_code: CODE })
  events = await build(relay, { transactions: [generalTx(await upload.getEncodedData())] })
  expect(failures(events)).toEqual([])
  expect(ids(events, "RegistrarRelay", "Registered")).toEqual([id])
  expect((await relay.api.query.Paras.ParaLifecycles.getValue(id))?.type).toBe("Onboarding")
  expect(await relay.api.query.RegistrarRelay.PendingRegistrations.getValue(id)).toBeUndefined()
  // The relay's own registrar keeps the manager and no deposit.
  const onRelay = await relay.api.query.Registrar.Paras.getValue(id)
  expect(pk(onRelay!.manager)).toBe(pk(manager))
  expect(onRelay!.deposit).toBe(0n)

  events = await build(coretime)
  expect(ids(events, "RegistrarPara", "Registered")).toEqual([id])
  const record = await coretime.api.query.RegistrarPara.Paras.getValue(id)
  expect(record!.state).toEqual({ type: "Registered", value: { ticket: deposit } })
  return deposit
}

/**
 * Root sends `call` to Coretime's registrar. Returns the events of the Coretime block that ran it,
 * of the relay block that handled the request and of the Coretime block that took the answer.
 */
const rootRequest = async (call: Uint8Array) => {
  await rootOnCoretime(net, call)
  expectRootOk(await build(net.relay))
  const requested = await build(net.coretime)
  return { requested, relay: await build(net.relay), coretime: await build(net.coretime) }
}

/**
 * Migrated paras the relay runs in `lifecycle`, locked and with no code upgrade under way, lowest
 * id first. Public ones unless `system`.
 */
const migratedLive = async (lifecycle: "Parachain" | "Parathread", system = false): Promise<number[]> => {
  const { relay } = net
  const keys = pre.paras
    .filter((p) => p.headLen !== undefined && p.locked === true && p.id < FIRST_PUBLIC_PARA_ID === system)
    .sort((a, b) => a.id - b.id)
    .map((p) => [p.id] as [number])
  const lifecycles = await relay.api.query.Paras.ParaLifecycles.getValues(keys)
  const upgrading = await relay.api.query.Paras.FutureCodeHash.getValues(keys)
  const restricted = await relay.api.query.Paras.UpgradeRestrictionSignal.getValues(keys)
  return keys
    .map(([id]) => id)
    .filter((_, i) => lifecycles[i]?.type === lifecycle && !upgrading[i] && !restricted[i])
}

beforeAll(async () => {
  net = await setup()
})

afterAll(async () => {
  await net?.teardown()
})

describe("AHM v2 on a fork of Polkadot", () => {
  it("records what the relay holds before the migration", async () => {
    const { relay, coretime, assetHub } = net

    const lifecycles = new Map(
      (await relay.api.query.Paras.ParaLifecycles.getEntries()).map((e) => [e.keyArgs[0], e.value.type]),
    )
    const records = await relay.api.query.Registrar.Paras.getEntries()
    const heads = await relay.api.query.Paras.Heads.getValues(records.map((r) => r.keyArgs))

    for (const [i, { keyArgs, value }] of records.entries()) {
      const id = keyArgs[0]
      const lifecycle = lifecycles.get(id)
      let headLen: number | undefined
      if (lifecycle === "Onboarding") {
        const genesis = await relay.api.query.Paras.UpcomingParasGenesis.getValue(id)
        headLen = genesis?.genesis_head.length ?? 0
      } else if (lifecycle && !lifecycle.startsWith("Offboarding")) {
        headLen = heads[i]?.length ?? 0
      }
      pre.paras.push({ id, manager: value.manager, deposit: value.deposit, locked: value.locked, headLen })
    }
    pre.nextFreeParaId = await relay.api.query.Registrar.NextFreeParaId.getValue()

    const noConsumer: string[] = []
    for (const { keyArgs, value } of await relay.api.query.System.Account.getEntries()) {
      pre.relayAccounts.set(keyArgs[0], value.data)
      if (value.consumers === 0 && (value.data.reserved > 0n || value.data.frozen > 0n)) noConsumer.push(keyArgs[0])
    }
    console.log(`relay accounts with a reserve or a freeze but no consumer: ${noConsumer.length}${noConsumer.map((a) => `\n  ${a}`).join("")}`)
    const destinations = [...new Set([...pre.relayAccounts.keys()].map(translateManager))]
    const landed = await balancesOf(coretime.api, destinations)
    destinations.forEach((who, i) => pre.coretimeAccounts.set(who, landed[i]))

    pre.issuance.relay = await relay.api.query.Balances.TotalIssuance.getValue()
    pre.issuance.coretime = await coretime.api.query.Balances.TotalIssuance.getValue()
    pre.issuance.assetHub = (await assetHub.api.query.Balances.TotalIssuance.getValue()) as bigint
    pre.ahChecking = total((await balancesOf(assetHub.api, [AH_CHECKING]))[0])

    console.log(
      `relay before: ${pre.paras.length} paras (${pre.paras.filter((p) => p.headLen !== undefined).length} with a head), ` +
        `${pre.relayAccounts.size} accounts, next free para id ${pre.nextFreeParaId}`,
    )
    expect(pre.paras.length).toBeGreaterThan(0)
    expect(await coretime.api.query.CtMigrator.CtMintedTotal.getValue()).toBe(0n)
    expect(await coretime.api.query.RegistrarPara.Paras.getEntries(), "Coretime's registrar starts empty").toEqual([])
  })

  it("runs the migration to completion", async () => {
    const { relay, coretime } = net

    const now = await relay.api.query.Timestamp.Now.getValue()
    const schedule = relay.api.tx.Rc2Migrator.schedule_migration({
      start: now + 12_000n,
      warm_up: 2,
      cool_off: 2,
    })
    await rootOnRelay(net, await schedule.getEncodedData())

    let done = false
    for (let i = 0; i < 100 && !done; i++) {
      const started = Date.now()
      const events = await round(net)
      if (i === 0) expectRootOk(events.relay)

      for (const t of pick(events.relay, "Rc2Migrator", "StageTransition")) {
        console.log(`relay #${relay.ctx.chain.head.number}: ${t.old.type} -> ${t.new.type}`)
      }
      for (const t of pick(events.coretime, "CtMigrator", "StageTransition")) {
        console.log(`coretime #${coretime.ctx.chain.head.number}: ${t.old.type} -> ${t.new.type}`)
      }
      for (const e of pick(events.coretime, "CtMigrator", "AccountsReceived")) {
        console.log(`coretime: accounts received, ${e.count_good} good, ${e.count_bad} bad`)
      }
      for (const e of pick(events.coretime, "CtMigrator", "ParasReceived")) {
        console.log(`coretime: paras received, ${e.count_good} good, ${e.count_bad} bad`)
      }
      for (const e of pick(events.coretime, "RegistrarPara", "Unexpected")) {
        if (e.type !== "MigratedDepositNotTaken") throw new Error(`registrar reported ${json(e)}`)
        depositsNotTaken.set(e.value.para_id, (depositsNotTaken.get(e.value.para_id) ?? 0) + 1)
      }

      const rcStage = await relay.api.query.Rc2Migrator.RcMigrationStage.getValue()
      const ctStage = await coretime.api.query.CtMigrator.CtMigrationStage.getValue()
      done = rcStage.type === "MigrationDone" && ctStage.type === "MigrationDone"
      console.log(`round ${i}: relay ${rcStage.type}, coretime ${ctStage.type} (${Date.now() - started} ms)`)
    }
    expect(done, "the migration did not finish in 100 rounds").toBe(true)

    // Let anything still queued land.
    await round(net)
    await round(net)
  })

  it("moved the accounts", async () => {
    const { relay, coretime, assetHub } = net
    const booked = await relay.api.query.Rc2Migrator.RcMigratedBalance.getValue()

    // Relay: an account either left whole or was left alone for a later stage.
    const who = [...pre.relayAccounts.keys()]
    const after = await balancesOf(relay.api, who)
    let migrated = 0n
    let left = 0
    const changed: string[] = []
    who.forEach((address, i) => {
      const before = pre.relayAccounts.get(address)!
      if (after[i].free === 0n && after[i].reserved === 0n) {
        migrated += total(before)
        if (total(before) > 0n) left++
      } else if (total(after[i]) !== total(before)) {
        changed.push(`${address}: ${total(before)} -> ${total(after[i])}`)
      }
    })
    console.log(`relay: ${left} of ${who.length} accounts left, ${migrated} planck`)
    console.log(`booked: ${json(booked)}`)
    expect(changed, "accounts that neither left whole nor stayed untouched").toEqual([])
    expect(booked.ct_reserved + booked.ct_free + booked.ah_free).toBe(migrated)
    expect(await relay.api.query.Balances.TotalIssuance.getValue()).toBe(pre.issuance.relay - migrated)

    // Coretime: minted exactly what the relay booked for it, to the migrated accounts.
    const failed = await coretime.api.query.CtMigrator.FailedAccounts.getEntries()
    expect(failed.map((f) => f.keyArgs[0]), "accounts Coretime could not integrate").toEqual([])
    const minted = await coretime.api.query.CtMigrator.CtMintedTotal.getValue()
    expect(minted).toBe(booked.ct_reserved + booked.ct_free)
    expect(await coretime.api.query.Balances.TotalIssuance.getValue()).toBe(pre.issuance.coretime + minted)
    const destinations = [...pre.coretimeAccounts.keys()]
    const landed = await balancesOf(coretime.api, destinations)
    const arrived = destinations.reduce(
      (sum, dest, i) => sum + total(landed[i]) - total(pre.coretimeAccounts.get(dest)!),
      0n,
    )
    expect(arrived).toBe(minted)

    // Asset Hub: a teleport in is paid by the checking account and mints nothing.
    const paid = pre.ahChecking - total((await balancesOf(assetHub.api, [AH_CHECKING]))[0])
    expect(paid).toBe(booked.ah_free)
  })

  it("moved the paras into Coretime's registrar", async () => {
    const { relay, coretime } = net

    expect(await relay.api.query.Registrar.Paras.getEntries(), "paras left on the relay").toEqual([])

    const refused = await coretime.api.query.CtMigrator.FailedParas.getEntries()
    for (const { keyArgs, value } of refused) console.log(`para ${keyArgs[0]} was refused: ${json(value)}`)
    expect(refused.map((r) => r.keyArgs[0]), "paras Coretime's registrar refused").toEqual([])

    const records = new Map(
      (await coretime.api.query.RegistrarPara.Paras.getEntries()).map((e) => [e.keyArgs[0], e.value]),
    )
    expect(records.size).toBe(pre.paras.length)

    // What each manager must have on hold: one reservation per para, one registration per registered para.
    const owed = new Map<string, { reservation: bigint; registration: bigint }>()
    const unpaid: string[] = []
    const short = new Map<string, { paras: number[]; missing: bigint }>()
    for (const para of pre.paras) {
      const got = records.get(para.id)
      expect(got, `para ${para.id} did not arrive`).toBeDefined()
      expect(pk(got!.manager), `manager of para ${para.id}`).toBe(pk(translateManager(para.manager)))
      expect(got!.locked, `lock of para ${para.id}`).toBe(para.locked)
      expect(got!.state.type, `state of para ${para.id}`).toBe(para.headLen === undefined ? "Reserved" : "Registered")

      const registration = got!.state.type === "Registered" ? got!.state.value.ticket : undefined
      const missing: string[] = []
      if (para.id < FIRST_PUBLIC_PARA_ID) {
        // System paras pay nothing.
        expect(got!.reservation, `reservation of system para ${para.id}`).toBeUndefined()
        expect(registration, `registration deposit of system para ${para.id}`).toBeUndefined()
      } else {
        if (got!.reservation === undefined) missing.push("reservation")
        else expect(got!.reservation, `reservation of para ${para.id}`).toBe(PARA_ID_DEPOSIT)
        if (para.headLen !== undefined) {
          if (registration === undefined) missing.push("registration")
          else expect(registration, `registration deposit of para ${para.id}`).toBe(await registrationDeposit(para.headLen))
        }
      }
      // Every deposit not taken was reported, and nothing else was.
      expect(depositsNotTaken.get(para.id) ?? 0, `deposits para ${para.id} reported as not taken`).toBe(missing.length)
      if (missing.length > 0) {
        unpaid.push(`${para.id} (${missing.join(", ")}; had ${para.deposit} on the relay)`)
        const s = short.get(para.manager) ?? { paras: [], missing: 0n }
        s.paras.push(para.id)
        if (missing.includes("reservation")) s.missing += PARA_ID_DEPOSIT
        if (missing.includes("registration")) s.missing += await registrationDeposit(para.headLen!)
        short.set(para.manager, s)
      }

      const sum = owed.get(got!.manager) ?? { reservation: 0n, registration: 0n }
      sum.reservation += got!.reservation ?? 0n
      sum.registration += registration ?? 0n
      owed.set(got!.manager, sum)
    }

    for (const [manager, sum] of owed) {
      expect(await heldOnCoretime(manager, "CtMigrator", "RegistrarDeposit"), `relay deposit still held for ${manager}`).toBe(0n)
      expect(await heldOnCoretime(manager, "RegistrarPara", "ParaIdReservation"), `reservations of ${manager}`).toBe(sum.reservation)
      expect(await heldOnCoretime(manager, "RegistrarPara", "Registration"), `registrations of ${manager}`).toBe(sum.registration)
    }

    const highest = Math.max(...pre.paras.map((p) => p.id))
    expect(await coretime.api.query.RegistrarPara.NextFreeParaId.getValue()).toBe(Math.max(pre.nextFreeParaId, highest + 1))

    // The relay still owes Coretime the first head of every registered para that never produced one.
    const awaiting = (await relay.api.query.RegistrarRelay.AwaitingFirstHead.getEntries()).map((e) => e.keyArgs[0])
    const neverProduced = pre.paras.filter((p) => p.headLen !== undefined && p.locked === undefined).map((p) => p.id)
    expect(awaiting.sort()).toEqual(neverProduced.sort())

    const states = [...records.values()].map((r) => r.state.type)
    console.log(
      `coretime registrar: ${records.size} paras, ${states.filter((s) => s === "Registered").length} registered, ` +
        `${states.filter((s) => s === "Reserved").length} reserved, ` +
        `${pre.paras.filter((p) => p.id < FIRST_PUBLIC_PARA_ID).length} system, ${owed.size} managers`,
    )
    console.log(`awaiting a first head: ${neverProduced.length ? neverProduced.join(", ") : "none"}`)
    console.log(`paras with a deposit Coretime could not take: ${unpaid.length}${unpaid.map((u) => `\n  ${u}`).join("")}`)

    // Why each manager could not pay: not enough money, or enough but for the existential deposit.
    const ed = await coretime.api.constants.Balances.ExistentialDeposit()
    const managers = [...short.keys()]
    const now = await balancesOf(coretime.api, managers.map(translateManager))
    const why = managers.map((m, i) => {
      const { paras, missing } = short.get(m)!
      const recorded = pre.paras.filter((p) => p.manager === m).reduce((sum, p) => sum + p.deposit, 0n)
      const before = pre.relayAccounts.get(m)
      const free = now[i].free
      const cause = free < missing ? `short by ${missing - free}` : free < missing + ed ? "short of the existential deposit only" : "has enough now"
      return `${cause}: paras ${paras.join(",")} owe ${missing}, free on Coretime ${free}, relay had free ${before?.free} reserved ${before?.reserved}, records say ${recorded}`
    })
    console.log(`managers who could not pay: ${managers.length}, Coretime ED ${ed}${why.sort().map((w) => `\n  ${w}`).join("")}`)
  })

  it("registers a new para from Coretime", async () => {
    const { coretime } = net
    await coretime.ctx.dev.setStorage({
      System: { Account: [[[NEWCOMER], { providers: 1, data: { free: Number(10_000n * UNIT) } }]] },
    })

    // The id continues where the relay stopped.
    newPara = await coretime.api.query.RegistrarPara.NextFreeParaId.getValue()
    const reserve = coretime.api.tx.RegistrarPara.reserve()
    const events = await build(coretime, { transactions: [await signedBy(reserve, NEWCOMER)] })
    expect(failures(events)).toEqual([])
    expect(ids(events, "RegistrarPara", "Reserved")).toEqual([newPara])
    expect(await heldOnCoretime(NEWCOMER, "RegistrarPara", "ParaIdReservation")).toBe(PARA_ID_DEPOSIT)

    const deposit = await registerThroughRelay(newPara, NEWCOMER)
    const record = await coretime.api.query.RegistrarPara.Paras.getValue(newPara)
    expect(pk(record!.manager)).toBe(pk(NEWCOMER))
    expect(record!.reservation).toBe(PARA_ID_DEPOSIT)
    expect(record!.locked).toBeUndefined()
    console.log(`para ${newPara} registered from Coretime, ${PARA_ID_DEPOSIT + deposit} planck held`)
  })

  it("registers a migrated reserved id", async () => {
    const { relay, coretime } = net

    // Reserved on the relay before the migration and never registered, so `paras` does not know it.
    const migrated = new Set(pre.paras.map((p) => p.id))
    const reserved = (await coretime.api.query.RegistrarPara.Paras.getEntries()).filter(
      (r) => migrated.has(r.keyArgs[0]) && r.keyArgs[0] >= FIRST_PUBLIC_PARA_ID && r.value.state.type === "Reserved",
    )
    const lifecycles = await relay.api.query.Paras.ParaLifecycles.getValues(reserved.map((r) => r.keyArgs))
    const found = reserved.find((_, i) => lifecycles[i] === undefined)
    expect(found, "no migrated reserved id that the relay's paras pallet does not know").toBeDefined()
    const id = found!.keyArgs[0]
    const manager = found!.value.manager

    // The migration took the relay's record with it. One left behind would make the relay answer
    // `AlreadyRegistered`.
    expect(await relay.api.query.Registrar.Paras.getValue(id)).toBeUndefined()

    // A registration costs more than what migrated with most managers.
    await fundOnCoretime(manager, 4_000n * UNIT)
    const deposit = await registerThroughRelay(id, manager)
    console.log(`migrated reserved para ${id} registered by its manager, ${deposit} planck held`)
  })

  it("cancels a registration whose code never arrives", async () => {
    const { relay, coretime } = net
    const registrar = coretime.api.tx.RegistrarPara
    const reservations = await heldOnCoretime(NEWCOMER, "RegistrarPara", "ParaIdReservation")
    const registrations = await heldOnCoretime(NEWCOMER, "RegistrarPara", "Registration")

    const id = await coretime.api.query.RegistrarPara.NextFreeParaId.getValue()
    let events = await build(coretime, { transactions: [await signedBy(registrar.reserve(), NEWCOMER)] })
    expect(ids(events, "RegistrarPara", "Reserved")).toEqual([id])
    const register = registrar.register({
      para_id: id,
      genesis_head: GENESIS_HEAD,
      code_len: CODE.length,
      code_hash: blake2(CODE),
    })
    events = await build(coretime, { transactions: [await signedBy(register, NEWCOMER)] })
    expect(ids(events, "RegistrarPara", "RegisterRequested")).toEqual([id])
    expect(ids(await build(relay), "RegistrarRelay", "RegistrationPending")).toEqual([id])
    const deposit = await registrationDeposit(GENESIS_HEAD.length)
    expect(await heldOnCoretime(NEWCOMER, "RegistrarPara", "Registration")).toBe(registrations + deposit)

    // Too early: the relay could still answer.
    const cancel = registrar.cancel_registration({ para_id: id })
    events = await build(coretime, { transactions: [await signedBy(cancel, NEWCOMER)] })
    expect(failures(events)).toEqual(["RegistrarPara.CannotCancelYet"])

    // The deadline counts relay blocks, so move Coretime's relay parent past it.
    const relayParent = await coretime.api.query.ParachainSystem.LastRelayChainBlockNumber.getValue()
    const deadline = await coretime.api.constants.RegistrarPara.PendingDeadline()
    events = await build(coretime, {
      relayParentNumber: relayParent + deadline + 1,
      transactions: [await signedBy(cancel, NEWCOMER)],
    })
    expect(failures(events)).toEqual([])
    expect(ids(events, "RegistrarPara", "CancelRequested")).toEqual([id])
    // The deposit stays until the relay confirms.
    expect(await heldOnCoretime(NEWCOMER, "RegistrarPara", "Registration")).toBe(registrations + deposit)

    events = await build(relay)
    expect(ids(events, "RegistrarRelay", "AuthorizationCancelled")).toEqual([id])
    expect(await relay.api.query.RegistrarRelay.PendingRegistrations.getValue(id)).toBeUndefined()

    events = await build(coretime)
    expect(ids(events, "RegistrarPara", "RegistrationCancelled")).toEqual([id])
    expect((await coretime.api.query.RegistrarPara.Paras.getValue(id))?.state.type).toBe("Reserved")
    expect(await heldOnCoretime(NEWCOMER, "RegistrarPara", "Registration")).toBe(registrations)

    // The id is still reserved. Dropping it never reaches the relay.
    const drop = registrar.deregister({ para_id: id })
    events = await build(coretime, { transactions: [await signedBy(drop, NEWCOMER)] })
    expect(ids(events, "RegistrarPara", "ReservationDropped")).toEqual([id])
    expect(await coretime.api.query.RegistrarPara.Paras.getValue(id)).toBeUndefined()
    expect(await heldOnCoretime(NEWCOMER, "RegistrarPara", "ParaIdReservation")).toBe(reservations)
    console.log(`registration of para ${id} cancelled after the deadline, ${deposit} planck returned`)
  })

  it("locks a para on its first head", async () => {
    const { relay, coretime } = net

    /** The relay notes a head for `id` and Coretime locks it. */
    const firstHead = async (id: number) => {
      const note = relay.api.tx.Paras.force_note_new_head({ para: id, new_head: NEXT_HEAD })
      await rootOnRelay(net, await note.getEncodedData())
      let events = await build(relay)
      expectRootOk(events)
      expect(ids(events, "RegistrarRelay", "HeadNoted")).toEqual([id])
      events = await build(coretime)
      expect(ids(events, "RegistrarPara", "ParaLocked")).toEqual([id])
      expect((await coretime.api.query.RegistrarPara.Paras.getValue(id))?.locked).toBe(true)
    }

    await firstHead(newPara)

    // The manager's own deregister is refused from here on.
    const deregister = coretime.api.tx.RegistrarPara.deregister({ para_id: newPara })
    const events = await build(coretime, { transactions: [await signedBy(deregister, NEWCOMER)] })
    expect(failures(events)).toEqual(["RegistrarPara.ParaLocked"])

    // Same for a migrated para that had never produced a head.
    const migrated = pre.paras.find((p) => p.headLen !== undefined && p.locked === undefined)
    if (migrated) {
      await firstHead(migrated.id)
      console.log(`migrated para ${migrated.id} locked on its first head`)
    } else {
      console.log("no migrated para was waiting for a first head")
    }
  })

  it("sets a head from Coretime", async () => {
    const { relay, coretime } = net
    // Every public para on Polkadot is a parathread to `paras`, cores or not.
    ;[live] = await migratedLive("Parathread")
    expect(live, "no migrated para that the relay runs").toBeDefined()

    // Root asks: both paras are locked by now.
    for (const id of [newPara, live]) {
      const setHead = coretime.api.tx.RegistrarPara.set_current_head({ para_id: id, head: SET_HEAD })
      const events = await rootRequest(await setHead.getEncodedData())
      expect(ids(events.requested, "RegistrarPara", "HeadUpdateRequested")).toEqual([id])
      expect(ids(events.relay, "RegistrarRelay", "HeadUpdated")).toEqual([id])
      expect(await relay.api.query.Paras.Heads.getValue(id)).toEqual(SET_HEAD)
      expect(ids(events.coretime, "RegistrarPara", "HeadUpdated")).toEqual([id])
    }
    console.log(`head set from Coretime for new para ${newPara} and migrated para ${live}`)
  })

  it("upgrades code from Coretime", async () => {
    const { relay, coretime } = net
    const upgrade = (id: number) =>
      coretime.api.tx.RegistrarPara.schedule_code_upgrade({
        para_id: id,
        code_hash: blake2(NEW_CODE),
        code_len: NEW_CODE.length,
      }).getEncodedData()

    // The relay refuses a para that is still onboarding.
    let events = await rootRequest(await upgrade(newPara))
    expect(ids(events.requested, "RegistrarPara", "CodeUpgradeRequested")).toEqual([newPara])
    expect(ids(events.relay, "RegistrarRelay", "CodeUpgradeRejected")).toEqual([newPara])
    expect(
      pick(events.coretime, "RegistrarPara", "CodeUpgradeFailed").map((e) => [e.para_id, e.reason.type]),
    ).toEqual([[newPara, "CannotUpgradeCode"]])

    // It authorizes one for a migrated para it runs, and tells Coretime until when.
    events = await rootRequest(await upgrade(live))
    expect(ids(events.requested, "RegistrarPara", "CodeUpgradeRequested")).toEqual([live])
    const [pending] = pick(events.relay, "RegistrarRelay", "CodeUpgradePending")
    expect(pending?.para_id).toBe(live)
    expect(
      pick(events.coretime, "RegistrarPara", "CodeUpgradeAuthorized").map((e) => [e.para_id, e.expire_at]),
    ).toEqual([[live, pending.expire_at]])

    // Anyone uploads the code, with no signer. It is trusted in the same block, so no validator vote.
    const trust = relay.api.tx.Paras.add_trusted_validation_code({ validation_code: NEW_CODE })
    await rootOnRelay(net, await trust.getEncodedData())
    const upload = relay.api.tx.RegistrarRelay.apply_authorized_code_upgrade({
      para_id: live,
      validation_code: NEW_CODE,
    })
    const applied = await build(relay, { transactions: [generalTx(await upload.getEncodedData())] })
    expectRootOk(applied)
    expect(failures(applied)).toEqual([])
    expect(ids(applied, "RegistrarRelay", "CodeUpgradeApplied")).toEqual([live])
    expect(await relay.api.query.Paras.FutureCodeHash.getValue(live)).toBe(blake2(NEW_CODE))
    expect(await relay.api.query.RegistrarRelay.PendingCodeUpgrades.getValue(live)).toBeUndefined()
    expect(ids(await build(coretime), "RegistrarPara", "CodeUpgradeScheduled")).toEqual([live])
    console.log(`code upgrade of migrated para ${live} scheduled on the relay, valid until #${pending.expire_at}`)
  })

  it("lets a migrated manager drop a reservation", async () => {
    const { coretime } = net

    // A reserved-only para whose manager can pay the fee.
    const records = await coretime.api.query.RegistrarPara.Paras.getEntries()
    const reserved = records.filter(
      (r) => r.value.state.type === "Reserved" && r.value.reservation !== undefined && r.value.locked !== true,
    )
    const balances = await balancesOf(coretime.api, reserved.map((r) => r.value.manager))
    const pickAt = balances.findIndex((b) => b.free > UNIT / 10n)
    if (pickAt < 0) {
      console.log(`none of the ${reserved.length} reserved paras has a manager with free balance for the fee`)
      return
    }
    const id = reserved[pickAt].keyArgs[0]
    const manager = reserved[pickAt].value.manager
    const held = await heldOnCoretime(manager, "RegistrarPara", "ParaIdReservation")

    const drop = coretime.api.tx.RegistrarPara.deregister({ para_id: id })
    const events = await build(coretime, { transactions: [await signedBy(drop, manager)] })
    expect(failures(events)).toEqual([])
    expect(ids(events, "RegistrarPara", "ReservationDropped")).toEqual([id])
    expect(await coretime.api.query.RegistrarPara.Paras.getValue(id)).toBeUndefined()
    expect(await heldOnCoretime(manager, "RegistrarPara", "ParaIdReservation")).toBe(held - PARA_ID_DEPOSIT)
    console.log(`manager of migrated para ${id} dropped the reservation and got ${PARA_ID_DEPOSIT} planck back`)
  })

  it("deregisters the new para through the relay", async () => {
    const { relay, coretime } = net
    const deregister = await coretime.api.tx.RegistrarPara.deregister({ para_id: newPara }).getEncodedData()

    // The relay refuses while the para is onboarding, and Coretime keeps it.
    let events = await rootRequest(deregister)
    expect(ids(events.requested, "RegistrarPara", "DeregisterRequested")).toEqual([newPara])
    expect(ids(events.relay, "RegistrarRelay", "DeregistrationRejected")).toEqual([newPara])
    expect(ids(events.coretime, "RegistrarPara", "DeregistrationFailed")).toEqual([newPara])
    expect((await coretime.api.query.RegistrarPara.Paras.getValue(newPara))?.state.type).toBe("Registered")

    // Leaving onboarding takes two session changes, which the fork does not reach. Stand in for them.
    await relay.ctx.dev.setStorage({ Paras: { ParaLifecycles: [[[newPara], "Parathread"]] } })

    events = await rootRequest(deregister)
    expect(ids(events.requested, "RegistrarPara", "DeregisterRequested")).toEqual([newPara])
    expect(ids(events.relay, "RegistrarRelay", "Deregistered")).toEqual([newPara])
    expect((await relay.api.query.Paras.ParaLifecycles.getValue(newPara))?.type).toBe("OffboardingParathread")
    expect(await relay.api.query.Registrar.Paras.getValue(newPara)).toBeUndefined()
    expect(ids(events.coretime, "RegistrarPara", "Deregistered")).toEqual([newPara])
    expect(await coretime.api.query.RegistrarPara.Paras.getValue(newPara)).toBeUndefined()
    expect(await heldOnCoretime(NEWCOMER, "RegistrarPara", "ParaIdReservation")).toBe(0n)
    expect(await heldOnCoretime(NEWCOMER, "RegistrarPara", "Registration")).toBe(0n)
  })

  it("deregisters a migrated para through the relay", async () => {
    const { relay, coretime } = net
    const deregister = (id: number) => coretime.api.tx.RegistrarPara.deregister({ para_id: id }).getEncodedData()

    // A system parachain stays: the relay only drops parathreads.
    const [system] = await migratedLive("Parachain", true)
    expect(system, "no migrated system parachain").toBeDefined()
    let events = await rootRequest(await deregister(system))
    expect(ids(events.requested, "RegistrarPara", "DeregisterRequested")).toEqual([system])
    expect(ids(events.relay, "RegistrarRelay", "DeregistrationRejected")).toEqual([system])
    expect(
      pick(events.coretime, "RegistrarPara", "DeregistrationFailed").map((e) => [e.para_id, e.reason.type]),
    ).toEqual([[system, "NotDeregisterable"]])
    expect((await coretime.api.query.RegistrarPara.Paras.getValue(system))?.state.type).toBe("Registered")

    // A migrated parathread leaves, though the relay has no record of its own for it.
    const thread = (await migratedLive("Parathread")).find((id) => id !== live)
    expect(thread, "no second migrated parathread").toBeDefined()
    const record = (await coretime.api.query.RegistrarPara.Paras.getValue(thread))!
    const ticket = record.state.type === "Registered" ? (record.state.value.ticket ?? 0n) : 0n
    const reservations = await heldOnCoretime(record.manager, "RegistrarPara", "ParaIdReservation")
    const registrations = await heldOnCoretime(record.manager, "RegistrarPara", "Registration")
    expect(await relay.api.query.Registrar.Paras.getValue(thread)).toBeUndefined()

    events = await rootRequest(await deregister(thread))
    expect(ids(events.requested, "RegistrarPara", "DeregisterRequested")).toEqual([thread])
    expect(ids(events.relay, "RegistrarRelay", "Deregistered")).toEqual([thread])
    expect(pick(events.relay, "Balances", "Unreserved"), "the relay has no deposit to return").toEqual([])
    expect((await relay.api.query.Paras.ParaLifecycles.getValue(thread))?.type).toBe("OffboardingParathread")
    expect(ids(events.coretime, "RegistrarPara", "Deregistered")).toEqual([thread])
    expect(await coretime.api.query.RegistrarPara.Paras.getValue(thread)).toBeUndefined()
    expect(await heldOnCoretime(record.manager, "RegistrarPara", "ParaIdReservation")).toBe(
      reservations - (record.reservation ?? 0n),
    )
    expect(await heldOnCoretime(record.manager, "RegistrarPara", "Registration")).toBe(registrations - ticket)
    console.log(
      `migrated parathread ${thread} deregistered through the relay, ` +
        `${(record.reservation ?? 0n) + ticket} planck returned`,
    )
  })
})
