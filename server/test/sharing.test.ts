import { test, expect } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Store, checksum, id } from "../store.ts";
import { createApi } from "../api.ts";
import { verifiedAccount } from "./fixtures.ts";

function fixture(path = ":memory:") {
  const store = new Store(path);
  const api = createApi(store, "http://localhost");
  const ip = id();
  async function call(
    route: string,
    method = "GET",
    data?: unknown,
    credential = "",
    origin = "http://localhost",
  ) {
    const response = (await api(
      new Request("http://localhost/api/v1/" + route, {
        method,
        headers: {
          "content-type": "application/json",
          ...(origin ? { origin } : {}),
          ...(credential ? { authorization: `Bearer ${credential}` } : {}),
        },
        body: data === undefined ? undefined : JSON.stringify(data),
      }),
      ip,
    ))!;
    return {
      status: response.status,
      data: (await response.json()) as any,
      response,
    };
  }
  async function account(
    name = "user" + id().replace(/-/g, "_").toLowerCase(),
  ) {
    const created = await verifiedAccount(store, name);
    const token = created.token;
    const action = (operation: string, args: Record<string, unknown> = {}) =>
      call("actions", "POST", { operation, args }, token);
    const org = (await action("organizations_list")).data[0];
    return {
      user: created.user,
      token,
      action,
      org,
      accounts: created.accounts,
    };
  }
  return { store, call, account };
}

test("view/edit links enforce capability boundaries, never grant ownership, and revoke immediately", async () => {
  const f = fixture();
  try {
    const owner = await f.account();
    const other = await f.account();
    const doc = (
      await owner.action("documents_create", {
        orgId: owner.org.id,
        title: "Draft.md",
        linkAccess: "none",
        source: "# First",
      })
    ).data;
    expect(
      (
        await f.call("documents", "POST", {
          orgId: owner.org.id,
          title: "No",
          source: "",
        })
      ).status,
    ).toBe(401);
    expect(
      (await other.action("documents_get", { documentId: doc.id })).status,
    ).toBe(404);
    const view = (await owner.action("shares_create", { documentId: doc.id }))
      .data;
    const edit = (
      await owner.action("shares_create", { documentId: doc.id, role: "edit" })
    ).data;
    const viewPath = "shared/" + view.url.split("/").at(-1);
    const editPath = "shared/" + edit.url.split("/").at(-1);
    expect((await f.call(viewPath)).data.canEdit).toBe(false);
    expect(
      (await f.call(viewPath, "GET", undefined, owner.token)).data.canEdit,
    ).toBe(true);
    expect(
      (
        await f.call(
          viewPath,
          "PATCH",
          {
            baseVersion: doc.currentVersion,
            source: "# Existing owner permission",
          },
          owner.token,
        )
      ).status,
    ).toBe(200);
    const reset = (await owner.action("documents_get", { documentId: doc.id }))
      .data;
    doc.currentVersion = reset.currentVersion;

    expect(
      (
        await f.call(viewPath, "PATCH", {
          baseVersion: doc.currentVersion,
          source: "Bad",
        })
      ).status,
    ).toBe(403);
    expect((await f.call(editPath)).data.canEdit).toBe(true);
    expect((await f.call(editPath, "DELETE")).status).toBe(405);
    expect(
      (
        await f.call(editPath, "PATCH", {
          baseVersion: doc.currentVersion,
          source: "Bad",
          ownerId: other.user.id,
        })
      ).status,
    ).toBe(403);
    const saved = await f.call(editPath, "PATCH", {
      baseVersion: doc.currentVersion,
      source: "# Shared edit",
    });
    expect(saved.status).toBe(200);
    expect(saved.data.version.author).toBe("Link editor");
    expect(saved.data.version.checksum).toBe(checksum("# Shared edit"));
    expect(saved.data.canManage).toBe(false);
    expect(
      (
        await f.call(editPath, "PATCH", {
          baseVersion: doc.currentVersion,
          source: "Stale",
        })
      ).status,
    ).toBe(409);
    expect(
      (await owner.action("versions_list", { documentId: doc.id })).data,
    ).toHaveLength(3);
    await owner.action("shares_revoke", {
      documentId: doc.id,
      shareId: edit.id,
    });
    expect((await f.call(editPath)).status).toBe(404);
    expect(
      (
        await f.call(editPath, "PATCH", {
          baseVersion: saved.data.currentVersion,
          source: "No",
        })
      ).status,
    ).toBe(404);
    const hashes = f.store.all<{ tokenHash: string }>(
      "SELECT tokenHash FROM shares",
    );
    expect(hashes[0]!.tokenHash).not.toBe(view.url.split("/").at(-1));
  } finally {
    f.store.close();
  }
});

