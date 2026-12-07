const {
  initializeTestEnvironment,
  assertFails,
  assertSucceeds,
} = require("@firebase/rules-unit-testing");
const { test, before, after, beforeEach } = require("node:test");
const fs = require("node:fs");

let testEnv;
const PROJECT_ID = process.env.GCP_PROJECT || "demo-no-project";
const COMMUNITY_ID = "primary_private_community";

const SUPER_ADMIN_UID = "super_admin_owner_001";
const SUPER_ADMIN_EMAIL = "arifrakibexchangemarket@gmail.com";
const ALICE_UID = "alice_member_101";
const BOB_UID = "bob_member_202";
const SPOOFER_UID = "spoofer_999";

const [emulatorHost, emulatorPortStr] = (
  process.env.FIRESTORE_EMULATOR_HOST || "127.0.0.1:8085"
).split(":");
const emulatorPort = parseInt(emulatorPortStr, 10);

function pastDate(offsetMs = 2000) {
  return new Date(Date.now() - offsetMs);
}

function memberPayload(uid, username, overrides = {}) {
  const ts = pastDate(5000);
  return {
    uid,
    communityId: COMMUNITY_ID,
    username,
    usernameLower: username.toLowerCase(),
    displayName: `Display ${username}`,
    bio: "Hello private community",
    role: "MEMBER",
    status: "PENDING",
    online: true,
    createdAt: ts,
    updatedAt: ts,
    ...overrides,
  };
}

function usernameClaimPayload(uid, username, overrides = {}) {
  return {
    uid,
    communityId: COMMUNITY_ID,
    username,
    usernameLower: username.toLowerCase(),
    createdAt: pastDate(5000),
    ...overrides,
  };
}

function superAdminContext() {
  return testEnv.authenticatedContext(SUPER_ADMIN_UID, {
    email: SUPER_ADMIN_EMAIL,
    email_verified: true,
  });
}

function memberContext(uid, email = `${uid}@example.com`) {
  return testEnv.authenticatedContext(uid, {
    email,
    email_verified: true,
  });
}

async function seedPendingMember(uid, username) {
  await testEnv.withSecurityRulesDisabled(async (ctx) => {
    const db = ctx.firestore();
    await db.collection("users").doc(uid).set(memberPayload(uid, username));
    await db
      .collection("username_registry")
      .doc(username.toLowerCase())
      .set(usernameClaimPayload(uid, username));
    await db.collection("users").doc(uid).collection("private").doc("account").set({
      uid,
      email: `${uid}@example.com`,
      authProvider: "google.com",
      createdAt: pastDate(5000),
      updatedAt: pastDate(5000),
    });
  });
}

before(async () => {
  const rules = fs.readFileSync("./firestore.rules", "utf8");
  testEnv = await initializeTestEnvironment({
    projectId: PROJECT_ID,
    firestore: {
      rules,
      host: emulatorHost,
      port: emulatorPort,
    },
  });
});

after(async () => {
  if (testEnv) {
    await testEnv.cleanup();
  }
});

beforeEach(async () => {
  if (testEnv) {
    await testEnv.clearFirestore();
  }
});

// =============================================================================
// 1. UNAUTHENTICATED ACCESS DENIAL
// =============================================================================
test("Unauthenticated client is denied across all collections", async () => {
  const db = testEnv.unauthenticatedContext().firestore();
  await assertFails(db.collection("users").doc(ALICE_UID).get());
  await assertFails(db.collection("users").get());
  await assertFails(db.collection("username_registry").doc("alice_1").get());
  await assertFails(db.collection("username_registry").get());
  await assertFails(db.collection("community_config").doc("primary").get());
  await assertFails(db.collection("admin_logs").get());
  await assertFails(
    db.collection("users").doc(ALICE_UID).set(memberPayload(ALICE_UID, "alice_1"))
  );
});

// =============================================================================
// 2. ATOMIC REGISTRATION & UNIQUE USERNAME REGISTRY
// =============================================================================
test("Member atomic registration with unique username succeeds in PENDING status", async () => {
  const db = memberContext(ALICE_UID).firestore();
  const batch = db.batch();
  batch.set(db.collection("users").doc(ALICE_UID), memberPayload(ALICE_UID, "Alice_Dev"));
  batch.set(
    db.collection("username_registry").doc("alice_dev"),
    usernameClaimPayload(ALICE_UID, "Alice_Dev")
  );
  batch.set(
    db.collection("users").doc(ALICE_UID).collection("private").doc("account"),
    {
      uid: ALICE_UID,
      email: "alice@example.com",
      authProvider: "google.com",
      createdAt: pastDate(4000),
      updatedAt: pastDate(4000),
    }
  );
  await assertSucceeds(batch.commit());

  // Duplicate case-insensitive username by Bob is rejected (doc already exists, update forbidden)
  const bobDb = memberContext(BOB_UID).firestore();
  const dupBatch = bobDb.batch();
  dupBatch.set(bobDb.collection("users").doc(BOB_UID), memberPayload(BOB_UID, "ALICE_DEV"));
  dupBatch.set(
    bobDb.collection("username_registry").doc("alice_dev"),
    usernameClaimPayload(BOB_UID, "ALICE_DEV")
  );
  await assertFails(dupBatch.commit());
});

