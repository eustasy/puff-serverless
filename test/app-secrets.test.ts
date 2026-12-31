import { describe, it, expect } from "vitest"
import { createAppSecret, expireAppSecret, generateAppSecret, listAppSecrets, matchAppSecret, revokeAppSecret } from "../src/app-secrets.js"
import { puff_hashing_password } from "../src/utilities/hashing.js"
import { FakeDb, pgError } from "./helpers/fake-db.js"

const stored = async (plaintext: string, algo = "SHA-384") => {
  const { hash, salt } = await puff_hashing_password(plaintext, "", algo)
  return { app_secret_uuid: `s-${plaintext}`, secret_value: `${hash}:${salt}`, secret_algo: algo }
}

const issued = (db: FakeDb, sql: RegExp) => db.calls.filter((call) => sql.test(call.text))

describe("generateAppSecret", () => {
  it("generates a 32-byte base64url secret with a hash that hides it", async () => {
    const a = await generateAppSecret()
    const b = await generateAppSecret()
    expect(a.plaintext).toMatch(/^[A-Za-z0-9_-]{43}$/)
    expect(a.plaintext).not.toBe(b.plaintext)
    expect(a.algo).toBe("SHA-384")
    expect(a.stored).toContain(":")
    expect(a.stored).not.toContain(a.plaintext)
  })
})

describe("createAppSecret", () => {
  const dbWith = (apps: unknown[], count: number) =>
    new FakeDb()
      .on(/FROM apps/, { rows: apps })
      .on(/count\(\*\)/, { rows: [{ count }] })
      .on(/INSERT INTO app_secrets/, { rowCount: 1 })

  it("stores the hash and returns the plaintext once", async () => {
    const db = dbWith([{ app_uuid: "a1" }], 4)
    const result = await createAppSecret(db.client, "a1", " Rollover ")
    expect(result.status).toBe(201)
    if (!result.success) throw new Error("expected success")
    const [insert] = issued(db, /INSERT INTO app_secrets/)
    expect(insert!.values.slice(0, 3)).toEqual([result.app_secret_uuid, "a1", "Rollover"])
    expect(db.calls.flatMap((call) => call.values)).not.toContain(result.plaintext)
  })

  it("rejects a sixth live secret", async () => {
    const db = dbWith([{ app_uuid: "a1" }], 5)
    expect((await createAppSecret(db.client, "a1", "Extra")).status).toBe(409)
    expect(issued(db, /INSERT/)).toEqual([])
  })

  it("returns 404 for an unknown app", async () => {
    const db = dbWith([], 0)
    expect((await createAppSecret(db.client, "nope", "New")).status).toBe(404)
    expect(issued(db, /INSERT/)).toEqual([])
  })

  it.each(["", "   ", "x".repeat(101)])("rejects the name %j without querying", async (name) => {
    const db = new FakeDb()
    expect((await createAppSecret(db.client, "a1", name)).status).toBe(400)
    expect(db.calls).toEqual([])
  })

  it("maps a DB error to 500", async () => {
    const db = new FakeDb().on(/FROM apps/, pgError("08006"))
    expect((await createAppSecret(db.client, "a1", "New")).status).toBe(500)
  })
})

describe("listAppSecrets", () => {
  it("lists an app's secrets without selecting the hash", async () => {
    const db = new FakeDb().on(/FROM app_secrets/, { rows: [{ app_secret_uuid: "s1" }] })
    const result = await listAppSecrets(db.client, "a1")
    expect(result).toEqual({ success: true, secrets: [{ app_secret_uuid: "s1" }], status: 200 })
    expect(db.calls[0]!.text).not.toMatch(/secret_value/)
    expect(db.calls[0]!.values).toEqual(["a1"])
  })

  it("maps a DB error to 500", async () => {
    const db = new FakeDb().on(/FROM app_secrets/, pgError("08006"))
    expect((await listAppSecrets(db.client, "a1")).status).toBe(500)
  })
})