test("named editors can save but only owners manage sharing, history, deletion, and ownership", async () => {
  const f = fixture();
  try {
    const owner = await f.account();
    const collaborator = await f.account();
    const doc = (
      await owner.action("documents_create", {
        orgId: owner.org.id,
        title: "Design.md",
        linkAccess: "none",
        source: "# Design",
      })
    ).data;
    await owner.action("permissions_set", {
      documentId: doc.id,
      username: collaborator.user.username,
      role: "view",
    });
    expect(
      (await collaborator.action("documents_get", { documentId: doc.id }))
        .status,
    ).toBe(200);
    expect(
      (
        await collaborator.action("documents_update", {
          documentId: doc.id,
          baseVersion: doc.currentVersion,
          source: "View cannot edit",
        })
      ).status,
    ).toBe(403);
    // A viewer sees the history but cannot restore from it.
    const seen = await collaborator.action("versions_list", { documentId: doc.id });
    expect(seen.status).toBe(200);
    expect(
      (await collaborator.action("versions_restore", { documentId: doc.id, versionId: seen.data[0].id, baseVersion: doc.currentVersion })).status,
    ).toBe(403);
    await owner.action("permissions_set", {
      documentId: doc.id,
      username: collaborator.user.username,
      role: "edit",
    });
    const changed = await collaborator.action("documents_update", {
      documentId: doc.id,
      baseVersion: doc.currentVersion,
      source: "Editor can edit",
    });
    expect(changed.status).toBe(200);
    // Write access includes the history: an editor lists versions and restores one.
    const versions = await collaborator.action("versions_list", { documentId: doc.id });
    expect(versions.status).toBe(200);
    expect(versions.data.length).toBe(2);
    const restored = await collaborator.action("versions_restore", {
      documentId: doc.id,
      versionId: versions.data.at(-1).id,
      baseVersion: changed.data.currentVersion,
    });
    expect(restored.status).toBe(200);
    for (const operation of [
      "documents_delete",
      "shares_list",
      "shares_create",
      "permissions_list",
      "documents_transfer",
    ])
      expect(
        (
          await collaborator.action(operation, {
            documentId: doc.id,
            username: collaborator.user.username,
          })
        ).status,
      ).toBe(403);
    expect(
      (
        await collaborator.action("documents_update", {
          documentId: doc.id,
          baseVersion: changed.data.currentVersion,
          access: "edit",
        })
      ).status,
    ).toBe(403);
    await owner.action("permissions_remove", {
      documentId: doc.id,
      userId: collaborator.user.id,
    });
    expect(
      (await collaborator.action("documents_get", { documentId: doc.id }))
        .status,
    ).toBe(404);
    await owner.action("documents_transfer", {
      documentId: doc.id,
      username: collaborator.user.username,
    });
    expect(
      (await collaborator.action("documents_delete", { documentId: doc.id }))
        .status,
    ).toBe(200);
  } finally {
    f.store.close();
  }
});