test("Non-atomic orphaned profile or username write is rejected", async () => {
  const db = memberContext(ALICE_UID).firestore();
  await assertFails(
    db.collection("users").doc(ALICE_UID).set(memberPayload(ALICE_UID, "orphan_user"))
  );
  await assertFails(
    db.collection("username_registry").doc("orphan_user").set(
      usernameClaimPayload(ALICE_UID, "orphan_user")
    )
  );
});

test("Username list scraping is forbidden while single-doc availability check works", async () => {
  await seedPendingMember(ALICE_UID, "alice_01");
  const bobDb = memberContext(BOB_UID).firestore();
  await assertSucceeds(bobDb.collection("username_registry").doc("alice_01").get());
  await assertFails(bobDb.collection("username_registry").get());
});

// =============================================================================
// 3. ROLE ESCALATION, IMPERSONATION & RED TEAM ATTACKS
// =============================================================================
test("Normal user cannot self-assign SUPER_ADMIN role or APPROVED status on create", async () => {
  const db = memberContext(ALICE_UID).firestore();

  const escalateRoleBatch = db.batch();
  escalateRoleBatch.set(
    db.collection("users").doc(ALICE_UID),
    memberPayload(ALICE_UID, "alice_bad", { role: "SUPER_ADMIN", status: "APPROVED" })
  );
  escalateRoleBatch.set(
    db.collection("username_registry").doc("alice_bad"),
    usernameClaimPayload(ALICE_UID, "alice_bad")
  );
  await assertFails(escalateRoleBatch.commit());

  const skipApprovalBatch = db.batch();
  skipApprovalBatch.set(
    db.collection("users").doc(ALICE_UID),
    memberPayload(ALICE_UID, "alice_skip", { role: "MEMBER", status: "APPROVED" })
  );
  skipApprovalBatch.set(
    db.collection("username_registry").doc("alice_skip"),
    usernameClaimPayload(ALICE_UID, "alice_skip")
  );
  await assertFails(skipApprovalBatch.commit());
});

test("Normal user cannot impersonate reserved Super Admin usernames", async () => {
  const db = memberContext(ALICE_UID).firestore();
  for (const reserved of ["admin", "superadmin", "super_admin_official", "owner"]) {
    const batch = db.batch();
    batch.set(db.collection("users").doc(ALICE_UID), memberPayload(ALICE_UID, reserved));
    batch.set(
      db.collection("username_registry").doc(reserved),
      usernameClaimPayload(ALICE_UID, reserved)
    );
    await assertFails(batch.commit());
  }
});

test("Email spoofing attack (unverified admin email) is strictly rejected", async () => {
  await seedPendingMember(ALICE_UID, "alice_01");
  const spoofDb = testEnv
    .authenticatedContext(SPOOFER_UID, {
      email: SUPER_ADMIN_EMAIL,
      email_verified: false,
    })
    .firestore();

  await assertFails(spoofDb.collection("users").get());
  await assertFails(
    spoofDb.collection("users").doc(ALICE_UID).update({
      status: "APPROVED",
      reviewedByUid: SPOOFER_UID,
      reviewedAt: pastDate(1000),
      updatedAt: pastDate(1000),
    })
  );
});

test("Shadow update with ghost field and tampered future timestamps are rejected", async () => {
  const db = memberContext(ALICE_UID).firestore();
  const ghostBatch = db.batch();
  ghostBatch.set(
    db.collection("users").doc(ALICE_UID),
    memberPayload(ALICE_UID, "alice_ghost", { isVerified: true })
  );
  ghostBatch.set(
    db.collection("username_registry").doc("alice_ghost"),
    usernameClaimPayload(ALICE_UID, "alice_ghost")
  );
  await assertFails(ghostBatch.commit());

  const futureTs = new Date(Date.now() + 60000);
  const futureBatch = db.batch();
  futureBatch.set(
    db.collection("users").doc(ALICE_UID),
    memberPayload(ALICE_UID, "alice_future", { createdAt: futureTs, updatedAt: futureTs })
  );
  futureBatch.set(
    db.collection("username_registry").doc("alice_future"),
    usernameClaimPayload(ALICE_UID, "alice_future", { createdAt: futureTs })
  );
  await assertFails(futureBatch.commit());
});

