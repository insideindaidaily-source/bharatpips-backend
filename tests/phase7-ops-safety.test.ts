import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  createSupportTicket,
  updateSupportTicketStatus,
  pushNotification,
  markNotificationRead,
  raiseFraudFlag,
  resolveFraudFlag,
  type SupportTicketRecord,
  type NotificationRecord,
  type FraudFlagRecord,
} from "../src/ops-safety.ts";

describe("Phase 6 Support Tickets, Notifications & Fraud Flags", () => {
  it("manages support ticket lifecycle and user notifications", () => {
    const tickets: SupportTicketRecord[] = [];
    const notifications: NotificationRecord[] = [];

    const created = createSupportTicket(tickets, {
      id: "tkt-1",
      profileId: "u-1",
      subject: "UTR topup pending",
      message: "Please verify UTR 778899",
      nowMs: 1000,
    });
    assert.equal(created.ok, true);
    assert.equal(tickets[0].status, "open");

    updateSupportTicketStatus(tickets[0], "resolved", "Credited 1000 BPC", 2000);
    assert.equal(tickets[0].status, "resolved");
    assert.equal(tickets[0].adminNote, "Credited 1000 BPC");

    const n = pushNotification(notifications, {
      id: "notif-1",
      profileId: "u-1",
      title: "Ticket Resolved",
      body: "Your UTR topup ticket has been resolved.",
      nowMs: 2100,
    });
    assert.equal(n.read, false);
    assert.equal(markNotificationRead(notifications, "notif-1", "u-1"), true);
    assert.equal(notifications[0].read, true);
  });

  it("raises and resolves fraud flags with admin attribution", () => {
    const flags: FraudFlagRecord[] = [];
    const flag = raiseFraudFlag(flags, {
      id: "flg-1",
      profileId: "u-2",
      category: "duplicate_utr",
      severity: "high",
      detail: "UTR UTR123456 submitted twice across accounts",
      nowMs: 3000,
    });
    assert.equal(flag.status, "open");

    resolveFraudFlag(flag, {
      status: "confirmed_fraud",
      adminId: "super-1",
      resolutionNote: "Duplicate UTR confirmed; account flagged",
    });
    assert.equal(flag.status, "confirmed_fraud");
    assert.equal(flag.reviewedByAdminId, "super-1");
  });
});