test("organization/team membership controls inherited access without taking file ownership", async () => {
  const f = fixture();
  try {
    const owner = await f.account();
    const member = await f.account();
    const outsider = await f.account();
    const team = (
      await owner.action("teams_create", {
        orgId: owner.org.id,
        name: "Writers",
      })
    ).data;
    const invite = (
      await owner.action("invitations_create", {
        orgId: owner.org.id,
        teamId: team.id,
      })
    ).data;
    const token = invite.url.split("invite=")[1];
    expect((await member.action("invitations_accept", { token })).status).toBe(
      200,
    );
    expect(
      (await outsider.action("invitations_accept", { token })).status,
    ).toBe(404);
    const doc = (
      await owner.action("documents_create", {
        orgId: owner.org.id,
        title: "Team.md",
        linkAccess: "none",
        source: "# Team",
        teamId: team.id,
        access: "view",
      })
    ).data;
    expect(
      (await member.action("documents_get", { documentId: doc.id })).status,
    ).toBe(200);
    expect(
      (await outsider.action("documents_get", { documentId: doc.id })).status,
    ).toBe(404);
    expect(
      (await member.action("teams_create", { orgId: owner.org.id, name: "No" }))
        .status,
    ).toBe(403);
    const memberDoc = (
      await member.action("documents_create", {
        orgId: owner.org.id,
        title: "Mine.md",
        linkAccess: "none",
        source: "# Private",
      })
    ).data;
    expect(memberDoc.ownerId).toBe(member.user.id);
    expect(
      (await owner.action("documents_get", { documentId: memberDoc.id }))
        .status,
    ).toBe(404);
    const updated = (
      await owner.action("documents_update", {
        documentId: doc.id,
        baseVersion: doc.currentVersion,
        access: "edit",
      })
    ).data;
    expect(
      (
        await member.action("documents_update", {
          documentId: doc.id,
          baseVersion: updated.currentVersion,
          source: "# Team update",
        })
      ).status,
    ).toBe(200);
    expect(
      (await member.action("documents_delete", { documentId: doc.id })).status,
    ).toBe(403);
    await owner.action("team_members_remove", {
      teamId: team.id,
      userId: member.user.id,
    });
    expect(
      (await member.action("documents_get", { documentId: doc.id })).status,
    ).toBe(404);
    expect(
      (
        await owner.action("members_remove", {
          orgId: owner.org.id,
          userId: owner.user.id,
        })
      ).status,
    ).toBe(409);
    const foreign = (
      await outsider.action("teams_create", {
        orgId: outsider.org.id,
        name: "Foreign",
      })
    ).data;
    expect(
      (
        await owner.action("documents_create", {
          orgId: owner.org.id,
          title: "Wrong",
          source: "",
          teamId: foreign.id,
        })
      ).status,
    ).toBe(400);
  } finally {
    f.store.close();
  }
});

test("pinned versions stay immutable, restore adds history, and deletion invalidates links", async () => {
  const f = fixture();
  try {
    const owner = await f.account();
    const doc = (
      await owner.action("documents_create", {
        orgId: owner.org.id,
        title: "Version.md",
        source: "# One",
      })
    ).data;
    const pin = (
      await owner.action("shares_create", {
        documentId: doc.id,
        versionId: doc.currentVersion,
      })
    ).data;
    expect(
      (
        await owner.action("shares_create", {
          documentId: doc.id,
          versionId: doc.currentVersion,
          role: "edit",
        })
      ).status,
    ).toBe(400);
    const next = (
      await owner.action("documents_update", {
        documentId: doc.id,
        baseVersion: doc.currentVersion,
        source: "# Two",
      })
    ).data;
    expect(
      (await f.call("shared/" + pin.url.split("/").at(-1))).data.version.source,
    ).toBe("# One");
    const restored = (
      await owner.action("versions_restore", {
        documentId: doc.id,
        versionId: doc.currentVersion,
        baseVersion: next.currentVersion,
      })
    ).data;
    expect(restored.currentVersion).not.toBe(doc.currentVersion);
    expect(restored.version.source).toBe("# One");
    expect(
      (await owner.action("versions_list", { documentId: doc.id })).data,
    ).toHaveLength(3);
    await owner.action("documents_delete", { documentId: doc.id });
    expect((await f.call("shared/" + pin.url.split("/").at(-1))).status).toBe(
      404,
    );
    expect(f.store.all("SELECT * FROM versions")).toHaveLength(0);
  } finally {
    f.store.close();
  }
});