test("Cross-user PII & profile isolation: Alice cannot read or modify Bob", async () => {
  await seedPendingMember(ALICE_UID, "alice_01");
  await seedPendingMember(BOB_UID, "bob_02");
  const aliceDb = memberContext(ALICE_UID).firestore();

  await assertFails(aliceDb.collection("users").get());
  await assertFails(aliceDb.collection("users").doc(BOB_UID).get());
  await assertFails(
    aliceDb.collection("users").doc(BOB_UID).collection("private").doc("account").get()
  );
  await assertFails(
    aliceDb.collection("users").doc(BOB_UID).update({
      displayName: "Hijacked",
      updatedAt: pastDate(1000),
    })
  );
});

test("Member can edit own bio/displayName but cannot change status, role, or createdAt", async () => {
  await seedPendingMember(ALICE_UID, "alice_01");
  const aliceDb = memberContext(ALICE_UID).firestore();

  await assertSucceeds(
    aliceDb.collection("users").doc(ALICE_UID).update({
      displayName: "Alice Rahman",
      bio: "Updated bio",
      updatedAt: pastDate(1000),
    })
  );

  await assertFails(
    aliceDb.collection("users").doc(ALICE_UID).update({
      status: "APPROVED",
      updatedAt: pastDate(1000),
    })
  );

  await assertFails(
    aliceDb.collection("users").doc(ALICE_UID).update({
      role: "SUPER_ADMIN",
      updatedAt: pastDate(1000),
    })
  );

  await assertFails(
    aliceDb.collection("users").doc(ALICE_UID).update({
      createdAt: pastDate(500),
      updatedAt: pastDate(500),
    })
  );
});

// =============================================================================
// 4. SINGLE SUPER ADMIN APPROVAL, REJECTION, SUSPENSION & IMMUTABLE LOGS
// =============================================================================
test("Super Admin bootstrap, approval, rejection, appeal, and immutable audit log workflow", async () => {
  const adminDb = superAdminContext().firestore();
  const ts = pastDate(3000);

  // Initialize single Super Admin atomically
  const initBatch = adminDb.batch();
  initBatch.set(adminDb.collection("users").doc(SUPER_ADMIN_UID), {
    uid: SUPER_ADMIN_UID,
    communityId: COMMUNITY_ID,
    username: "owner_arif",
    usernameLower: "owner_arif",
    displayName: "Community Owner",
    bio: "Founder & Super Admin",
    role: "SUPER_ADMIN",
    status: "APPROVED",
    online: true,
    createdAt: ts,
    updatedAt: ts,
  });
  initBatch.set(
    adminDb.collection("username_registry").doc("owner_arif"),
    usernameClaimPayload(SUPER_ADMIN_UID, "owner_arif", { createdAt: ts })
  );
  initBatch.set(adminDb.collection("community_config").doc("primary"), {
    communityId: COMMUNITY_ID,
    name: "Private Community",
    description: "Invite-only encrypted circle",
    rules: "Respect privacy and member trust.",
    registrationOpen: true,
    maxGroupMembers: 256,
    maxUploadSizeMb: 25,
    maintenanceMode: false,
    superAdminUid: SUPER_ADMIN_UID,
    createdAt: ts,
    updatedAt: ts,
  });
  await assertSucceeds(initBatch.commit());

  await seedPendingMember(ALICE_UID, "alice_01");
  await seedPendingMember(BOB_UID, "bob_02");

  // Super Admin lists all members & filtered pending query
  await assertSucceeds(adminDb.collection("users").get());
  await assertSucceeds(adminDb.collection("users").where("status", "==", "PENDING").get());

  // Approve Alice
  await assertSucceeds(
    adminDb.collection("users").doc(ALICE_UID).update({
      status: "APPROVED",
      statusReason: "Verified member",
      reviewedByUid: SUPER_ADMIN_UID,
      reviewedAt: pastDate(1000),
      updatedAt: pastDate(1000),
    })
  );

  // Write immutable audit log
  await assertSucceeds(
    adminDb.collection("admin_logs").doc("log_001").set({
      communityId: COMMUNITY_ID,
      actorUid: SUPER_ADMIN_UID,
      actionType: "APPROVE_MEMBER",
      targetUid: ALICE_UID,
      targetUsername: "alice_01",
      reason: "Verified member",
      result: "SUCCESS",
      createdAt: pastDate(1000),
    })
  );

  // Audit logs cannot be mutated or deleted even by Super Admin
  await assertFails(
    adminDb.collection("admin_logs").doc("log_001").update({ result: "FAILED" })
  );
  await assertFails(adminDb.collection("admin_logs").doc("log_001").delete());

  // Even Super Admin cannot promote Bob to a second SUPER_ADMIN
  await assertFails(
    adminDb.collection("users").doc(BOB_UID).update({
      role: "SUPER_ADMIN",
      status: "APPROVED",
      reviewedByUid: SUPER_ADMIN_UID,
      reviewedAt: pastDate(1000),
      updatedAt: pastDate(1000),
    })
  );

  // Reject Bob -> Bob can re-apply back to PENDING
  await assertSucceeds(
    adminDb.collection("users").doc(BOB_UID).update({
      status: "REJECTED",
      statusReason: "Please include your full name",
      reviewedByUid: SUPER_ADMIN_UID,
      reviewedAt: pastDate(1000),
      updatedAt: pastDate(1000),
    })
  );

  const bobDb = memberContext(BOB_UID).firestore();
  await assertSucceeds(
    bobDb.collection("users").doc(BOB_UID).update({
      displayName: "Bob Karim",
      bio: "Invited from family circle",
      status: "PENDING",
      statusReason: null,
      updatedAt: pastDate(500),
    })
  );

  // Suspend & Ban Alice
  await assertSucceeds(
    adminDb.collection("users").doc(ALICE_UID).update({
      status: "SUSPENDED",
      statusReason: "Temporary pause",
      reviewedByUid: SUPER_ADMIN_UID,
      reviewedAt: pastDate(400),
      updatedAt: pastDate(400),
    })
  );
  await assertSucceeds(
    adminDb.collection("users").doc(ALICE_UID).update({
      status: "BANNED",
      statusReason: "Rule violation",
      reviewedByUid: SUPER_ADMIN_UID,
      reviewedAt: pastDate(300),
      updatedAt: pastDate(300),
    })
  );

  // Regular member cannot read admin_logs
  await assertFails(bobDb.collection("admin_logs").get());
});

