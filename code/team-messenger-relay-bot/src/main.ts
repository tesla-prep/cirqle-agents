import { readFileSync } from "node:fs";

import { startAppserviceServer } from "./appservice-server.js";
import { staffTextMessage } from "./appservice-transaction.js";
import { BridgeCommandRooms } from "./bridge-command-rooms.js";
import { loadRelayBotConfiguration } from "./config.js";
import { ConnectedAccountRegistry } from "./connected-account-registry.js";
import { ContactBook } from "./contact-book.js";
import { fillBookFromChats } from "./contact-book-seed.js";
import { InboxDeletion } from "./inbox-deletion.js";
import { InboxReaderRegistry } from "./inbox-readers.js";
import { learningCenterReaderId, registerLearningCenterAppservice } from "./learning-center-appservice.js";
import { MatrixAppserviceClient } from "./matrix-client.js";
import { monitoringAlert } from "./monitoring-alert.js";
import { openRespondIoChat } from "./respond-io-chats.js";
import { RespondIoInboxRegistry, respondIoReaderId } from "./respond-io-inboxes.js";
import { TeamRoomSetup } from "./team-room-setup.js";
import { TeamStaffRegistry } from "./team-staff-registry.js";
import { WhatsAppFirstChats } from "./whatsapp-first-chats.js";
import { WhatsAppRelink } from "./whatsapp-relink.js";
import { readWhatsAppLidPhones } from "./whatsapp-lid-phones.js";
import { readWhatsAppPortalLogins, readWhatsAppPortalRelay } from "./whatsapp-portal-logins.js";
import { TelegramLoginCodes } from "./telegram-numbers/telegram-login-codes.js";
import { TelegramNumberPool } from "./telegram-numbers/telegram-number-pool.js";
import { TelegramNumberDefaultsStore } from "./telegram-numbers/telegram-number-defaults.js";
import { TelegramNumberEvents } from "./telegram-numbers/telegram-number-events.js";
import { TelegramNumberRecords } from "./telegram-numbers/telegram-number-records.js";
import { BridgeProvisioningClient } from "./account-connection/bridge-provisioning-client.js";
import { handleClientApi } from "./element-chats/client-api-proxy.js";
import { ElementChats } from "./element-chats/element-chats.js";
import { ReactionMirror } from "./element-chats/reaction-mirror.js";
import { ReadTypingMirror } from "./element-chats/read-typing-mirror.js";
import { AppserviceEventWaiter } from "./element-chats/bridge-answers.js";
import { startConnectionServer } from "./account-connection/connection-server.js";

const configuration = loadRelayBotConfiguration();
const client = new MatrixAppserviceClient(
  configuration.homeserverUrl,
  configuration.appserviceToken,
  configuration.relayBotId,
);
const registry = new ConnectedAccountRegistry(client, configuration.serverName);
const staff = new TeamStaffRegistry(client, configuration.initialStaff);
const readers = new InboxReaderRegistry(client, staff);
const provisioning = {
  telegram: new BridgeProvisioningClient(
    configuration.bridgeProvisioning.telegram.url,
    configuration.bridgeProvisioning.telegram.secret,
  ),
  whatsapp: new BridgeProvisioningClient(
    configuration.bridgeProvisioning.whatsapp.url,
    configuration.bridgeProvisioning.whatsapp.secret,
    new WhatsAppFirstChats(client, configuration.connection.secret, configuration.connection.whatsappBridgeDatabase, configuration.whatsapp.firstChatWindowMs),
  ),
};
const relink = new WhatsAppRelink(registry, provisioning.whatsapp, client, monitoringAlert(configuration.alertTelegram), configuration.whatsapp);
const adminRoom = await client.resolveAlias(configuration.adminRoomAlias);
// Learning Center's appservice may act as exactly the staff (learning-center-appservice.ts).
const staffClient = new MatrixAppserviceClient(
  configuration.homeserverUrl,
  configuration.learningCenter.appserviceToken,
  learningCenterReaderId(configuration.serverName),
);
const respondIo = new RespondIoInboxRegistry(client);
const setup: TeamRoomSetup = new TeamRoomSetup(
  client,
  configuration,
  adminRoom,
  registry,
  staff,
  readers,
  provisioning,
  new BridgeCommandRooms(client, configuration),
  staffClient,
  (bridge, room) => {
    const database = configuration.connection.whatsappBridgeDatabase;
    return bridge === "whatsapp" && database ? readWhatsAppPortalLogins(database, room) : undefined;
  },
  (bridge, room) => {
    const database = configuration.connection.whatsappBridgeDatabase;
    return bridge === "whatsapp" && database ? readWhatsAppPortalRelay(database, room) : undefined;
  },
  respondIo,
  (bridge, loginId) => {
    const database = configuration.connection.whatsappBridgeDatabase;
    if (bridge !== "whatsapp" || !database) return [];
    return readWhatsAppLidPhones(database)
      .filter(pair => pair.phone === `+${loginId}`)
      .map(pair => pair.lid);
  },
  () => {
    const database = configuration.connection.whatsappBridgeDatabase;
    return new Map(database ? readWhatsAppLidPhones(database).map(pair => [pair.lid, pair.phone]) : []);
  },
  id => relink.holdReason(id),
);
const telegramNumbers = new TelegramNumberPool({
  records: new TelegramNumberRecords(client),
  defaults: new TelegramNumberDefaultsStore(client),
  events: new TelegramNumberEvents(client),
  media: client,
  accounts: registry,
  readers,
  provisioning: provisioning.telegram,
  loginCodes: new TelegramLoginCodes(client),
  app: configuration.telegramNumbers.app,
  secretsKey: configuration.telegramNumbers.secretsKey,
  serverName: configuration.serverName,
  logo: readFileSync(new URL("../assets/cirqle-logo.jpg", import.meta.url)),
  onAccountsChanged: () => void reconcile(),
});