test("the one-time super-admin claim is secret gated and gives no access to other people's workspaces", async () => {
  const before = process.env.READM3_ADMIN_BOOTSTRAP_SECRET;
  process.env.READM3_ADMIN_BOOTSTRAP_SECRET = "test-admin-" + id();
  const f = fixture();
  try {
    const first = await f.account();
    const admin = await f.account();
    const doc = (
      await first.action("documents_create", {
        orgId: first.org.id,
        title: "Private.md",
        linkAccess: "none",
        source: "# Private",
      })
    ).data;
    expect((await admin.action("admin_users")).status).toBe(403);
    expect((await admin.action("admin_claim", { token: "wrong" })).status).toBe(
      403,
    );
    expect(
      (
        await admin.action("admin_claim", {
          token: process.env.READM3_ADMIN_BOOTSTRAP_SECRET,
        })
      ).data.admin,
    ).toBe(1);
    expect(
      (
        await first.action("admin_claim", {
          token: process.env.READM3_ADMIN_BOOTSTRAP_SECRET,
        })
      ).status,
    ).toBe(409);
    expect((await admin.action("admin_users")).data).toHaveLength(2);
    // Admin is a site role, not a key to everyone's workspace.
    const orgs = (await admin.action("organizations_list")).data;
    expect(orgs.map((o: { id: string }) => o.id)).not.toContain(first.org.id);
    const docs = (await admin.action("documents_list", {})).data;
    expect(docs.map((d: { id: string }) => d.id)).not.toContain(doc.id);
    expect(
      (await admin.action("documents_get", { documentId: doc.id })).status,
    ).not.toBe(200);
    expect(
      (
        await admin.action("documents_update", {
          documentId: doc.id,
          baseVersion: doc.currentVersion,
          source: "# Moderated",
        })
      ).status,
    ).not.toBe(200);
    expect(
      (await admin.action("documents_delete", { documentId: doc.id })).status,
    ).not.toBe(200);
    expect(
      (
        await admin.action("documents_create", {
          orgId: first.org.id,
          title: "Pushed.md",
          source: "# Into someone else's workspace",
        })
      ).status,
    ).toBe(403);
    expect(
      (await first.action("documents_get", { documentId: doc.id })).data.version
        .source,
    ).toBe("# Private");
  } finally {
    f.store.close();
    if (before === undefined) delete process.env.READM3_ADMIN_BOOTSTRAP_SECRET;
    else process.env.READM3_ADMIN_BOOTSTRAP_SECRET = before;
  }
});

test("verified accounts and tokens share revocation, and unverified authentication is rejected", async () => {
  const f = fixture();
  try {
    const user = await f.account();
    const apiToken = (await user.action("tokens_create", { label: "test" }))
      .data;
    expect(
      (await f.call("me", "GET", undefined, apiToken.token)).data.user.id,
    ).toBe(user.user.id);
    expect(
      (
        await f.call(
          "actions",
          "POST",
          { operation: "account_me" },
          apiToken.token,
          "https://evil.example",
        )
      ).status,
    ).toBe(403);
    await user.action("tokens_revoke", { tokenId: apiToken.id });
    expect(
      (
        await f.call(
          "actions",
          "POST",
          { operation: "account_me" },
          apiToken.token,
        )
      ).status,
    ).toBe(401);
    const logout = (await user.accounts.handle(
      new Request("http://localhost/api/auth/logout-all", {
        method: "POST",
        headers: {
          origin: "http://localhost",
          "content-type": "application/json",
          cookie: `readm3_session=${user.token}`,
        },
        body: "{}",
      }),
    ))!;
    expect(logout.status).toBe(200);
    expect((await user.action("account_me")).status).toBe(401);
    expect(
      (
        await f.call("auth/register", "POST", {
          username: "unverified",
          password: "long password",
        })
      ).status,
    ).toBe(410);
    expect((await f.call("auth/recover", "POST", {})).status).toBe(410);
    f.store.run("DELETE FROM account_emails WHERE userId=?", user.user.id);
    const unverifiedToken = f.store.session(user.user).token;
    expect(
      (await f.call("me", "GET", undefined, unverifiedToken)).data.user,
    ).toBeNull();
  } finally {
    f.store.close();
  }
});