test("Custom Claims Super Admin authorization works when Cloud Functions claims are present", async () => {
  await seedPendingMember(ALICE_UID, "alice_01");
  const claimsAdminDb = testEnv
    .authenticatedContext("custom_claim_admin", {
      superAdmin: true,
      role: "SUPER_ADMIN",
    })
    .firestore();

  await assertSucceeds(claimsAdminDb.collection("users").get());
});

// =============================================================================
// 5. REGISTRATION GATE, ATOMIC MEMBER REMOVAL & SELF-DELETE
// =============================================================================
test("Closed registration (registrationOpen == false) blocks new non-admin registrations", async () => {
  const ts = pastDate(3000);
  await testEnv.withSecurityRulesDisabled(async (ctx) => {
    await ctx.firestore().collection("community_config").doc("primary").set({
      communityId: COMMUNITY_ID,
      name: "Private Community",
      description: "Invite-only encrypted circle",
      rules: "Respect privacy.",
      registrationOpen: false,
      maxGroupMembers: 256,
      maxUploadSizeMb: 25,
      maintenanceMode: false,
      superAdminUid: SUPER_ADMIN_UID,
      createdAt: ts,
      updatedAt: ts,
    });
  });

  const aliceDb = memberContext(ALICE_UID).firestore();
  const closedBatch = aliceDb.batch();
  closedBatch.set(aliceDb.collection("users").doc(ALICE_UID), memberPayload(ALICE_UID, "alice_closed"));
  closedBatch.set(
    aliceDb.collection("username_registry").doc("alice_closed"),
    usernameClaimPayload(ALICE_UID, "alice_closed")
  );
  await assertFails(closedBatch.commit());

  // Re-opening registration allows Alice to register atomically
  const adminDb = superAdminContext().firestore();
  await assertSucceeds(
    adminDb.collection("community_config").doc("primary").update({
      registrationOpen: true,
      updatedAt: pastDate(1000),
    })
  );

  const openBatch = aliceDb.batch();
  openBatch.set(aliceDb.collection("users").doc(ALICE_UID), memberPayload(ALICE_UID, "alice_open"));
  openBatch.set(
    aliceDb.collection("username_registry").doc("alice_open"),
    usernameClaimPayload(ALICE_UID, "alice_open")
  );
  await assertSucceeds(openBatch.commit());
});

