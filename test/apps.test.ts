import { describe, it, expect } from "vitest";
import {
  createApp,
  isAppLicensingMode,
  listApps,
  listAppTiers,
  readApp,
  readAppByClientId,
  readAppForOperator,
  setAppActive,
  updateApp,
  verifyAppCredentials,
} from "../src/apps.js";
import { puff_hashing_password } from "../src/utilities/hashing.js";
import { FakeDb, pgError } from "./helpers/fake-db.js";

const sampleApp: AppRow = {
  app_uuid: "a-1",
  app_name: "Sample",
  client_id: "cid-1",
  redirect_uris: ["https://app.example/cb"],
  app_active: true,
  app_licensing_mode: "none",
  app_default_trial_days: null,
  app_created_at: new Date("2026-05-01T00:00:00Z"),
};

describe("isAppLicensingMode", () => {
  it("accepts every declared licensing mode", () => {
    for (const mode of ["none", "seat", "usage", "floating"]) {
      expect(isAppLicensingMode(mode)).toBe(true);
    }
  });

  it("rejects unknown strings and non-strings", () => {
    expect(isAppLicensingMode("perpetual")).toBe(false);
    expect(isAppLicensingMode(42)).toBe(false);
    expect(isAppLicensingMode(null)).toBe(false);
  });
});

describe("readApp", () => {
  it("returns the active app row", async () => {
    const db = new FakeDb();
    db.on(/FROM apps[\s\S]*app_uuid = \$1/, { rows: [sampleApp] });
    const result = await readApp(db.client, "a-1");
    expect(result).toEqual({ success: true, app: sampleApp, status: 200 });
    expect(db.calls[0]!.values).toEqual(["a-1"]);
    expect(db.calls[0]!.text).not.toMatch(/client_secret/);
  });

  it("returns 404 when the app is missing or inactive", async () => {
    const db = new FakeDb();
    db.on(/FROM apps/, { rows: [] });
    const result = await readApp(db.client, "a-x");
    expect(result.success).toBe(false);
    expect(result.status).toBe(404);
  });

  it("returns 500 on DB error", async () => {
    const db = new FakeDb();
    db.on(/FROM apps/, pgError("08006"));
    expect((await readApp(db.client, "a-1")).status).toBe(500);
  });
});

describe("readAppByClientId", () => {
  it("returns the active app row matched by client_id", async () => {
    const db = new FakeDb();
    db.on(/FROM apps[\s\S]*client_id = \$1/, { rows: [sampleApp] });
    const result = await readAppByClientId(db.client, "cid-1");
    expect(result.success).toBe(true);
    if (result.success) expect(result.app.app_uuid).toBe("a-1");
  });

  it("returns 404 when no row matches", async () => {
    const db = new FakeDb();
    db.on(/FROM apps/, { rows: [] });
    expect((await readAppByClientId(db.client, "x")).status).toBe(404);
  });
});

describe("verifyAppCredentials", () => {
  const secretRow = async (plaintext: string) => {
    const { hash, salt } = await puff_hashing_password(plaintext);
    return { app_secret_uuid: "s1", secret_value: `${hash}:${salt}`, secret_algo: "SHA-384" };
  };
  const dbWith = (apps: unknown[], secrets: unknown[]) =>
    new FakeDb()
      .on(/FROM apps/, { rows: apps })
      .on(/FROM app_secrets/, { rows: secrets })
      .on(/UPDATE app_secrets/, { rowCount: 1 });

  it("verifies a candidate against the app's live secrets", async () => {
    const db = dbWith([sampleApp], [await secretRow("old"), await secretRow("new")]);
    const result = await verifyAppCredentials(db.client, "cid-1", "new");
    expect(result).toEqual({ success: true, verified: true, app: sampleApp, status: 200 });
    expect(db.calls[1]!.values).toEqual(["a-1"]);
  });

  it("rejects a wrong secret without returning the app row", async () => {
    const db = dbWith([sampleApp], [await secretRow("right")]);
    expect(await verifyAppCredentials(db.client, "cid-1", "wrong")).toEqual({ success: true, verified: false, app: null, status: 200 });
  });

  it("returns verified=false when the app is unknown", async () => {
    const db = dbWith([], []);
    expect(await verifyAppCredentials(db.client, "nope", "x")).toEqual({ success: true, verified: false, app: null, status: 200 });
  });

  it("returns verified=false when the app has no live secret", async () => {
    const db = dbWith([sampleApp], []);
    expect(await verifyAppCredentials(db.client, "cid-1", "x")).toEqual({ success: true, verified: false, app: null, status: 200 });
  });

  it("returns 500 when the app cannot be read", async () => {
    const db = new FakeDb().on(/FROM apps/, pgError("08006"));
    expect((await verifyAppCredentials(db.client, "cid-1", "x")).status).toBe(500);
  });

  it("returns 500 when the secrets cannot be read", async () => {
    const db = new FakeDb().on(/FROM apps/, { rows: [sampleApp] }).on(/FROM app_secrets/, pgError("08006"));
    const result = await verifyAppCredentials(db.client, "cid-1", "x");
    expect(result.error).toBe(true);
    expect(result.status).toBe(500);
  });
});