describe("expireAppSecret", () => {
  it("only touches a live secret of this app", async () => {
    const db = new FakeDb().on(/UPDATE app_secrets/, { rows: [{ secret_name: "Original" }] })
    const result = await expireAppSecret(db.client, "a1", "s1", 7)
    expect(result).toEqual({ success: true, secret_name: "Original", status: 200 })
    const { text, values } = db.calls[0]!
    expect(text).toMatch(/app_uuid = \$1 AND app_secret_uuid = \$2/)
    expect(text).toMatch(/secret_expires_at IS NULL OR secret_expires_at > /)
    expect(values).toEqual(["a1", "s1", 7])
  })

  it("returns 404 when nothing matches, such as another app's secret", async () => {
    const db = new FakeDb().on(/UPDATE app_secrets/, { rows: [] })
    expect((await expireAppSecret(db.client, "a1", "other", 7)).status).toBe(404)
  })

  it.each([0, 1.5, 366])("rejects %d days without querying", async (days) => {
    const db = new FakeDb()
    expect((await expireAppSecret(db.client, "a1", "s1", days)).status).toBe(400)
    expect(db.calls).toEqual([])
  })

  it("maps a DB error to 500", async () => {
    const db = new FakeDb().on(/UPDATE app_secrets/, pgError("08006"))
    expect((await expireAppSecret(db.client, "a1", "s1", 7)).status).toBe(500)
  })
})

describe("revokeAppSecret", () => {
  it("deletes only this app's secret", async () => {
    const db = new FakeDb().on(/DELETE FROM app_secrets/, { rows: [{ secret_name: "Original" }] })
    const result = await revokeAppSecret(db.client, "a1", "s1")
    expect(result).toEqual({ success: true, secret_name: "Original", status: 200 })
    expect(db.calls[0]!.text).toMatch(/app_uuid = \$1 AND app_secret_uuid = \$2/)
    expect(db.calls[0]!.values).toEqual(["a1", "s1"])
  })

  it("returns 404 when nothing matches", async () => {
    const db = new FakeDb().on(/DELETE FROM app_secrets/, { rows: [] })
    expect((await revokeAppSecret(db.client, "a1", "other")).status).toBe(404)
  })

  it("maps a DB error to 500", async () => {
    const db = new FakeDb().on(/DELETE FROM app_secrets/, pgError("08006"))
    expect((await revokeAppSecret(db.client, "a1", "s1")).status).toBe(500)
  })
})

describe("matchAppSecret", () => {
  const dbWith = (rows: unknown[]) => new FakeDb().on(/SELECT[\s\S]*FROM app_secrets/, { rows }).on(/UPDATE app_secrets/, { rowCount: 1 })

  it("accepts either of two live secrets and records its use", async () => {
    const rows = [await stored("one"), await stored("two")]
    for (const candidate of ["one", "two"]) {
      const db = dbWith(rows)
      expect(await matchAppSecret(db.client, "a1", candidate)).toBe(true)
      const [update] = issued(db, /UPDATE app_secrets/)
      expect(update!.values).toEqual([`s-${candidate}`])
      expect(update!.text).toMatch(/secret_last_used < [\s\S]*5 minutes/)
    }
  })

  it("rejects a secret that matches neither", async () => {
    const db = dbWith([await stored("one"), await stored("two")])
    expect(await matchAppSecret(db.client, "a1", "three")).toBe(false)
    expect(issued(db, /UPDATE/)).toEqual([])
  })

  it("asks only for unexpired secrets", async () => {
    const db = dbWith([])
    expect(await matchAppSecret(db.client, "a1", "one")).toBe(false)
    expect(db.calls[0]!.text).toMatch(/secret_expires_at IS NULL OR secret_expires_at > /)
  })

  it("uses the algorithm stored with the secret", async () => {
    const db = dbWith([await stored("one", "SHA-512")])
    expect(await matchAppSecret(db.client, "a1", "one")).toBe(true)
  })

  it("keeps the whole salt when a hand-made one contains a colon", async () => {
    const { hash } = await puff_hashing_password("one", "salt:with:colons")
    const db = dbWith([{ app_secret_uuid: "s1", secret_value: `${hash}:salt:with:colons`, secret_algo: "SHA-384" }])
    expect(await matchAppSecret(db.client, "a1", "one")).toBe(true)
  })

  it("ignores a malformed stored value", async () => {
    const db = dbWith([{ app_secret_uuid: "s1", secret_value: "nocolon", secret_algo: "SHA-384" }])
    expect(await matchAppSecret(db.client, "a1", "nocolon")).toBe(false)
  })

  it("still matches when recording the use fails", async () => {
    const db = new FakeDb().on(/SELECT/, { rows: [await stored("one")] }).on(/UPDATE/, pgError("08006"))
    expect(await matchAppSecret(db.client, "a1", "one")).toBe(true)
  })
})
