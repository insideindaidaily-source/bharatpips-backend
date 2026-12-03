export type TicketStatus = "open" | "in_progress" | "resolved" | "closed";
export type FraudFlagStatus = "open" | "under_review" | "cleared" | "confirmed_fraud";

export interface SupportTicketRecord {
  id: string;
  profileId: string;
  subject: string;
  message: string;
  status: TicketStatus;
  adminNote: string | null;
  createdAtMs: number;
  updatedAtMs: number;
}

export interface NotificationRecord {
  id: string;
  profileId: string;
  title: string;
  body: string;
  read: boolean;
  createdAtMs: number;
}

export interface FraudFlagRecord {
  id: string;
  profileId: string;
  category: "duplicate_utr" | "rapid_topup" | "device_anomaly" | "manual_review";
  severity: "low" | "medium" | "high";
  detail: string;
  status: FraudFlagStatus;
  reviewedByAdminId: string | null;
  resolutionNote: string | null;
  createdAtMs: number;
}

export function createSupportTicket(
  tickets: SupportTicketRecord[],
  input: {
    id: string;
    profileId: string;
    subject: string;
    message: string;
    nowMs?: number;
  }
): { ok: boolean; error?: string; ticket?: SupportTicketRecord } {
  const subj = input.subject.trim();
  const msg = input.message.trim();
  if (!subj || !msg) {
    return { ok: false, error: "Subject and message are required" };
  }
  const now = input.nowMs ?? Date.now();
  const ticket: SupportTicketRecord = {
    id: input.id,
    profileId: input.profileId,
    subject: subj,
    message: msg,
    status: "open",
    adminNote: null,
    createdAtMs: now,
    updatedAtMs: now,
  };
  tickets.push(ticket);
  return { ok: true, ticket };
}

export function updateSupportTicketStatus(
  ticket: SupportTicketRecord,
  nextStatus: TicketStatus,
  adminNote?: string,
  nowMs: number = Date.now()
): SupportTicketRecord {
  ticket.status = nextStatus;
  if (typeof adminNote === "string" && adminNote.trim()) {
    ticket.adminNote = adminNote.trim();
  }
  ticket.updatedAtMs = nowMs;
  return ticket;
}

export function pushNotification(
  notifications: NotificationRecord[],
  input: {
    id: string;
    profileId: string;
    title: string;
    body: string;
    nowMs?: number;
  }
): NotificationRecord {
  const rec: NotificationRecord = {
    id: input.id,
    profileId: input.profileId,
    title: input.title,
    body: input.body,
    read: false,
    createdAtMs: input.nowMs ?? Date.now(),
  };
  notifications.push(rec);
  return rec;
}

export function markNotificationRead(
  notifications: NotificationRecord[],
  notificationId: string,
  profileId: string
): boolean {
  const target = notifications.find((n) => n.id === notificationId && n.profileId === profileId);
  if (!target) return false;
  target.read = true;
  return true;
}

export function raiseFraudFlag(
  flags: FraudFlagRecord[],
  input: {
    id: string;
    profileId: string;
    category: FraudFlagRecord["category"];
    severity: FraudFlagRecord["severity"];
    detail: string;
    nowMs?: number;
  }
): FraudFlagRecord {
  const rec: FraudFlagRecord = {
    id: input.id,
    profileId: input.profileId,
    category: input.category,
    severity: input.severity,
    detail: input.detail,
    status: "open",
    reviewedByAdminId: null,
    resolutionNote: null,
    createdAtMs: input.nowMs ?? Date.now(),
  };
  flags.push(rec);
  return rec;
}

export function resolveFraudFlag(
  flag: FraudFlagRecord,
  params: {
    status: "under_review" | "cleared" | "confirmed_fraud";
    adminId: string;
    resolutionNote: string;
  }
): FraudFlagRecord {
  flag.status = params.status;
  flag.reviewedByAdminId = params.adminId;
  flag.resolutionNote = params.resolutionNote.trim() || "Reviewed by admin";
  return flag;
}