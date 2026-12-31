import { describe, it, expect } from "vitest";
import {
  parseRedirectUris,
  parseTrialDays,
  parseWholeNumber,
  validateClientId,
  validateLicenseName,
} from "../../src/utilities/app-validation.js";

describe("validateClientId", () => {
  it.each(["my-app", "a.b_c", "a".repeat(64)])("accepts %s", (value) => {
    expect(validateClientId(value)).toBeNull();
  });

  it.each(["ab", "a".repeat(65), "My-App", "a b", "a:b", "abc\n"])("rejects %j", (value) => {
    expect(validateClientId(value)).toEqual(expect.any(String));
  });
});

describe("parseRedirectUris", () => {
  it.each(["https://a.example/cb", "http://localhost:3000/cb", "http://127.0.0.1/cb", "http://[::1]/cb"])("accepts %s", (uri) => {
    expect(parseRedirectUris(uri)).toEqual({ uris: [uri] });
  });

  it.each([
    "",
    "http://a.example/cb",
    "https://a.example/cb#x",
    "https://a.example/cb#",
    "https://u:p@a.example/",
    "https://*.a.example/",
    "javascript:alert(1)",
    "/cb",
    "https:a.example/cb",
    "https://a.example/a b",
  ])("rejects %j", (uri) => {
    expect(parseRedirectUris(uri)).toEqual({ error: expect.any(String) });
  });

  it("allows 20 URIs and rejects 21", () => {
    const lines = (n: number) => Array.from({ length: n }, (_, i) => `https://a.example/${i}`).join("\n");
    expect(parseRedirectUris(lines(20))).toHaveProperty("uris");
    expect(parseRedirectUris(lines(21))).toHaveProperty("error");
  });

  it("trims lines, drops blanks and duplicates, and handles CRLF", () => {
    expect(parseRedirectUris(" https://a.example/cb \r\n\r\nhttps://a.example/cb\r\nhttps://b.example/cb")).toEqual({
      uris: ["https://a.example/cb", "https://b.example/cb"],
    });
  });

  it("keeps each URI exactly as typed", () => {
    expect(parseRedirectUris("https://a.example")).toEqual({ uris: ["https://a.example"] });
  });
});

describe("validateLicenseName", () => {
  it.each(["pro", "read:all"])("accepts %s", (value) => {
    expect(validateLicenseName(value)).toBeNull();
  });

  it.each(["", "a".repeat(65), "Pro", "a b"])("rejects %j", (value) => {
    expect(validateLicenseName(value)).toEqual(expect.any(String));
  });
});

describe("parseTrialDays", () => {
  it("treats blank as no trial and parses whole days", () => {
    expect(parseTrialDays("")).toEqual({ days: null });
    expect(parseTrialDays("14")).toEqual({ days: 14 });
    expect(parseTrialDays("730")).toEqual({ days: 730 });
  });

  it.each(["0", "731", "1.5", "abc"])("rejects %s", (value) => {
    expect(parseTrialDays(value)).toEqual({ error: expect.any(String) });
  });
});

describe("parseWholeNumber", () => {
  it("parses digits at or above the minimum", () => {
    expect(parseWholeNumber("0", 0)).toBe(0);
    expect(parseWholeNumber(" 3000 ", 0)).toBe(3000);
  });

  it.each(["30.00", "-1", "1e3", "", "99999999999999999999"])("rejects %j", (value) => {
    expect(parseWholeNumber(value, 0)).toBeNull();
  });

  it("rejects numbers below the minimum", () => {
    expect(parseWholeNumber("0", 1)).toBeNull();
  });
});