test("Super Admin atomic REMOVE_MEMBER deletes member, frees username, logs action, and protects SUPER_ADMIN", async () => {
  await seedPendingMember(ALICE_UID, "alice_remove");
  await testEnv.withSecurityRulesDisabled(async (ctx) => {
    const db = ctx.firestore();
    const ts = pastDate(4000);
    await db.collection("users").doc(SUPER_ADMIN_UID).set({
      uid: SUPER_ADMIN_UID,
      communityId: COMMUNITY_ID,
      username: "owner_arif",
      usernameLower: "owner_arif",
      displayName: "Community Owner",
      bio: "Founder",
      role: "SUPER_ADMIN",
      status: "APPROVED",
      online: true,
      createdAt: ts,
      updatedAt: ts,
    });
  });

  const adminDb = superAdminContext().firestore();
  const removeBatch = adminDb.batch();
  removeBatch.delete(adminDb.collection("users").doc(ALICE_UID));
  removeBatch.delete(adminDb.collection("username_registry").doc("alice_remove"));
  removeBatch.delete(adminDb.collection("users").doc(ALICE_UID).collection("private").doc("account"));
  removeBatch.set(adminDb.collection("admin_logs").doc("log_remove_001"), {
    communityId: COMMUNITY_ID,
    actorUid: SUPER_ADMIN_UID,
    actionType: "REMOVE_MEMBER",
    targetUid: ALICE_UID,
    targetUsername: "alice_remove",
    reason: "Permanent removal",
    result: "SUCCESS",
    createdAt: pastDate(1000),
  });
  await assertSucceeds(removeBatch.commit());

  // Released username can now be claimed by Bob
  const bobDb = memberContext(BOB_UID).firestore();
  const reclaimBatch = bobDb.batch();
  reclaimBatch.set(bobDb.collection("users").doc(BOB_UID), memberPayload(BOB_UID, "alice_remove"));
  reclaimBatch.set(
    bobDb.collection("username_registry").doc("alice_remove"),
    usernameClaimPayload(BOB_UID, "alice_remove")
  );
  await assertSucceeds(reclaimBatch.commit());

  // Single Super Admin document cannot be deleted via client SDK
  await assertFails(adminDb.collection("users").doc(SUPER_ADMIN_UID).delete());
});

test("Member self-delete succeeds for own account and is denied against another member", async () => {
  await seedPendingMember(ALICE_UID, "alice_self");
  await seedPendingMember(BOB_UID, "bob_other");

  const aliceDb = memberContext(ALICE_UID).firestore();

  // Alice cannot delete Bob's account or username
  await assertFails(aliceDb.collection("users").doc(BOB_UID).delete());
  await assertFails(aliceDb.collection("username_registry").doc("bob_other").delete());
  await assertFails(
    aliceDb.collection("users").doc(BOB_UID).collection("private").doc("account").delete()
  );

  // Alice can atomically delete her own account, username claim, and private doc
  const selfDeleteBatch = aliceDb.batch();
  selfDeleteBatch.delete(aliceDb.collection("users").doc(ALICE_UID));
  selfDeleteBatch.delete(aliceDb.collection("username_registry").doc("alice_self"));
  selfDeleteBatch.delete(
    aliceDb.collection("users").doc(ALICE_UID).collection("private").doc("account")
  );
  await assertSucceeds(selfDeleteBatch.commit());
});

// =============================================================================
// 6. PHASE 3: REAL-TIME MESSAGING, DIRECTORY, GROUPS, RECEIPTS, BLOCK & REPORTS
// =============================================================================
async function seedApprovedMember(uid, username) {
  await testEnv.withSecurityRulesDisabled(async (ctx) => {
    const db = ctx.firestore();
    const ts = pastDate(6000);
    await db.collection("users").doc(uid).set(
      memberPayload(uid, username, {
        status: "APPROVED",
        lastSeenAt: ts,
        reviewedByUid: SUPER_ADMIN_UID,
        reviewedAt: ts,
      })
    );
    await db
      .collection("username_registry")
      .doc(username.toLowerCase())
      .set(usernameClaimPayload(uid, username));
    await db.collection("users").doc(uid).collection("private").doc("account").set({
      uid,
      email: `${uid}@example.com`,
      authProvider: "google.com",
      createdAt: ts,
      updatedAt: ts,
    });
  });
}

function directChatPayload(uidA, uidB, creatorUid, overrides = {}) {
  const ts = pastDate(2000);
  return {
    communityId: COMMUNITY_ID,
    type: "DIRECT",
    participantUids: [uidA, uidB],
    participantInfo: {
      [uidA]: { displayName: `User ${uidA}`, username: "alice_01", role: "MEMBER" },
      [uidB]: { displayName: `User ${uidB}`, username: "bob_02", role: "MEMBER" },
    },
    unreadCounts: { [uidA]: 0, [uidB]: 0 },
    pinnedByUids: [],
    archivedByUids: [],
    createdByUid: creatorUid,
    createdAt: ts,
    updatedAt: ts,
    ...overrides,
  };
}

function textMessagePayload(chatId, senderUid, username, text, overrides = {}) {
  const ts = pastDate(1500);
  return {
    chatId,
    communityId: COMMUNITY_ID,
    senderUid,
    senderUsername: username,
    senderDisplayName: `Display ${username}`,
    type: "TEXT",
    text,
    forwarded: false,
    edited: false,
    deletedForEveryone: false,
    deliveredToUids: [senderUid],
    readByUids: [senderUid],
    createdAt: ts,
    updatedAt: ts,
    ...overrides,
  };
}

