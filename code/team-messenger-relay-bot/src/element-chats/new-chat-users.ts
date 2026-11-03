import type { ResolvedPerson } from "../account-connection/bridge-provisioning-client.js";
import type { BridgeName, MatrixUserId } from "../matrix-ids.js";

/**
 * A WhatsApp or Telegram contact as one inbox would reach them, shown to staff
 * in Element's own «Start chat» and «Invite» search:
 *
 *   @newchat_whatsapp_wa-01d17870_=14695551234   "+14695551234 · Main #1"
 *   @newchat_telegram_tg-447877300139_anna        "@anna · Свободный номер"
 *   @newchat_whatsapp_wa-01d17870_lid-1957…       "Anna Petrova · Main #1"
 *
 * The relay bot owns these users (`@newchat_.*` in its registration). Staff
 * never talk to them: picking one makes the bot open the real chat through
 * that inbox's number (element-chats.ts). Account names never contain `_`,
 * so the contact is everything after the third one.
 */
export interface NewChatUser {
  bridge: BridgeName;
  accountName: string;
  /** What the bridge's create_dm takes: `+<digits>`, a WhatsApp `lid-…`, a Telegram username or user id. */
  identifier: string;
}

const prefix = "newchat_";

export function newChatUserId(user: NewChatUser, serverName: string): MatrixUserId | undefined {
  const contact = user.identifier.startsWith("+") ? `=${user.identifier.slice(1)}` : user.identifier.replace(/^@/, "").toLowerCase();
  if (!/^[a-z0-9._=-]+$/.test(contact)) return undefined;
  return `@${prefix}${user.bridge}_${user.accountName}_${contact}:${serverName}` as MatrixUserId;
}

export function parseNewChatUserId(userId: string, serverName: string): NewChatUser | undefined {
  const match = userId.match(/^@newchat_(whatsapp|telegram)_([a-z0-9.-]{1,64})_([a-z0-9._=-]+):(.+)$/);
  if (!match?.[1] || !match[2] || !match[3] || match[4] !== serverName) return undefined;
  const contact = match[3];
  return {
    bridge: match[1] as BridgeName,
    accountName: match[2],
    identifier: contact.startsWith("=") ? `+${contact.slice(1)}` : contact,
  };
}

/**
 * The bridge's network id of a contact, as create_dm takes it: WhatsApp names a
 * person by phone digits (create_dm wants them with `+`) or a hidden `lid-…`;
 * Telegram by a numeric user id.
 */
export function contactIdentifier(bridge: BridgeName, networkId: string): string {
  return bridge === "whatsapp" && /^\d{7,15}$/.test(networkId) ? `+${networkId}` : networkId;
}

/**
 * A contact Element offers on its own (recent chats, room members) is the
 * bridge's puppet, `@whatsapp_<id>` / `@telegram_<id>`, with no inbox. Returns
 * the messenger and what create_dm takes, or undefined for anyone else.
 */
export function puppetContact(userId: string, serverName: string): { bridge: BridgeName; identifier: string } | undefined {
  const match = userId.match(/^@(whatsapp|telegram)_([a-z0-9-]+):(.+)$/);
  if (!match?.[1] || !match[2] || match[3] !== serverName) return undefined;
  const bridge = match[1] as BridgeName;
  return { bridge, identifier: contactIdentifier(bridge, match[2]) };
}

/** What staff see in the search: the contact, then the inbox it would be written from. */
export function newChatUserName(contact: string, number: string | undefined, inboxName: string): string {
  const name = withoutMessenger(contact);
  const person = number && name !== number ? `${name}, ${number}` : name;
  return `${person} · ${inboxName}`;
}

/** A contact in the phone book of an inbox, as CIRQLE Messenger lists it under «New chat». */
export interface PhoneBookEntry {
  user_id: MatrixUserId;
  /** The name the number's phone book gives them, else their number. */
  name: string;
  number?: string;
}

export function phoneBookEntry(bridge: BridgeName, accountName: string, person: ResolvedPerson, serverName: string): PhoneBookEntry | undefined {
  const user_id = newChatUserId({ bridge, accountName, identifier: contactIdentifier(bridge, person.id) }, serverName);
  if (!user_id) return undefined;
  const number = numberOf(bridge, person);
  const name = withoutMessenger(person.name || number || person.id);
  return number ? { user_id, name, number } : { user_id, name };
}

/** The contact's phone number when the bridge knows it. */
export function numberOf(bridge: BridgeName, person: ResolvedPerson): string | undefined {
  const phone = person.identifiers?.find(identifier => identifier.startsWith("tel:"))?.slice(4);
  if (phone) return phone;
  return bridge === "whatsapp" && /^\d{7,15}$/.test(person.id) ? `+${person.id}` : undefined;
}

/** The WhatsApp bridge names its contacts "Anna (WA)"; the inbox already says which messenger. */
function withoutMessenger(name: string): string {
  return name.replace(/\s*\(WA\)$/, "");
}

/**
 * What staff typed in Element's search as a person the bridge can look up:
 * "+1 (469) 555-12-34" → "+14695551234"; "@anna", "anna", "t.me/anna" → "@anna" on Telegram.
 * Undefined for anything else.
 */
export function personIdentifier(text: string, bridge: BridgeName): string | undefined {
  const value = text.trim();
  const digits = value.replace(/[\s().-]/g, "");
  if (/^\+?\d{7,15}$/.test(digits)) return `+${digits.replace(/^\+/, "")}`;
  if (bridge !== "telegram") return undefined;
  const username = value.match(/^(?:https?:\/\/)?(?:t\.me\/|@)?([A-Za-z][A-Za-z0-9_]{3,31})$/)?.[1];
  return username ? `@${username}` : undefined;
}
