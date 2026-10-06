import type { BridgeLoginStep } from "./bridge-provisioning-client.js";

/** What the connection page shows next. */
export type ConnectionView =
  | { state: "scan"; qrData: string }
  | { state: "code"; code: string }
  | { state: "input"; fields: { id: string; type: string; label: string }[] }
  | { state: "connected"; accountName: string }
  | { state: "error"; message: string };

/** Bridge field labels arrive in English; staff and teachers read Russian. */
const fieldLabels: Record<string, string> = {
  phone_number: "Номер телефона в международном формате, например +447700900123",
  password: "Облачный пароль Telegram (двухэтапная проверка)",
  "2fa_code": "Код, который пришёл в Telegram",
};

export function connectionViewFor(step: BridgeLoginStep): ConnectionView {
  const display = step.type === "display_and_wait" ? step.display_and_wait : undefined;
  if (display?.type === "qr" && display.data) return { state: "scan", qrData: display.data };
  if (display?.type === "code" && display.data) return { state: "code", code: display.data };
  if (step.type === "user_input" && step.user_input) {
    return {
      state: "input",
      fields: step.user_input.fields.map(field => ({
        id: field.id,
        type: field.type,
        label: fieldLabels[field.type] ?? (field.description || field.name),
      })),
    };
  }
  if (step.type === "complete") return { state: "connected", accountName: "" };
  return { state: "error", message: `Неожиданный шаг входа: ${step.type}. Обновите страницу.` };
}