test("Approved member directory shows ONLY approved profiles and keeps private emails isolated", async () => {
  const CHARLIE_UID = "charlie_pending_303";
  await seedApprovedMember(ALICE_UID, "alice_01");
  await seedApprovedMember(BOB_UID, "bob_02");
  await seedPendingMember(CHARLIE_UID, "charlie_03");

  const aliceDb = memberContext(ALICE_UID).firestore();
  const charlieDb = memberContext(CHARLIE_UID).firestore();

  // Approved member can query status == APPROVED directory
  const dirSnap = await assertSucceeds(
    aliceDb.collection("users").where("status", "==", "APPROVED").get()
  );
  if (dirSnap.size !== 2) {
    throw new Error(`Expected 2 approved members in directory, got ${dirSnap.size}`);
  }

  // Approved member CANNOT list all users (including PENDING) or read Charlie's pending profile
  await assertFails(aliceDb.collection("users").get());
  await assertFails(aliceDb.collection("users").doc(CHARLIE_UID).get());

  // Approved member CANNOT read Bob's private email document
  await assertFails(
    aliceDb.collection("users").doc(BOB_UID).collection("private").doc("account").get()
  );

  // Pending member CANNOT access the approved directory at all
  await assertFails(charlieDb.collection("users").where("status", "==", "APPROVED").get());
});

test("Real-time two-account 1-to-1 messaging with onSnapshot delivery, edit, delete, typing, and receipts", async () => {
  await seedApprovedMember(ALICE_UID, "alice_01");
  await seedApprovedMember(BOB_UID, "bob_02");
  const OUTSIDER_UID = "outsider_approved_404";
  await seedApprovedMember(OUTSIDER_UID, "outsider_04");

  const aliceDb = memberContext(ALICE_UID).firestore();
  const bobDb = memberContext(BOB_UID).firestore();
  const outsiderDb = memberContext(OUTSIDER_UID).firestore();

  const chatId = `dm_${ALICE_UID}_${BOB_UID}`;
  const chatRefAlice = aliceDb.collection("chats").doc(chatId);
  const chatRefBob = bobDb.collection("chats").doc(chatId);

  // Alice creates the canonical 1-to-1 DM
  await assertSucceeds(chatRefAlice.set(directChatPayload(ALICE_UID, BOB_UID, ALICE_UID)));

  // Outsider approved member cannot read or list Alice & Bob's private chat
  await assertFails(outsiderDb.collection("chats").doc(chatId).get());
  await assertFails(outsiderDb.collection("chats").doc(chatId).collection("messages").get());

  // Bob subscribes to real-time messages via onSnapshot BEFORE Alice sends
  const receivedPromise = new Promise((resolve, reject) => {
    const timeout = setTimeout(() => reject(new Error("Timed out waiting for real-time message")), 4000);
    const unsubscribe = chatRefBob
      .collection("messages")
      .orderBy("createdAt", "asc")
      .onSnapshot(
        (snap) => {
          const docs = snap.docs.map((d) => ({ id: d.id, ...d.data() }));
          if (docs.some((d) => d.id === "msg_1" && d.text === "Assalamu alaikum Bob!")) {
            clearTimeout(timeout);
            unsubscribe();
            resolve(docs);
          }
        },
        (err) => {
          clearTimeout(timeout);
          unsubscribe();
          reject(err);
        }
      );
  });

  // Alice sets typing indicator
  await assertSucceeds(
    chatRefAlice.collection("typing").doc(ALICE_UID).set({
      uid: ALICE_UID,
      displayName: "Display alice_01",
      isTyping: true,
      updatedAt: pastDate(1000),
    })
  );

  // Alice sends message + updates chat unread count atomically
  const sendBatch = aliceDb.batch();
  sendBatch.set(
    chatRefAlice.collection("messages").doc("msg_1"),
    textMessagePayload(chatId, ALICE_UID, "alice_01", "Assalamu alaikum Bob!")
  );
  sendBatch.update(chatRefAlice, {
    lastMessageText: "Assalamu alaikum Bob!",
    lastMessageSenderUid: ALICE_UID,
    lastMessageSenderName: "Display alice_01",
    lastMessageType: "TEXT",
    lastMessageAt: pastDate(1000),
    unreadCounts: { [ALICE_UID]: 0, [BOB_UID]: 1 },
    updatedAt: pastDate(1000),
  });
  await assertSucceeds(sendBatch.commit());

  // Verify Bob received the message in real time via onSnapshot
  const receivedDocs = await receivedPromise;
  if (receivedDocs.length !== 1) {
    throw new Error(`Expected 1 real-time message, got ${receivedDocs.length}`);
  }

  // Bob marks message delivered & read (can only append his own UID)
  await assertSucceeds(
    chatRefBob.collection("messages").doc("msg_1").update({
      deliveredToUids: [ALICE_UID, BOB_UID],
      readByUids: [ALICE_UID, BOB_UID],
    })
  );

  // Bob CANNOT spoof outsider's UID into readByUids or edit Alice's text
  await assertFails(
    chatRefBob.collection("messages").doc("msg_1").update({
      deliveredToUids: [ALICE_UID, BOB_UID, OUTSIDER_UID],
      readByUids: [ALICE_UID, BOB_UID, OUTSIDER_UID],
    })
  );
  await assertFails(
    chatRefBob.collection("messages").doc("msg_1").update({
      text: "Tampered by Bob",
      edited: true,
      editedAt: pastDate(500),
      updatedAt: pastDate(500),
    })
  );

  // Alice replies/edits her own message, then deletes it for everyone
  await assertSucceeds(
    chatRefAlice.collection("messages").doc("msg_1").update({
      text: "Assalamu alaikum Bob! (edited)",
      edited: true,
      editedAt: pastDate(400),
      updatedAt: pastDate(400),
    })
  );
  await assertSucceeds(
    chatRefAlice.collection("messages").doc("msg_1").update({
      text: "",
      deletedForEveryone: true,
      updatedAt: pastDate(300),
    })
  );

  // Presence: Alice updates online + lastSeenAt
  await assertSucceeds(
    aliceDb.collection("users").doc(ALICE_UID).update({
      online: false,
      lastSeenAt: pastDate(200),
      updatedAt: pastDate(200),
    })
  );
});

