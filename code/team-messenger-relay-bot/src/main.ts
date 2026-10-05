import { startAppserviceServer } from "./appservice-server.js";
import { loadRelayBotConfiguration } from "./config.js";
import { MatrixAppserviceClient } from "./matrix-client.js";
import { TeamRoomSetup } from "./team-room-setup.js";

const configuration = loadRelayBotConfiguration();
const client = new MatrixAppserviceClient(
  configuration.homeserverUrl,
  configuration.appserviceToken,
);
const setup = new TeamRoomSetup(
  client,
  configuration,
  await client.resolveAlias(configuration.adminRoomAlias),
);

startAppserviceServer({
  ...configuration.listen,
  homeserverToken: configuration.homeserverToken,
  onInvite: async invite => {
    const account = setup.accountForBridgeInvite(invite.invitee, invite.inviter);
    if (account) await setup.acceptBridgeInvite(account, invite.room);
  },
});
console.log(
  `relay bot listening on ${configuration.listen.host}:${configuration.listen.port}, ` +
    `${configuration.accounts.length} accounts, ${configuration.staff.size} staff`,
);

async function reconcile(): Promise<void> {
  await setup.reconcile().catch(error => console.error("reconcile failed", error));
}
await reconcile();
setInterval(() => void reconcile(), configuration.reconcileIntervalMs);
