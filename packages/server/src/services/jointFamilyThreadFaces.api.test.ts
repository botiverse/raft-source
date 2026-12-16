import { dbTest as test } from "../test/integration/dbTest";
import { jointFamilyAutoDisconnectScenario, jointFamilyMembershipScenario, jointFamilyRetireScenario } from "../test/jointFamilyThreadFacesScenario";

test("the joint family holds each joint thread's local faces and is unchanged without threads", async ({ db, seed }) => {
  await jointFamilyMembershipScenario({ db, seed });
});
test("closing a participant server disconnects its joint thread face", async ({ db, seed }) => {
  await jointFamilyRetireScenario({ db, seed });
});
test("auto-disconnect of an emptied participant disconnects its joint thread face", async ({ db, seed }) => {
  await jointFamilyAutoDisconnectScenario({ db, seed });
});