test("documents, versions, users, and share permissions survive a database restart", async () => {
  const dir = mkdtempSync(join(tmpdir(), "readm3-durable-"));
  const path = join(dir, "database.sqlite");
  const f = fixture(path);
  try {
    const owner = await f.account();
    const doc = (
      await owner.action("documents_create", {
        orgId: owner.org.id,
        title: "Persistent.md",
        source: "# Survives",
      })
    ).data;
    const link = (await owner.action("shares_create", { documentId: doc.id }))
      .data;
    f.store.close();
    const reopened = fixture(path);
    try {
      const result = await reopened.call(
        "shared/" + link.url.split("/").at(-1),
      );
      expect(result.status).toBe(200);
      expect(result.data.version.source).toBe("# Survives");
      expect(
        (
          await reopened.call(
            "actions",
            "POST",
            { operation: "versions_list", args: { documentId: doc.id } },
            owner.token,
          )
        ).data,
      ).toHaveLength(1);
    } finally {
      reopened.store.close();
    }
  } finally {
    try {
      f.store.close();
    } catch {}
    rmSync(dir, { recursive: true, force: true });
  }
});

test("document search and pagination apply permissions before slicing results", async () => {
  const f = fixture();
  try {
    const owner = await f.account();
    const other = await f.account();
    for (const [who, title] of [
      [owner, "Visible A.md"],
      [other, "Hidden.md"],
      [owner, "Visible B.md"],
      [owner, "Visible C.md"],
    ] as const) {
      expect(
        (
          await who.action("documents_create", {
            orgId: who.org.id,
            title,
            source: "",
          })
        ).status,
      ).toBe(200);
    }
    const first = (await owner.action("documents_list", { limit: 2 })).data;
    const second = (
      await owner.action("documents_list", { limit: 2, offset: 2 })
    ).data;
    expect(first).toHaveLength(2);
    expect(second).toHaveLength(1);
    expect(new Set([...first, ...second].map((d) => d.id)).size).toBe(3);
    expect(
      [...first, ...second].every((d) => d.ownerId === owner.user.id),
    ).toBe(true);
    const found = await f.call(
      "documents?search=visible%20b&limit=1",
      "GET",
      undefined,
      owner.token,
    );
    expect(found.data[0].title).toBe("Visible B.md");
    expect(
      (await owner.action("documents_list", { search: "Hidden" })).data,
    ).toHaveLength(0);
    expect((await owner.action("documents_list", { limit: -1 })).status).toBe(
      400,
    );
  } finally {
    f.store.close();
  }
});

test("a share link reports what it exposes: the pinned version, or the latest", async () => {
  const f = fixture();
  try {
    const owner = await f.account();
    const doc = (
      await owner.action("documents_create", {
        orgId: owner.org.id,
        title: "Deploy.md",
        source: "# Deploy\n\nAsk ops@acme.io for access.\n",
      })
    ).data;
    const link = (await owner.action("shares_create", { documentId: doc.id })).data;
    expect(link.sensitive.level).toBe("personal");
    expect(link.sensitive.findings[0]).toMatchObject({ label: "an email address", line: 3 });
    const pinned = (
      await owner.action("shares_create", { documentId: doc.id, versionId: doc.version.id })
    ).data;
    expect(pinned.sensitive.level).toBe("personal");
    const updated = (
      await owner.action("documents_update", {
        documentId: doc.id,
        baseVersion: doc.version.id,
        source: "# Deploy\n\nAWS_SECRET_ACCESS_KEY=wJalrXUtnFEMI7K7MDENGbPxRfiCY9EXAMPLE1\n",
      })
    ).data;
    expect(updated.version.id).not.toBe(doc.version.id);
    const latest = (await owner.action("shares_create", { documentId: doc.id })).data;
    expect(latest.sensitive.level).toBe("secret");
    expect(JSON.stringify(latest)).not.toContain("wJalrXUtnFEMI7K7MDENGbPxRfiCY9EXAMPLE1");
  } finally {
    f.store.close();
  }
});

