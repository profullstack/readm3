import {
  action,
  request,
  modal,
  outputLink,
  showError,
  signInHref,
  type CloudDocument,
  type CloudUser,
} from "./cloud.ts";
import { escape } from "./html.ts";
import { sensitiveGate, type SensitiveGate } from "./sensitive.ts";
/**
 * A paste: the current file behind a secret link, no account, anonymous whether or not
 * the reader is signed in. The same POST the CLI and readm3.com/paste use.
 */
export function pasteDialog(title: string, source: string) {
  const box = modal("Paste");
  box.body.innerHTML = `<form class="cloud-form" id="paste-form"><p>A private link with no account. Anyone with the link can read this file; nobody can list or search for it, and it is gone when the link expires. Markdown renders, code is highlighted, a PDF or image shows as itself.</p><label>File name<input name="title" value="${escape(title)}" required maxlength="200"></label><label>Link expires in<select name="expiresIn"><option value="1h">1 hour</option><option value="1d">1 day</option><option value="7d" selected>7 days</option><option value="30d">30 days</option></select></label><div class="sensitive" role="status" hidden></div><p class="error"></p><button class="primary-action">Create private link</button></form><div id="paste-link"></div><p>Pasting from a terminal? <code>readm3 paste FILE</code>, or see <a href="/paste">readm3.com/paste</a> for curl and the API. To keep a file online with editors and history, <a href="${escape(signInHref())}">sign in</a> and use Share instead.</p>`;
  const form = box.body.querySelector("form")!;
  const gate = sensitiveGate(form.querySelector<HTMLElement>(".sensitive")!, form.querySelector("button")!);
  gate.check(source);
  form.onsubmit = async (e) => {
    e.preventDefault();
    const button = form.querySelector("button")!;
    if (gate.blocked()) return;
    button.disabled = true;
    try {
      const data = new FormData(form);
      const paste = await request<{ url: string; raw: string; expiresAt: string }>("pastes", "POST", {
        title: data.get("title"),
        expiresIn: data.get("expiresIn"),
        source,
      });
      form.hidden = true;
      const target = box.body.querySelector<HTMLElement>("#paste-link")!;
      const note = document.createElement("p");
      note.textContent = `Copy this link now. Its secret is not stored on the server, so it cannot be shown again. It expires ${new Date(paste.expiresAt).toLocaleString()}.`;
      target.append(note);
      outputLink(target, paste.url);
      const raw = document.createElement("p");
      raw.innerHTML = `Raw text: <code>curl ${escape(paste.raw)}</code>`;
      target.append(raw);
    } catch (error) {
      showError(form.querySelector<HTMLElement>(".error")!, error);
      button.disabled = gate.blocked();
    }
  };
}

/** "437301" as it is read out: "437 301". */
const spokenCode = (code: string) => `${code.slice(0, 3)} ${code.slice(3)}`;

