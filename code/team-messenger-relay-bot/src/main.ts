import { startAppserviceServer } from "./appservice-server.js";
import { loadRelayBotConfiguration } from "./config.js";
import { ConnectedAccountRegistry } from "./connected-account-registry.js";
import { MatrixAppserviceClient } from "./matrix-client.js";
import { TeamRoomSetup } from "./team-room-setup.js";
import { TeamStaffRegistry } from "./team-staff-registry.js";
import { WhatsAppRelink } from "./whatsapp-relink.js";
import { BridgeProvisioningClient } from "./account-connection/bridge-provisioning-client.js";
import { startConnectionServer } from "./account-connection/connection-server.js";

const configuration = loadRelayBotConfiguration();
const client = new MatrixAppserviceClient(
  configuration.homeserverUrl,
  configuration.appserviceToken,
  configuration.relayBotId,
);
const registry = new ConnectedAccountRegistry(client, configuration.serverName);
const staff = new TeamStaffRegistry(client, configuration.initialStaff);
const provisioning = {
  telegram: new BridgeProvisioningClient(
    configuration.bridgeProvisioning.telegram.url,
    configuration.bridgeProvisioning.telegram.secret,
  ),
  whatsapp: new BridgeProvisioningClient(
    configuration.bridgeProvisioning.whatsapp.url,
    configuration.bridgeProvisioning.whatsapp.secret,
  ),
};
const relink = new WhatsAppRelink(registry, provisioning.whatsapp);
const setup = new TeamRoomSetup(
  client,
  configuration,
  await client.resolveAlias(configuration.adminRoomAlias),
  registry,
  staff,
  provisioning,
);

startAppserviceServer({
  ...configuration.listen,
  homeserverToken: configuration.homeserverToken,
  onInvite: async invite => {
    const account = setup.accountForBridgeInvite(invite.invitee, invite.inviter);
    if (account) await setup.acceptBridgeInvite(account, invite.room);
  },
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
  relink,
  onStaffChanged: (userId, granted) => {
    const ready = granted ? setup.createStaffAccount(userId) : Promise.resolve();
    void ready.then(reconcile, error => console.error(`creating ${userId} failed`, error));
  },
});
console.log(
  `relay bot on ${configuration.listen.host}:${configuration.listen.port}, ` +
    `connection page on ${configuration.connection.listen.host}:${configuration.connection.listen.port}, ` +
    `${(await staff.list()).length} staff`,
);

async function reconcile(): Promise<void> {
  await setup.reconcile().catch(error => console.error("reconcile failed", error));
}
await reconcile();
setInterval(() => void reconcile(), configuration.reconcileIntervalMs);
setInterval(
  () => void relink.check().catch(error => console.error("relink check failed", error)),
  configuration.relinkCheckIntervalMs,
);