test("a shared image is its bytes as base64, up to 6 MB, never an empty file", async () => {
  const f = fixture();
  try {
    const owner = await f.account();
    // A 2 MB image: over the 1 MB a text document may be, under the 6 MB an image may be.
    const png = Buffer.alloc(2 * 1024 * 1024, 7);
    png.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    const base64 = png.toString("base64");
    const created = await owner.action("documents_create", { orgId: owner.org.id, title: "infographics/chart.png", source: base64 });
    expect(created.status).toBe(200);
    const link = (await owner.action("shares_create", { documentId: created.data.id })).data;
    expect(link.sensitive.level).not.toBe("secret");
    const shared = await f.call("shared/" + link.url.split("/").at(-1));
    expect(shared.data.version.source).toBe(base64);
    expect((await owner.action("documents_create", { orgId: owner.org.id, title: "blank.png", source: "" })).status).toBe(400);
    expect((await owner.action("documents_create", { orgId: owner.org.id, title: "notes.png", source: "not base64!" })).status).toBe(400);
    const tooBig = Buffer.alloc(7 * 1024 * 1024).toString("base64");
    expect((await owner.action("documents_create", { orgId: owner.org.id, title: "huge.png", source: tooBig })).status).toBe(413);
    // Text keeps its 1 MB limit.
    expect((await owner.action("documents_create", { orgId: owner.org.id, title: "big.md", source: "x".repeat(2 * 1024 * 1024) })).status).toBe(400);
  } finally {
    f.store.close();
  }
});

test("every share link gets a six-digit voice code that opens it read-only and dies with the link", async () => {
  const f = fixture();
  try {
    const owner = await f.account();
    const doc = (await owner.action("documents_create", { orgId: owner.org.id, title: "Plan.md", source: "# Ships Friday" })).data;
    const link = (await owner.action("shares_create", { documentId: doc.id, role: "edit" })).data;
    expect(link.code).toMatch(/^[1-9]\d{5}$/);
    expect(link.codeUrl).toBe(`http://localhost/c/${link.code}`);
    const opened = await f.call(`codes/${link.code}`);
    expect(opened.status).toBe(200);
    // An edit link's code still only reads.
    expect(opened.data).toMatchObject({ id: doc.id, canEdit: false, canManage: false, code: link.code });
    expect(opened.data.version.source).toBe("# Ships Friday");
    expect((await owner.action("shares_list", { documentId: doc.id })).data[0].code).toBe(link.code);
    // Unique among links.
    const codes = new Set([link.code]);
    for (let i = 0; i < 15; i++) codes.add((await owner.action("shares_create", { documentId: doc.id })).data.code);
    expect(codes.size).toBe(16);
    // Revoked: the code stops working.
    await owner.action("shares_revoke", { documentId: doc.id, shareId: link.id });
    expect((await f.call(`codes/${link.code}`)).status).toBe(404);
    // Expired: the code stops working and is freed for another link.
    const soon = (await owner.action("shares_create", { documentId: doc.id, expiresAt: new Date(Date.now() + 60_000).toISOString() })).data;
    f.store.run("UPDATE shares SET expiresAt=? WHERE id=?", new Date(Date.now() - 1000).toISOString(), soon.id);
    expect((await f.call(`codes/${soon.code}`)).status).toBe(404);
    f.store.shareCode();
    expect(f.store.get<{ code: string | null }>("SELECT code FROM shares WHERE id=?", soon.id)!.code).toBeNull();
    expect((await f.call("codes/12345")).status).not.toBe(200);
  } finally {
    f.store.close();
  }
});