describe("listApps", () => {
  it("returns all apps in creation order", async () => {
    const db = new FakeDb();
    db.on(/FROM apps[\s\S]*ORDER BY app_created_at DESC/, {
      rows: [sampleApp, { ...sampleApp, app_uuid: "a-2" }],
    });
    const result = await listApps(db.client);
    expect(result.success).toBe(true);
    if (result.success) expect(result.apps).toHaveLength(2);
  });

  it("returns 500 when the query throws", async () => {
    const db = new FakeDb();
    db.on(/FROM apps/, pgError("08006"));
    expect((await listApps(db.client)).status).toBe(500);
  });
});

describe("listAppTiers", () => {
  it("maps the license:tiers: keys to { name, label } entries", async () => {
    const db = new FakeDb();
    db.on(/FROM app_key_values/, {
      rows: [
        { kv_key: "license:tiers:pro", kv_value: "Pro plan" },
        { kv_key: "license:tiers:free", kv_value: "Free plan" },
      ],
    });
    const result = await listAppTiers(db.client, "a-1");
    expect(result).toEqual({
      success: true,
      tiers: [
        { name: "pro", label: "Pro plan" },
        { name: "free", label: "Free plan" },
      ],
      status: 200,
    });
  });

  it("propagates a DB error from the shared helper", async () => {
    const db = new FakeDb();
    db.on(/FROM app_key_values/, pgError("08006"));
    expect((await listAppTiers(db.client, "a-1")).status).toBe(500);
  });
});

const details = {
  app_name: "Sample",
  redirect_uris: ["https://app.example/cb"],
  app_licensing_mode: "seat" as const,
  app_default_trial_days: 14,
};

describe("createApp", () => {
  it("inserts the app and its first secret in one transaction", async () => {
    const db = new FakeDb().on(/INSERT INTO apps/, { rowCount: 1 }).on(/INSERT INTO app_secrets/, { rowCount: 1 });
    const result = await createApp(db.client, "cid-1", details);
    if (!result.success) throw new Error("expected success");
    expect(result.status).toBe(201);
    expect(db.calls.map((call) => call.text.trim().split(" (")[0])).toEqual([
      "BEGIN",
      "INSERT INTO apps",
      "INSERT INTO app_secrets",
      "COMMIT",
    ]);
    expect(db.calls[1]!.values).toEqual([result.app_uuid, "Sample", "cid-1", ["https://app.example/cb"], "seat", 14]);
    expect(db.calls[2]!.values.slice(1, 3)).toEqual([result.app_uuid, "Initial"]);
    expect(db.calls.flatMap((call) => call.values)).not.toContain(result.plaintext);
  });

  it("returns 409 when the client ID is taken", async () => {
    const db = new FakeDb().on(/INSERT INTO apps/, pgError("23505"));
    expect(await createApp(db.client, "cid-1", details)).toEqual({
      success: false,
      message: "That client ID is already in use.",
      status: 409,
    });
  });

  it("rolls back when the secret cannot be stored", async () => {
    const db = new FakeDb().on(/INSERT INTO apps/, { rowCount: 1 }).on(/INSERT INTO app_secrets/, pgError("08006"));
    const result = await createApp(db.client, "cid-1", details);
    expect(result.status).toBe(500);
    expect(result).not.toHaveProperty("plaintext");
    expect(db.calls.at(-1)!.text).toBe("ROLLBACK");
  });
});

describe("readAppForOperator", () => {
  it("returns a disabled app", async () => {
    const disabled = { ...sampleApp, app_active: false };
    const db = new FakeDb().on(/FROM apps/, { rows: [disabled] });
    expect(await readAppForOperator(db.client, "a-1")).toEqual({ success: true, app: disabled, status: 200 });
    expect(db.calls[0]!.text).not.toMatch(/app_active = TRUE/);
    expect(db.calls[0]!.text).not.toMatch(/client_secret/);
  });

  it("returns 404 for an unknown app and 500 on a DB error", async () => {
    expect((await readAppForOperator(new FakeDb().on(/FROM apps/, { rows: [] }).client, "x")).status).toBe(404);
    expect((await readAppForOperator(new FakeDb().on(/FROM apps/, pgError("08006")).client, "x")).status).toBe(500);
  });
});

describe("updateApp", () => {
  it("updates the details but never the client ID", async () => {
    const db = new FakeDb().on(/UPDATE apps/, { rowCount: 1 });
    expect((await updateApp(db.client, "a-1", details)).status).toBe(200);
    expect(db.calls[0]!.text).not.toMatch(/client_id/);
    expect(db.calls[0]!.values).toEqual(["a-1", "Sample", ["https://app.example/cb"], "seat", 14]);
  });

  it("returns 404 for an unknown app and 500 on a DB error", async () => {
    expect((await updateApp(new FakeDb().on(/UPDATE apps/, { rowCount: 0 }).client, "x", details)).status).toBe(404);
    expect((await updateApp(new FakeDb().on(/UPDATE apps/, pgError("08006")).client, "x", details)).status).toBe(500);
  });
});

describe("setAppActive", () => {
  it("enables or disables the app", async () => {
    const db = new FakeDb().on(/UPDATE apps/, { rowCount: 1 });
    expect((await setAppActive(db.client, "a-1", false)).status).toBe(200);
    expect(db.calls[0]!.values).toEqual([false, "a-1"]);
  });

  it("returns 404 for an unknown app and 500 on a DB error", async () => {
    expect((await setAppActive(new FakeDb().on(/UPDATE apps/, { rowCount: 0 }).client, "x", true)).status).toBe(404);
    expect((await setAppActive(new FakeDb().on(/UPDATE apps/, pgError("08006")).client, "x", true)).status).toBe(500);
  });
});
