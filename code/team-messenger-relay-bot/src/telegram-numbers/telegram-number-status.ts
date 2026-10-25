import type { CurrentTelegramProfile } from "./telegram-number-profile.js";
import type { TelegramNumberRecord } from "./telegram-number-records.js";
import type { CloudPasswordState, TelegramDevice } from "./telegram-service-session.js";

/**
 * Where a pool number is, as Directory shows it:
 *
 *   not-connected ──QR──> connecting ──> free ──issue──> waiting ──Start──> signing-in ──> with-teacher
 *                                         ^                                                 │   │
 *                                         └──── taking-back <──────── take back ─────────────┘   teacher-left
 *
 * Problems: disconnected (the bridge or the service session lost the account),
 * frozen (Telegram restricted it), foreign-password (someone else set the cloud
 * password), setup-failed (the service session could not sign in).
 */
export type TelegramNumberStatus =
  | "not-connected"
  | "connecting"
  | "free"
  | "waiting"
  | "signing-in"
  | "with-teacher"
  | "teacher-left"
  | "taking-back"
  | "disconnected"
  | "frozen"
  | "foreign-password"
  | "setup-failed";

/** What the server last saw of a number in the bridge and in Telegram. */
export interface TelegramNumberObservation {
  bridgeConnected: boolean;
  /** False once Telegram ended the service session; the server then signs in again. */
  serviceSessionAlive: boolean;
  frozen: boolean;
  cloudPassword: CloudPasswordState;
  /** Every other session, the bridge's included. */
  devices: TelegramDevice[];
  /** Null until the service session read it. */
  profile: CurrentTelegramProfile | null;
}

export function telegramNumberStatus(
  record: TelegramNumberRecord,
  observation: TelegramNumberObservation,
  setupFailed: boolean,
): TelegramNumberStatus {
  const signedIn = Boolean(record.serviceSessionSince);
  if (!observation.bridgeConnected) return signedIn ? "disconnected" : "not-connected";
  if (!signedIn) return setupFailed ? "setup-failed" : "connecting";
  if (!observation.serviceSessionAlive) return "disconnected";
  if (observation.frozen) return "frozen";
  if (observation.cloudPassword === "foreign") return "foreign-password";
  const teacher = record.teacher;
  if (!teacher) return record.takenBackAt ? "taking-back" : "free";
  if (teacher.signedInAt) return teacherDevices(record, observation).length ? "with-teacher" : "teacher-left";
  return teacher.signInOpenedAt ? "signing-in" : "waiting";
}

/** People's devices that signed in after the number was issued: the teacher's phone, computer, tablet. */
export function teacherDevices(record: TelegramNumberRecord, observation: TelegramNumberObservation): TelegramDevice[] {
  const issuedAt = record.teacher ? Date.parse(record.teacher.issuedAt) : Number.POSITIVE_INFINITY;
  return observation.devices.filter(device => !device.ours && device.createdAt.getTime() >= issuedAt);
}

/** The teacher's new sign-in: a person's device that appeared after they pressed Start (with a minute for clock skew). */
export function newTeacherDevice(devices: TelegramDevice[], signInOpenedAt: Date): TelegramDevice | undefined {
  return devices.find(device => !device.ours && device.createdAt.getTime() >= signInOpenedAt.getTime() - 60_000);
}
