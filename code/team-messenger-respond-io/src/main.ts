import { ChatsToRespondIo } from "./chats-to-respond-io.js";
import { startChannelServer } from "./channel-server.js";
import { loadRespondIoAdapterConfiguration } from "./config.js";
import { AdapterMatrixClient } from "./matrix/adapter-matrix-client.js";
import { LidPhoneBook } from "./whatsapp-chats/lid-phone-book.js";
import { WhatsAppChatDirectory } from "./whatsapp-chats/whatsapp-chat-directory.js";

const configuration = loadRespondIoAdapterConfiguration();
const client = new AdapterMatrixClient(configuration.homeserverUrl, configuration.appserviceToken, configuration.adapterUserId);
await client.register("Respond.io");
const chats = new WhatsAppChatDirectory(
  client,
  configuration.serverName,
  new LidPhoneBook(configuration.whatsappBridgeDatabase),
);
startChannelServer(configuration, chats, client, new ChatsToRespondIo(configuration, chats));
console.log(
  `Respond.io adapter on ${configuration.listen.host}:${configuration.listen.port}, ` +
    `channel ${configuration.channel.channelId}; numbers are switched on in Directory`,
);