export async function publish(
  title: string,
  source: string,
  onCreated: (doc: CloudDocument) => void,
) {
  const session = await request<{ user: CloudUser | null }>("me");
  if (!session.user) {
    pasteDialog(title, source);
    return;
  }
  const orgs =
    await action<{ id: string; name: string }[]>("organizations_list");
  const box = modal("Save to your workspace");
  box.body.innerHTML = `<form class="cloud-form"><label>File name<input name="title" value="${escape(title)}" required maxlength="200"></label><label>Organization<select name="orgId">${orgs.map((o) => `<option value="${o.id}">${escape(o.name)}</option>`).join("")}</select></label><label>Who can open its link<select name="linkAccess"><option value="view">Everyone who has the link can read it</option><option value="none">Only people I share it with</option></select></label><div class="sensitive" role="status" hidden></div><p class="permission-note">This uploads the current file to your workspace. Its link is not listed or searchable: only someone you give it to can open it, and they need no account to read. You choose who can edit it next.</p><p class="error" role="alert"></p><button class="primary-action">Save online</button></form>`;
  const form = box.body.querySelector("form")!;
  // A link anyone can read waits on the secret check; a restricted document has nothing to warn about.
  const gate = sensitiveGate(form.querySelector<HTMLElement>(".sensitive")!, form.querySelector("button")!);
  const linkSelect = form.querySelector<HTMLSelectElement>('select[name="linkAccess"]')!;
  const recheck = () => gate.check(linkSelect.value === "view" ? source : null);
  linkSelect.onchange = recheck;
  recheck();
  form.onsubmit = async (e) => {
    e.preventDefault();
    const button = form.querySelector("button")!;
    if (gate.blocked()) return;
    button.disabled = true;
    try {
      const data = new FormData(form);
      const doc = await action<CloudDocument>("documents_create", {
        title: data.get("title"),
        orgId: data.get("orgId"),
        linkAccess: data.get("linkAccess"),
        source,
      });
      box.close();
      onCreated(doc);
      await sharing(doc, onCreated);
    } catch (error) {
      showError(form.querySelector<HTMLElement>(".error")!, error);
    } finally {
      button.disabled = gate.blocked();
    }
  };
}
export async function sharing(
  doc: CloudDocument,
  onUpdated: (doc: CloudDocument) => void,
) {
  const [links, people, teams] = await Promise.all([
    action<
      { id: string; label: string; role: string; versionId: string | null; code: string | null; expiresAt: string | null }[]
    >("shares_list", { documentId: doc.id }),
    action<{ userId: string; username: string; role: string }[]>(
      "permissions_list",
      { documentId: doc.id },
    ),
    action<{ id: string; name: string }[]>("teams_list", {
      orgId: doc.orgId,
    }).catch(() => []),
  ]);
  const box = modal(`Share ${doc.title}`);
  box.body.innerHTML = `<p class="permission-note">Viewers can read. Editors can save new versions. Only you and the super admin can change permissions or delete the file.</p><h3>This document’s link</h3><div id="document-link"></div><form id="link-access-form" class="cloud-form"><label>Who can open it<select name="linkAccess"><option value="view"${doc.linkAccess === "view" ? " selected" : ""}>Everyone who has the link can read it</option><option value="none"${doc.linkAccess === "view" ? "" : " selected"}>Only people it is shared with</option></select></label><p class="permission-note" id="link-access-note"></p><button>Update link access</button></form><h3>More links</h3><p class="permission-note">A separate link you can revoke by itself: for editing, for one pinned version, or with an expiry.</p><form id="link-form" class="cloud-form"><label>Anyone with the link<select name="role"><option value="view">Can view</option><option value="edit">Can edit</option></select></label><label>Version<select name="version"><option value="">Latest version (follows future saves)</option><option value="${doc.version.id}">This version only (view only)</option></select></label><label>Link and code expire<select name="expires"><option value="">Never</option><option value="1">In 1 day</option><option value="7">In 7 days</option><option value="30">In 30 days</option><option value="90">In 90 days</option></select></label><div class="sensitive" role="status" hidden></div><button class="primary-action">Create share link</button></form><div id="new-link"></div><div id="existing-links"></div><h3>People</h3><form id="person-form" class="cloud-form"><label>Email or username<input name="username" required placeholder="name@example.com"></label><label>Permission<select name="role"><option value="view">Can view</option><option value="edit">Can edit</option></select></label><button>Add collaborator</button></form><div id="existing-people"></div><h3>Organization and team access</h3><form id="group-form" class="cloud-form"><label>Group<select name="teamId"><option value="">Whole organization</option>${teams.map((t) => `<option value="${t.id}"${doc.teamId === t.id ? " selected" : ""}>${escape(t.name)}</option>`).join("")}</select></label><label>Permission<select name="access">${["private", "view", "edit"].map((v) => `<option value="${v}"${doc.access === v ? " selected" : ""}>${v === "private" ? "No group access" : v === "view" ? "Can view" : "Can edit"}</option>`).join("")}</select></label><button>Update group access</button></form><h3>Ownership</h3><form id="transfer-form" class="cloud-form"><label>New owner’s email or username<input name="username" required></label><button class="danger-action">Transfer ownership</button></form><p class="error" role="alert"></p>`;
  const error = box.body.querySelector<HTMLElement>(".error")!;
  function bind(selector: string, fn: (data: FormData) => Promise<void>, gate?: SensitiveGate) {
    const form = box.body.querySelector<HTMLFormElement>(selector)!;
    form.onsubmit = async (e) => {
      e.preventDefault();
      const button = form.querySelector("button")!;
      if (gate?.blocked()) return;
      button.disabled = true;
      error.textContent = "";
      try {
        await fn(new FormData(form));
      } catch (cause) {
        showError(error, cause);
      } finally {
        button.disabled = gate?.blocked() ?? false;
      }
    };
  }
  const refresh = async () => {
    box.close();
    await sharing(doc, onUpdated);
  };
  function smallAction(
    label: string,
    fn: () => Promise<unknown>,
    parent: HTMLElement,
  ) {
    const b = document.createElement("button");
    b.textContent = label;
    b.onclick = async () => {
      try {
        await fn();
        await refresh();
      } catch (cause) {
        showError(error, cause);
      }
    };
    parent.append(b);
  }
  // The address in the address bar is the link most people send: show it, and who it opens for.
  outputLink(box.body.querySelector<HTMLElement>("#document-link")!, `${location.origin}/viewer?doc=${encodeURIComponent(doc.id)}`, "Copy document link");
  box.body.querySelector<HTMLElement>("#link-access-note")!.textContent = doc.linkAccess === "view"
    ? "Anyone you send this link to can read the document, without an account. It is not listed or searchable."
    : "Only you, the people below and your group can open this link. Anyone else is asked to sign in and is then refused.";
  bind("#link-access-form", async (data) => {
    doc = await action<CloudDocument>("documents_update", {
      documentId: doc.id,
      baseVersion: doc.currentVersion,
      linkAccess: data.get("linkAccess"),
    });
    onUpdated(doc);
    await refresh();
  });
  // Anyone with the link sees what the document holds; warn about it here.
  const linkForm = box.body.querySelector<HTMLFormElement>("#link-form")!;
  const linkGate = sensitiveGate(linkForm.querySelector<HTMLElement>(".sensitive")!, linkForm.querySelector("button")!);
  linkGate.check(doc.version.source);
  bind("#link-form", async (data) => {
    const days = Number(data.get("expires") || 0);
    const link = await action<{ url: string; id: string; code: string; codeUrl: string; expiresAt: string | null }>("shares_create", {
      documentId: doc.id,
      role: data.get("role"),
      versionId: data.get("version") || undefined,
      expiresAt: days ? new Date(Date.now() + days * 86_400_000).toISOString() : undefined,
    });
    const target = box.body.querySelector<HTMLElement>("#new-link")!;
    target.replaceChildren();
    const note = document.createElement("p");
    note.textContent =
      "Copy this link now. For privacy, its secret is not stored on the server.";
    target.append(note);
    outputLink(target, link.url);
    const voice = document.createElement("p");
    voice.className = "share-code";
    voice.textContent = `Document code ${spokenCode(link.code)}: on a call, say “open document ${link.code}”, or open ${link.codeUrl}. Read-only${link.expiresAt ? `, until ${new Date(link.expiresAt).toLocaleDateString()}` : ""}.`;
    target.append(voice);
    smallAction(
      "Revoke this link",
      () => action("shares_revoke", { documentId: doc.id, shareId: link.id }),
      target,
    );
  }, linkGate);
  for (const link of links) {
    const row = document.createElement("p");
    row.textContent = `${link.label} · ${link.role}${link.versionId ? " · pinned version" : ""}${link.code ? ` · code ${spokenCode(link.code)}` : ""}${link.expiresAt ? ` · until ${new Date(link.expiresAt).toLocaleDateString()}` : ""} `;
    smallAction(
      "Revoke",
      () => action("shares_revoke", { documentId: doc.id, shareId: link.id }),
      row,
    );
    box.body.querySelector("#existing-links")!.append(row);
  }
  bind("#person-form", async (data) => {
    await action("permissions_set", {
      documentId: doc.id,
      username: data.get("username"),
      role: data.get("role"),
    });
    await refresh();
  });
  for (const person of people) {
    const row = document.createElement("p");
    row.textContent = `@${person.username} · can ${person.role} `;
    smallAction(
      "Remove",
      () =>
        action("permissions_remove", {
          documentId: doc.id,
          userId: person.userId,
        }),
      row,
    );
    box.body.querySelector("#existing-people")!.append(row);
  }
  bind("#group-form", async (data) => {
    doc = await action<CloudDocument>("documents_update", {
      documentId: doc.id,
      baseVersion: doc.currentVersion,
      access: data.get("access"),
      teamId: data.get("teamId") || null,
    });
    onUpdated(doc);
    await refresh();
  });
  bind("#transfer-form", async (data) => {
    if (
      !confirm(
        "Transfer ownership? The new owner will manage this file and your owner permissions will be removed.",
      )
    )
      return;
    await action("documents_transfer", {
      documentId: doc.id,
      username: data.get("username"),
    });
    box.close();
    location.reload();
  });
}
export async function history(
  doc: CloudDocument,
  onRestored: (doc: CloudDocument) => void,
) {
  const versions = await action<
    {
      id: string;
      title: string;
      checksum: string;
      createdAt: string;
      author: string;
    }[]
  >("versions_list", { documentId: doc.id });
  const box = modal("Version history");
  box.body.innerHTML =
    `<p class="permission-note">Each save creates an immutable version. ${doc.canEdit ? "Restoring keeps the history and creates a new current version." : "You can view this document, so its versions are read-only for you."}</p><p class="error" role="alert"></p>`;
  for (const version of versions) {
    const row = document.createElement("div");
    row.className = "history-item";
    row.innerHTML = `<strong>${escape(new Date(version.createdAt).toLocaleString())}${version.id === doc.currentVersion ? " · Current" : ""}</strong><span>${escape(version.author)} · ${escape(version.title)}</span><code>${version.id} · SHA-256 ${version.checksum}</code><div class="cloud-actions"></div>`;
    const actions = row.querySelector(".cloud-actions")!;
    const preview = document.createElement("button");
    preview.textContent = "View source";
    preview.onclick = async () => {
      try {
        const snapshot = await action<CloudDocument>("versions_get", {
          documentId: doc.id,
          versionId: version.id,
        });
        const detail = modal("Saved Markdown");
        const pre = document.createElement("pre");
        pre.textContent = snapshot.version.source;
        detail.body.append(pre);
      } catch (error) {
        showError(box.body.querySelector<HTMLElement>(".error")!, error);
      }
    };
    actions.append(preview);
    // Only someone who can edit the document can restore a version of it.
    if (doc.canEdit && version.id !== doc.currentVersion) {
      const restore = document.createElement("button");
      restore.textContent = "Restore";
      restore.onclick = async () => {
        try {
          if (!confirm("Restore this version as a new save?")) return;
          const restored = await action<CloudDocument>("versions_restore", {
            documentId: doc.id,
            versionId: version.id,
            baseVersion: doc.currentVersion,
          });
          onRestored(restored);
          box.close();
        } catch (error) {
          showError(box.body.querySelector<HTMLElement>(".error")!, error);
        }
      };
      actions.append(restore);
    }
    box.body.append(row);
  }
}