test("Pending member is blocked from creating or reading chats", async () => {
  await seedPendingMember(ALICE_UID, "alice_pending");
  await seedApprovedMember(BOB_UID, "bob_02");
  const aliceDb = memberContext(ALICE_UID).firestore();
  const chatId = `dm_${ALICE_UID}_${BOB_UID}`;

  await assertFails(
    aliceDb.collection("chats").doc(chatId).set(directChatPayload(ALICE_UID, BOB_UID, ALICE_UID))
  );
  await assertFails(
    aliceDb.collection("chats").where("participantUids", "array-contains", ALICE_UID).get()
  );
});

test("Group creation, group messaging, member leaving, and Super Admin moderation", async () => {
  const CHARLIE_UID = "charlie_app_303";
  await seedApprovedMember(ALICE_UID, "alice_01");
  await seedApprovedMember(BOB_UID, "bob_02");
  await seedApprovedMember(CHARLIE_UID, "charlie_03");

  const aliceDb = memberContext(ALICE_UID).firestore();
  const bobDb = memberContext(BOB_UID).firestore();
  const ts = pastDate(2000);
  const groupId = "grp_family_001";

  await assertSucceeds(
    aliceDb.collection("chats").doc(groupId).set({
      communityId: COMMUNITY_ID,
      type: "GROUP",
      groupName: "Family Circle",
      groupDescription: "Private family updates",
      groupAdminUid: ALICE_UID,
      participantUids: [ALICE_UID, BOB_UID, CHARLIE_UID],
      participantInfo: {
        [ALICE_UID]: { displayName: "Alice", username: "alice_01", role: "MEMBER" },
        [BOB_UID]: { displayName: "Bob", username: "bob_02", role: "MEMBER" },
        [CHARLIE_UID]: { displayName: "Charlie", username: "charlie_03", role: "MEMBER" },
      },
      unreadCounts: { [ALICE_UID]: 0, [BOB_UID]: 0, [CHARLIE_UID]: 0 },
      pinnedByUids: [],
      archivedByUids: [],
      createdByUid: ALICE_UID,
      createdAt: ts,
      updatedAt: ts,
    })
  );

  // Bob sends a reply message in the group
  await assertSucceeds(
    bobDb.collection("chats").doc(groupId).collection("messages").doc("gmsg_1").set(
      textMessagePayload(groupId, BOB_UID, "bob_02", "Hello everyone!", {
        replyToMessageId: "gmsg_0",
        replyToSenderName: "Alice",
        replyToPreview: "Welcome!",
        forwarded: true,
      })
    )
  );

  // Bob cannot rename the group (only groupAdminUid or Super Admin)
  await assertFails(
    bobDb.collection("chats").doc(groupId).update({
      groupName: "Hijacked Group",
      updatedAt: pastDate(500),
    })
  );

  // Bob can leave the group cleanly
  await assertSucceeds(
    bobDb.collection("chats").doc(groupId).update({
      participantUids: [ALICE_UID, CHARLIE_UID],
      updatedAt: pastDate(400),
    })
  );
});

