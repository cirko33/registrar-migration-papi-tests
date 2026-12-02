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
    const { relay, coretime } = net
    const registrar = coretime.api.tx.RegistrarPara
    await coretime.ctx.dev.setStorage({
      System: { Account: [[[NEWCOMER], { providers: 1, data: { free: Number(10_000n * UNIT) } }]] },
    })

    // The id continues where the relay stopped.
    newPara = await coretime.api.query.RegistrarPara.NextFreeParaId.getValue()
    let events = await build(coretime, { transactions: [await signedBy(registrar.reserve(), NEWCOMER)] })
    expect(failures(events)).toEqual([])
    expect(ids(events, "RegistrarPara", "Reserved")).toEqual([newPara])
    expect(await heldOnCoretime(NEWCOMER, "RegistrarPara", "ParaIdReservation")).toBe(PARA_ID_DEPOSIT)

    // Coretime takes the registration deposit and asks the relay, which waits for the code.
    const register = registrar.register({
      para_id: newPara,
      genesis_head: GENESIS_HEAD,
      code_len: CODE.length,
      code_hash: blake2(CODE),
    })
    events = await build(coretime, { transactions: [await signedBy(register, NEWCOMER)] })
    expect(failures(events)).toEqual([])
    expect(ids(events, "RegistrarPara", "RegisterRequested")).toEqual([newPara])
    expect((await coretime.api.query.RegistrarPara.Paras.getValue(newPara))?.state.type).toBe("Pending")
    const deposit = await registrationDeposit(GENESIS_HEAD.length)
    expect(await heldOnCoretime(NEWCOMER, "RegistrarPara", "Registration")).toBe(deposit)

    // Trusted code needs no validator vote. Same relay block as the request.
    const trust = relay.api.tx.Paras.add_trusted_validation_code({ validation_code: CODE })
    await rootOnRelay(net, await trust.getEncodedData())
    events = await build(relay)
    expectRootOk(events)
    expect(ids(events, "RegistrarRelay", "RegistrationPending")).toEqual([newPara])

    // Anyone uploads the code, with no signer.
    const upload = relay.api.tx.RegistrarRelay.apply_authorized_code({ para_id: newPara, validation_code: CODE })
    events = await build(relay, { transactions: [generalTx(await upload.getEncodedData())] })
    expect(failures(events)).toEqual([])
    expect(ids(events, "RegistrarRelay", "Registered")).toEqual([newPara])
    expect((await relay.api.query.Paras.ParaLifecycles.getValue(newPara))?.type).toBe("Onboarding")
    expect(await relay.api.query.RegistrarRelay.PendingRegistrations.getValue(newPara)).toBeUndefined()

    events = await build(coretime)
    expect(ids(events, "RegistrarPara", "Registered")).toEqual([newPara])
    const record = await coretime.api.query.RegistrarPara.Paras.getValue(newPara)
    expect(pk(record!.manager)).toBe(pk(NEWCOMER))
    expect(record!.reservation).toBe(PARA_ID_DEPOSIT)
    expect(record!.state).toEqual({ type: "Registered", value: { ticket: deposit } })
    expect(record!.locked).toBeUndefined()
    console.log(`para ${newPara} registered from Coretime, ${PARA_ID_DEPOSIT + deposit} planck held`)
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

    /** Root asks Coretime to deregister; returns what the relay and then Coretime said. */
    const ask = async () => {
      await rootOnCoretime(net, deregister)
      expectRootOk(await build(relay))
      expect(ids(await build(coretime), "RegistrarPara", "DeregisterRequested")).toEqual([newPara])
      return { relay: await build(relay), coretime: await build(coretime) }
    }

    // The relay refuses while the para is onboarding, and Coretime keeps it.
    let events = await ask()
    expect(ids(events.relay, "RegistrarRelay", "DeregistrationRejected")).toEqual([newPara])
    expect(ids(events.coretime, "RegistrarPara", "DeregistrationFailed")).toEqual([newPara])
    expect((await coretime.api.query.RegistrarPara.Paras.getValue(newPara))?.state.type).toBe("Registered")

    // Leaving onboarding takes two session changes, which the fork does not reach. Stand in for them.
    await relay.ctx.dev.setStorage({ Paras: { ParaLifecycles: [[[newPara], "Parathread"]] } })

    events = await ask()
    expect(ids(events.relay, "RegistrarRelay", "Deregistered")).toEqual([newPara])
    expect((await relay.api.query.Paras.ParaLifecycles.getValue(newPara))?.type).toBe("OffboardingParathread")
    expect(await relay.api.query.Registrar.Paras.getValue(newPara)).toBeUndefined()
    expect(ids(events.coretime, "RegistrarPara", "Deregistered")).toEqual([newPara])
    expect(await coretime.api.query.RegistrarPara.Paras.getValue(newPara)).toBeUndefined()
    expect(await heldOnCoretime(NEWCOMER, "RegistrarPara", "ParaIdReservation")).toBe(0n)
    expect(await heldOnCoretime(NEWCOMER, "RegistrarPara", "Registration")).toBe(0n)
  })
})