test("a new document opens by its own address for whoever has it, read-only, until its owner restricts it", async () => {
  const f = fixture();
  try {
    const owner = await f.account();
    const stranger = await f.account();
    const doc = (await owner.action("documents_create", { orgId: owner.org.id, title: "Shared.md", source: "# Hello" })).data;
    expect(doc.linkAccess).toBe("view");
    // Signed out, and signed in as someone it was never shared with: readable, nothing more.
    const anonymous = await f.call(`documents/${doc.id}`);
    expect(anonymous.status).toBe(200);
    expect(anonymous.data.version.source).toBe("# Hello");
    expect(anonymous.data.canEdit).toBe(false);
    expect(anonymous.data.canManage).toBe(false);
    const seen = await stranger.action("documents_get", { documentId: doc.id });
    expect(seen.status).toBe(200);
    expect(seen.data.canEdit).toBe(false);
    // The address reads the current version only: no history, no writes, no listing, no sharing.
    expect((await f.call(`documents/${doc.id}/versions`)).status).toBe(401);
    expect((await f.call(`documents/${doc.id}`, "PATCH", { baseVersion: doc.currentVersion, source: "# No" })).status).toBe(401);
    expect((await stranger.action("versions_list", { documentId: doc.id })).status).toBe(404);
    expect((await stranger.action("documents_update", { documentId: doc.id, baseVersion: doc.currentVersion, source: "# No" })).status).toBe(404);
    expect((await stranger.action("shares_create", { documentId: doc.id })).status).toBe(404);
    expect((await stranger.action("documents_list", {})).data.map((d: { id: string }) => d.id)).not.toContain(doc.id);
    // Only the owner changes it, and restricting takes effect at once.
    expect((await stranger.action("documents_update", { documentId: doc.id, baseVersion: doc.currentVersion, linkAccess: "none" })).status).toBe(404);
    expect((await owner.action("documents_update", { documentId: doc.id, baseVersion: doc.currentVersion, linkAccess: "everyone" })).status).toBe(400);
    const restricted = await owner.action("documents_update", { documentId: doc.id, baseVersion: doc.currentVersion, linkAccess: "none" });
    expect(restricted.data.linkAccess).toBe("none");
    expect((await f.call(`documents/${doc.id}`)).status).toBe(401);
    expect((await stranger.action("documents_get", { documentId: doc.id })).status).toBe(404);
    // An address that matches nothing answers the same as a restricted one.
    expect((await f.call("documents/AAAAAAAAAAAAAAAA")).status).toBe(401);
    expect((await owner.action("documents_create", { orgId: owner.org.id, title: "Bad.md", source: "# x", linkAccess: "edit" })).status).toBe(400);
  } finally {
    f.store.close();
  }
});

test("documents from before link access existed stay restricted", async () => {
  const f = fixture();
  try {
    const owner = await f.account();
    const doc = (await owner.action("documents_create", { orgId: owner.org.id, title: "Old.md", source: "# Old" })).data;
    // What the migration leaves on an existing row.
    f.store.run("UPDATE documents SET linkAccess='none' WHERE id=?", doc.id);
    expect((await f.call(`documents/${doc.id}`)).status).toBe(401);
    expect((await owner.action("documents_get", { documentId: doc.id })).data.linkAccess).toBe("none");
  } finally {
    f.store.close();
  }
});

test("a new document that looks like it holds a secret starts restricted unless its owner chooses the link", async () => {
  const f = fixture();
  try {
    const owner = await f.account();
    const source = "# Deploy\n\nAWS_SECRET_ACCESS_KEY=wJalrXUtnFEMI7K7MDENGbPxRfiCY9EXAMPLE1\n";
    const quiet = (await owner.action("documents_create", { orgId: owner.org.id, title: "Deploy.md", source })).data;
    expect(quiet.linkAccess).toBe("none");
    expect((await f.call(`documents/${quiet.id}`)).status).toBe(401);
    const chosen = (await owner.action("documents_create", { orgId: owner.org.id, title: "Deploy2.md", source, linkAccess: "view" })).data;
    expect(chosen.linkAccess).toBe("view");
    expect((await f.call(`documents/${chosen.id}`)).status).toBe(200);
  } finally {
    f.store.close();
  }
});