test("Blocking a member prevents direct messages server-side; reports are readable only by Super Admin", async () => {
  await seedApprovedMember(ALICE_UID, "alice_01");
  await seedApprovedMember(BOB_UID, "bob_02");

  const aliceDb = memberContext(ALICE_UID).firestore();
  const bobDb = memberContext(BOB_UID).firestore();
  const adminDb = superAdminContext().firestore();
  const chatId = `dm_${ALICE_UID}_${BOB_UID}`;

  await assertSucceeds(
    aliceDb.collection("chats").doc(chatId).set(directChatPayload(ALICE_UID, BOB_UID, ALICE_UID))
  );

  // Alice blocks Bob
  await assertSucceeds(
    aliceDb.collection("users").doc(ALICE_UID).collection("blocked").doc(BOB_UID).set({
      blockedUid: BOB_UID,
      blockedUsername: "bob_02",
      blockedDisplayName: "Display bob_02",
      createdAt: pastDate(1000),
    })
  );

  // Bob is now rejected from sending DMs to Alice server-side
  await assertFails(
    bobDb.collection("chats").doc(chatId).collection("messages").doc("blocked_msg").set(
      textMessagePayload(chatId, BOB_UID, "bob_02", "Why did you block me?")
    )
  );

  // Alice submits a report against Bob
  await assertSucceeds(
    aliceDb.collection("reports").doc("rep_001").set({
      communityId: COMMUNITY_ID,
      reporterUid: ALICE_UID,
      reporterUsername: "alice_01",
      targetUid: BOB_UID,
      targetUsername: "bob_02",
      chatId,
      reason: "Unsolicited spam messages",
      status: "OPEN",
      createdAt: pastDate(800),
      updatedAt: pastDate(800),
    })
  );

  // Regular members cannot read or list reports
  await assertFails(aliceDb.collection("reports").get());
  await assertFails(bobDb.collection("reports").doc("rep_001").get());

  // Super Admin lists and resolves the report
  await assertSucceeds(adminDb.collection("reports").get());
  await assertSucceeds(
    adminDb.collection("reports").doc("rep_001").update({
      status: "RESOLVED",
      resolutionNote: "Warned member",
      reviewedByUid: SUPER_ADMIN_UID,
      reviewedAt: pastDate(300),
      updatedAt: pastDate(300),
    })
  );
});

test("Attachment messages require valid HTTPS URL and FCM tokens are strictly owner-only", async () => {
  await seedApprovedMember(ALICE_UID, "alice_01");
  await seedApprovedMember(BOB_UID, "bob_02");

  const aliceDb = memberContext(ALICE_UID).firestore();
  const bobDb = memberContext(BOB_UID).firestore();
  const chatId = `dm_${ALICE_UID}_${BOB_UID}`;

  await assertSucceeds(
    aliceDb.collection("chats").doc(chatId).set(directChatPayload(ALICE_UID, BOB_UID, ALICE_UID))
  );

  // Valid IMAGE message with HTTPS Firebase Storage URL succeeds
  await assertSucceeds(
    aliceDb.collection("chats").doc(chatId).collection("messages").doc("img_ok").set(
      textMessagePayload(chatId, ALICE_UID, "alice_01", "", {
        type: "IMAGE",
        attachmentName: "family_photo.jpg",
        attachmentMime: "image/jpeg",
        attachmentSizeBytes: 245000,
        attachmentUrl: "https://firebasestorage.googleapis.com/v0/b/gen-lang-client-0271952611.firebasestorage.app/o/test.jpg",
      })
    )
  );

  // Non-HTTPS attachment URL is rejected server-side
  await assertFails(
    aliceDb.collection("chats").doc(chatId).collection("messages").doc("img_http").set(
      textMessagePayload(chatId, ALICE_UID, "alice_01", "", {
        type: "IMAGE",
        attachmentName: "bad.jpg",
        attachmentMime: "image/jpeg",
        attachmentSizeBytes: 1000,
        attachmentUrl: "http://insecure.example.com/bad.jpg",
      })
    )
  );

  // Attachment message without URL is rejected server-side
  await assertFails(
    aliceDb.collection("chats").doc(chatId).collection("messages").doc("file_nourl").set(
      textMessagePayload(chatId, ALICE_UID, "alice_01", "", {
        type: "FILE",
        attachmentName: "doc.pdf",
        attachmentMime: "application/pdf",
        attachmentSizeBytes: 1024,
      })
    )
  );

  // Alice registers her own FCM token
  await assertSucceeds(
    aliceDb.collection("users").doc(ALICE_UID).collection("fcm_tokens").doc("tok_hash_01").set({
      token: "fcm_real_device_token_example_1234567890",
      platform: "android",
      updatedAt: pastDate(500),
    })
  );

  // Bob CANNOT read, overwrite, or delete Alice's FCM token
  await assertFails(
    bobDb.collection("users").doc(ALICE_UID).collection("fcm_tokens").doc("tok_hash_01").get()
  );
  await assertFails(
    bobDb.collection("users").doc(ALICE_UID).collection("fcm_tokens").get()
  );
  await assertFails(
    bobDb.collection("users").doc(ALICE_UID).collection("fcm_tokens").doc("tok_hash_01").delete()
  );

  // Alice cleans up her own FCM token on sign-out
  await assertSucceeds(
    aliceDb.collection("users").doc(ALICE_UID).collection("fcm_tokens").doc("tok_hash_01").delete()
  );
});