const deletion = new InboxDeletion({
  client,
  serverName: configuration.serverName,
  adminRoom,
  registry,
  readers,
  respondIo,
  provisioning,
  relink,
  telegramNumbers,
  onDeleted: () => void reconcile(),
});

const appserviceEvents = new AppserviceEventWaiter();
const book = new ContactBook(client, configuration.serverName);
const elementChats = new ElementChats({
  client,
  staffClient,
  serverName: configuration.serverName,
  adminRoom,
  provisioning,
  registry,
  staff,
  readers,
  book,
  prepareChat: (account, room) => setup.acceptBridgeInvite(account, room),
  events: appserviceEvents,
});
const reactions = new ReactionMirror(client, configuration.serverName, room => setup.portalOwner(room));
const readsAndTyping = new ReadTypingMirror(
  client,
  configuration.serverName,
  room => setup.portalOwner(room),
  new Set([learningCenterReaderId(configuration.serverName), respondIoReaderId(configuration.serverName)]),
  Date.now,
  configuration.whatsapp.mirrorTyping,
);

startAppserviceServer({
  ...configuration.listen,
  homeserverToken: configuration.homeserverToken,
  onInvite: async invite => {
    const account = setup.accountForBridgeInvite(invite.invitee, invite.inviter);
    if (account) await setup.acceptBridgeInvite(account, invite.room);
  },
  onContactInvite: invite => {
    void elementChats.handleInvite(invite).catch(error => console.error("contact invite failed", invite, error));
  },
  onEvent: event => {
    appserviceEvents.handle(event);
    reactions.handle(event);
    const message = staffTextMessage(event, configuration.serverName);
    if (message && elementChats.isAskingForNumber(message.room)) {
      void elementChats.answerNumber(message.room, message.sender, message.text);
    }
  },
  onEphemeral: event => readsAndTyping.handle(event),
});
startConnectionServer({
  ...configuration.connection.listen,
  serverName: configuration.serverName,
  publicUrl: configuration.connection.publicUrl,
  connectionSecret: configuration.connection.secret,
  adminApiToken: configuration.connection.adminApiToken,
  provisioning,
  registry,
  staff,
  readers,
  respondIo,
  onReadersChanged: () => void reconcile(),
  relink,
  telegramNumbers,
  deletion,
  whatsappBridgeDatabase: configuration.connection.whatsappBridgeDatabase,
  lidPhonesApiToken: configuration.connection.lidPhonesApiToken,
  respondIoApiToken: configuration.connection.respondIoApiToken,
  openRespondIoChat: phone =>
    openRespondIoChat(
      { registry, respondIo, whatsapp: provisioning.whatsapp, prepareChat: (account, room) => setup.acceptBridgeInvite(account, room) },
      phone,
    ),
  clientApi: (request, response) =>
    handleClientApi(request, response, {
      homeserverUrl: configuration.homeserverUrl,
      serverName: configuration.serverName,
      chats: elementChats,
      book,
      staff,
      learningCenterToken: configuration.learningCenter.appserviceToken,
    }),
  fillContactBook: apply =>
    fillBookFromChats(
      {
        client,
        registry,
        book,
        serverName: configuration.serverName,
        lidPhones: () => {
          const database = configuration.connection.whatsappBridgeDatabase;
          return new Map(database ? readWhatsAppLidPhones(database).map(pair => [pair.lid, pair.phone]) : []);
        },
      },
      apply,
    ),
  onConnected: owner => telegramNumbers.accountConnected(owner),
  onStaffChanged: (userId, granted) => {
    const ready = granted ? setup.createStaffAccount(userId) : Promise.resolve();
    void ready.then(async () => {
      await registerLearningCenter().catch(error => console.error("registering Learning Center failed", error));
      await reconcile();
    }, error => console.error(`creating ${userId} failed`, error));
  },
});
console.log(
  `relay bot on ${configuration.listen.host}:${configuration.listen.port}, ` +
    `connection page on ${configuration.connection.listen.host}:${configuration.connection.listen.port}, ` +
    `${(await staff.list()).length} staff`,
);

async function reconcile(): Promise<void> {
  await setup.reconcile().catch(error => console.error("reconcile failed", error));
  await deletion.cleanUp().catch(error => console.error("cleaning up deleted inboxes failed", error));
}
/**
 * Lets the company MCP act as exactly the current staff (see learning-center-appservice.ts).
 * Queued: two interleaved unregister/register pairs would leave a stale list behind.
 */
let learningCenterQueue = Promise.resolve();
function registerLearningCenter(): Promise<void> {
  const register = async () =>
    registerLearningCenterAppservice(client, adminRoom, configuration.relayBotId, {
      serverName: configuration.serverName,
      ...configuration.learningCenter,
      staff: await staff.list(),
    });
  const next = learningCenterQueue.then(register, register);
  learningCenterQueue = next.catch(() => undefined);
  return next;
}
await registerLearningCenter();
await reconcile();
setInterval(() => void reconcile(), configuration.reconcileIntervalMs);
setInterval(
  () => void relink.check().catch(error => console.error("relink check failed", error)),
  configuration.relinkCheckIntervalMs,
);
const checkTelegramNumbers = () =>
  void telegramNumbers.check().catch(error => console.error("telegram number check failed", error));
checkTelegramNumbers();
setInterval(checkTelegramNumbers, configuration.telegramNumbers.checkIntervalMs);
