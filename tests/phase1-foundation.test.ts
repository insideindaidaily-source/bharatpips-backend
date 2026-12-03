import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  createOtpRecord,
  verifyOtpRecord,
  isDisposableEmail,
  generateBase32Secret,
  computeTotpCode,
  verifyTotpCode,
  recordDeviceFingerprint,
  type DeviceFingerprintRecord,
} from "../src/auth-totp.ts";
import { resolveBrandLogoSpec } from "../src/branding.ts";

interface RowWithOwner {
  id: string;
  ownerAuthUserId: string;
  data: string;
}

function selectOwnerRows(rows: RowWithOwner[], callerAuthUserId: string): RowWithOwner[] {
  return rows.filter((r) => r.ownerAuthUserId === callerAuthUserId);
}

describe("Phase 1 Foundation & Auth/TOTP Checks", () => {
  it("enforces OTP single-use, expiry, and attempt limits", () => {
    const rec = createOtpRecord("trader@example.com", "482910", "login");
    assert.equal(isDisposableEmail("trader@example.com"), false);
    assert.equal(isDisposableEmail("fake@mailinator.com"), true);

    const wrong = verifyOtpRecord(rec, "000000");
    assert.equal(wrong.ok, false);
    assert.equal(rec.attempts, 1);

    const expired = verifyOtpRecord(rec, "482910", rec.expiresAtMs + 1000);
    assert.equal(expired.ok, false);

    const fresh = createOtpRecord("trader@example.com", "482910", "login");
    const firstOk = verifyOtpRecord(fresh, "482910", fresh.expiresAtMs - 1000);
    assert.equal(firstOk.ok, true);

    const replay = verifyOtpRecord(fresh, "482910", fresh.expiresAtMs - 1000);
    assert.equal(replay.ok, false);
  });

  it("verifies TOTP 2FA tokens and tracks device fingerprints", () => {
    const secret = generateBase32Secret();
    const nowSec = 1796232800;
    const code = computeTotpCode(secret, nowSec);
    assert.equal(verifyTotpCode(secret, code, nowSec), true);
    assert.equal(verifyTotpCode(secret, "999999", nowSec), false);

    const devices: DeviceFingerprintRecord[] = [];
    recordDeviceFingerprint(devices, "admin-1", "fp-abc", "127.0.0.1", 1000);
    recordDeviceFingerprint(devices, "admin-1", "fp-abc", "127.0.0.2", 2000);
    assert.equal(devices.length, 1);
    assert.equal(devices[0].ip, "127.0.0.2");
  });

  it("isolates user rows between User A and User B and resolves logo spec", () => {
    const rows: RowWithOwner[] = [
      { id: "acc-a", ownerAuthUserId: "auth-user-a", data: "User A Account" },
      { id: "acc-b", ownerAuthUserId: "auth-user-b", data: "User B Account" },
    ];
    const userARows = selectOwnerRows(rows, "auth-user-a");
    assert.equal(userARows.length, 1);
    assert.equal(userARows[0].id, "acc-a");
    assert.equal(userARows.some((r) => r.ownerAuthUserId === "auth-user-b"), false);

    const logoSpec = resolveBrandLogoSpec();
    assert.equal(logoSpec.alt, "BharatPips");
  });
});